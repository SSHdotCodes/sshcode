import {
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { COMPLETION_ALERT_SETTLE_MS } from "@t3tools/shared/agentAwareness";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
  EnvironmentId,
  isHelperThreadId,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  bringChatWindowForward,
  isChatWindowFocused,
  useChatWindowsStore,
} from "../chatWindow/chatWindows";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import {
  useThreadNativeNotification,
  type ThreadNotificationHandle,
} from "../hooks/useThreadNativeNotification";
import { announce } from "../lib/announce";
import { splitPaneIndex, useSplitChatStore } from "../splitChatStore";
import { useEnvironmentIds } from "../state/environments";
import { environmentShell } from "../state/shell";
import { botThreadIdsAtom, environmentThreadShells, threadFamilies } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationSoundPlays,
  playNotificationSound,
  setNotificationBadge,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveSidebarThreadStatus } from "./Sidebar.logic";
import { toastManager } from "./ui/toast";

export function ThreadNotificationCoordinator() {
  const environmentIds = useEnvironmentIds();
  const mode = useClientSettings((settings) => settings.notificationMode);
  const pending = useRef(
    new Map<string, { environmentId: EnvironmentId; notification: ThreadNotificationHandle }>(),
  );
  const onNotification = useCallback(
    (environmentId: EnvironmentId, notification: ThreadNotificationHandle) => {
      pending.current.get(notification.tag)?.notification.close();
      pending.current.set(notification.tag, { environmentId, notification });
      setNotificationBadge(pending.current.size);
      return () => {
        if (pending.current.get(notification.tag)?.notification !== notification) return;
        pending.current.delete(notification.tag);
        setNotificationBadge(pending.current.size);
      };
    },
    [],
  );

  const closeNotification = useCallback((tag: string) => {
    const shown = pending.current.get(tag);
    if (!shown) return;
    shown.notification.close();
    pending.current.delete(tag);
    setNotificationBadge(pending.current.size);
  }, []);

  useEffect(() => {
    const activeIds = new Set(environmentIds);
    const count = pending.current.size;
    for (const [tag, { environmentId, notification }] of pending.current) {
      if (activeIds.has(environmentId)) continue;
      notification.close();
      pending.current.delete(tag);
    }
    if (count !== pending.current.size) setNotificationBadge(pending.current.size);
  }, [environmentIds]);

  useEffect(() => {
    const clear = () => {
      for (const { notification } of pending.current.values()) notification.close();
      pending.current.clear();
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
        for (const { environmentId, threadId, focused } of windows)
          if (focused) closeNotification(`${environmentId}:${threadId}`);
      }),
    [closeNotification],
  );

  // Mounted with alerts off, too: a screen reader still hears what changes in the list.
  return environmentIds.map((environmentId) => (
    <EnvironmentNotifications
      key={environmentId}
      environmentId={environmentId}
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

interface NotificationState {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly attention: string | null;
  readonly completion: number | null;
  readonly confirmAt?: number;
}

function EnvironmentNotifications({
  environmentId,
  onNotification,
  closeNotification,
}: {
  environmentId: EnvironmentId;
  onNotification: (
    environmentId: EnvironmentId,
    notification: ThreadNotificationHandle,
  ) => () => void;
  closeNotification: (tag: string) => void;
}) {
  const { status: shellStatus } = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const snapshot = useAtomValue(threadFamilies.snapshotAtom(environmentId));
  // The merged rows include idle ancestors needed to route a nested subagent's request.
  const threads = shellStatus === "live" ? (snapshot?.threads ?? null) : null;
  // Subagents are skipped below, so their requests notify through the thread above them.
  const subagentRequests = useAtomValue(
    environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
  );
  // Bot home chats speak through the Bots area and the bot's own alerts, not chat notifications.
  const botThreadIds = useAtomValue(botThreadIdsAtom(environmentId));
  const mode = useClientSettings((settings) => settings.notificationMode);
  const notificationSoundEvents = useClientSettings((settings) => settings.notificationSoundEvents);
  const inAppNotificationsEnabled = useClientSettings(
    (settings) => settings.inAppNotificationsEnabled,
  );
  const hideTitles = useClientSettings((settings) => settings.screenRecordingPrivacy === true);
  const navigate = useNavigate();
  const notifyNative = useThreadNativeNotification();
  const { environmentId: activeEnvironmentId, threadId: activeThreadId } = useParams({
    strict: false,
  });
  const previous = useRef(new Map<ThreadId, NotificationState>());
  /** In-app alerts still on screen, for muting or resolution to close. */
  const toasts = useRef(new Map<ThreadId, Set<string>>());
  /** Alerts currently raised per chat, so answering, reading, snoozing or deleting retracts them. */
  const shownAlerts = useRef(
    new Map<
      ThreadId,
      | { readonly kind: "input"; readonly attention: string }
      | { readonly kind: "completion"; readonly completedAt: number }
    >(),
  );
  const reconnecting = useRef(false);
  const [confirmedThrough, setConfirmedThrough] = useState(0);

  useEffect(() => {
    if (threads === null) {
      reconnecting.current = true;
      return;
    }
    const resumed = reconnecting.current;
    reconnecting.current = false;
    const next = new Map<ThreadId, NotificationState>();
    const now = Math.max(confirmedThrough, Date.now());
    const retract = (threadId: ThreadId) => {
      closeNotification(`${environmentId}:${threadId}`);
      for (const toastId of toasts.current.get(threadId) ?? []) toastManager.close(toastId);
      shownAlerts.current.delete(threadId);
    };
    let nextConfirmation = Infinity;
    const activeRef =
      activeEnvironmentId && activeThreadId
        ? {
            environmentId: EnvironmentId.make(activeEnvironmentId),
            threadId: ThreadId.make(activeThreadId),
          }
        : null;
    const split = useSplitChatStore.getState().split;
    const visibleSplit = splitPaneIndex(split, activeRef) !== -1 ? split : null;
    for (const rawThread of threads) {
      // Helpers answer in their own UI rather than through chat notifications.
      if (
        rawThread.lineage.relationshipToParent === "subagent" ||
        isHelperThreadId(rawThread.id) ||
        botThreadIds.has(rawThread.id)
      ) {
        continue;
      }
      const last = previous.current.get(rawThread.id);
      // After reconnect, compare only a run we saw in progress. Other rows establish a baseline.
      const prior =
        !resumed ||
        (last?.raw.activeRunId != null && last.raw.activeRunId === rawThread.latestRunId)
          ? last
          : undefined;
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest &&
        prior.confirmAt === undefined
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveSidebarThreadStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      // A failed try that is followed by another one by itself is still work in progress.
      if (status === "failed" && rawThread.providerRetryAt !== undefined) status = "working";
      const alertStatus = status === "ready" && thread.hasActionableProposedPlan ? "plan" : status;
      const requestId = rawThread.pendingRuntimeRequest?.id;
      const visitedAt = Date.parse(thread.lastVisitedAt ?? "");
      const failedAt = Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
      const seenFailure =
        (status === "failed" || status === "limited") &&
        Number.isFinite(visitedAt) &&
        Number.isFinite(failedAt) &&
        visitedAt >= failedAt;
      // Each new question or key request in a run alerts, not only the first.
      const attention =
        !seenFailure &&
        (alertStatus === "input" ||
          alertStatus === "approval" ||
          alertStatus === "plan" ||
          alertStatus === "failed" ||
          alertStatus === "limited")
          ? `${thread.latestRun?.runId ?? ""}:${alertStatus}:${requestId ?? ""}`
          : null;
      const completedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      // Commands left running (a dev server) read as ready; subagents and monitors wait.
      const completion =
        status === "ready" &&
        thread.latestRun?.status === "completed" &&
        Number.isFinite(completedAt)
          ? completedAt
          : (prior?.completion ?? null);
      next.set(thread.id, { raw: rawThread, subagentRequest, attention, completion });
      // Its own turns and its subagents' questions. What happens meanwhile still counts as
      // announced, so unmuting, unsnoozing or unarchiving replays nothing.
      if (
        thread.notificationsMuted ||
        thread.archivedAt !== null ||
        effectiveSnoozed(thread, { now: new Date(now).toISOString() })
      ) {
        retract(thread.id);
        continue;
      }
      const activeAlert = shownAlerts.current.get(thread.id);
      if (
        activeAlert !== undefined &&
        (activeAlert.kind === "input"
          ? attention === null
          : (Number.isFinite(visitedAt) && visitedAt >= activeAlert.completedAt) ||
            status === "working" ||
            status === "waiting")
      ) {
        retract(thread.id);
      }
      // A question or approval that came up while this computer was away, such as asleep, still
      // waits. Whatever else happened meanwhile is history.
      const waitsSinceAway =
        resumed &&
        previous.current.size > 0 &&
        (alertStatus === "input" || alertStatus === "approval");
      const kind =
        attention && (prior || waitsSinceAway) && attention !== last?.attention
          ? "input"
          : prior &&
              completion !== null &&
              (prior.completion === null || completion > prior.completion)
            ? "completion"
            : null;
      if (!kind) continue;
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
            subagentRequest,
            attention,
            completion: prior.completion,
            confirmAt,
          });
          nextConfirmation = Math.min(nextConfirmation, confirmAt);
          continue;
        }
      }
      const threadRef = { environmentId, threadId: thread.id };
      const isVisibleOnScreen =
        (activeEnvironmentId === environmentId && activeThreadId === thread.id) ||
        (visibleSplit !== null && splitPaneIndex(visibleSplit, threadRef) !== -1);
      const isFocusedMainWindow = document.visibilityState === "visible" && document.hasFocus();
      if (isChatWindowFocused(threadRef) || (isFocusedMainWindow && isVisibleOnScreen)) continue;
      const title = threadNotificationTitle(kind, alertStatus, requestId);
      const body = hideTitles ? "Chat" : thread.title;
      if (notificationSoundPlays({ notificationMode: mode, notificationSoundEvents }, kind)) {
        void playNotificationSound(kind, () => notificationSoundPlays(getClientSettings(), kind));
      }
      if (inAppNotificationsEnabled && isFocusedMainWindow) {
        const shown = toasts.current.get(thread.id) ?? new Set();
        toasts.current.set(thread.id, shown);
        const toastId = toastManager.add({
          type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
          title,
          description: body,
          onClose: () => {
            shown.delete(toastId);
            if (shown.size === 0 && toasts.current.get(thread.id) === shown)
              toasts.current.delete(thread.id);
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
            children: "Open chat",
            onClick: () => {
              toastManager.close(toastId);
              if (bringChatWindowForward(threadRef)) return;
              void navigate({ to: "/$environmentId/$threadId", params: threadRef });
            },
          },
        });
        shown.add(toastId);
        shownAlerts.current.set(
          thread.id,
          kind === "input"
            ? { kind: "input", attention: attention! }
            : { kind: "completion", completedAt: completion! },
        );
        continue;
      }
      if (isFocusedMainWindow) {
        announce(`${title}: ${body}`);
        continue;
      }
      if (!hasDesktopNotifications(mode)) continue;
      const openChat = () => {
        if (bringChatWindowForward(threadRef)) return;
        window.focus();
        void navigate({ to: "/$environmentId/$threadId", params: threadRef });
      };
      if (
        notifyNative({
          environmentId,
          threadId: thread.id,
          requestId:
            !hideTitles && kind === "input" && (title === "Question" || title === "Approval needed")
              ? rawThread.pendingRuntimeRequest?.id
              : undefined,
          title,
          body,
          onNotification,
          openChat,
        })
      ) {
        shownAlerts.current.set(
          thread.id,
          kind === "input"
            ? { kind: "input", attention: attention! }
            : { kind: "completion", completedAt: completion! },
        );
        continue;
      }
      if (typeof Notification === "undefined" || Notification.permission !== "granted") continue;
      try {
        const notification = new Notification(title, {
          body,
          tag: `${environmentId}:${thread.id}`,
          silent: true,
        });
        onNotification(environmentId, notification);
        shownAlerts.current.set(
          thread.id,
          kind === "input"
            ? { kind: "input", attention: attention! }
            : { kind: "completion", completedAt: completion! },
        );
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
    // at delivery, even if nothing else changed after the run ended.
    if (Number.isFinite(nextConfirmation)) {
      const timer = setTimeout(
        () => setConfirmedThrough(nextConfirmation),
        Math.max(0, nextConfirmation - Date.now()),
      );
      return () => clearTimeout(timer);
    }
  }, [
    activeEnvironmentId,
    activeThreadId,
    botThreadIds,
    closeNotification,
    confirmedThrough,
    environmentId,
    hideTitles,
    inAppNotificationsEnabled,
    mode,
    notificationSoundEvents,
    navigate,
    notifyNative,
    onNotification,
    subagentRequests,
    threads,
  ]);

  return null;
}
