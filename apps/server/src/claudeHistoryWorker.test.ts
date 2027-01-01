// @effect-diagnostics nodeBuiltinImport:off -- Local transcript fixtures for the real SDK.
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it, vi } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import "./provider/Drivers/ClaudeDriver.ts";
import "./cli/claudeHistory.ts";
import { forkClaudeSession } from "./claudeHistoryWorker.ts";

const makeTemp = useTempDirs();
const sdk = vi.hoisted(() => ({ loads: 0 }));
vi.mock("@anthropic-ai/claude-agent-sdk", (load) => {
  sdk.loads++;
  return load();
});

it("loads the Claude SDK once on first use, even when two chats fork together", async () => {
  expect(sdk.loads).toBe(0);
  const home = makeTemp("claude-forks-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  try {
    const dir = "/fixture/workspace";
    const project = NodePath.join(home, "projects", "-fixture-workspace");
    NodeFS.mkdirSync(project, { recursive: true });
    await Promise.all(
      ["first chat text", "second chat text"].map(async (content, index) => {
        const sessionId = `76543210-1234-4234-9234-12345678900${index}`;
        const entry = {
          type: "user",
          uuid: "76543210-1234-4234-9234-123456789009",
          parentUuid: null,
          sessionId,
          cwd: dir,
          message: { role: "user", content },
        };
        NodeFS.writeFileSync(
          NodePath.join(project, sessionId + ".jsonl"),
          JSON.stringify(entry) + "\n",
        );
        const fork = await forkClaudeSession(sessionId, { dir });
        expect(
          NodeFS.readFileSync(NodePath.join(project, fork.sessionId + ".jsonl"), "utf8"),
        ).toContain(content);
      }),
    );
    expect(sdk.loads).toBe(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
