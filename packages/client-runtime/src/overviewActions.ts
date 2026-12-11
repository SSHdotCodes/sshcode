import {
  CommandId,
  isHelperThreadId,
  MessageId,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type OverviewActionOffer,
  type TurnItemId,
} from "@t3tools/contracts";

import { NEEDS_YOU_CONTINUE_TEXT } from "./needsYou.ts";
import type { InterruptThreadTurnInput, StartThreadTurnInput } from "./operations/commands.ts";
import { threadLinksOf } from "./threadLinks.ts";

export interface OverviewOfferedAction extends OverviewActionOffer {
  readonly id: TurnItemId;
}

export const OVERVIEW_DONE_ACTIONS_STORAGE_KEY = "t3code:overview-done-actions";

const BUTTON_LABELS = { send: "Send", stop: "Stop", retry: "Retry", open: "Open" } as const;
const RESULT_LABELS = { send: "Sent", stop: "Stopped", retry: "Retried", open: "Opened" } as const;

export function overviewActionCopy(offer: OverviewOfferedAction, done: boolean) {
  switch (offer.action) {
    case "open":
      return { detail: null, label: done ? RESULT_LABELS.open : `Open ${offer.title}` };
    case "send":
      return {
        detail: `Tell ${offer.title}: "${offer.text ?? ""}"`,
        label: done ? RESULT_LABELS.send : BUTTON_LABELS.send,
      };
    default:
      return {
        detail: `${BUTTON_LABELS[offer.action]} ${offer.title}`,
        label: done ? RESULT_LABELS[offer.action] : BUTTON_LABELS[offer.action],
      };
  }
}

export type OverviewActionCommand =
  | { readonly type: "open" }
  | { readonly type: "stop"; readonly input: InterruptThreadTurnInput }
  | { readonly type: "start"; readonly input: StartThreadTurnInput };

/** Resolve the same operation the normal chat controls use, against the latest local shell. */
export function overviewActionCommand(
  offer: OverviewOfferedAction,
  shell: OrchestrationV2ThreadShell | undefined,
  local: boolean,
): OverviewActionCommand | null {
  if (
    !shell ||
    shell.id !== offer.threadId ||
    shell.deletedAt !== null ||
    isHelperThreadId(shell.id)
  ) {
    return null;
  }
  if (offer.action === "open") return { type: "open" };
  if (
    !local ||
    shell.archivedAt !== null ||
    shell.movedTo !== undefined ||
    shell.lineage.parentEnvironmentId !== undefined ||
    threadLinksOf(shell).length > 0
  ) {
    return null;
  }
  const commandId = CommandId.make(`overview-action:${offer.id}`);
  if (offer.action === "stop") {
    return offer.runId !== undefined && shell.activeRunId === offer.runId
      ? { type: "stop", input: { commandId, threadId: shell.id, runId: offer.runId } }
      : null;
  }
  const retry = offer.action === "retry";
  if (
    retry &&
    (offer.runId === undefined ||
      shell.status !== "failed" ||
      shell.activeRunId !== null ||
      shell.latestRunId !== offer.runId)
  )
    return null;
  const text = retry ? NEEDS_YOU_CONTINUE_TEXT : offer.text?.trim();
  if (!text || text.length > 2_000) return null;
  return {
    type: "start",
    input: {
      commandId,
      threadId: shell.id,
      ...(retry && offer.runId !== undefined && shell.lastErrorClass === "usage_limit"
        ? { manualContinuationOfRunId: offer.runId }
        : {}),
      message: { messageId: MessageId.make(commandId), role: "user", text, attachments: [] },
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      dispatchMode: retry ? "start" : "auto",
    },
  };
}

/** Call from a confirm button. Loading a conversation only builds offers. */
export async function confirmOverviewAction(
  offer: OverviewOfferedAction,
  target:
    | { readonly environmentId: EnvironmentId; readonly shell: OrchestrationV2ThreadShell }
    | undefined,
  overviewEnvironmentId: EnvironmentId,
  operations: {
    readonly open: (
      environmentId: EnvironmentId,
      threadId: OverviewActionOffer["threadId"],
    ) => void;
    readonly stop: (command: {
      environmentId: EnvironmentId;
      input: InterruptThreadTurnInput;
    }) => Promise<{ readonly _tag: "Success" | "Failure" }>;
    readonly start: (command: {
      environmentId: EnvironmentId;
      input: StartThreadTurnInput;
    }) => Promise<{ readonly _tag: "Success" | "Failure" }>;
  },
): Promise<boolean> {
  if (target === undefined) return false;
  const { environmentId, shell } = target;
  const command = overviewActionCommand(offer, shell, environmentId === overviewEnvironmentId);
  if (command === null) return false;
  if (command.type === "open") {
    operations.open(environmentId, shell.id);
    return true;
  }
  const result =
    command.type === "stop"
      ? await operations.stop({ environmentId, input: command.input })
      : await operations.start({ environmentId, input: command.input });
  return result._tag === "Success";
}
