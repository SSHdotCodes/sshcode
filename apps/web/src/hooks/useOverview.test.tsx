// @vitest-environment jsdom
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { makeOverviewThreadId } from "@t3tools/client-runtime/overview";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { deferred } from "../test/deferred";

import { useComposerDraftStore } from "../composerDraftStore";
import { overviewDraftTarget } from "../lib/overviewComposer";
import { forgetKeptState } from "./useKeptState";
import { useOverview } from "./useOverview";

const { openScratchProject, start } = vi.hoisted(() => ({
  openScratchProject: vi.fn(),
  start: vi.fn(),
}));
vi.mock("../state/use-orchestration-command", () => ({ useOrchestrationCommand: () => start }));
vi.mock("../state/threads", () => ({ threadEnvironment: { snapshotAtom: () => snapshot } }));
vi.mock("../state/entities", () => ({ useThreadProjection: () => null }));
vi.mock("./useScratchProject", () => ({ useScratchProject: () => ({ openScratchProject }) }));
const snapshot = Atom.make<{ threads: readonly unknown[] }>({ threads: [] });
const computer = EnvironmentId.make("computer");
const model = { instanceId: ProviderInstanceId.make("first"), model: "one" };
const alternative = { instanceId: ProviderInstanceId.make("second"), model: "two" };
const target = overviewDraftTarget(computer);
let view: ReturnType<typeof useOverview>;
let root: Root;
function Overview({ fallback = false }) {
  const state = useOverview(computer, model, fallback ? alternative : undefined);
  useEffect(() => {
    view = state;
  });
  return null;
}

beforeEach(() => {
  appAtomRegistry.set(snapshot, { threads: [] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  start.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  openScratchProject.mockReset().mockResolvedValue({ id: "scratch" });
});

afterEach(() => {
  act(() => root.unmount());
  forgetKeptState(() => true);
  useComposerDraftStore.getState().clearComposerContent(target);
  vi.unstubAllGlobals();
});

it("does not wait for another window's newer conversation to echo this question", async () => {
  await act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <Overview />
      </AppAtomRegistryProvider>,
    ),
  );
  await act(async () => {
    await view.send("My question");
  });
  expect(view.working).toBe(true);
  await act(async () =>
    appAtomRegistry.set(snapshot, {
      threads: [
        {
          id: makeOverviewThreadId("other"),
          deletedAt: null,
          archivedAt: null,
          activeRunId: null,
          pendingRuntimeRequest: null,
          status: "idle",
        },
      ],
    }),
  );
  expect(view.threadId).toBe(makeOverviewThreadId("other"));
  expect(view.entries).toEqual([]);
  expect(view.working).toBe(false);
});

it("keeps a failed question copyable beside the next one", async () => {
  const opening = deferred<null>();
  openScratchProject.mockReturnValueOnce(opening.promise);
  await act(async () => root.render(<Overview />));
  act(() => {
    void view.send("First");
  });
  useComposerDraftStore.getState().setPrompt(target, "Second");
  await act(async () => opening.resolve(null));
  expect(view.error).toContain("First");
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("Second");
});
it("keeps the first question pending across leaving and reopening the page", async () => {
  const opening = deferred<null>();
  openScratchProject.mockReturnValueOnce(opening.promise);
  await act(async () => root.render(<Overview />));
  act(() => {
    void view.send("First question");
  });
  act(() => root.render(null));
  await act(async () => root.render(<Overview />));
  expect(view.working).toBe(true);
  expect(view.entries.map((entry) => entry.text)).toEqual(["First question"]);
  await act(async () => opening.resolve(null));
  expect(view.working).toBe(false);
  expect(view.error).toContain("Could not start");
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("First question");
});

it("a fallback leaves a new draft alone even when it repeats the question", async () => {
  const opening = deferred<null>();
  openScratchProject.mockReturnValueOnce(opening.promise);
  await act(async () => root.render(<Overview fallback />));
  act(() => {
    void view.send("Again");
  });
  useComposerDraftStore.getState().setPrompt(target, "Again");
  await act(async () => opening.resolve(null));
  expect(start).toHaveBeenCalledOnce();
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("Again");
});

it("does not retry an old failed question just because a fallback appeared on a later visit", async () => {
  openScratchProject.mockResolvedValueOnce(null);
  await act(async () => root.render(<Overview />));
  await act(async () => {
    await view.send("Earlier");
  });
  expect(view.error).toContain("Could not start");
  act(() => root.render(null));
  await act(async () => root.render(<Overview fallback />));
  expect(start).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("Earlier");
});

it("an old failure does not greet every later visit once its words are gone", async () => {
  openScratchProject.mockResolvedValueOnce(null);
  await act(async () => root.render(<Overview />));
  await act(async () => {
    await view.send("Earlier");
  });
  expect(view.error).toContain("Could not start");
  // The person reads it, empties the box and leaves.
  act(() => useComposerDraftStore.getState().clearComposerContent(target));
  act(() => root.render(null));
  await act(async () => root.render(<Overview />));
  expect(view.error).toBeNull();
});
