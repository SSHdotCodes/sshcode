import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type LeadTrace, reportTrace, runLeadTrace } from "./testkit/LeadTrace.testkit.ts";

/**
 * Measures what SSHCode puts in a lead chat's context over a long orchestration: every message,
 * its size, and every model turn it costs. It runs on a sped-up clock, so it measures by hand
 * request only: `LEAD_TRACE_OUT=/some/folder vp test run <this file>` writes one JSON per trace.
 * `WakeJoinsTurn.integration.test.ts` pins the rules themselves.
 */
const measuring = process.env.LEAD_TRACE_OUT !== undefined;

/** Turns the server caused, beyond the user's own messages. */
const serverTurns = (trace: LeadTrace, said: ReadonlyArray<string>) =>
  trace.received.filter(({ kind, text }) => kind === "turn" && !said.includes(text)).length;

const timesReceived = (trace: LeadTrace, text: string) =>
  trace.received.filter((entry) => entry.text.includes(text)).length;

describe.skipIf(!measuring)("what a lead chat receives", { concurrent: true }, () => {
  it.live("ten subagents, two questions, a failure, a compaction and a restart", () =>
    runLeadTrace(
      "lead-trace-subagents",
      { workers: 10, asking: ["worker-4", "worker-5"], failing: ["worker-6"] },
      (trace) =>
        Effect.gen(function* () {
          yield* trace.life(
            Effect.gen(function* () {
              yield* trace.say("DELEGATE to ten subagents.");
              yield* Effect.sleep("45 seconds");
              for (const name of ["worker-1", "worker-2", "worker-3"]) {
                yield* trace.release(name);
                yield* Effect.sleep("2 seconds");
              }
              yield* Effect.sleep("30 seconds");
              yield* trace.release("worker-6");
              yield* Effect.sleep("4 seconds");
              yield* trace.release("worker-7");
              yield* Effect.sleep("30 seconds");
              yield* trace.say("/compact");
              yield* Effect.sleep("1 second");
              yield* trace.release("worker-8");
              yield* trace.monitorEnds("build");
              yield* Effect.sleep("40 seconds");
            }),
          );
          yield* trace.life(
            Effect.gen(function* () {
              yield* Effect.sleep("20 seconds");
              for (const name of ["worker-4", "worker-5", "worker-9", "worker-10"]) {
                yield* trace.release(name);
                yield* Effect.sleep("1 second");
              }
              yield* Effect.sleep("30 seconds");
            }),
          );
          reportTrace("subagents", trace);
          for (const index of [1, 2, 3, 4, 5, 7, 8, 9, 10])
            assert.equal(timesReceived(trace, `Verdict: worker-${index} is done`), 1);
          // Five, or six when the lead goes idle before the first question. It was seven or more.
          assert.isAtMost(serverTurns(trace, ["DELEGATE to ten subagents.", "/compact"]), 6);
        }),
    ),
  );

  it.live("other chats and monitors that finish close together", () =>
    runLeadTrace("lead-trace-peers", { peers: ["alpha", "beta", "gamma"] }, (trace) =>
      trace
        .life(
          Effect.gen(function* () {
            yield* trace.say("ASK PEERS for a report.");
            yield* Effect.sleep("15 seconds");
            for (const peer of ["alpha", "beta", "gamma"]) {
              yield* trace.release(peer);
              yield* Effect.sleep("1 second");
            }
            yield* Effect.sleep("40 seconds");
            for (const id of ["m1", "m2", "m3"]) {
              yield* trace.monitorEnds(id);
              yield* Effect.sleep("1 second");
            }
            yield* Effect.sleep("30 seconds");
          }),
        )
        .pipe(
          Effect.map(() => {
            reportTrace("peers", trace);
            for (const peer of ["alpha", "beta", "gamma"])
              assert.equal(timesReceived(trace, `Verdict: ${peer} is done`), 1);
            assert.equal(serverTurns(trace, ["ASK PEERS for a report."]), 2);
          }),
        ),
    ),
  );

  it.live("results held for an idle lead that something else wakes", () =>
    runLeadTrace("lead-trace-mixed", { workers: 5, peers: ["alpha"] }, (trace) =>
      trace
        .life(
          Effect.gen(function* () {
            yield* trace.say("DELEGATE to five subagents, then ASK PEERS.");
            yield* Effect.sleep("40 seconds");
            // A result waits for its siblings when the user writes.
            yield* trace.release("worker-1");
            yield* Effect.sleep("6 seconds");
            yield* trace.say("How is it going?");
            yield* Effect.sleep("30 seconds");
            // A result waits for its siblings when another chat answers.
            yield* trace.release("worker-2");
            yield* Effect.sleep("6 seconds");
            yield* trace.release("alpha");
            yield* Effect.sleep("40 seconds");
          }),
        )
        .pipe(
          Effect.map(() => {
            reportTrace("mixed", trace);
            for (const name of ["worker-1", "worker-2", "alpha"])
              assert.equal(timesReceived(trace, `Verdict: ${name} is done`), 1);
            assert.equal(
              serverTurns(trace, [
                "DELEGATE to five subagents, then ASK PEERS.",
                "How is it going?",
              ]),
              1,
            );
          }),
        ),
    ),
  );
});
