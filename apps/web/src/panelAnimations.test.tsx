import { act, memo, useLayoutEffect, useState } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PanelAnimationSuppressionProvider,
  resolvePanelExitDurationMs,
  usePanelAnimationSettings,
  usePanelNavigationSuppression,
  usePanelPresence,
} from "./panelAnimations";

let renderer: ReactTestRenderer | null = null;
let pendingFrames: FrameRequestCallback[] = [];
let observed: boolean[] = [];

function SuppressionProbe({ navigationKey }: { navigationKey: string }) {
  const { suppressed } = usePanelNavigationSuppression(navigationKey, () => navigationKey);
  useLayoutEffect(() => {
    observed.push(suppressed);
  }, [suppressed]);
  return null;
}

let presenceRenders = 0;
let observedPresence: Array<{ present: boolean; value: string | null }> = [];

function PresenceProbe(props: {
  open: boolean;
  value: string | null;
  animated: boolean;
  scopeKey: string | null;
  exitDurationMs: number;
}) {
  presenceRenders++;
  const result = usePanelPresence(
    props.open,
    props.value,
    props.animated,
    props.scopeKey,
    props.exitDurationMs,
  );
  useLayoutEffect(() => {
    observedPresence.push(result);
  }, [result]);
  return null;
}

beforeEach(() => {
  pendingFrames = [];
  observed = [];
  observedPresence = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {
      pendingFrames.push(callback);
      return pendingFrames.length;
    }),
    cancelAnimationFrame: vi.fn(),
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
  });
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function paintPendingFrame() {
  const callback = pendingFrames.shift();
  await act(() => callback?.(0));
}

describe("resolvePanelExitDurationMs", () => {
  it("keeps exits instant when duration is zero and snappier otherwise", () => {
    expect(resolvePanelExitDurationMs(0)).toBe(0);
    expect(resolvePanelExitDurationMs(175)).toBe(119);
    expect(resolvePanelExitDurationMs(200)).toBe(120);
    expect(resolvePanelExitDurationMs(100)).toBe(80);
  });
});

describe("usePanelNavigationSuppression", () => {
  it("suppresses initial and navigated panel state until each route has painted", async () => {
    await act(() => {
      renderer = create(<SuppressionProbe navigationKey="/thread/one" />);
    });
    expect(observed.at(-1)).toBe(true);

    await paintPendingFrame();
    expect(observed.at(-1)).toBe(true);
    await paintPendingFrame();
    expect(observed.at(-1)).toBe(false);

    await act(() => {
      renderer?.update(<SuppressionProbe navigationKey="/thread/two" />);
    });
    expect(observed.at(-1)).toBe(true);

    await paintPendingFrame();
    expect(observed.at(-1)).toBe(true);
    await paintPendingFrame();
    expect(observed.at(-1)).toBe(false);
  });
});

describe("usePanelAnimationSettings", () => {
  let route = "/thread/one";
  let chatRenders = 0;
  let animates = false;
  let renderChat = () => {};

  const Chat = memo(function Chat() {
    const [, setRevision] = useState(0);
    const { active } = usePanelAnimationSettings();
    useLayoutEffect(() => {
      chatRenders += 1;
      animates = active;
      renderChat = () => setRevision((revision) => revision + 1);
    });
    return null;
  });

  function Layout({ navigationKey }: { navigationKey: string }) {
    const { readSuppressed } = usePanelNavigationSuppression(navigationKey, () => route);
    return (
      <PanelAnimationSuppressionProvider value={readSuppressed}>
        <Chat />
      </PanelAnimationSuppressionProvider>
    );
  }

  it("holds panels still through a navigation without rendering the chat for it", async () => {
    await act(() => {
      renderer = create(<Layout navigationKey={route} />);
    });
    expect(animates).toBe(false);
    await paintPendingFrame();
    await paintPendingFrame();
    chatRenders = 0;

    // Whatever the user does next renders the chat, and that render may animate.
    await act(() => renderChat());
    expect(animates).toBe(true);
    expect(chatRenders).toBe(1);

    route = "/thread/two";
    await act(() => {
      renderer?.update(<Layout navigationKey={route} />);
    });
    expect(chatRenders).toBe(1);
    await act(() => renderChat());
    expect(animates).toBe(false);
    await paintPendingFrame();
    await paintPendingFrame();
    expect(chatRenders).toBe(2);
    await act(() => renderChat());
    expect(animates).toBe(true);
  });
});

describe("usePanelPresence", () => {
  it("opening and switching tabs each draw once and a second close keeps the latest tab", async () => {
    vi.useFakeTimers();
    const view = (value: string | null) => (
      <PresenceProbe
        open={value !== null}
        value={value}
        animated
        scopeKey="one"
        exitDurationMs={120}
      />
    );
    await act(() => {
      renderer = create(view(null));
    });
    const before = presenceRenders;
    await act(() => renderer?.update(view("files")));
    expect(observedPresence.at(-1)).toEqual({ present: true, value: "files" });
    expect.soft(presenceRenders - before).toBe(1);
    await act(() => renderer?.update(view("diff")));
    expect.soft(presenceRenders - before).toBe(2);
    await act(() => renderer?.update(view(null)));
    expect(observedPresence.at(-1)).toEqual({ present: true, value: "diff" });
    await act(() => {
      vi.advanceTimersByTime(60);
    });
    await act(() => renderer?.update(view("preview")));
    await act(() => renderer?.update(view(null)));
    await act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(observedPresence.at(-1)).toEqual({ present: true, value: "preview" });
    await act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(observedPresence.at(-1)).toEqual({ present: false, value: null });
  });

  it("retains closing content until the exit duration finishes, then unmounts", async () => {
    vi.useFakeTimers();
    await act(() => {
      renderer = create(
        <PresenceProbe open value="diff" animated scopeKey="thread-1" exitDurationMs={120} />,
      );
    });
    expect(observedPresence.at(-1)).toEqual({ present: true, value: "diff" });

    await act(() => {
      renderer?.update(
        <PresenceProbe
          open={false}
          value={null}
          animated
          scopeKey="thread-1"
          exitDurationMs={120}
        />,
      );
    });
    expect(observedPresence.at(-1)).toEqual({ present: true, value: "diff" });

    await act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(observedPresence.at(-1)).toEqual({ present: false, value: null });
  });

  it("unmounts immediately when closing across a thread switch or without animation", async () => {
    vi.useFakeTimers();
    await act(() => {
      renderer = create(
        <PresenceProbe open value="diff" animated scopeKey="thread-1" exitDurationMs={120} />,
      );
    });
    await act(() => {
      renderer?.update(
        <PresenceProbe
          open={false}
          value={null}
          animated
          scopeKey="thread-2"
          exitDurationMs={120}
        />,
      );
    });
    expect(observedPresence.at(-1)).toEqual({ present: false, value: null });

    await act(() => {
      renderer?.update(
        <PresenceProbe
          open
          value="files"
          animated={false}
          scopeKey="thread-2"
          exitDurationMs={120}
        />,
      );
    });
    await act(() => {
      renderer?.update(
        <PresenceProbe
          open={false}
          value={null}
          animated={false}
          scopeKey="thread-2"
          exitDurationMs={120}
        />,
      );
    });
    expect(observedPresence.at(-1)).toEqual({ present: false, value: null });
  });
});
