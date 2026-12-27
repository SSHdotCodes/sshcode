import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { latestProviderTurnTokenUsage } from "@t3tools/shared/orchestrationV2Timeline";
import { deriveLatestContextWindowSnapshot, formatContextWindowTokens } from "./contextWindow";

describe("V2 context window presentation", () => {
  it("uses retained compaction token data when available", () => {
    const snapshot = deriveLatestContextWindowSnapshot([
      {
        item: {
          id: "compaction-1" as never,
          threadId: "thread-1" as never,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
          type: "compaction",
          driver: null,
          beforeTokenCount: 10_000,
          afterTokenCount: 2_000,
        },
      },
    ]);
    expect(snapshot?.usedTokens).toBe(2_000);
    expect(snapshot?.totalProcessedTokens).toBe(10_000);
  });

  it("prefers current provider usage and preserves ACP cost", () => {
    const snapshot = deriveLatestContextWindowSnapshot([], undefined, {
      id: ProviderThreadId.make("provider-thread-1"),
      contextUsage: {
        usedTokens: 2_500,
        maxTokens: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
      updatedAt: DateTime.makeUnsafe("2026-08-23T00:00:00.000Z"),
    });

    expect(snapshot).toMatchObject({
      usedTokens: 2_500,
      maxTokens: 10_000,
      remainingTokens: 7_500,
      usedPercentage: 25,
      cost: { amount: 0.42, currency: "USD" },
    });
  });

  it("formats compact token values", () => {
    expect(formatContextWindowTokens(1_500)).toBe("1.5k");
  });

  it.each([
    [999_499, "999k"],
    [999_500, "1m"],
    [999_999, "1m"],
    [1_000_000, "1m"],
    [1_100_000, "1.1m"],
  ])("formats %d tokens as %s at the million boundary", (tokens, expected) => {
    expect(formatContextWindowTokens(tokens)).toBe(expected);
  });
});

describe("live provider-turn usage (#8144)", () => {
  it("prefers the provider's live report over compaction items", () => {
    const snapshot = deriveLatestContextWindowSnapshot([], {
      usedTokens: 42_000,
      maxTokens: 200_000,
      inputTokens: 40_000,
      outputTokens: 2_000,
      updatedAt: "2026-08-27T00:00:00.000Z",
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.usedTokens).toBe(42_000);
    expect(snapshot?.maxTokens).toBe(200_000);
    expect(snapshot?.remainingTokens).toBe(158_000);
    expect(snapshot?.usedPercentage).toBe(21);
  });

  it("keeps the provider's compaction trigger separate from its context capacity", () => {
    const live = { usedTokens: 250_000, maxTokens: 512_000, updatedAt: "2026-08-27T00:00:00.000Z" };
    expect(
      deriveLatestContextWindowSnapshot([], {
        ...live,
        compactsAutomatically: true,
        autoCompactThreshold: 479_000,
      }),
    ).toMatchObject({
      maxTokens: 512_000,
      remainingTokens: 262_000,
      autoCompactThreshold: 479_000,
      compactsAutomatically: true,
    });
    expect(
      deriveLatestContextWindowSnapshot([], { ...live, compactsAutomatically: false })
        ?.compactsAutomatically,
    ).toBe(false);
  });

  it("handles a report without a known context window", () => {
    const snapshot = deriveLatestContextWindowSnapshot([], {
      usedTokens: 42_000,
      updatedAt: "2026-08-27T00:00:00.000Z",
    });
    expect(snapshot?.maxTokens).toBeNull();
    expect(snapshot?.usedPercentage).toBeNull();
  });
});

describe("latestProviderTurnTokenUsage", () => {
  const usage = (
    usedTokens: number,
    updatedAt: string,
    providerThreadId = "provider-thread-1",
  ) => ({
    providerThreadId: ProviderThreadId.make(providerThreadId),
    tokenUsage: { usedTokens, updatedAt },
  });

  it("picks the newest report, not the last turn in snapshot order", () => {
    // Snapshots sort by provider thread id, so an older thread can come last.
    const latest = latestProviderTurnTokenUsage([
      usage(300_000, "2026-06-20T12:00:00.000Z"),
      { providerThreadId: ProviderThreadId.make("provider-thread-1") },
      usage(90_000, "2026-06-20T09:00:00.000Z"),
    ]);
    expect(latest?.usedTokens).toBe(300_000);
  });

  it("keeps the last reading still in the conversation after undo or a fresh session", () => {
    const provider = {
      id: ProviderThreadId.make("provider-thread-1"),
      nativeThreadRef: {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "current",
        strength: "strong" as const,
      },
    };
    const attempts = ["kept", "undone", "replaced"].map((key) => ({
      id: RunAttemptId.make(key),
      runId: RunId.make(key),
      nativeThreadId: key === "replaced" ? "old" : "current",
    }));
    const runs = attempts.map(({ runId }, index) => ({
      id: runId,
      status: index === 1 ? ("rolled_back" as const) : ("completed" as const),
    }));
    const turns = attempts.map(({ id }, index) => ({
      ...usage([12000, 91000, 99000][index]!, `2026-06-20T12:00:0${index}.000Z`),
      runAttemptId: id,
    }));
    expect(latestProviderTurnTokenUsage(turns, provider, attempts, runs)?.usedTokens).toBe(12000);
    expect(latestProviderTurnTokenUsage(turns.slice(1), provider, attempts, runs)).toBeNull();
  });

  it("ignores reports from a retired provider thread", () => {
    const active = { id: ProviderThreadId.make("provider-thread-2") };
    const latest = latestProviderTurnTokenUsage(
      [
        usage(300_000, "2026-06-20T12:00:00.000Z", "provider-thread-1"),
        usage(90_000, "2026-06-20T09:00:00.000Z", "provider-thread-2"),
      ],
      active,
    );
    expect(latest?.usedTokens).toBe(90_000);
    expect(
      latestProviderTurnTokenUsage([usage(300_000, "2026-06-20T12:00:00.000Z")], active),
    ).toBeNull();
  });
});

describe("retired provider compactions", () => {
  const compaction = (providerThreadId: string, afterTokenCount: number) =>
    ({
      item: {
        id: "compaction-1" as never,
        threadId: "thread-1" as never,
        runId: null,
        nodeId: null,
        providerThreadId: ProviderThreadId.make(providerThreadId),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        type: "compaction",
        driver: null,
        beforeTokenCount: 10_000,
        afterTokenCount,
      },
    }) as const;
  it("skips a compaction from another provider thread", () => {
    const active = {
      id: ProviderThreadId.make("provider-thread-2"),
      contextUsage: undefined,
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
    };
    expect(
      deriveLatestContextWindowSnapshot(
        [compaction("provider-thread-1", 2_000)],
        undefined,
        active,
      ),
    ).toBeNull();
    expect(
      deriveLatestContextWindowSnapshot([compaction("provider-thread-2", 3_000)], undefined, active)
        ?.usedTokens,
    ).toBe(3_000);
  });

  it("checks the provider turn when the compaction itself has no provider thread", () => {
    const active = {
      id: ProviderThreadId.make("current"),
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
      contextUsage: null,
    };
    const id = ProviderTurnId.make("earlier");
    const item = { ...compaction("old", 31000).item, providerThreadId: null, providerTurnId: id };
    const history = {
      attempts: [],
      runs: [],
      providerTurns: [{ id, providerThreadId: ProviderThreadId.make("old"), runAttemptId: null }],
    };
    const kept = compaction("current", 2000);
    expect(deriveLatestContextWindowSnapshot([{ item }], null, active, history)).toBeNull();
    expect(
      deriveLatestContextWindowSnapshot([kept, { item }], null, active, history)?.usedTokens,
    ).toBe(2000);
  });

  it("ignores compactions from a replaced session, including an earlier attempt of the same run", () => {
    const native = (nativeId: string) => ({
      driver: ProviderDriverKind.make("codex"),
      nativeId,
      strength: "strong" as const,
    });
    const active = {
      id: ProviderThreadId.make("same-thread"),
      nativeThreadRef: native("new"),
      contextUsage: null,
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
    };
    const attempts = ["previous", "retry", "current", "undone"].map((key) => ({
      id: RunAttemptId.make(key),
      runId: RunId.make(key === "retry" ? "current" : key),
      nativeThreadId: key === "previous" || key === "retry" ? "old" : "new",
    }));
    const history = {
      attempts,
      runs: attempts
        .filter(({ id }) => id !== "retry")
        .map((attempt) => ({
          id: attempt.runId,
          activeAttemptId: attempt.id,
          status: attempt.id === "undone" ? ("rolled_back" as const) : ("completed" as const),
        })),
      providerTurns: [
        { id: ProviderTurnId.make("old-attempt"), runAttemptId: RunAttemptId.make("retry") },
        {
          id: ProviderTurnId.make("old-session"),
          runAttemptId: RunAttemptId.make("current"),
          nativeThreadRef: native("old"),
        },
      ],
    };
    const reading = (tokens: number, run: string, turn?: string) => ({
      item: {
        ...compaction(active.id, tokens).item,
        runId: RunId.make(run),
        providerTurnId: turn ? ProviderTurnId.make(turn) : null,
      },
    });
    const stale = [
      reading(42000, "previous"),
      reading(43000, "current", "old-attempt"),
      reading(44000, "current", "old-session"),
      reading(45000, "undone"),
    ];
    expect(deriveLatestContextWindowSnapshot(stale, null, active, history)).toBeNull();
    // Without provider turns a compaction can still be tied to the run's active attempt.
    expect(
      deriveLatestContextWindowSnapshot(
        [reading(2000, "current"), reading(42000, "previous")],
        null,
        active,
        { attempts, runs: history.runs },
      )?.usedTokens,
    ).toBe(2000);
    expect(
      deriveLatestContextWindowSnapshot([reading(2000, "current"), ...stale], null, active, history)
        ?.usedTokens,
    ).toBe(2000);
    expect(
      deriveLatestContextWindowSnapshot(
        [reading(2000, "current")],
        null,
        { ...active, nativeThreadRef: null },
        history,
      ),
    ).toBeNull();
  });
});
