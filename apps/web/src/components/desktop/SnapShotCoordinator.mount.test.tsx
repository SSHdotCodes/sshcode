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

const feedback = vi.hoisted(() => ({
  toast: vi.fn<(toast: { title: string; description: string }) => void>(),
  sound: vi.fn<(sound: string) => void>(),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: feedback.toast },
  stackedThreadToast: (toast: unknown) => toast,
}));
vi.mock("../../lib/snapShotSound", () => ({ playSnapShotSound: feedback.sound }));
const told = feedback;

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

  it("tells once of a capture it cannot attach, however often the window gets the focus", async () => {
    let problem = "The picture is damaged.";
    const readSnapShot = vi.fn(async () => {
      throw new Error(problem);
    });
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        requestSnapShotPermissions: vi.fn(async () => undefined),
        getSnapShotState: vi.fn(async () => ({})),
        checkSnapShotShortcut: vi.fn(),
        setSnapShotShortcutSuppressed: vi.fn(async () => undefined),
        listPendingSnapShots: vi.fn(async () => [
          { id: "capture-1", name: "window.png", mimeType: "image/png", source: {} },
        ]),
        readSnapShot,
        acknowledgeSnapShot: vi.fn(),
        onSnapShotEvent: vi.fn(() => () => undefined),
        dismissSnapShotAnimation: vi.fn(async () => undefined),
      },
    });
    hookState.captureSound = "shutter";
    hookState.routeThreadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("chat"));
    await act(async () => {
      root.render(<SnapShotCoordinator />);
    });
    const focus = () =>
      act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
    await focus();
    await focus();
    expect(readSnapShot).toHaveBeenCalledTimes(3);
    expect(feedback.sound).toHaveBeenCalledTimes(1);
    expect(feedback.toast).toHaveBeenCalledTimes(1);

    problem = "Remove an attachment, then try this capture again.";
    await focus();
    expect(feedback.toast).toHaveBeenCalledTimes(2);
    expect(feedback.toast.mock.lastCall?.[0].description).toContain("Remove an attachment");
    hookState.captureSound = null;
  });
});

it("tells about a capture that cannot be attached once, not at every return to the window", async () => {
  const readSnapShot = vi.fn(async () => {
    throw new Error("The picture is gone.");
  });
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      requestSnapShotPermissions: vi.fn(async () => undefined),
      getSnapShotState: vi.fn(async () => ({})),
      checkSnapShotShortcut: vi.fn(),
      setSnapShotShortcutSuppressed: vi.fn(async () => undefined),
      listPendingSnapShots: vi.fn(async () => [{ id: "capture-1", source: {} }]),
      readSnapShot,
      acknowledgeSnapShot: vi.fn(),
      onSnapShotEvent: vi.fn(() => () => undefined),
      dismissSnapShotAnimation: vi.fn(async () => undefined),
    },
  });
  hookState.captureSound = "click";
  hookState.routeThreadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
  try {
    await act(async () => root.render(<SnapShotCoordinator />));
    for (const attempt of [2, 3]) {
      await act(async () => window.dispatchEvent(new Event("focus")));
      await vi.waitFor(() => expect(readSnapShot).toHaveBeenCalledTimes(attempt));
    }
    await act(async () => undefined);

    expect(told.toast).toHaveBeenCalledTimes(1);
    expect(told.sound).toHaveBeenCalledTimes(1);

    readSnapShot.mockRejectedValue(new Error("Remove an attachment."));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => expect(told.toast).toHaveBeenCalledTimes(2));
    expect(told.sound).toHaveBeenCalledTimes(1);
  } finally {
    hookState.captureSound = null;
  }
});

it("says why the shortcut stopped working instead of asking to try again", async () => {
  let report: ((event: { type: string }) => void) | undefined;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      requestSnapShotPermissions: vi.fn(async () => undefined),
      getSnapShotState: vi.fn(async () => ({
        message: null,
        shortcutRegistered: false,
        shortcutMessage: "Another app uses this shortcut.",
      })),
      checkSnapShotShortcut: vi.fn(),
      setSnapShotShortcutSuppressed: vi.fn(async () => undefined),
      listPendingSnapShots: vi.fn(async () => []),
      readSnapShot: vi.fn(),
      acknowledgeSnapShot: vi.fn(),
      onSnapShotEvent: vi.fn((listener: typeof report) => {
        report = listener;
        return () => undefined;
      }),
      dismissSnapShotAnimation: vi.fn(async () => undefined),
    },
  });
  await act(async () => {
    root.render(<SnapShotCoordinator />);
  });
  feedback.toast.mockClear();
  await act(async () => report!({ type: "failed" }));
  expect(feedback.toast).toHaveBeenCalledWith(
    expect.objectContaining({ description: "Another app uses this shortcut." }),
  );
});
