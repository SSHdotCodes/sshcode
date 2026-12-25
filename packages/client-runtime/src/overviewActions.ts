import {
  CommandId,
  isHelperThreadId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type OverviewActionOffer,
  type TurnItemId,
} from "@t3tools/contracts";
import { stoppableRunId } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Schema from "effect/Schema";

import { failedRunContinuation, NEEDS_YOU_CONTINUE_TEXT } from "./needsYou.ts";
import type { InterruptThreadTurnInput, StartThreadTurnInput } from "./operations/commands.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";
import { threadLinksOf } from "./threadLinks.ts";

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

export interface OverviewOfferedAction extends OverviewActionOffer {
  readonly id: TurnItemId;
}

export const OVERVIEW_DONE_ACTIONS_STORAGE_KEY = "t3code:overview-done-actions";

const BUTTON_LABELS = { send: "Send", stop: "Stop", retry: "Try again", open: "Open" } as const;
const RESULT_LABELS = {
  send: "Sent",
  stop: "Stopped",
  retry: "Tried again",
  open: "Opened",
} as const;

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

/**
 * Resolve the same operation the normal chat controls use, against the latest local shell.
 * `attempt` comes from an earlier press that did not go through.
 */
export function overviewActionCommand(
  offer: OverviewOfferedAction,
  shell: OrchestrationV2ThreadShell | undefined,
  local: boolean,
  attempt?: string,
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
  const commandId = CommandId.make(
    `overview-action:${offer.id}${attempt === undefined ? "" : `:${attempt}`}`,
  );
  if (offer.action === "stop") {
    return offer.runId !== undefined && stoppableRunId(shell) === offer.runId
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
      ...(retry ? failedRunContinuation(shell) : {}),
      message: { messageId: MessageId.make(commandId), role: "user", text, attachments: [] },
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      dispatchMode: retry ? "start" : "auto",
    },
  };
}

export interface OverviewActionFailure {
  /** Why it was refused, in the server's words. Null when there is nothing to say. */
  readonly reason: string | null;
  /** Hand this to the next press. */
  readonly attempt: string | undefined;
}

/**
 * Call from a confirm button. Loading a conversation only builds offers. Null means it went
 * through. The offer's own command id keeps two presses on two computers from sending twice, but
 * the server answers an id it refused with that same refusal forever, so a refused offer goes out
 * again under a new one. When a send may have arrived, the next press keeps its id.
 */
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
    }) => Promise<AtomCommandResult<unknown, unknown>>;
    readonly start: (command: {
      environmentId: EnvironmentId;
      input: StartThreadTurnInput;
    }) => Promise<AtomCommandResult<unknown, unknown>>;
    readonly newId: () => string;
  },
  attempt?: string,
): Promise<OverviewActionFailure | null> {
  const command =
    target &&
    overviewActionCommand(
      offer,
      target.shell,
      target.environmentId === overviewEnvironmentId,
      attempt,
    );
  if (!command) return { reason: null, attempt };
  const { environmentId, shell } = target;
  if (command.type === "open") {
    operations.open(environmentId, shell.id);
    return null;
  }
  const result =
    command.type === "stop"
      ? await operations.stop({ environmentId, input: command.input })
      : await operations.start({ environmentId, input: command.input });
  if (result._tag === "Success") return null;
  if (isAtomCommandInterrupted(result)) return { reason: null, attempt };
  const error = squashAtomCommandFailure(result);
  // Stopping the same run again changes nothing, so only a send needs the server's word.
  if (isDispatchError(error) && (command.type === "stop" || error.notAccepted === true)) {
    // This may be the refusal of an earlier press, whose reason can be long gone.
    if (attempt === undefined)
      return confirmOverviewAction(
        offer,
        target,
        overviewEnvironmentId,
        operations,
        operations.newId(),
      );
    attempt = operations.newId();
  }
  return {
    reason: error instanceof Error && error.message.trim() ? error.message : null,
    attempt,
  };
}
