import { isChatOnSettledShelf } from "@t3tools/client-runtime/state/chat-order";
import { currentOverviewThread } from "@t3tools/client-runtime/overview";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { COMPLETION_ALERT_SETTLE_MS } from "@t3tools/shared/agentAwareness";
import { hasPausedSubagents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import {
  EnvironmentId,
  isHelperThreadId,
  OVERVIEW_THREAD_TITLE,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { appWindowHasFocus } from "../appAttention";

import {
  bringChatWindowForward,
  isChatWindowFocused,
  useChatWindowsStore,
} from "../chatWindow/chatWindows";
import { usePrivacyMode } from "../hooks/usePrivacyMode";
import { useOverviewEnabled } from "../hooks/useOverview";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import {
  useThreadNativeNotification,
  type RegisterThreadNotification,
  type ThreadNotificationHandle,
} from "../hooks/useThreadNativeNotification";
import { announce } from "../lib/announce";
import { atWallTime } from "../lib/atWallTime";
import { splitPaneIndex, useSplitChatStore } from "../splitChatStore";
import { useEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { environmentShell } from "../state/shell";
import { botThreadIdsAtom, environmentThreadShells, threadFamilies } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationSoundPlays,
  playNotificationSound,
  replyStart,
  setNotificationBadge,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveSidebarThreadStatus, sidebarAttentionStatus } from "./Sidebar.logic";
import { isRenderedElement } from "./chat/keptChatViews";
import { toastManager } from "./ui/toast";

export function ThreadNotificationCoordinator() {
  const environmentIds = useEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const [overviewEnabled] = useOverviewEnabled();
  const onOverview = useLocation({ select: (location) => location.pathname === "/overview" });
  const mode = useClientSettings((settings) => settings.notificationMode);
  // While the Mac checks that a request still waits, it can be cancelled but has no badge yet.
  const pending = useRef(
    new Map<string, { environmentId: EnvironmentId; targetTag: string; close: () => void }>(),
  );
  const shown = useRef(new Set<ThreadNotificationHandle>());
  const onNotification = useCallback<RegisterThreadNotification>(
    (environmentId, notification, targetTag) => {
      const { tag } = notification;
      pending.current.get(tag)?.close();
      const entry = {
        environmentId,
        targetTag,
        close: () => {
          remove();
          notification.close();
        },
      };
      const remove = () => {
        if (pending.current.get(tag) !== entry) return;
        pending.current.delete(tag);
        if (shown.current.delete(notification)) setNotificationBadge(shown.current.size);
      };
      pending.current.set(tag, entry);
      return {
        show: () => {
          if (pending.current.get(tag) !== entry) return;
          shown.current.add(notification);
          setNotificationBadge(shown.current.size);
        },
        remove,
      };
    },
    [],
  );

  const closeNotification = useCallback((tag: string) => {
    pending.current.get(tag)?.close();
  }, []);

  useEffect(() => {
    const activeIds = new Set(environmentIds);
    for (const { environmentId, close } of pending.current.values()) {
      if (!activeIds.has(environmentId)) close();
    }
  }, [environmentIds]);

  useEffect(() => {
    const clear = () => {
      shown.current.clear();
      for (const { close } of pending.current.values()) close();
      setNotificationBadge(0);
    };
    clear();
    if (!hasDesktopNotifications(mode)) return;
    const unsubscribe = window.desktopBridge?.onNotificationBadgeClear?.(clear);
    window.addEventListener("focus", clear);
    return () => {
      unsubscribe?.();
      window.removeEventListener("focus", clear);
      clear();
    };
  }, [mode]);

  useEffect(() => {
    if (!hasNotificationSound(mode)) return;
    document.addEventListener("pointerdown", unlockNotificationAudio);
    document.addEventListener("keydown", unlockNotificationAudio);
    return () => {
      document.removeEventListener("pointerdown", unlockNotificationAudio);
      document.removeEventListener("keydown", unlockNotificationAudio);
    };
  }, [mode]);

  // Going to a chat's own window answers its alert; going to this window answers them all.
  useEffect(
    () =>
      useChatWindowsStore.subscribe(({ windows }) => {
        for (const { environmentId, threadId, focused } of windows) {
          if (!focused) continue;
          const key = `${environmentId}:${threadId}`;
          for (const [tag, alert] of pending.current) {
            if (tag === key || alert.targetTag === key) alert.close();
          }
        }
      }),
    [],
  );

  // Mounted with alerts off, too: a screen reader still hears what changes in the list.
  return environmentIds.map((environmentId) => (
    <EnvironmentNotifications
      key={environmentId}
      environmentId={environmentId}
      overview={
        overviewEnabled && environmentId === primary ? (onOverview ? "open" : "away") : "off"
      }
      onNotification={onNotification}
      closeNotification={closeNotification}
    />
  ));
}

/**
 * What the alert says happened. Key requests reach the shell as pending input
 * whose id is their turn item's (`turn-item:secret-request:[api-key:]…`).
 */
export function threadNotificationTitle(
  kind: "completion" | "input",
  status: string,
  requestId: string | undefined,
): string {
  if (kind === "completion") return "Finished";
  if (status === "approval") return "Approval needed";
  if (status === "plan") return "Plan ready";
  if (status === "limited") return "Usage limit reached";
  if (status === "failed") return "Failed";
  if (requestId?.startsWith("turn-item:secret-request:api-key:")) return "API key needed";
  if (requestId?.startsWith("turn-item:secret-request:")) return "Secret needed";
  return "Question";
}

// After a longer absence than this, results older than this stay quiet: a night of them is noise.
// Shorter cuts still tell every result, and the room covers computers whose clocks differ.
const OLD_RESULT_MS = 30 * 60_000;

interface NotificationState {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagent: EnvironmentThreadShell | null;
  readonly attention: string | null;
  readonly completion: number | null;
  readonly confirmAt?: number;
  readonly snoozed?: boolean;
}

function EnvironmentNotifications({
  environmentId,
  overview,
  onNotification,
  closeNotification,
}: {
  environmentId: EnvironmentId;
  overview: "off" | "open" | "away";
  onNotification: RegisterThreadNotification;
  closeNotification: (tag: string) => void;
}) {
  const { status: shellStatus } = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const snapshot = useAtomValue(threadFamilies.snapshotAtom(environmentId));
  // The merged rows include idle ancestors needed to route a nested subagent's request.
  const threads = shellStatus === "live" ? (snapshot?.threads ?? null) : null;
  // Subagents are skipped below, so their requests notify through the thread above them.
  const subagents = useAtomValue(environmentThreadShells.subagentAlertSourcesAtom(environmentId));
  // Bot home chats speak through the Bots area and the bot's own alerts, not chat notifications.
  const botThreadIds = useAtomValue(botThreadIdsAtom(environmentId));
  const mode = useClientSettings((settings) => settings.notificationMode);
  const notificationSoundEvents = useClientSettings((settings) => settings.notificationSoundEvents);
  const inAppNotificationsEnabled = useClientSettings(
    (settings) => settings.inAppNotificationsEnabled,
  );
  const hideTitles = usePrivacyMode();
  const navigate = useNavigate();
  const notifyNative = useThreadNativeNotification();
  const { environmentId: activeEnvironmentId, threadId: activeThreadId } = useParams({
    strict: false,
  });
  const previous = useRef(new Map<ThreadId, NotificationState>());
  /** In-app alerts still on screen, for muting or resolution to close. */
  const toasts = useRef(new Map<ThreadId, string>());
  /** Alerts currently raised per chat, so answering, reading, snoozing or deleting retracts them. */
  const shownAlerts = useRef(
    new Map<
      ThreadId,
      | { readonly kind: "input"; readonly attention: string; readonly targetTag: string }
      | { readonly kind: "completion"; readonly completedAt: number }
    >(),
  );
  const reconnecting = useRef(false);
  const lastLiveAt = useRef<number | null>(null);
  const [confirmedThrough, setConfirmedThrough] = useState(0);

  const retract = useCallback(
    (threadId: ThreadId) => {
      closeNotification(`${environmentId}:${threadId}`);
      const toastId = toasts.current.get(threadId);
      if (toastId !== undefined) {
        toasts.current.delete(threadId);
        toastManager.close(toastId);
      }
      shownAlerts.current.delete(threadId);
    },
    [closeNotification, environmentId],
  );

  useEffect(() => {
    const alerts = shownAlerts.current;
    return () => {
      for (const threadId of alerts.keys()) retract(threadId);
    };
  }, [retract]);

  useEffect(() => {
    // Opening the chat from the list can leave the same unanswered request on screen.
    if (!activeThreadId || !appWindowHasFocus()) return;
    if (activeEnvironmentId === environmentId) retract(ThreadId.make(activeThreadId));
    const activeTag = `${activeEnvironmentId}:${activeThreadId}`;
    for (const [threadId, alert] of shownAlerts.current) {
      if (alert.kind === "input" && alert.targetTag === activeTag) retract(threadId);
    }
  }, [activeEnvironmentId, activeThreadId, environmentId, retract]);

  useEffect(() => {
    // A Mac alert can still be loading its text, even after the computer disconnected.
    if (hideTitles) for (const threadId of shownAlerts.current.keys()) retract(threadId);
  }, [hideTitles, retract]);

  useEffect(() => {
    if (threads === null) {
      reconnecting.current = true;
      return;
    }
    const resumed = reconnecting.current;
    reconnecting.current = false;
    const next = new Map<ThreadId, NotificationState>();
    const now = Math.max(confirmedThrough, Date.now());
    const hadSnapshot = lastLiveAt.current !== null;
    const longAbsence = lastLiveAt.current !== null && now - lastLiveAt.current > OLD_RESULT_MS;
    lastLiveAt.current = now;
    let nextConfirmation = Infinity;
    let nextWake = Infinity;
    const activeRef =
      activeEnvironmentId && activeThreadId
        ? {
            environmentId: EnvironmentId.make(activeEnvironmentId),
            threadId: ThreadId.make(activeThreadId),
          }
        : null;
    const split = useSplitChatStore.getState().split;
    const activeSplit = splitPaneIndex(split, activeRef) !== -1 ? split : null;
    const overviewThread = overview === "off" ? null : currentOverviewThread(threads);
    const readingOverview = overview === "open" && appWindowHasFocus();
    if (readingOverview && overviewThread) retract(overviewThread.id);
    for (const rawThread of threads) {
      // Only the conversation the Overview page opens has a reachable answer.
      const isOverview = rawThread === overviewThread;
      if (
        rawThread.lineage.relationshipToParent === "subagent" ||
        (isHelperThreadId(rawThread.id) && !isOverview) ||
        botThreadIds.has(rawThread.id)
      ) {
        continue;
      }
      const last = previous.current.get(rawThread.id);
      // Carry a run we saw working or were still confirming. Unknown finishes stay silent.
      const prior =
        !resumed ||
        (last?.raw.activeRunId != null && last.raw.activeRunId === rawThread.latestRunId) ||
        (last?.confirmAt !== undefined && last.raw.latestRunId === rawThread.latestRunId)
          ? last
          : undefined;
      const subagent = subagents.get(rawThread.id) ?? null;
      if (
        prior?.raw === rawThread &&
        prior.subagent === subagent &&
        prior.confirmAt === undefined &&
        !prior.snoozed
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(
        environmentId,
        rawThread,
        subagent === null ? null : subagent.hasPendingApprovals ? "approval" : "user_input",
      );
      let status = resolveSidebarThreadStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      // A failed try that is followed by another one by itself is still work in progress.
      if (status === "failed" && rawThread.providerRetryAt !== undefined) status = "working";
      const alertStatus = sidebarAttentionStatus(thread, status);
      // A subagent's approval outranks the lead's own question. Its alert must never
      // borrow that question's text or answer buttons.
      const asker =
        subagent &&
        ((alertStatus === "approval" && !thread.hasPendingApprovals) ||
          (alertStatus === "input" && !thread.hasPendingUserInput))
          ? subagent
          : thread;
      const requestId = asker.source.pendingRuntimeRequest?.id;
      const visitedAt = Date.parse(thread.lastVisitedAt ?? "");
      const resultAt = Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
      const seenResult =
        (alertStatus === "failed" || alertStatus === "limited" || alertStatus === "plan") &&
        visitedAt >= resultAt;
      // Each new question or key request in a run alerts, not only the first.
      const attention =
        alertStatus === "input" ||
        alertStatus === "approval" ||
        alertStatus === "plan" ||
        alertStatus === "failed" ||
        alertStatus === "limited"
          ? requestId
            ? `${asker.environmentId}:${asker.id}:${alertStatus}:${requestId}`
            : `${thread.latestRun?.runId ?? ""}:${alertStatus}`
          : null;
      const completedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      // Commands left running (a dev server) read as ready; subagents and monitors wait, also
      // the ones that a usage limit paused.
      const completion =
        ((status === "ready" && !hasPausedSubagents(rawThread.pendingBackgroundTasks)) ||
          alertStatus === "plan") &&
        thread.latestRun?.status === "completed" &&
        Number.isFinite(completedAt)
          ? completedAt
          : (prior?.completion ?? null);
      const snoozed = effectiveSnoozed(thread, { now: new Date(now).toISOString() });
      next.set(thread.id, { raw: rawThread, subagent, attention, completion, snoozed });
      const asksNow = alertStatus === "input" || alertStatus === "approval";
      if (snoozed && asksNow) nextWake = Math.min(nextWake, Date.parse(thread.snoozedUntil!));
      // Its own turns and its subagents' questions. What happens meanwhile still counts as
      // announced, so unmuting, unsnoozing or unarchiving replays nothing.
      if (
        thread.notificationsMuted ||
        thread.archivedAt !== null ||
        isChatOnSettledShelf(thread) ||
        snoozed
      ) {
        retract(thread.id);
        continue;
      }
      // A single shell update can replace one request with the next, even across a reconnect.
      const activeAlert = shownAlerts.current.get(thread.id);
      if (
        activeAlert !== undefined &&
        (activeAlert.kind === "input"
          ? seenResult || attention !== activeAlert.attention
          : (Number.isFinite(visitedAt) && visitedAt >= activeAlert.completedAt) ||
            alertStatus !== "ready" ||
            completedAt !== activeAlert.completedAt)
      ) {
        retract(thread.id);
      }
      // Remember the result even when read elsewhere. Marking unread isn't another failure.
      if (seenResult) continue;
      // A new chat can already be asking in its first update. Only the initial list is silent.
      const newRequest = hadSnapshot && asksNow;
      // The same when its snooze ran out, which is when the user wanted to hear of it. Waking a
      // chat by hand clears the time.
      const wokeWaiting = last?.snoozed === true && thread.snoozedUntil != null && asksNow;
      const kind =
        attention && (wokeWaiting || ((prior || newRequest) && attention !== last?.attention))
          ? "input"
          : prior &&
              completion !== null &&
              (prior.completion === null || completion > prior.completion)
            ? "completion"
            : null;
      if (!kind || (isOverview && (kind !== "completion" || readingOverview))) continue;
      // A reconnect or a timer waking from sleep can bring a night of old results.
      // Keep their unread marks. An outstanding request or plan still needs the user.
      if (
        (resumed || prior?.confirmAt !== undefined) &&
        longAbsence &&
        (kind === "completion" || status === "failed" || status === "limited") &&
        now - resultAt > OLD_RESULT_MS
      )
        continue;
      if (kind === "completion" && prior) {
        if (Number.isFinite(visitedAt) && completion !== null && visitedAt >= completion) continue;
        // Keep the last announced completion until this run stays ready. Leaving ready
        // drops its deadline, so even a late wake on the same run starts a fresh wait.
        const confirmAt =
          prior.raw.latestRunId === rawThread.latestRunId && prior.confirmAt !== undefined
            ? prior.confirmAt
            : now + COMPLETION_ALERT_SETTLE_MS;
        if (now < confirmAt) {
          next.set(thread.id, {
            raw: rawThread,
            subagent,
            attention,
            completion: prior.completion,
            confirmAt,
          });
          nextConfirmation = Math.min(nextConfirmation, confirmAt);
          continue;
        }
      }
      const threadRef = { environmentId, threadId: thread.id };
      const target = { environmentId: asker.environmentId, threadId: asker.id };
      const isFocusedMainWindow = appWindowHasFocus();
      const lookingAt = (ref: ScopedThreadRef) =>
        isChatWindowFocused(ref) ||
        (isFocusedMainWindow &&
          ((activeEnvironmentId === ref.environmentId && activeThreadId === ref.threadId) ||
            // A narrow window remembers both chats but only shows the active one.
            (activeSplit !== null &&
              splitPaneIndex(activeSplit, ref) !== -1 &&
              Array.from(document.querySelectorAll("[data-split-chat]")).some(isRenderedElement))));
      if (lookingAt(threadRef) || (asker !== thread && lookingAt(target))) continue;
      const targetTag = `${target.environmentId}:${target.threadId}`;
      const openChat = () => {
        if (!isOverview && bringChatWindowForward(target)) return;
        if (!isFocusedMainWindow) window.focus();
        if (isOverview) return void navigate({ to: "/overview" });
        void navigate({ to: "/$environmentId/$threadId", params: target });
      };
      const title = isOverview
        ? "Answer ready"
        : threadNotificationTitle(kind, alertStatus, requestId);
      const chat = isOverview
        ? OVERVIEW_THREAD_TITLE
        : hideTitles
          ? "Chat"
          : sanitizeDiagnosticText(thread.title);
      // While a run is active the same field can describe work in progress.
      const preview =
        kind === "completion" && !isOverview && !hideTitles && rawThread.activeRunId === null
          ? replyStart(rawThread.replyPreview)
          : "";
      const body = preview ? `${chat} · ${preview}` : chat;
      const alert =
        kind === "input"
          ? ({ kind, attention: attention!, targetTag } as const)
          : ({ kind, completedAt: completion! } as const);
      shownAlerts.current.set(thread.id, alert);
      const playSound = (stillOpen?: () => boolean) => {
        if (notificationSoundPlays({ notificationMode: mode, notificationSoundEvents }, kind)) {
          void playNotificationSound(
            kind,
            () =>
              stillOpen?.() !== false &&
              shownAlerts.current.get(thread.id) === alert &&
              (isFocusedMainWindow || !appWindowHasFocus()) &&
              !isChatWindowFocused(threadRef) &&
              !isChatWindowFocused(target) &&
              notificationSoundPlays(getClientSettings(), kind),
          );
        }
      };
      const systemAlert = !isFocusedMainWindow && hasDesktopNotifications(mode);
      if (!systemAlert) playSound();
      if (inAppNotificationsEnabled && isFocusedMainWindow) {
        const toastId = toastManager.add({
          type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
          title,
          description: body,
          onClose: () => {
            if (toasts.current.get(thread.id) === toastId) toasts.current.delete(thread.id);
          },
          data: {
            hideCopyButton: true,
            leadingIcon:
              kind === "completion" ? (
                <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
              ) : status === "approval" ? (
                <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
              ) : status === "failed" ? (
                <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
              ) : (
                <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
              ),
          },
          actionProps: {
            children: isOverview ? "Open Overview" : "Open chat",
            onClick: () => {
              toastManager.close(toastId);
              openChat();
            },
          },
        });
        toasts.current.set(thread.id, toastId);
        continue;
      }
      if (isFocusedMainWindow) {
        announce(`${title}: ${body}`);
        continue;
      }
      if (!systemAlert) continue;
      if (
        notifyNative({
          environmentId,
          threadId: thread.id,
          targetTag,
          requestId:
            asker === thread &&
            !hideTitles &&
            kind === "input" &&
            (title === "Question" || title === "Approval needed")
              ? requestId
              : undefined,
          title,
          body: chat,
          preview,
          onNotification,
          playSound,
          openChat,
        })
      ) {
        continue;
      }
      playSound();
      if (typeof Notification === "undefined" || Notification.permission !== "granted") continue;
      try {
        const notification = new Notification(title, {
          body,
          tag: `${environmentId}:${thread.id}`,
          silent: true,
        });
        onNotification(environmentId, notification, targetTag).show();
        notification.addEventListener("click", () => {
          notification.close();
          openChat();
        });
      } catch {
        // Some browsers expose Notification but reject desktop presentation.
      }
    }
    for (const threadId of previous.current.keys()) {
      if (!next.has(threadId)) retract(threadId);
    }
    previous.current = next;
    // One timer per environment. Re-evaluate the live shell, settings and visible panes
    // at delivery, even if nothing else changed after the run ended or the snooze ran out.
    const timer = Number.isFinite(nextConfirmation)
      ? setTimeout(
          () => setConfirmedThrough(nextConfirmation),
          Math.max(0, nextConfirmation - Date.now()),
        )
      : undefined;
    const stopWaiting = Number.isFinite(nextWake)
      ? atWallTime(nextWake, () => setConfirmedThrough(nextWake))
      : undefined;
    return () => {
      clearTimeout(timer);
      stopWaiting?.();
    };
  }, [
    activeEnvironmentId,
    activeThreadId,
    botThreadIds,
    confirmedThrough,
    environmentId,
    hideTitles,
    inAppNotificationsEnabled,
    mode,
    notificationSoundEvents,
    navigate,
    notifyNative,
    onNotification,
    overview,
    retract,
    subagents,
    threads,
  ]);

  return null;
}
