// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Spawns the standalone mock agent binary to verify EOF exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { beginAcpMockPrompt, makeQaDelays } from "./acpMockCancellationState.ts";
import { qaActionPrompt } from "./qaFixture.ts";

const mockAgentPath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "acp-mock-agent.ts",
);

describe("acp-mock-agent", () => {
  it("does not hold a queued message on an interrupted turn's gate (device day 11552)", () => {
    const prompt = [
      {
        type: "text" as const,
        text: [
          "<user_request>",
          "Context handoff (delta_since_target_last_seen):",
          "[Historical user; user_message]",
          "qa:hold wait-for-stop",
          "[Historical assistant; run_interrupt_result; interrupted]",
          "Run interrupted before provider start",
          "",
          "User message:",
          "qa:hold next-gate",
          "</user_request>",
        ].join("\n"),
      },
    ];
    expect(qaActionPrompt(prompt)).toEqual([
      { type: "text", text: "<user_request>\nqa:hold next-gate\n</user_request>" },
    ]);
    expect(qaActionPrompt([{ type: "text", text: "qa:hold now" }])).toEqual([
      { type: "text", text: "qa:hold now" },
    ]);
  });

  it("does not hold again when a restart repeats the cut request", () => {
    const text = [
      "<user_request>",
      "This request may not have reached you. If it is in your chat already, don't start it again.",
      "Work on it. qa:hold gate",
      "",
      "SSHCode restarted and cut your last turn short. Continue the task from where it stopped.",
      "</user_request>",
    ].join("\n");
    expect(qaActionPrompt([{ type: "text", text }])).toEqual([
      {
        type: "text",
        text: "<user_request>\nSSHCode restarted and cut your last turn short. Continue the task from where it stopped.\n</user_request>",
      },
    ]);
  });

  it.effect("wakes only the stopped QA turn and starts the next one with a clean delay", () =>
    Effect.gen(function* () {
      const cancelled = new Set<string>();
      const waits = makeQaDelays(cancelled);
      const first = yield* waits
        .cancelledDuring("first", "120 seconds")
        .pipe(Effect.forkChild({ startImmediately: true }));
      const other = yield* waits
        .cancelledDuring("other", "25 seconds")
        .pipe(Effect.forkChild({ startImmediately: true }));
      cancelled.add("first");
      yield* waits.cancel("first");
      // No advance of the test clock is needed to finish a cancelled wait.
      expect(yield* Fiber.join(first)).toBe(true);
      expect(yield* waits.cancelledDuring("first", "30 seconds")).toBe(true);
      beginAcpMockPrompt(cancelled, "first");
      const next = yield* waits
        .cancelledDuring("first", "20 seconds")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("25 seconds");
      expect(yield* Fiber.join(next)).toBe(false);
      expect(yield* Fiber.join(other)).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it("exits cleanly when stdin closes instead of lingering as an orphan", async () => {
    const child = NodeChildProcess.spawn(process.execPath, [mockAgentPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      child.stdin.end();
      const outcome = await Promise.race([
        exited,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("acp-mock-agent did not exit after stdin EOF")), 5_000),
        ),
      ]);
      expect(outcome.signal).toBeNull();
      expect(outcome.code).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});
