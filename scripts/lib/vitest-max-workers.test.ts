import { describe, expect, it } from "vite-plus/test";

import { agentWorkerLimit } from "./vitest-max-workers.ts";

describe("agentWorkerLimit", () => {
  it("caps a run from a chat at four workers, and fewer on a small machine", () => {
    const env = { T3CODE_THREAD_ID: "thread" };

    expect(agentWorkerLimit(env, 24)).toEqual({ maxWorkers: 4 });
    expect(agentWorkerLimit(env, 3)).toEqual({ maxWorkers: 2 });
    expect(agentWorkerLimit(env, 1)).toEqual({ maxWorkers: 1 });
  });

  it("leaves a plain run on Vitest's default", () => {
    expect(agentWorkerLimit({}, 24)).toEqual({});
  });
});
