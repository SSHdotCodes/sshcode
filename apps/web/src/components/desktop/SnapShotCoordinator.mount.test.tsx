// @vitest-environment jsdom
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const hookState = vi.hoisted(() => ({
  activeDraftThread: undefined as unknown,
  activeThread: { id: "thread-1", updatedAt: "2026-12-10T00:00:00Z" } as unknown,
  defaultProjectRef: null as unknown,
  handleNewThread: vi.fn(async () => null),
  routeDraftId: null as unknown,
  routeThreadRef: null as unknown,
  captureSound: null as string | null,
  animateCaptures: true,
}));

vi.mock("../../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: hookState.activeDraftThread,
    activeThread: hookState.activeThread,
    defaultProjectRef: hookState.defaultProjectRef,
    handleNewThread: hookState.handleNewThread,
    routeDraftId: hookState.routeDraftId,
    routeThreadRef: hookState.routeThreadRef,
  }),
}));

vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: (
    selector: (s: {
      snapShotPlaySound: boolean;
      snapShotSound: string;
      snapShotAnimations: boolean;
    }) => unknown,
  ) =>
    selector({
      snapShotPlaySound: hookState.captureSound !== null,
      snapShotSound: hookState.captureSound ?? "",
      snapShotAnimations: hookState.animateCaptures,
    }),
}));

import { SnapShotCoordinator } from "./SnapShotCoordinator";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("SnapShotCoordinator subscription stability", () => {
  it("subscribes and drains once on mount without polling listPendingSnapShots on thread updates", async () => {
    const listPendingSnapShots = vi.fn(async () => []);
    const onSnapShotEvent = vi.fn(() => () => undefined);
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        requestSnapShotPermissions: vi.fn(async () => undefined),
        getSnapShotState: vi.fn(async () => ({})),
        checkSnapShotShortcut: vi.fn(),
        setSnapShotShortcutSuppressed: vi.fn(async () => undefined),
        listPendingSnapShots,
        readSnapShot: vi.fn(),
        acknowledgeSnapShot: vi.fn(),
        onSnapShotEvent,
        dismissSnapShotAnimation: vi.fn(async () => undefined),
      },
    });

    const envId = EnvironmentId.make("env-1");
    hookState.routeThreadRef = scopeThreadRef(envId, ThreadId.make("thread-1"));

    await act(async () => {
      root.render(<SnapShotCoordinator />);
    });
    expect(listPendingSnapShots).toHaveBeenCalledTimes(1);
    expect(onSnapShotEvent).toHaveBeenCalledTimes(1);

    // Simulate streaming thread updates and navigation re-renders.
    for (let i = 1; i <= 3; i++) {
      hookState.activeThread = { id: "thread-1", updatedAt: `2026-12-10T00:00:0${i}Z` };
      hookState.routeThreadRef = scopeThreadRef(envId, ThreadId.make(`thread-${i + 1}`));
      await act(async () => {
        root.render(<SnapShotCoordinator />);
      });
    }

    expect(listPendingSnapShots).toHaveBeenCalledTimes(1);
    expect(onSnapShotEvent).toHaveBeenCalledTimes(1);
  });
});
