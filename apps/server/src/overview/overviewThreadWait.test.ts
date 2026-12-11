import { assert, describe, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts";

import { overviewThreadWaitFields } from "./overviewThreadWait.ts";

const id = RunId.make("active");
const activeRun = { id, status: "running" } as const;
const wait = {
  type: "dynamic_tool",
  toolName: "mcp__t3-code__t3_thread_wait",
  status: "running",
  runId: id,
  input: { threadId: "t3-thread://v1/child", runId: "child-run" },
} as const;

describe("Overview thread wait metadata", () => {
  it("names all targets of the current wait, with the requested run if known", () => {
    assert.deepEqual(
      overviewThreadWaitFields({
        activeRun,
        turnItems: [wait, { ...wait, input: { threadId: "another-child" } }],
      }),
      {
        blockedOnThreadWait: true,
        overviewWaitTargets: [
          { reference: "child", runId: RunId.make("child-run") },
          { reference: "another-child" },
        ],
      },
    );
  });

  it("leaves the targets unknown while a delegated wait has not named its child", () => {
    assert.deepEqual(
      overviewThreadWaitFields({
        activeRun,
        turnItems: [wait, { ...wait, toolName: "delegate_task", input: { mode: "wait" } }],
      }),
      { blockedOnThreadWait: true },
    );
  });

  it("ignores old waits and an agent doing other work at the same time", () => {
    assert.deepEqual(
      overviewThreadWaitFields({
        activeRun,
        turnItems: [{ ...wait, runId: RunId.make("old") }],
      }),
      {},
    );
    assert.deepEqual(
      overviewThreadWaitFields({
        activeRun,
        turnItems: [wait, { ...wait, type: "command_execution" }],
      }),
      {},
    );
  });
});
