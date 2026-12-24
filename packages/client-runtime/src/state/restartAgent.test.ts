import { ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { restartAgentSteps } from "./restartAgent.ts";

const claude = ProviderInstanceId.make("claude");
const codex = ProviderInstanceId.make("codex");
const project = { workspaceRoot: "/repo" };

it("stops the running agent and rescans the folder it works in", () => {
  expect(
    restartAgentSteps(
      {
        runtime: { providerInstanceId: claude },
        modelSelection: { instanceId: codex },
        worktreePath: "/repo/.worktrees/a",
      },
      project,
    ),
  ).toEqual({
    stop: true,
    // The account that runs now, not the one picked for the next message.
    refresh: { instanceId: claude, cwd: "/repo/.worktrees/a", fresh: true },
  });
});

it("has nothing to stop before the first turn, and nothing to scan without a project", () => {
  const thread = { runtime: null, modelSelection: { instanceId: codex }, worktreePath: null };
  expect(restartAgentSteps(thread, project)).toEqual({
    stop: false,
    refresh: { instanceId: codex, cwd: "/repo", fresh: true },
  });
  expect(restartAgentSteps(thread, null).refresh).toBeNull();
});
