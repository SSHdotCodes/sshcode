import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as AcpSchema from "effect-acp/compat";
import { parseVibeGoalResult, registerVibeTurns } from "./vibeTurns.ts";
import { hermesBackgroundFailureMessage, parseHermesErrorLogBatch } from "./hermesAcp.ts";

describe("parseVibeGoalResult", () => {
  it("parses Vibe structured_content and JSON text goal results", () => {
    expect(
      parseVibeGoalResult({
        structured_content: {
          goal: {
            objective: "Write b.txt",
            status: "active",
            tokens_used: 0,
            token_budget: 50000,
            time_used_seconds: 12,
          },
        },
      }),
    ).toEqual({
      goal: {
        objective: "Write b.txt",
        status: "active",
        tokensUsed: 0,
        tokenBudget: 50000,
        timeUsedSeconds: 12,
      },
    });

    expect(
      parseVibeGoalResult(
        JSON.stringify({
          goal: {
            objective: "Write b.txt",
            status: "paused",
            status_reason: "Provider returned 500",
          },
        }),
      ),
    ).toEqual({
      goal: { objective: "Write b.txt", status: "paused" },
      notice: "Provider returned 500",
    });
  });
});

describe("Hermes background answer failure parsing", () => {
  it("parses retries and non-retryable client errors from errors.log", () => {
    const state = { attempt: 0, reason: "Connection error.", waitReportedAt: undefined };
    const retryBatch = parseHermesErrorLogBatch(
      [
        "2026-12-26 13:22:20,717 WARNING [local-abc] agent.conversation_loop: API call failed (attempt 1/3) error_type=InternalServerError summary=HTTP 500: The server had an error",
        "2026-12-26 13:22:20,721 WARNING [local-abc] agent.conversation_loop: Retrying API call in 2.5s (attempt 1/3) policy=default",
      ],
      "local-abc",
      state,
    );
    expect(retryBatch.retry?.attempt).toBe(1);
    expect(retryBatch.retry?.retryDelayMs).toBe(2500);
    expect(retryBatch.retry?.failure.message).toBe("HTTP 500: The server had an error");

    const fatalBatch = parseHermesErrorLogBatch(
      [
        "2026-12-26 13:24:05,830 WARNING [local-abc] agent.conversation_loop: API call failed (attempt 1/3, not retryable) error_type=BadRequestError summary=HTTP 400: Bad request",
        "2026-12-26 13:24:05,951 ERROR [local-abc] agent.conversation_loop: Non-retryable client error: Error code: 400",
      ],
      "local-abc",
      state,
    );
    expect(fatalBatch.terminalFailure?.message).toBe("HTTP 400: Bad request");
  });

  it("extracts concise reason from Hermes's background error reply", () => {
    expect(
      hermesBackgroundFailureMessage(
        "custom rejected this request as malformed, so the model didn't answer. Run `hermes doctor`.\n\nProvider said: HTTP 400: Bad request on background answer\n\nYour request was not processed.",
      ),
    ).toBe("HTTP 400: Bad request on background answer");
    expect(hermesBackgroundFailureMessage("The build succeeded.")).toBeUndefined();
  });
});

it.effect("ignores replayed Vibe goal cards and only reports the new round", () => {
  const reports: unknown[] = [];
  let handle!: (n: AcpSchema.SessionNotification) => Effect.Effect<void>;
  const report = (notice: unknown) => Effect.sync(() => void reports.push(notice));
  return Effect.gen(function* () {
    yield* registerVibeTurns(
      {
        runtime: {
          handleSessionUpdate: (callback: typeof handle) => {
            handle = callback;
            return Effect.void;
          },
        },
        reportGoal: report,
        reportForegroundWork: report,
        reportNotice: report,
      } as never,
      () => Effect.void,
    );
    const sessionId = "session";
    for (const isReplay of [true, false]) {
      const notify = (update: AcpSchema.SessionUpdate) =>
        handle({ sessionId, _meta: { isReplay }, update });
      yield* notify({
        sessionUpdate: "tool_call",
        toolCallId: "create",
        title: "Setting goal",
        _meta: { tool_name: "vibe.create_goal" },
      });
      yield* notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "create",
        status: "completed",
        rawOutput: {
          structured_content: { goal: { objective: isReplay ? "Old" : "New", status: "active" } },
        },
      });
      const usage = { sessionUpdate: "usage_update", used: 1, size: 100 } as const;
      yield* notify(usage);
      yield* notify(usage);
    }
    expect(reports).toEqual([
      { sessionId, state: "running", ownTurn: true },
      { sessionId, goal: { objective: "New", status: "active" } },
      { sessionId, state: "idle", ownTurn: true },
    ]);
  });
});
