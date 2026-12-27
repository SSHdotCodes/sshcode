import { ProviderThreadId, RunAttemptId, RunId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { resolveThreadUsageContext } from "./thread-usage-context";

it("ignores the undone turn's reading even if the provider thread stays the same", () => {
  const id = ProviderThreadId.make("session");
  const contextUsage = { usedTokens: 6400, maxTokens: 128000 };
  const runId = RunId.make("undone");
  const runAttemptId = RunAttemptId.make("attempt");
  expect(
    resolveThreadUsageContext(
      {
        providerTurns: [
          {
            providerThreadId: id,
            runAttemptId,
            tokenUsage: { usedTokens: 97000, updatedAt: "2026-12-02T19:00:00Z" },
          },
        ],
        attempts: [{ id: runAttemptId, runId }],
        runs: [{ id: runId, status: "rolled_back" }],
        providerThreads: [{ id, contextUsage }],
      },
      id,
    ),
  ).toBe(contextUsage);
});

it("shows the resumed provider's context after a chat hands off from Tower", () => {
  const mac = ProviderThreadId.make("mac-session");
  const tower = ProviderThreadId.make("tower-session");
  const towerUsage = { usedTokens: 92_000, maxTokens: 128_000, updatedAt: "2026-12-02T19:00:00Z" };
  const macUsage = { usedTokens: 13_000, maxTokens: 200_000, updatedAt: "2026-12-02T18:00:00Z" };
  const projection = {
    providerTurns: [
      { providerThreadId: mac, tokenUsage: macUsage },
      { providerThreadId: tower, tokenUsage: towerUsage },
    ],
    providerThreads: [],
  };
  expect(resolveThreadUsageContext(projection, mac)).toBe(macUsage);
  expect(resolveThreadUsageContext(projection, tower)).toBe(towerUsage);
  expect(resolveThreadUsageContext(projection, null)).toBe(towerUsage);
});

it("falls back to the active session snapshot when only the old session reported usage mid-turn", () => {
  const mac = ProviderThreadId.make("mac-session");
  const tower = ProviderThreadId.make("tower-session");
  const contextUsage = { usedTokens: 6_000, maxTokens: 128_000 };
  expect(
    resolveThreadUsageContext(
      {
        providerTurns: [
          {
            providerThreadId: mac,
            tokenUsage: { usedTokens: 20_000, updatedAt: "2026-12-02T19:00:00Z" },
          },
        ],
        providerThreads: [{ id: tower, contextUsage }],
      },
      tower,
    ),
  ).toBe(contextUsage);
});
