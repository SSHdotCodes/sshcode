import { isOverviewThreadId, type RunId, type ThreadId } from "@t3tools/contracts";
import { overviewConversation } from "@t3tools/client-runtime/overview";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { overviewSummaryDigest } from "./OverviewSummary.ts";
import * as NeedsYou from "./NeedsYou.ts";

export { OVERVIEW_STATUS_CONTEXT_KEY } from "./statusText.ts";

/**
 * The live status an Overview turn starts with. Other threads get none; so
 * does every thread when this is not provided, as in most tests.
 */
export class OverviewStatus extends Context.Reference<{
  readonly forThread: (threadId: ThreadId, runId: RunId) => Effect.Effect<string | null>;
}>("t3/overview/OverviewStatus", {
  defaultValue: () => ({ forThread: () => Effect.succeed(null) }),
}) {}

export const layer = Layer.effect(
  OverviewStatus,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const needsYou = yield* NeedsYou.make;
    return {
      forThread: (threadId, runId) =>
        isOverviewThreadId(threadId)
          ? Effect.gen(function* () {
              const { threads } = yield* projections.getShellSnapshot({ location: "active" });
              const now = DateTime.toEpochMillis(yield* DateTime.now);
              const { items } = yield* needsYou.list({
                planThreadIds: threads
                  .filter((shell) => shell.hasActionableProposedPlan)
                  .slice(0, 100)
                  .map((shell) => shell.id),
              });
              const digest = overviewSummaryDigest(threads, items, now).text;
              const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
              const recent = runs
                .filter((run) => run.status === "completed" && run.id !== runId)
                .slice(-5);
              const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
                messageRunIds: recent.map((run) => run.id),
              });
              const { entries } = overviewConversation({ messages });
              const last = entries.findLastIndex((entry) => entry.role === "user");
              const previous = entries[last];
              if (!previous) return digest;
              const answer = entries[last + 1];
              return [
                digest,
                "",
                `Previous question: ${previous.text.slice(0, 600)}`,
                ...(answer === undefined
                  ? []
                  : [`Previous answer: ${answer.text.slice(0, 1_200)}`]),
              ].join("\n");
            }).pipe(
              // Without the status Overview still answers, from its tools.
              Effect.catch((cause) =>
                Effect.logWarning("Failed to build the Overview status.", { cause }).pipe(
                  Effect.as(null),
                ),
              ),
            )
          : Effect.succeed(null),
    };
  }),
);
