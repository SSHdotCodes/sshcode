import {
  CommandId,
  isProviderNativeSubagentThread,
  OrchestratorMcpFailure,
  ThreadId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
  type ThreadModelTarget,
  type ThreadModelUpdateResult,
} from "@t3tools/contracts";
import { linkPeerTitle } from "@t3tools/provider-core/server/linkedPeerText";
import { isReasoningOptionId, isReasoningSelectDescriptor } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { encodeRequestPart } from "../orchestration-v2/taskReference.ts";
import {
  latestActiveRun,
  ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  callerThreadAccess,
  dispatchFailure,
  parseThreadReference,
  readCaller,
  refuseLinkedPeerTask,
  refuseOutsideLinkedTree,
  refuseRestrictedCaller,
  resolveTaskThreadReference,
  unavailable,
  type CallerLimits,
} from "./threadAccess.ts";

interface Edit {
  readonly threadId?: string | undefined;
  readonly target: ThreadModelTarget;
  readonly requestKey: string;
}

interface ApplyEdit extends CallerLimits {
  readonly callerEnvironmentId: EnvironmentId;
  readonly callerName: string;
  readonly ownedChild: boolean;
  readonly target: ThreadModelTarget;
  readonly requestKey: string;
}

type Shell = OrchestrationV2ThreadShell;

const livePrivateLead = (scope: McpInvocationScope) =>
  Effect.gen(function* () {
    if (scope.thread === undefined) return undefined;
    const parentId: ThreadId = scope.thread.threadId;
    const threads = yield* ThreadManagementService;
    const parent = yield* threads.getThreadShell(parentId).pipe(Effect.mapError(unavailable));
    if (
      parent === null ||
      parent.deletedAt !== null ||
      parent.archivedAt !== null ||
      (parent.activeRunProviderInstanceId ?? parent.providerInstanceId) !==
        scope.thread.providerInstanceId ||
      (yield* callerThreadAccess(threads, parent)).restricted
    )
      return undefined;
    const { runs } = yield* threads
      .getThreadRecords(parentId, ["runs"], { activeRunsOnly: true })
      .pipe(Effect.mapError(unavailable));
    const active = latestActiveRun({ runs });
    if (active === undefined || active.providerInstanceId !== scope.thread.providerInstanceId)
      return undefined;
    const { messages } = yield* threads
      .getThreadRecords(parentId, ["messages"], {
        messageIds: [active.userMessageId],
      })
      .pipe(Effect.mapError(unavailable));
    const trigger = messages.find((message) => message.id === active.userMessageId);
    if (
      trigger === undefined ||
      trigger.scheduledTaskId !== undefined ||
      trigger.linkedPeer !== undefined ||
      trigger.id.startsWith("guest-message-")
    )
      return undefined;
    return parent;
  });

const missing = () =>
  new OrchestratorMcpFailure({ code: "thread_not_found", message: "This chat is unavailable." });
const denied = (message = "This caller cannot change the model in that chat.") =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message,
  });
const requestRequired = () =>
  denied(
    "Only edit your own direct subagent unless the user explicitly requested this change now (target.userNamedModel: true).",
  );
const privateTurnRequired = () =>
  denied(
    "Only a private chat, in a turn its owner started, can change a model. Shared or linked chats and turns a guest, link or schedule started cannot.",
  );
const restrictedTarget = "Only the owner can change a linked chat's model, in the app.";

/** Only values and labels from the selected provider's catalog reach the timeline. */
export function modelEditDescription(
  before: ModelSelection,
  after: ModelSelection,
  model: ServerProviderModel,
  providerName: string,
) {
  const providerChanged = before.instanceId !== after.instanceId;
  const modelChanged = providerChanged || before.model !== after.model;
  const changes: string[] = [];
  if (modelChanged) {
    const route = providerChanged ? " on " + linkPeerTitle(providerName) : "";
    changes.push("Model changed to " + linkPeerTitle(model.name || model.slug) + route);
  }
  for (const option of after.options ?? []) {
    // A choice the chat already had, kept across a model change, is not a change.
    if (before.options?.some((old) => old.id === option.id && old.value === option.value)) continue;
    const descriptor = model.capabilities?.optionDescriptors?.find(
      (entry) => entry.id === option.id,
    );
    if (!descriptor) continue;
    const name = isReasoningSelectDescriptor(descriptor)
      ? "Level"
      : linkPeerTitle(descriptor.label);
    const value =
      descriptor.type === "boolean"
        ? option.value
          ? "On"
          : "Off"
        : linkPeerTitle(descriptor.options.find((choice) => choice.id === option.value)!.label);
    changes.push(name + " changed to " + value);
  }
  return changes.join(" · ");
}

