// @vitest-environment jsdom
import { SWARM_GATHER_MS, SWARM_OVER_MS } from "@t3tools/client-runtime/mascot-swarm";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, Activity } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { loadHerd } from "./StampedeHerd";
import { ShowStage } from "./fun/shows";
import { SwarmStampede } from "./SwarmStampede";

vi.mock("../state/entities", () => ({ useServerConfigs: () => new Map() }));

const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
const subagent = (id: string, driver: string, model: string | null): OrchestrationV2Subagent => ({
  id: NodeId.make(id),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  parentNodeId: NodeId.make("node-1"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make(driver),
  providerInstanceId: ProviderInstanceId.make(driver),
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Do the thing",
  title: id,
  model,
  status: "running",
  result: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
});
const SWARM = [
  subagent("a", "claudeAgent", "claude-opus-5-6"),
  subagent("b", "codex", "gpt-5.4"),
  // OpenCode runs many makers' models, so the model tells its mascot.
  subagent("c", "opencode", "deepseek/deepseek-v4"),
];

let host: HTMLDivElement;
let root: Root;
let reducedMotion = false;
const animate = vi.fn(() => ({ cancel() {}, currentTime: 0, playbackRate: 1 }));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion") && reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  Object.assign(HTMLImageElement.prototype, { decode: async () => {} });
  Object.assign(Element.prototype, { animate });
  reducedMotion = false;
  animate.mockClear();
  localStorage.clear();
  localStorage.setItem("sshcode.swarm-stampede", "true");
  await loadHerd(["claude", "codex", "deepseek"], false);
  vi.useFakeTimers();
  host = document.createElement("div");
  host.id = "root";
  document.body.replaceChildren(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (
  subagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
  { startedHere = false, hidden = false } = {},
) =>
  act(async () =>
    root.render(
      <>
        <Activity mode={hidden ? "hidden" : "visible"}>
          <SwarmStampede
            environmentId={EnvironmentId.make("here")}
            startedHere={startedHere}
            subagents={subagents}
          />
        </Activity>
        <ShowStage />
      </>,
    ),
  );
const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    // The gathering timer starts the lazy import. Let the stage mount the show
    // before checking it, even when the expected result is an empty stage.
    await vi.dynamicImportSettled();
  });
const runners = () => [
  ...new Set(
    [...document.querySelectorAll("[data-mascot-runner]")].map((node) =>
      node.getAttribute("data-mascot-runner"),
    ),
  ),
];

it("sends the mascot of every model in a new swarm across a shaking window, once", async () => {
  await show([]);
  await show(SWARM);
  await pass(SWARM_GATHER_MS);
  expect(runners()).toEqual(["claude", "codex", "deepseek"]);
  expect(animate.mock.contexts).toContain(host);
  await pass(10_000);
  expect(runners()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("sends many of the harness's own mascot for subagents that name no model", async () => {
  await show([]);
  await show(["a", "b", "c"].map((id) => subagent(id, "claudeAgent", null)));
  await pass(SWARM_GATHER_MS);
  expect(runners()).toEqual(["claude"]);
  expect(document.querySelectorAll("[data-mascot-runner]").length).toBeGreaterThan(3);
  await pass(10_000);
  expect(runners()).toEqual([]);
});

it("dances with the pets of a swarm that made it, also one the chat was opened on", async () => {
  localStorage.setItem("sshcode.victory-dance", "true");
  await show(SWARM);
  await show(SWARM.map((agent) => ({ ...agent, status: "completed" as const })));
  await pass(SWARM_OVER_MS);
  expect(document.querySelector("[data-show=victory-dance]")).toBeTruthy();
  await pass(10_000);
  expect(document.querySelector("[data-show=victory-dance]")).toBeNull();
});

it("leaves the window alone for a swarm the chat was opened on", async () => {
  await show(undefined);
  await show(SWARM);
  await pass(SWARM_GATHER_MS);
  expect(runners()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("runs for a new chat that begins with a swarm, but not again when the chat is reopened", async () => {
  await show(undefined, { startedHere: true });
  await show(SWARM, { startedHere: true });
  await pass(SWARM_GATHER_MS);
  expect(runners()).toEqual(["claude", "codex", "deepseek"]);
  await pass(10_000);
  await show(SWARM, { startedHere: true, hidden: true });
  await show(SWARM, { startedHere: true });
  await pass(SWARM_GATHER_MS);
  expect(runners()).toEqual([]);
});

it.each(["reduced motion", "never turned on", "nobody watching"])(
  "holds still: %s",
  async (reason) => {
    if (reason === "reduced motion") reducedMotion = true;
    if (reason === "never turned on") localStorage.clear();
    if (reason === "nobody watching") vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await show([]);
    await show(SWARM);
    await pass(SWARM_GATHER_MS);
    expect(runners()).toEqual([]);
    expect(animate).not.toHaveBeenCalled();
  },
);
