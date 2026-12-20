import {
  EFFORT_MODEL_ID,
  EFFORT_LEVEL,
  type HarnessDefaultsState,
  type ProviderInstanceId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2Command,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  isPersonalPickerThread,
  configuredModelEffort,
  effortModelKey,
  supportsDefaultChoice,
} from "@t3tools/shared/harnessDefaults";
import { isReasoningSelectDescriptor } from "@t3tools/shared/model";
import { isOwnerSession } from "../auth/ownerAccess.ts";

type PickCommand =
  | Extract<
      OrchestrationV2Command,
      { type: "thread.create" | "thread.model-selection.set" | "provider.switch" }
    >
  | OrchestrationV2ThreadLaunchInput;
type Root = Pick<
  OrchestrationV2ThreadShell,
  | "createdBy"
  | "creationSource"
  | "lineage"
  | "historyOrigin"
  | "modelSelection"
  | "id"
  | "createdChatPreview"
>;

/** Provenance belongs to the committed thread, not the caller. Independent chats
 * created by agents can also have no parent. Never infer a click from a launch. */
export function selectedByOwner(input: PickCommand, thread: Root | null | undefined) {
  const pick = input.modelPick;
  if (
    !pick ||
    (!pick.effort && !pick.modelPickedAt) ||
    !thread ||
    !isPersonalPickerThread(thread) ||
    ("reuseExistingThread" in input && input.reuseExistingThread) ||
    ("createdBy" in input && input.createdBy !== "user") ||
    ("creationSource" in input &&
      input.creationSource !== undefined &&
      input.creationSource !== "mobile" &&
      input.creationSource !== "web") ||
    ("remoteParent" in input && input.remoteParent) ||
    ("importedNativeThread" in input && input.importedNativeThread) ||
    ("parentThreadId" in input && input.parentThreadId)
  )
    return;
  const selection = input.modelSelection;
  if (
    pick.model !== selection.model ||
    thread.modelSelection.instanceId !== selection.instanceId ||
    thread.modelSelection.model !== selection.model
  )
    return;
  return { pick, selection };
}

/** Accept exactly the catalog's advertised effort, never a live ACP update,
 * prompt modifier, unrelated option or inherited default. */
export function personalEffort(
  selected: NonNullable<ReturnType<typeof selectedByOwner>>,
  model: ServerProviderModel,
) {
  const effort = selected.pick.effort;
  const key = effortModelKey(model);
  if (!effort || model.slug !== selected.selection.model || !EFFORT_MODEL_ID.test(key)) return;
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  if (!descriptor || descriptor.id !== effort.id) return;
  const matches = selected.selection.options?.filter((option) => option.id === effort.id) ?? [];
  if (
    effort.value === null
      ? matches.length > 0
      : matches.length !== 1 ||
        matches[0]?.value !== effort.value ||
        !EFFORT_LEVEL.test(effort.value) ||
        descriptor.promptInjectedValues?.includes(effort.value) ||
        !supportsDefaultChoice(descriptor, effort.value)
  )
    return;
  return { [key]: { value: effort.value, pickedAt: effort.pickedAt } };
}

type SendCommand =
  | Extract<OrchestrationV2Command, { type: "message.dispatch" }>
  | OrchestrationV2ThreadLaunchInput;

/** A message the owner typed, not a schedule, wake, card answer, continuation or recovery. */
function isHumanMessage(send: SendCommand) {
  if (!("type" in send))
    return (
      send.initialMessage !== undefined &&
      (send.creationSource === undefined ||
        send.creationSource === "web" ||
        send.creationSource === "mobile") &&
      // The tap receipt on this launch already records its own pick time.
      !send.modelPick?.effort
    );
  return (
    send.createdBy === "user" &&
    (send.creationSource === "web" || send.creationSource === "mobile") &&
    send.scheduledTaskId === undefined &&
    send.senderThreadId === undefined &&
    send.notification === undefined &&
    send.delegatedCompletion === undefined &&
    !send.steerExistingOnly &&
    send.restartContinuationOfRunId === undefined &&
    send.usageLimitContinuationOfRunId === undefined &&
    send.providerRetryContinuationOfRunId === undefined &&
    send.manualContinuationOfRunId === undefined &&
    send.continueWorkOfRunId === undefined &&
    send.usageLimitRecoveryRequestId === undefined
  );
}

/** The level a send without an explicit effort would run at on this model now. */
export function omittedEffort(
  model: ServerProviderModel,
  instanceId: ProviderInstanceId,
  state: HarnessDefaultsState,
) {
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  if (!descriptor) return;
  return (
    configuredModelEffort(model, instanceId, state)?.value ??
    descriptor.nativeValue ??
    descriptor.currentValue ??
    descriptor.options.find((choice) => choice.isDefault)?.id
  );
}

/**
 * The level in effect when the owner sent a message from their own client: the
 * explicit level on the run this send created, never the chat's later selection.
 * Guests, MCP clients, controllers and startup-link or dev-token tabs are not the
 * owner. `current` is what an omitted level resolves to now; a send at that level
 * teaches nothing, so ordinary sends do not rewrite or resync the defaults.
 */
export function sentEffort(
  session: Parameters<typeof isOwnerSession>[0],
  send: SendCommand,
  run:
    | Pick<OrchestrationV2Run, "threadId" | "userMessageId" | "modelSelection" | "requestedAt">
    | undefined,
  model: ServerProviderModel,
  current: string | undefined,
) {
  const messageId = "type" in send ? send.messageId : send.initialMessage?.messageId;
  if (
    !run ||
    !isOwnerSession(session) ||
    messageId === undefined ||
    run.userMessageId !== messageId ||
    ("type" in send && run.threadId !== send.threadId) ||
    !isHumanMessage(send)
  )
    return;
  const key = effortModelKey(model);
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  if (!descriptor || run.modelSelection.model !== model.slug || !EFFORT_MODEL_ID.test(key)) return;
  const matches = run.modelSelection.options?.filter((option) => option.id === descriptor.id) ?? [];
  const value = matches[0]?.value;
  if (
    matches.length !== 1 ||
    typeof value !== "string" ||
    value === current ||
    !EFFORT_LEVEL.test(value) ||
    descriptor.promptInjectedValues?.includes(value) ||
    !supportsDefaultChoice(descriptor, value)
  )
    return;
  return { [key]: { value, pickedAt: DateTime.toEpochMillis(run.requestedAt) } };
}

/** The owner's own chat, and no agent edit is still holding its selection. */
export function sentInOwnChat(
  thread:
    | Pick<
        OrchestrationV2AppThread,
        "id" | "createdBy" | "creationSource" | "lineage" | "historyOrigin" | "agentSelectionAt"
      >
    | null
    | undefined,
  threadId: ThreadId,
) {
  return (
    thread?.id === threadId &&
    isPersonalPickerThread(thread) &&
    thread.agentSelectionAt === undefined
  );
}