/** Edits commit through the destination's normal command lock and receipts. */
export function makeThreadModelUpdates(input: {
  readonly threads: ThreadManagementService["Service"];
  readonly validate: (
    thread: Shell,
    target: ThreadModelTarget,
  ) => Effect.Effect<
    { modelSelection: ModelSelection; description: string },
    OrchestratorMcpFailure
  >;
}) {
  const { threads, validate } = input;
  const readShell = (id: Shell["id"]) =>
    threads.getThreadShell(id).pipe(Effect.mapError(unavailable));

  const apply = Effect.fn("mcp.setThreadModel.apply")(function* (
    thread: Shell,
    edit: ApplyEdit,
    sender: string,
  ): Effect.fn.Return<ThreadModelUpdateResult, OrchestratorMcpFailure> {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      isProviderNativeSubagentThread(thread)
    )
      return yield* missing();
    const lead =
      edit.ownedChild &&
      thread.lineage.relationshipToParent === "subagent" &&
      thread.lineage.parentThreadId === sender &&
      thread.lineage.parentEnvironmentId === undefined;
    if (edit.ownedChild && !lead) return yield* missing();
    if (!lead && edit.target.userNamedModel !== true) return yield* requestRequired();
    yield* assertTargetWithinLimits(edit, thread);
    const commandId = CommandId.make(
      ["mcp-set-model", edit.callerEnvironmentId, sender, thread.id, edit.requestKey]
        .map(encodeRequestPart)
        .join(":"),
    );
    const command = { type: "thread.model-selection.set", commandId, threadId: thread.id } as const;
    const result = { action: "set_model", threadId: thread.id, applies: "next_turn" } as const;
    return yield* threads
      .withIntakeReceipt(command, (accepted, _, sequence) =>
        Effect.gen(function* () {
          // A stale retry must neither reapply the old choice nor report it as still current.
          if (accepted && sequence !== undefined) {
            const current = yield* readShell(thread.id);
            if (!current || current.deletedAt !== null) return yield* missing();
            return { ...result, changed: false, sequence, modelSelection: current.modelSelection };
          }
          const { modelSelection, description } = yield* validate(thread, edit.target);
          // A chat changing its own model needs no name: the notice sits in that chat.
          const notice =
            description +
            (edit.target.userNamedModel !== true
              ? " by its lead"
              : sender === thread.id
                ? " at your request"
                : " by “" + linkPeerTitle(edit.callerName) + "” at your request");
          const dispatched = yield* threads
            .dispatch({
              ...command,
              creationSource: "mcp",
              expectedSelection: thread.modelSelection,
              modelSelection,
              notice,
            })
            .pipe(Effect.mapError(dispatchFailure));
          const changed = dispatched.storedEvents.length > 0;
          return {
            ...result,
            sequence: dispatched.sequence,
            changed,
            modelSelection,
            ...(changed ? { notice } : {}),
          };
        }),
      )
      .pipe(
        Effect.catchTags({
          OrchestratorDispatchError: (error) => Effect.fail(dispatchFailure(error)),
        }),
      );
  });

  const update = Effect.fn("mcp.setThreadModel")(function* (
    scope: McpInvocationScope,
    edit: Edit,
  ): Effect.fn.Return<ThreadModelUpdateResult, OrchestratorMcpFailure> {
    if (scope.client?.access === "read-only" || (!scope.client && !scope.thread))
      return yield* denied();
    const source = yield* readCaller().pipe(
      Effect.provideService(McpInvocationContext, scope),
      Effect.provideService(ThreadManagementService, threads),
    );
    yield* assertLiveCaller(source);
    const { caller } = source;
    const reference = edit.threadId ?? caller?.id;
    if (!reference) return yield* missing();
    const parsed = parseThreadReference(reference);
    // An environment-qualified URL identifies a chat, never a local task alias.
    const resolved = parsed.environmentId
      ? ThreadId.make(parsed.threadId)
      : yield* resolveTaskThreadReference(threads, caller?.id, reference);
    const local =
      !parsed.environmentId || parsed.environmentId === scope.environmentId
        ? yield* readShell(resolved)
        : null;
    if (!local) return yield* missing();
    const threadId = resolved;
    const tasks =
      caller && caller.id !== threadId && local.lineage.parentThreadId === caller.id
        ? (yield* threads
            .getThreadRecords(caller.id, ["subagents"], { subagentChildThreadId: threadId })
            .pipe(Effect.mapError(unavailable))).subagents
        : [];
    const owned = tasks.find(
      (task) =>
        task.origin === "app_owned" &&
        task.createdBy === "agent" &&
        task.threadId === caller?.id &&
        task.childThreadId === threadId,
    );
    const common = {
      ...source.limits,
      callerEnvironmentId: scope.environmentId,
      callerName: linkPeerTitle(caller?.title ?? scope.client?.label ?? "Agent"),
      target: edit.target,
      requestKey: edit.requestKey,
    };
    yield* refuseLinkedPeerTask(threads, caller, threadId);
    yield* refuseOutsideLinkedTree(threads, caller, threadId, local);
    // userNamedModel is only the agent's word, so it never lets a guest, link or
    // schedule pick models, even for the caller itself or its subagents.
    if (
      scope.thread &&
      (scope.arrivedThroughProxy ||
        !(yield* livePrivateLead(scope).pipe(
          Effect.provideService(ThreadManagementService, threads),
        )))
    )
      return yield* privateTurnRequired();
    yield* refuseRestrictedCaller(threads, local, restrictedTarget);
    const limit = (yield* DispatchModeLimit) ?? {
      ...source.limits,
      ...(caller ? { callerThreadId: caller.id } : {}),
    };
    return yield* apply(
      local,
      { ...common, ownedChild: owned !== undefined && !owned.remote },
      caller?.id ?? scope.requestNamespace,
    ).pipe(Effect.provideService(DispatchModeLimit, limit));
  });

  return { update };
}

/**
 * A new model keeps the chat's other choices, such as context size and speed, where it
 * offers the same choice. Its level is left out: the owner's own level for the new model
 * applies unless the agent names one.
 */
export function carriedModelOptions(
  before: ReadonlyArray<ProviderOptionSelection>,
  changes: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> {
  return before.filter((option) => {
    if (isReasoningOptionId(option.id) || changes.some((change) => change.id === option.id))
      return false;
    const descriptor = descriptors.find((candidate) => candidate.id === option.id);
    if (!descriptor) return false;
    if (descriptor.type === "boolean") return typeof option.value === "boolean";
    return (
      descriptor.role !== "reasoning" &&
      descriptor.options.some((choice) => choice.id === option.value)
    );
  });
}
