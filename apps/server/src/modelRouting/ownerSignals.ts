/**
 * Passive model-routing signals, taken only from the owner's own clicks.
 *
 * Two things the owner does in their own desktop or phone session teach the routing
 * extension: a model change with the picker on their own root chat, and their Stop on
 * a subagent (the extension counts that only when the lead re-delegates on another
 * model soon after). A lead's task_cancel or set_model, account balancing,
 * schedules and subagents are server-side dispatches that never pass through here,
 * and a client command without the owner's session or the picker receipt is ignored.
 */
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
  RunId,
  ServerProvider,
  ThreadAutoModel,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { isOwnerSession } from "../auth/ownerAccess.ts";
import { selectedByOwner } from "../harnessDefaults/pickerChoice.ts";
import { accountUnavailable } from "../provider/accountAvailability.ts";
import type { ModelRoutingHookShape } from "./ModelRoutingHook.ts";

type Shell = OrchestrationV2ThreadShell;
type PickerCommand = Extract<
  OrchestrationV2Command,
  { type: "thread.model-selection.set" | "provider.switch" }
>;
type InterruptCommand = Extract<OrchestrationV2Command, { type: "run.interrupt" }>;

const isPickerCommand = (command: OrchestrationV2Command): command is PickerCommand =>
  (command.type === "thread.model-selection.set" || command.type === "provider.switch") &&
  command.modelPick?.modelPickedAt !== undefined;

/** Only the Stop button holds the queue; "send queued now" and reply-only interrupts do not. */
const isStopCommand = (command: OrchestrationV2Command): command is InterruptCommand =>
  command.type === "run.interrupt" &&
  command.holdQueue === true &&
  command.keepHelpers !== true &&
  command.sendQueuedRunId === undefined;

/** A picker tap that changed the model of the owner's own root chat. */
export function ownerPickerModelSwitch(
  command: OrchestrationV2Command,
  before: Shell | null,
  after: Shell | null,
) {
  if (!isPickerCommand(command) || before === null || before.id !== command.threadId) return;
  if (!selectedByOwner(command, after)) return;
  const previousModel = before.modelSelection.model;
  const nextModel = command.modelSelection.model;
  if (previousModel === nextModel) return;
  return { threadId: command.threadId, previousModel, nextModel };
}

/**
 * The owner had to leave the model: its last turn failed, or its account was out of usage or signed out.
 * That is no preference.
 */
const hadToSwitch = (before: Shell, providers: ReadonlyArray<ServerProvider>, now: number) => {
  if (before.status === "failed" || (before.lastErrorClass ?? null) !== null) return true;
  const { instanceId, model } = before.modelSelection;
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return (
    provider === undefined ||
    provider.auth.status === "unauthenticated" ||
    accountUnavailable(provider, now, model) !== undefined
  );
};

/** A Stop on a subagent's own chat whose lead lives on this server. */
export function ownerStoppedSubagent(command: OrchestrationV2Command, child: Shell | null) {
  if (!isStopCommand(command) || child === null || child.id !== command.threadId) return;
  const { parentThreadId, relationshipToParent, parentEnvironmentId } = child.lineage;
  if (relationshipToParent !== "subagent" || parentThreadId === null || parentEnvironmentId) return;
  return { parentThreadId, taskId: child.id, model: child.modelSelection.model };
}

/**
 * Runs a client's command and, when the owner's own session sent it, reports a picker
 * switch or a subagent Stop to the routing extension after the command commits.
 */
export const withOwnerRoutingSignals = <A, E, R, ShellError>(
  dispatch: Effect.Effect<A, E, R>,
  input: {
    readonly session: Parameters<typeof isOwnerSession>[0];
    readonly command: OrchestrationV2Command;
    readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<Shell | null, ShellError>;
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
    /** The messages that started a run, and how Auto started the chat. */
    readonly getRunStart: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<
      {
        readonly autoModel?: ThreadAutoModel | undefined;
        readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
      },
      ShellError
    >;
    readonly hook: ModelRoutingHookShape | undefined;
  },
): Effect.Effect<A, E, R> => {
  const { command, hook } = input;
  const observeSwitch = isPickerCommand(command) ? hook?.observeModelSwitch : undefined;
  const observeStop = isStopCommand(command) ? hook?.observeSubagentCancelled : undefined;
  const threadId =
    isPickerCommand(command) || isStopCommand(command) ? command.threadId : undefined;
  if (threadId === undefined || (!observeSwitch && !observeStop)) return dispatch;
  if (!isOwnerSession(input.session)) return dispatch;
  const shell = input.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  return Effect.gen(function* () {
    const before = yield* shell;
    const result = yield* dispatch;
    const switched = observeSwitch
      ? ownerPickerModelSwitch(command, before, yield* shell)
      : undefined;
    // Beside the switch, not before its answer: reading the kind of job may load the router.
    if (observeSwitch && switched && before)
      yield* Effect.gen(function* () {
        const { latestRunId } = before;
        // Nothing was sent yet, so there was no answer to be unhappy with.
        if (latestRunId === null) return;
        if (hadToSwitch(before, yield* input.getProviders, yield* Clock.currentTimeMillis)) return;
        const { autoModel, messages } = yield* input.getRunStart(before.id, latestRunId);
        const message = messages.findLast(
          (entry) => entry.role === "user" && entry.createdBy === "user",
        )?.text;
        // Without the owner's own words the kind of job is unknown, and it would count for every kind.
        if (!message?.trim()) return;
        yield* observeSwitch({
          ...switched,
          message,
          fromAuto:
            autoModel?.picked === true && autoModel.modelSelection.model === switched.previousModel,
        });
      }).pipe(Effect.ignoreCause, Effect.forkDetach({ startImmediately: true }));
    const stopped = observeStop ? ownerStoppedSubagent(command, before) : undefined;
    if (observeStop && stopped) yield* observeStop(stopped).pipe(Effect.ignoreCause);
    return result;
  });
};
