// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Spawns the standalone mock agent binary to verify EOF exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "@effect/vitest";

const mockAgentPath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "acp-mock-agent.ts",
);

describe("acp-mock-agent", () => {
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
