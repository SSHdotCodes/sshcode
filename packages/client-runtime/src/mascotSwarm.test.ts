import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createSwarmFinishWatcher,
  createSwarmWatcher,
  SWARM_GATHER_MAX_MS,
  SWARM_GATHER_MS,
  SWARM_OVER_MS,
  swarmHerd,
  workingSwarmAgents,
  type SwarmAgent,
} from "./mascotSwarm.ts";

const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
const subagent = (
  id: string,
  rest: Omit<Partial<OrchestrationV2Subagent>, "id"> = {},
): OrchestrationV2Subagent => ({
  id: NodeId.make(id),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  parentNodeId: NodeId.make("node-1"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Do the thing",
  title: id,
  model: "gpt-5.4",
  status: "running",
  result: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  ...rest,
});
const working = (...ids: ReadonlyArray<string>) => ids.map((id) => subagent(id));

describe("workingSwarmAgents", () => {
  it("counts a workflow as the agents it runs, on their own models", () => {
    const workflow = subagent("flow", {
      model: "claude-opus-5-6",
      workflow: {
        phases: [],
        agents: [
          { index: 0, label: "a", state: "running", model: "gpt-5.4" },
          { index: 1, label: "b", state: "running" },
          { index: 2, label: "c", state: "queued" },
          { index: 3, label: "d", state: "completed" },
        ],
      },
    });
    expect(workingSwarmAgents([workflow]).map(({ id, model }) => [id, model])).toEqual([
      ["flow:agent:0", "gpt-5.4"],
      ["flow:agent:1", "claude-opus-5-6"],
    ]);
  });

  it("leaves out finished subagents", () => {
    expect(
      workingSwarmAgents([subagent("done", { status: "completed" }), subagent("busy")]).map(
        ({ id }) => id,
      ),
    ).toEqual(["busy"]);
  });
});

describe("createSwarmWatcher", () => {
  const onSwarm = vi.fn<(agents: ReadonlyArray<SwarmAgent>) => void>();
  let watcher: ReturnType<typeof createSwarmWatcher>;
  const swarms = () => onSwarm.mock.calls.map(([agents]) => agents.map(({ id }) => id));
  const gather = () => vi.advanceTimersByTime(SWARM_GATHER_MS);

  beforeEach(() => {
    vi.useFakeTimers();
    onSwarm.mockClear();
    watcher = createSwarmWatcher(onSwarm);
  });
  afterEach(() => {
    watcher.dispose();
    vi.useRealTimers();
  });

  it("reports a swarm once, with those who join late or finish early", () => {
    watcher.update([]);
    watcher.update(working("a", "b"));
    expect(vi.getTimerCount()).toBe(0);
    watcher.update(working("a", "b", "c"));
    watcher.update(working("b", "c", "d"));
    expect(swarms()).toEqual([]);
    gather();
    expect(swarms()).toEqual([["a", "b", "c", "d"]]);
    watcher.update(working("b", "c", "d", "e"));
    gather();
    expect(swarms()).toHaveLength(1);
  });

  it("waits for slow starters, but not forever", () => {
    const ids = ["a", "b", "c"];
    watcher.update([]);
    watcher.update(working(...ids));
    const step = SWARM_GATHER_MS - 100;
    for (let waited = step; waited < SWARM_GATHER_MAX_MS; waited += step) {
      vi.advanceTimersByTime(step);
      expect(swarms()).toEqual([]);
      ids.push(`late-${waited}`);
      watcher.update(working(...ids));
    }
    gather();
    expect(swarms()).toEqual([ids]);
  });

  it("stays quiet for a swarm that was under way when the chat opened", () => {
    watcher.update(working("a", "b", "c"));
    watcher.update(working("a", "b", "c", "d"));
    gather();
    expect(swarms()).toEqual([]);
  });

  it("reports a swarm that a new chat begins with", () => {
    watcher = createSwarmWatcher(onSwarm, { newChat: true });
    watcher.update(working("a", "b", "c"));
    gather();
    expect(swarms()).toEqual([["a", "b", "c"]]);
  });

  it("takes replacements for the same swarm, and what follows a lull for a new one", () => {
    watcher.update([]);
    watcher.update(working("a", "b", "c"));
    gather();
    watcher.update(working("b", "c"));
    watcher.update(working("b", "c", "d"));
    gather();
    expect(swarms()).toHaveLength(1);
    watcher.update(working("d"));
    watcher.update(working("d", "e", "f"));
    gather();
    expect(swarms()).toEqual([
      ["a", "b", "c"],
      ["d", "e", "f"],
    ]);
  });

  it("drops a swarm still gathering when the chat closes", () => {
    watcher.update([]);
    watcher.update(working("a", "b", "c"));
    watcher.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(swarms()).toEqual([]);
  });
});

describe("createSwarmFinishWatcher", () => {
  const onFinish = vi.fn<(agents: ReadonlyArray<SwarmAgent>) => void>();
  let watcher: ReturnType<typeof createSwarmFinishWatcher>;
  const finished = () => onFinish.mock.calls.map(([agents]) => agents.map(({ id }) => id));
  const done = (...ids: ReadonlyArray<string>) =>
    ids.map((id) => subagent(id, { status: "completed" }));
  const failed = (id: string) => subagent(id, { status: "failed" });

  beforeEach(() => {
    vi.useFakeTimers();
    onFinish.mockClear();
    watcher = createSwarmFinishWatcher(onFinish);
  });
  afterEach(() => {
    watcher.dispose();
    vi.useRealTimers();
  });

  it("reports a swarm once, when the last of it is done", () => {
    watcher.update(working("a", "b", "c"));
    watcher.update([...done("a", "b"), ...working("c")]);
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toEqual([]);
    watcher.update(done("a", "b", "c"));
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toEqual([["a", "b", "c"]]);
    watcher.update(done("a", "b", "c"));
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toHaveLength(1);
  });

  it("goes on with a swarm whose agent sends more right after the last finished", () => {
    watcher.update(working("a", "b", "c"));
    watcher.update(done("a", "b", "c"));
    vi.advanceTimersByTime(SWARM_OVER_MS - 1);
    watcher.update([...done("a", "b", "c"), ...working("d")]);
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toEqual([]);
    watcher.update([...done("a", "b", "c"), failed("d")]);
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toEqual([["a", "b", "c"]]);
  });

  it("does not celebrate a swarm that mostly failed, nor one or two subagents", () => {
    watcher.update(working("a", "b", "c", "d"));
    watcher.update([...done("a", "b"), failed("c"), failed("d")]);
    vi.advanceTimersByTime(SWARM_OVER_MS);
    watcher.update(working("e", "f"));
    watcher.update(done("e", "f"));
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toEqual([]);
  });

  it("counts the agents of a workflow", () => {
    const workflow = (state: "running" | "completed") =>
      subagent("flow", {
        status: state,
        workflow: {
          phases: [],
          agents: [0, 1, 2].map((index) => ({ index, label: `${index}`, state })),
        },
      });
    watcher.update([workflow("running")]);
    watcher.update([workflow("completed")]);
    vi.advanceTimersByTime(SWARM_OVER_MS);
    expect(finished()).toEqual([["flow:agent:0", "flow:agent:1", "flow:agent:2"]]);
  });
});

describe("swarmHerd", () => {
  it("sends many of the one mascot when every agent runs the same model", () => {
    expect(swarmHerd(["claude", "claude", "claude"])).toEqual(Array(12).fill("claude"));
  });

  it("brings every model's mascot, more of those with more agents, up to a cap", () => {
    const herd = swarmHerd([...Array<"claude">(39).fill("claude"), "codex"]);
    expect(herd).toHaveLength(24);
    expect(herd.filter((id) => id === "codex")).toHaveLength(1);
    expect(swarmHerd([])).toEqual([]);
  });
});
