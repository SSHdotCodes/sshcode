import { answeredRequestsAtom } from "../components/chat/answeredRequests";
import { notifyClosedAnswer } from "../components/chat/closedAnswerNotice";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import type {
  DesktopNotificationResponse,
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { useCallback } from "react";
import { appWindowHasFocus } from "../appAttention";

import { resolvePendingUserInputAnswer } from "../pendingUserInput";
import { randomUUID } from "../lib/utils";
import { notificationThreadProjection } from "../state/notificationRequests";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { getClientSettings } from "./useSettings";
import { hasDesktopNotifications } from "../threadNotifications";

// Give a slow computer a chance to send the buttons without holding up the alert indefinitely.
const REQUEST_DETAILS_WAIT_MS = 6_000;

export interface ThreadNotificationHandle {
  readonly tag: string;
  readonly close: () => void;
}

export type RegisterThreadNotification = (
  environmentId: EnvironmentId,
  notification: ThreadNotificationHandle,
  targetTag: string,
) => { show: () => void; remove: () => void };

/** What an alert says and offers. macOS keeps it in its list and on the locked screen, so no key or password. */
export function notificationRequest(
  projection: OrchestrationV2ThreadProjection,
  requestId: RuntimeRequestId,
) {
  const pending = derivePendingThreadRequests(projection);
  const approval = pending.approvals.find((request) => request.requestId === requestId);
  if (approval?.responseCapability === "live") {
    return {
      type: "approval" as const,
      body: approval.detail && sanitizeDiagnosticText(approval.detail),
      actions: [
        { label: "Approve", decision: "accept" as const },
        { label: "Decline", decision: "decline" as const },
      ].filter(
        (action) =>
          approval.options === undefined ||
          approval.options.some((option) => option.decision === action.decision),
      ),
      hasReply: false,
    };
  }
  const input = pending.userInputs.find((request) => request.requestId === requestId);
  const question = input?.questions[0];
  if (!input || input.responseCapability === "not_resumable" || !question) return null;
  // If a choice would need redaction, leave the decision to the full card in the chat.
  const canAnswer =
    input.questions.length === 1 &&
    !question.multiSelect &&
    question.options.every(({ label }) => sanitizeDiagnosticText(label) === label);
  return {
    type: "question" as const,
    body: sanitizeDiagnosticText(input.questions.map(({ question }) => question).join("\n\n")),
    question,
    actions: canAnswer
      ? question.options.toSorted(
          (a, b) =>
            Number(b.label.endsWith("(Recommended)")) - Number(a.label.endsWith("(Recommended)")),
        )
      : [],
    hasReply: canAnswer && question.allowCustomAnswer !== false,
  };
}

/** A native alert retains its request identity; each response checks a fresh projection. */
export function useThreadNativeNotification() {
  const waitForConnection = useAtomCommand(threadEnvironment.waitForSendConnection, {
    reportFailure: false,
  });
  const loadProjection = useAtomCommand(notificationThreadProjection, { reportFailure: false });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });

  return useCallback(
    ({
      environmentId,
      threadId,
      targetTag,
      requestId,
      title,
      body,
      preview,
      onNotification,
      playSound,
      openChat,
    }: {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      targetTag: string;
      requestId: RuntimeRequestId | undefined;
      title: string;
      body: string;
      preview: string;
      onNotification: RegisterThreadNotification;
      playSound: (stillOpen: () => boolean) => void;
      openChat: () => void;
    }) => {
      const bridge = window.desktopBridge;
      if (
        bridge?.getClientPlatform?.() !== "darwin" ||
        !bridge.showNotification ||
        !bridge.closeNotification ||
        !bridge.onNotificationResponse
      )
        return false;

      const id = randomUUID();
      const tag = `${environmentId}:${threadId}`;
      let closed = false;
      let fallback: Notification | undefined;
      let unsubscribe: (() => void) | undefined;
      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        fallback?.close();
        void bridge.closeNotification!(id).catch(() => undefined);
        registration.remove();
      };
      const registration = onNotification(environmentId, { tag, close }, targetTag);

      const fetchRequest = async () => {
        if (!requestId) return null;
        const result = await loadProjection({ environmentId, input: { threadId } });
        if (result._tag !== "Success") return null;
        // A fresh snapshot can beat the shell update from an answer on another device.
        // Missing details for a still-pending request only mean we cannot offer buttons.
        if (!result.value.runtimeRequests.some((r) => r.id === requestId && r.status === "pending"))
          return "resolved" as const;
        return notificationRequest(result.value, requestId);
      };
      const respond = async (
        response: DesktopNotificationResponse,
        original: ReturnType<typeof notificationRequest>,
      ) => {
        if (response.type === "click") {
          openChat();
          return;
        }
        const open = () => {
          void bridge.focusNotificationWindow?.().catch(() => undefined);
          openChat();
        };
        try {
          if (
            original?.type === "question" &&
            (await waitForConnection({ environmentId, input: undefined }))._tag !== "Success"
          ) {
            open();
            return;
          }
          const current = await fetchRequest();
          if (current === "resolved") notifyClosedAnswer(current);
          if (
            !current ||
            current === "resolved" ||
            !original ||
            !requestId ||
            current.type !== original.type
          ) {
            open();
            return;
          }
          if (
            current.type === "approval" &&
            original.type === "approval" &&
            response.type === "action"
          ) {
            const decision = original.actions[response.actionIndex]?.decision;
            if (!decision || !current.actions.some((action) => action.decision === decision)) {
              open();
              return;
            }
            const result = await respondToApproval({
              environmentId,
              input: { threadId, requestId, decision },
            });
            if (result._tag !== "Success") {
              notifyClosedAnswer(result);
              open();
            }
            return;
          }
          if (
            current.type === "question" &&
            original.type === "question" &&
            current.question.id === original.question.id
          ) {
            const option =
              response.type === "action" ? original.actions[response.actionIndex] : undefined;
            if (
              (response.type === "reply" && !current.hasReply) ||
              (response.type === "action" && (!option || current.actions.length === 0))
            ) {
              open();
              return;
            }
            const answer = resolvePendingUserInputAnswer(
              current.question,
              response.type === "reply"
                ? { customAnswer: response.reply }
                : { selectedOptionValues: option ? [option.value ?? option.label] : [] },
            );
            if (answer === null) {
              open();
              return;
            }
            const result = await respondToUserInput({
              environmentId,
              input: {
                threadId,
                requestId,
                resendAfterSocketLoss: true,
                answers: { [current.question.id]: answer },
              },
            });
            if (result._tag === "Success") {
              appAtomRegistry.update(
                answeredRequestsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId))),
                (current) => new Set([...current, requestId]),
              );
            } else {
              notifyClosedAnswer(result);
              open();
            }
            return;
          }
          open();
        } catch {
          open();
        }
      };
      const show = async () => {
        let request: ReturnType<typeof notificationRequest> = null;
        if (requestId) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            request = await Promise.race([
              // A late snapshot can still withdraw the plain alert that won the race.
              fetchRequest().then((details) => {
                if (details !== "resolved") return details;
                close();
                return null;
              }),
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), REQUEST_DETAILS_WAIT_MS);
              }),
            ]);
          } catch {
            // A plain alert can still open the chat when its details cannot be loaded.
          } finally {
            clearTimeout(timer);
          }
        }
        if (closed) return;
        registration.show();
        playSound(() => !closed);
        unsubscribe = bridge.onNotificationResponse!((response) => {
          if (response.id !== id || closed) return;
          close();
          void respond(response, request);
        });
        let shown = false;
        try {
          shown = await bridge.showNotification!({
            id,
            // Electron checks this chat's own window before raising the main one.
            tag: targetTag,
            title,
            ...(request === null && !preview ? {} : { subtitle: body }),
            body: request?.body ?? (preview || body),
            actions: request?.actions.map((action) => action.label) ?? [],
            hasReply: request?.hasReply ?? false,
          });
        } catch {
          // Older or unsupported desktop builds keep the web notification path.
        }
        if (closed || shown) return;
        unsubscribe();
        unsubscribe = undefined;
        if (
          !hasDesktopNotifications(getClientSettings().notificationMode) ||
          appWindowHasFocus() ||
          typeof Notification === "undefined" ||
          Notification.permission !== "granted"
        ) {
          close();
          return;
        }
        try {
          fallback = new Notification(title, {
            body: preview ? `${body} · ${preview}` : body,
            tag,
            silent: true,
          });
          fallback.addEventListener("click", () => {
            close();
            openChat();
          });
        } catch {
          close();
        }
      };
      void show();
      return true;
    },
    [waitForConnection, loadProjection, respondToApproval, respondToUserInput],
  );
}
