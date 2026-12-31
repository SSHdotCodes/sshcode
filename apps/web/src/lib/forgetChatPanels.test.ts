// @vitest-environment jsdom
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentId, RunId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layerEnvironmentOwnedDataCleanup } from "../connection/platform";
import { useDiffPanelStore } from "../diffPanelStore";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";

const chat = (environmentId: string, threadId: string) =>
  scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
// One id begins like the other.
const [gone, stays, onTower] = [chat("mac", "chat"), chat("mac", "chat-2"), chat("tower", "chat")];

function use(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  useRightPanelStore.getState().open(ref, "diff");
  useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", false);
  useRightPanelStore.getState().openTerminal(ref, "term-1");
  useRightPanelStore.getState().closeSurface(ref, "terminal:term-1");
  useRightPanelStore.getState().openFile(ref, "a.ts");
  useDiffPanelStore.getState().selectBranchBaseRef(ref, "main");
  useDiffPanelStore.getState().selectReview(ref, { runId: RunId.make("run"), turnCount: 3 });
  useTerminalUiStateStore.getState().newTerminal(ref, "term-1");
  useTerminalUiStateStore.getState().closeTerminal(ref, "term-2");
  usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab"));
  useUiStateStore.getState().setThreadChangedFilesExpanded(key, RunId.make("run"), true);
  useUiStateStore.getState().markThreadVisited(key, "2026-12-25T08:00:00.000Z");
  localStorage.setItem(`t3code:preview-panel-width:${key}`, "480");
  localStorage.setItem(`t3code:preview-panel-width:${key}:chat-window`, "360");
  localStorage.setItem(`sshcode:icloud-notice:${key}`, "dismissed");
}

const stores: ReadonlyArray<{ readonly getState: () => object }> = [
  useRightPanelStore,
  useDiffPanelStore,
  useTerminalUiStateStore,
  usePreviewMiniPlayerStore,
  useUiStateStore,
];
/** Every record any of these stores keeps by chat, with the chats in it, and each chat's own entries. */
const kept = () => ({
  records: Object.fromEntries(
    stores.flatMap((store, index) =>
      Object.entries(store.getState()).flatMap(([name, value]) =>
        /(ByThreadKey|ById)$|^byThreadKey$/.test(name) && Object.keys(value as object).length > 0
          ? [[`${index}:${name}`, Object.keys(value as object).sort()] as const]
          : [],
      ),
    ),
  ),
  own: Object.keys(localStorage)
    .filter((name) => /panel-width|icloud/.test(name))
    .sort(),
});

/** The app's own answer to news of deleted chats and removed computers. */
const cleanup = Persistence.EnvironmentOwnedDataCleanup.pipe(
  Effect.provide(layerEnvironmentOwnedDataCleanup),
);
const forgetGone = cleanup.pipe(
  Effect.flatMap((owned) => owned.forgetThreads!(gone.environmentId, [gone.threadId])),
);

beforeEach(() => {
  localStorage.clear();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState());
  useTerminalUiStateStore.setState(useTerminalUiStateStore.getInitialState());
  usePreviewMiniPlayerStore.setState(usePreviewMiniPlayerStore.getInitialState());
  useUiStateStore.setState(useUiStateStore.getInitialState());
});

it.effect("drops everything kept for a deleted chat, and nothing of another one", () =>
  Effect.gen(function* () {
    use(stays);
    use(onTower);
    const others = kept();
    expect(Object.keys(others.records)).toHaveLength(13);
    expect(others.own).toHaveLength(6);
    use(gone);
    yield* forgetGone;
    expect(kept()).toEqual(others);
  }),
);

it.effect("drops the chats of a computer that was removed", () =>
  Effect.gen(function* () {
    use(onTower);
    const others = kept();
    use(gone);
    use(stays);
    yield* Effect.flatMap(cleanup, (owned) => owned.clear(gone.environmentId));
    expect(kept()).toEqual(others);
  }),
);

it.effect("saves nothing again when none of the deleted chats had a panel open", () =>
  Effect.gen(function* () {
    use(stays);
    const saved = vi.spyOn(Storage.prototype, "setItem");
    yield* forgetGone;
    expect(saved).not.toHaveBeenCalled();
    saved.mockRestore();
  }),
);
