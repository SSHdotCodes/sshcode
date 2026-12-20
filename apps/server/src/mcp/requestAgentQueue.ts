// @effect-diagnostics-next-line nodeBuiltinImport:off -- generate only when the client supplies no idempotency key.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  OrchestratorMcpFailure,
  type AgentQueueInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { encodeRequestPart } from "../orchestration-v2/taskReference.ts";
import { manageAgentQueue } from "./AgentQueue.ts";
import {
  readCaller,
  readThread,
  assertLiveCaller,
  assertTargetWithinLimits,
} from "./threadAccess.ts";

/** Both MCP entry points arrive here with the caller's authenticated scope. */
export const requestAgentQueueWithTarget = Effect.fn("mcp.requestAgentQueue")(function* (
  input: AgentQueueInput,
) {
  const source = yield* readCaller();
  const { caller, scope } = source;
  if (!caller || !scope.thread)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the sending chat can manage its queued messages.",
    });
  const ref = input.threadId ?? caller.id;
  const commandId = (target: ThreadId) =>
    input.clientRequestId === undefined
      ? CommandId.make(`mcp-queue:${NodeCrypto.randomUUID()}`)
      : CommandId.make(
          [
            "queue",
            scope.environmentId,
            scope.requestNamespace,
            caller.id,
            target,
            input.action,
            input.queuedRunId ?? "",
            input.clientRequestId,
          ]
            .map(encodeRequestPart)
            .join(":"),
        );
  const local = yield* Effect.result(readThread(ref));
  if (Result.isSuccess(local)) {
    const { threads, projection } = local.success;
    if (projection.thread.archivedAt !== null)
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The chat is archived.",
      });
    if (projection.thread.id !== caller.id) {
      yield* assertLiveCaller(source);
      yield* assertTargetWithinLimits(source.limits, projection.thread);
    }
    const result = yield* manageAgentQueue(
      threads,
      { threadId: caller.id },
      projection.thread.id,
      commandId(projection.thread.id),
      input,
    );
    return { threadId: projection.thread.id, result };
  }
  return yield* local.failure;
});
export const requestAgentQueue = (input: AgentQueueInput) =>
  requestAgentQueueWithTarget(input).pipe(Effect.map(({ result }) => result));
