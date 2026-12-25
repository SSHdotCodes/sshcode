import {
  isHelperThreadId,
  isOverviewThreadId,
  type OrchestrationV2ThreadShell,
  type OverviewActionOffer,
  type OverviewOfferActionInput,
  type ThreadId,
} from "@t3tools/contracts";
import { stoppableRunId } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { callerThreadAccess } from "../mcp/threadAccess.ts";
import { linksOf } from "../orchestration-v2/ThreadLinks.ts";

export class OverviewActionError extends Data.TaggedError("OverviewActionError")<{
  readonly code: "capability_denied" | "thread_not_found" | "invalid_request";
  readonly message: string;
}> {}

function validateOverviewAction(
  input: OverviewOfferActionInput,
  thread: OrchestrationV2ThreadShell | null,
  linked: boolean,
): OverviewActionOffer | OverviewActionError {
  if (
    !thread ||
    thread.id !== input.threadId ||
    thread.deletedAt !== null ||
    isHelperThreadId(thread.id)
  ) {
    return new OverviewActionError({
      code: "thread_not_found",
      message: "That chat is unavailable.",
    });
  }
  if (
    input.action !== "open" &&
    (linked ||
      linksOf(thread).length > 0 ||
      thread.lineage.parentEnvironmentId !== undefined ||
      thread.movedTo !== undefined ||
      thread.archivedAt !== null)
  ) {
    return new OverviewActionError({
      code: "capability_denied",
      message: "Offer Open for this chat.",
    });
  }
  const text = input.text?.trim();
  if (input.action === "send" && (!text || text.length > 2_000)) {
    return new OverviewActionError({
      code: "invalid_request",
      message: "Send needs a message of 1 to 2,000 characters.",
    });
  }
  const runId =
    input.action === "stop"
      ? stoppableRunId(thread)
      : input.action === "retry"
        ? thread.latestRunId
        : null;
  if (
    (input.action === "stop" && runId === null) ||
    (input.action === "retry" &&
      (thread.status !== "failed" || runId === null || thread.activeRunId !== null))
  ) {
    return new OverviewActionError({
      code: "invalid_request",
      message:
        input.action === "stop"
          ? "That chat is no longer running."
          : "That chat's latest run did not fail.",
    });
  }
  return {
    threadId: thread.id,
    title: thread.title,
    action: input.action,
    label: input.label,
    ...(input.action === "send" && text ? { text } : {}),
    ...(runId === null ? {} : { runId }),
  };
}

/** Return a validated offer without handing the MCP caller any mutation. */
export const offerOverviewAction = Effect.fn("Overview.offerAction")(function* (
  caller: ThreadId | undefined,
  input: OverviewOfferActionInput,
) {
  if (caller === undefined || !isOverviewThreadId(caller)) {
    return yield* new OverviewActionError({
      code: "capability_denied",
      message: "Only Overview can offer a chat action.",
    });
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  const thread = yield* threads.getThreadShell(input.threadId).pipe(
    Effect.mapError(
      () =>
        new OverviewActionError({
          code: "thread_not_found",
          message: "That chat is unavailable.",
        }),
    ),
  );
  const linked =
    thread !== null && input.action !== "open"
      ? (yield* callerThreadAccess(threads, thread)).restricted
      : false;
  const result = validateOverviewAction(input, thread, linked);
  if (result instanceof OverviewActionError) return yield* result;
  return result;
});
