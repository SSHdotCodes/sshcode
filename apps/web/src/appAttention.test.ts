// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appHasAttention, installAppAttentionMotionPause, motionResumed } from "./appAttention";

function fakeAnimation(iterations: number) {
  const animation = {
    playState: "running" as AnimationPlayState,
    effect: { getTiming: () => ({ iterations }) },
    pause: vi.fn(() => {
      animation.playState = "paused";
    }),
    play: vi.fn(() => {
      animation.playState = "running";
    }),
  };
  return animation;
}

function stubAnimations(animations: ReadonlyArray<ReturnType<typeof fakeAnimation>>) {
  Object.defineProperty(document, "getAnimations", {
    configurable: true,
    value: () => animations,
  });
}

describe("app attention", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, "getAnimations");
  });

  it("holds endless animations while another app is in front and resumes them on focus", () => {
    const shimmer = fakeAnimation(Infinity);
    const fadeIn = fakeAnimation(1);
    stubAnimations([shimmer, fadeIn]);
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const dispose = installAppAttentionMotionPause();
    expect(shimmer.pause).not.toHaveBeenCalled();

    focused.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    expect(shimmer.playState).toBe("paused");
    // A block fading in behind another app still reaches full opacity.
    expect(fadeIn.pause).not.toHaveBeenCalled();

    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    expect(shimmer.playState).toBe("running");
    dispose();
  });

  it("leaves an animation that ended while held ended", () => {
    const shimmer = fakeAnimation(Infinity);
    stubAnimations([shimmer]);
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const dispose = installAppAttentionMotionPause();
    expect(shimmer.playState).toBe("paused");

    // Its row stopped working: the style went away and cancelled the animation.
    shimmer.playState = "idle";
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    expect(shimmer.play).not.toHaveBeenCalled();
    dispose();
  });

  it("rests a window nobody touched for five minutes, until the first input", () => {
    vi.useFakeTimers();
    try {
      const shimmer = fakeAnimation(Infinity);
      stubAnimations([shimmer]);
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      const dispose = installAppAttentionMotionPause();

      vi.advanceTimersByTime(4 * 60_000);
      window.dispatchEvent(new Event("pointermove"));
      vi.advanceTimersByTime(4 * 60_000);
      expect(shimmer.playState).toBe("running");

      vi.advanceTimersByTime(60_000);
      expect(shimmer.playState).toBe("paused");
      expect(appHasAttention()).toBe(false);

      window.dispatchEvent(new Event("keydown"));
      expect(shimmer.playState).toBe("running");
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a hidden window as unattended even when it holds focus", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    expect(appHasAttention()).toBe(false);
  });

  it("stays attended while the in-app browser has focus", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const webview = document.createElement("webview");
    webview.tabIndex = 0;
    document.body.append(webview);
    webview.focus();
    expect(appHasAttention()).toBe(true);
    webview.remove();
  });

  it("holds a loop that comes into view while another app is in front", () => {
    vi.useFakeTimers();
    try {
      // CSS paused it out of view, so losing focus had nothing to hold.
      const spinner = fakeAnimation(Infinity);
      spinner.playState = "paused";
      stubAnimations([spinner]);
      const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const dispose = installAppAttentionMotionPause();

      spinner.playState = "running";
      motionResumed();
      vi.advanceTimersByTime(1_000);
      expect(spinner.pause).toHaveBeenCalledOnce();

      focused.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      expect(spinner.play).toHaveBeenCalledOnce();
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves the loops of working chats 30 times a second, in step with each other", async () => {
    vi.useFakeTimers();
    try {
      const loop = (animationName: string, startTime: number, duration: number) => {
        const timing = { iterations: Infinity, duration, easing: "linear" };
        const animation = {
          ...fakeAnimation(Infinity),
          animationName,
          startTime,
          effect: {
            getTiming: () => timing,
            updateTiming: (next: Partial<typeof timing>) => Object.assign(timing, next),
          },
        };
        return { animation, timing };
      };
      const glow = loop("row-glow-breathe", 1011, 4000);
      const sway = loop("aura-sway", 1490, 8100);
      const sheen = loop("aura-sheen", 1011, 9700);
      const other = loop("spin", 1011, 1000);
      stubAnimations([glow, sway, sheen, other].map(({ animation }) => animation));
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      const dispose = installAppAttentionMotionPause();
      document.dispatchEvent(
        Object.assign(new Event("animationstart"), { animationName: "row-glow-breathe" }),
      );
      vi.advanceTimersByTime(1_000);

      expect(glow.timing.easing).toBe("steps(120)");
      expect(sway.timing.easing).toBe("steps(243)");
      const step = 1000 / 30;
      const offStep = (time: number) => Math.abs(time / step - Math.round(time / step));
      expect(offStep(glow.animation.startTime)).toBeLessThan(0.001);
      expect(offStep(sway.animation.startTime)).toBeLessThan(0.001);
      expect(Math.abs(glow.animation.startTime - 1011)).toBeLessThanOrEqual(step / 2);
      // A sheen crosses fast and then rests; other loops are not the working chats'.
      expect(sheen.timing.easing).toBe("linear");
      expect(other.timing.easing).toBe("linear");

      // A resumed loop gets a new start time with the next frame, and joins the others again.
      let started = () => {};
      const resumed = Object.assign(glow.animation, {
        startTime: null as number | null,
        pending: true,
        ready: new Promise<void>((resolve) => (started = resolve)),
      });
      motionResumed();
      vi.advanceTimersByTime(1_000);
      Object.assign(resumed, { startTime: 5_005, pending: false });
      started();
      await resumed.ready;
      vi.advanceTimersByTime(1_000);
      expect(offStep(resumed.startTime!)).toBeLessThan(0.001);
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
