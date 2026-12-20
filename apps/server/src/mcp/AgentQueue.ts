import {
  OrchestratorMcpFailure,
  type AgentQueueInput,
  type AgentQueueResult,
  type CommandId,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  AgentQueueOwner,
  ownsQueuedSend,
  type QueueSender,
} from "../orchestration-v2/AgentQueueOwner.ts";
import { CommandPolicyCapabilityUnsupportedError } from "../orchestration-v2/CommandPolicy.ts";
import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { dispatchFailure, unavailable } from "./threadAccess.ts";

const unsupported = Schema.is(CommandPolicyCapabilityUnsupportedError);
export function matchesQueueResult(request: AgentQueueInput, result: AgentQueueResult) {
  if (request.action === "list") return "items" in result;
  if (request.action === "read")
    return "queuedRunId" in result && result.queuedRunId === request.queuedRunId;
  return "sequence" in result;
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const missing = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "That message is not queued by this caller. List your queued messages again.",
  });

/** Read only the live runs and their queued prompts, even for a very long chat. */
const dispatchOwned = Effect.fn("mcp.dispatchOwnedQueue")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  sender: QueueSender,
  threadId: ThreadId,
  commandId: CommandId,
  input: AgentQueueInput,
): Effect.fn.Return<AgentQueueResult, OrchestratorMcpFailure> {
  const { runs, messages } = yield* threads
    .getThreadRecords(threadId, ["runs", "messages"], {
      queuedControls: true,
      messageRoles: ["user"],
    })
    .pipe(Effect.mapError(unavailable));
  const byId = new Map(messages.map((m) => [m.id, m]));
  const ordered = queuedRunsInDeliveryOrder({ runs, messages });
  const now = yield* Clock.currentTimeMillis;
  const mine = ordered.flatMap((run, i) => {
    const msg = byId.get(run.userMessageId);
    return msg !== undefined && ownsQueuedSend(sender, msg) ? [{ run, msg, position: i + 1 }] : [];
  });
  const entry = ({ run, msg, position }: (typeof mine)[number], limit: number) => {
    const text = Array.from(msg.text.slice(0, limit * 2))
      .slice(0, limit)
      .join("");
    return {
      queuedRunId: run.id,
      messageId: msg.id,
      position,
      queuedAt: DateTime.formatIso(run.requestedAt),
      ageSeconds: Math.max(0, Math.floor((now - DateTime.toEpochMillis(run.requestedAt)) / 1000)),
      text,
      truncated: text.length < msg.text.length,
    };
  };
  if (input.action === "list") {
    const cursor = input.cursor ?? 0,
      end = cursor + (input.limit ?? 20);
    return {
      items: mine.slice(cursor, end).map((v) => entry(v, 1000)),
      nextCursor: end < mine.length ? end : null,
    };
  }
  const runId = input.queuedRunId;
  if (!runId) return yield* invalid("Pass the queuedRunId from list.");
  const item = mine.find((q) => q.run.id === runId);
  if (!item) return yield* missing();
  if (input.action === "read") return entry(item, 16000);
  const common = { commandId, threadId };
  let command: OrchestrationV2Command;
  switch (input.action) {
    case "cancel":
      command = { ...common, type: "queued-run.cancel", runId };
      break;
    case "edit":
      if (input.text === undefined) return yield* invalid("Pass text for edit.");
      command = { ...common, type: "queued-run.edit", runId, text: input.text };
      break;
    case "reorder":
      if (input.beforeRunId === undefined)
        return yield* invalid("Pass beforeRunId or null for the end.");
      if (input.beforeRunId !== null && !mine.some((row) => row.run.id === input.beforeRunId))
        return yield* missing();
      command = { ...common, type: "queued-run.reorder", runId, beforeRunId: input.beforeRunId };
      break;
    case "promote_to_steer": {
      const live = yield* threads
        .getThreadRecords(threadId, ["runs"], { activeRunsOnly: true })
        .pipe(Effect.mapError(unavailable));
      const active = ThreadManagement.latestActiveRun(live);
      if (
        active === undefined ||
        (input.targetRunId !== undefined && active.id !== input.targetRunId)
      )
        return yield* invalid("No matching active turn. The message stays in the queue.");
      command = {
        ...common,
        type: "queued-message.promote-to-steer",
        queuedRunId: runId,
        targetRunId: active.id,
      };
      break;
    }
  }
  const result = yield* threads.dispatch(command).pipe(
    Effect.provideService(AgentQueueOwner, sender),
    Effect.mapError((error) => {
      if (
        error._tag === "OrchestratorDispatchError" &&
        unsupported(error.cause) &&
        error.cause.capability === "active_steering"
      )
        return new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message:
            "This provider cannot steer the running turn. The message is still queued. Leave it there or cancel it.",
        });
      return dispatchFailure(error);
    }),
  );
  return { sequence: result.sequence };
});

/** Look up the caller-scoped receipt before reading live queue state. A successful
 * cancellation or promotion removes the original item, even when the reply is lost. */
export const manageAgentQueue = Effect.fn("mcp.manageAgentQueue")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  sender: QueueSender,
  threadId: ThreadId,
  commandId: CommandId,
  input: AgentQueueInput,
): Effect.fn.Return<AgentQueueResult, OrchestratorMcpFailure> {
  const run = () => dispatchOwned(threads, sender, threadId, commandId, input);
  if (input.action === "read" || input.action === "list") return yield* run();
  const type = (
    {
      cancel: "queued-run.cancel",
      edit: "queued-run.edit",
      reorder: "queued-run.reorder",
      promote_to_steer: "queued-message.promote-to-steer",
    } as const
  )[input.action];
  return yield* threads
    .withIntakeReceipt({ commandId, threadId, type }, (_, __, sequence) =>
      sequence === undefined ? run() : Effect.succeed({ sequence }),
    )
    .pipe(
      Effect.catchTags({
        OrchestratorDispatchError: (error) => Effect.fail(dispatchFailure(error)),
      }),
    );
});
