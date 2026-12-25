import { EnvironmentId, type OrchestrationV2Subagent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { subagentFinder, subagentStop } from "./subagentList.ts";

describe("subagentFinder", () => {
  const rows = ["Check the parser Opus 5.6 Finished", "Fix the parser tests GPT-5.6 Failed"];
  const find = (query: string) => {
    const finds = subagentFinder(query);
    return finds === null ? null : rows.filter(finds);
  };

  it("searches nothing until a word is typed", () => {
    expect(find("")).toBeNull();
    expect(find("  ")).toBeNull();
  });

  it("needs every word, in any order and case", () => {
    expect(find("parser")).toEqual(rows);
    expect(find("PARSER opus")).toEqual([rows[0]]);
    expect(find("failed fix")).toEqual([rows[1]]);
    expect(find("parser deploy")).toEqual([]);
  });
});

describe("subagentStop", () => {
  const here = EnvironmentId.make("here");
  const task = (fields: object) =>
    subagentStop(
      {
        id: "task",
        threadId: "chat",
        runId: "run",
        origin: "app_owned",
        driver: "claudeAgent",
        childThreadId: "child",
        nativeTaskRef: null,
        startedAt: {},
        status: "running",
        ...fields,
      } as unknown as OrchestrationV2Subagent,
      here,
    );
  const claudes = {
    origin: "provider_native",
    nativeTaskRef: { driver: "claudeAgent", nativeId: "native", strength: "strong" },
  };

  it("interrupts the app's own subagent in its chat, on its own computer", () => {
    expect(task({})).toEqual({
      kind: "subagent",
      environmentId: here,
      input: { threadId: "child" },
    });
    expect(task({ remote: { environmentId: "tower" } })).toMatchObject({ environmentId: "tower" });
    // One that waits for a usage limit would start again by itself.
    expect(task({ status: "failed", usageLimitPause: { planName: "Max" } })).not.toBeNull();
  });

  it("stops one of Claude's own subagents, or its whole workflow, through the lead chat", () => {
    const input = { threadId: "chat", subagentId: "task" };
    expect(task(claudes)).toEqual({ kind: "subagent", environmentId: here, input });
    expect(task({ ...claudes, workflow: { phases: [], agents: [] } })).toEqual({
      kind: "workflow",
      environmentId: here,
      input,
    });
  });

  it("offers nothing the computer would refuse", () => {
    for (const status of ["completed", "failed", "cancelled", "interrupted", "idle"])
      for (const origin of [{}, claudes]) expect(task({ ...origin, status })).toBeNull();
    expect(task({ startedAt: null })).toBeNull();
    expect(task({ childThreadId: null })).toBeNull();
    expect(task({ ...claudes, driver: "codex" })).toBeNull();
    expect(task({ ...claudes, runId: null })).toBeNull();
    expect(task({ ...claudes, nativeTaskRef: null })).toBeNull();
    expect(task({ ...claudes, workflow: { phases: [] }, status: "waiting" })).toBeNull();
  });
});
