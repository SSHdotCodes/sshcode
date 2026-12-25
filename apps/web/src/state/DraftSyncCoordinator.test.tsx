// @vitest-environment jsdom
import { Persistence } from "@t3tools/client-runtime/platform";
import type { startDraftSync } from "@t3tools/client-runtime/state/composer-sync";
import { composerSyncKey, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { layerEnvironmentOwnedDataCleanup } from "../connection/platform";
import { DraftSyncCoordinator } from "./DraftSyncCoordinator";

const mac = EnvironmentId.make("mac");
const chat = { environmentId: mac, threadId: ThreadId.make("chat") };
type Port = Parameters<typeof startDraftSync>[0];
const state = vi.hoisted(() => ({
  computers: [] as Array<{ readonly environmentId: string }>,
  push: vi.fn<(input: { readonly text: string }) => Promise<boolean | null>>(),
  sync: null as unknown as ReturnType<typeof startDraftSync>,
}));

vi.mock("@t3tools/client-runtime/state/composer-sync", async (load) => {
  const real = await load<typeof import("@t3tools/client-runtime/state/composer-sync")>();
  return {
    ...real,
    // The real sync, with this test as the computer it talks to.
    createComposerSyncAtoms: () => ({
      connect: (_registry: unknown, environmentId: EnvironmentId, store: Port) =>
        (state.sync = real.startDraftSync({
          ...store,
          environmentId,
          push: state.push,
          conflict: () => {},
        })),
    }),
  };
});
vi.mock("./environments", () => ({ useEnvironments: () => ({ environments: state.computers }) }));
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({ composerDraftSync: true });
  return { serverEnvironment: { configValueAtom: () => config } };
});

const root = createRoot(document.createElement("div"));
const showComputers = (...ids: ReadonlyArray<EnvironmentId>) =>
  Effect.promise(() =>
    act(async () => {
      state.computers = ids.map((environmentId) => ({ environmentId }));
      root.render(<DraftSyncCoordinator key={ids.length} />);
    }),
  );
const text = () => useComposerDraftStore.getState().getComposerDraft(chat)?.prompt ?? "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it.effect("a computer removed here and added again still has the drafts of the other devices", () =>
  Effect.gen(function* () {
    const onServer = new Map([[composerSyncKey(chat.threadId), "half a thought"]]);
    state.push.mockResolvedValue(true);
    yield* showComputers(mac);
    state.sync.receive(onServer);
    expect(text()).toBe("half a thought");

    // Nothing reaches a computer that is being removed.
    state.push.mockResolvedValue(null);
    const owned = yield* Persistence.EnvironmentOwnedDataCleanup;
    yield* owned.clear(mac);
    yield* showComputers();
    expect(text()).toBe("");

    state.push.mockReset().mockResolvedValue(true);
    yield* showComputers(mac);
    state.sync.receive(onServer);
    expect(state.push).not.toHaveBeenCalled();
    expect(text()).toBe("half a thought");
  }).pipe(Effect.provide(layerEnvironmentOwnedDataCleanup)),
);

it.effect("words typed right after a new chat's first message stay in that chat", () =>
  Effect.gen(function* () {
    // This window loaded the draft that became the chat in another window.
    const draftId = DraftId.make("new-chat");
    const project = { environmentId: mac, projectId: ProjectId.make("project") };
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(project, draftId, { threadId: chat.threadId });
    state.push.mockReset().mockResolvedValue(true);
    yield* showComputers(mac);
    state.sync.receive(new Map());
    state.sync.receive(new Map([[composerSyncKey(chat.threadId), "one more thing"]]));

    expect(state.push).not.toHaveBeenCalled();
    expect(text()).toBe("one more thing");
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).not.toBeNull();
    yield* showComputers();
  }),
);
