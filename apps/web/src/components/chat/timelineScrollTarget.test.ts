import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createComposerScrollGestureState,
  recordComposerScrollGestureEvent,
} from "./composerScrollGesture";
import {
  createUpwardScrollDetector,
  createUpwardWheelIntent,
  isLongTimelineJump,
  isLongTimelineJumpOffset,
  isTimelineScrollTarget,
} from "./timelineScrollTarget";

class ScrollElement extends EventTarget {
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  overflowY = "visible";
  overscrollBehaviorY = "auto";

  constructor(readonly parentElement: ScrollElement | null = null) {
    super();
  }

  contains(target: ScrollElement): boolean {
    return (
      target === this || (target.parentElement !== null && this.contains(target.parentElement))
    );
  }
}

function targetsTimeline(target: EventTarget | null, timeline: ScrollElement, deltaY: number) {
  return isTimelineScrollTarget(target, timeline as unknown as HTMLElement, deltaY);
}

function setup() {
  const timeline = Object.assign(new ScrollElement(), {
    overflowY: "auto",
    scrollHeight: 1500,
    clientHeight: 500,
    scrollTop: 1000,
  });
  const group = Object.assign(new ScrollElement(timeline), {
    overflowY: "auto",
    scrollHeight: 300,
    scrollTop: 80,
  });
  return { timeline, group, content: new ScrollElement(group) };
}

beforeEach(() => {
  vi.stubGlobal("Element", ScrollElement);
  vi.stubGlobal("getComputedStyle", (element: ScrollElement) => element);
});
afterEach(() => vi.unstubAllGlobals());

describe("timeline scroll targets", () => {
  it.each([-30, 30])("keeps a nested tool group's scroll out of the timeline: %i", (deltaY) => {
    const { timeline, group, content } = setup();
    expect(targetsTimeline(content, timeline, deltaY)).toBe(false);
    expect(targetsTimeline(group, timeline, deltaY)).toBe(false);
  });

  it.each([
    { scrollTop: 0, deltaY: -30 },
    { scrollTop: 200, deltaY: 30 },
  ])("allows chaining only past the matching edge: %j", ({ scrollTop, deltaY }) => {
    const { timeline, group, content } = setup();
    group.scrollTop = scrollTop;
    expect(targetsTimeline(content, timeline, deltaY)).toBe(true);
    expect(targetsTimeline(content, timeline, -deltaY)).toBe(false);
  });

  it.each(["contain", "none"])("respects overscroll-y %s at either edge", (overscrollBehaviorY) => {
    const { timeline, group, content } = setup();
    group.overscrollBehaviorY = overscrollBehaviorY;
    group.scrollTop = 0;
    expect(targetsTimeline(content, timeline, -30)).toBe(false);
    group.scrollTop = 200;
    expect(targetsTimeline(content, timeline, 30)).toBe(false);
    group.scrollTop = 0;
    group.scrollHeight = group.clientHeight;
    expect(targetsTimeline(content, timeline, 30)).toBe(false);
  });

  it("checks nested results even when the tool group cannot scroll", () => {
    const { timeline, group } = setup();
    group.scrollTop = 0;
    group.scrollHeight = group.clientHeight;
    const result = Object.assign(new ScrollElement(group), {
      overflowY: "scroll",
      scrollHeight: 300,
      scrollTop: 0.25,
    });
    expect(targetsTimeline(new ScrollElement(result), timeline, -30)).toBe(false);
    result.scrollTop = 0;
    expect(targetsTimeline(result, timeline, -30)).toBe(true);
  });

  it("checks an outer group when an inner result reaches its edge", () => {
    const { timeline, group } = setup();
    const result = Object.assign(new ScrollElement(group), { overflowY: "auto" });
    expect(targetsTimeline(result, timeline, -30)).toBe(false);
    group.scrollTop = 0;
    expect(targetsTimeline(result, timeline, -30)).toBe(true);
  });

  it.each(["visible", "hidden", "clip"])("ignores overflow-y %s", (overflowY) => {
    const { timeline, group, content } = setup();
    group.overflowY = overflowY;
    expect(targetsTimeline(content, timeline, -30)).toBe(true);
  });

  it("allows ordinary message content and the outer viewport", () => {
    const { timeline } = setup();
    expect(targetsTimeline(new ScrollElement(timeline), timeline, -30)).toBe(true);
    expect(targetsTimeline(timeline, timeline, 30)).toBe(true);
  });

  it("rejects outside targets, non-elements, and horizontal-only scrolling", () => {
    const { timeline, content } = setup();
    expect(targetsTimeline(new ScrollElement(), timeline, -30)).toBe(false);
    expect(targetsTimeline(new EventTarget(), timeline, -30)).toBe(false);
    expect(targetsTimeline(null, timeline, -30)).toBe(false);
    expect(targetsTimeline(content, timeline, 0)).toBe(false);
  });

  it("does not accumulate nested scrolling toward composer collapse", () => {
    const { timeline, group, content } = setup();
    const state = createComposerScrollGestureState();
    const record = (target: ScrollElement, now: number, deltaPx: number) =>
      recordComposerScrollGestureEvent(state, {
        now,
        deltaPx,
        collapseThresholdPx: 24,
        collapseEligible: targetsTimeline(target, timeline, -deltaPx),
        canScrollInGestureDirection: timeline.scrollTop > 0,
        scrollsTowardLogicalEnd: false,
      });

    expect(record(timeline, 0, 20)).toBe(false);
    expect(record(content, 20, 30)).toBe(false);
    group.scrollTop = 0;
    expect(record(content, 40, 10)).toBe(false);
    expect(record(content, 60, 14)).toBe(true);
  });
});

describe("timeline scroll follow opt-out", () => {
  const reader = { readerInput: () => true };

  it("detects iframe-only upward scrolling after following streaming content", () => {
    const scrolledUp = createUpwardScrollDetector({ top: 1000, height: 1500 });
    expect(scrolledUp({ top: 1000, height: 1800, ...reader })).toBe(false);
    expect(scrolledUp({ top: 1300, height: 1800, ...reader })).toBe(false);
    expect(scrolledUp({ top: 1200, height: 1700, ...reader })).toBe(false);

    // Sandboxed frames deliver no wheel or touch event to the parent timeline.
    expect(scrolledUp({ top: 1199.5, height: 1700, ...reader })).toBe(false);
    expect(scrolledUp({ top: 1199, height: 1700, ...reader })).toBe(false);
    expect(scrolledUp({ top: 1198.5, height: 1700, ...reader })).toBe(true);
  });

  it("preserves upward new-turn positioning, then detects the reader leaving that anchor", () => {
    const scrolledUp = createUpwardScrollDetector({ top: 1400, height: 2400 });
    // The caller must distinguish its animated positioning from iframe scroll chaining.
    const positioning = { top: 1200, height: 2400, programmatic: true, ...reader };
    expect(scrolledUp(positioning)).toBe(false);
    expect(scrolledUp({ ...positioning, top: 1100 })).toBe(false);

    expect(scrolledUp({ top: 1100, height: 2400, ...reader })).toBe(false);
    expect(scrolledUp({ top: 950, height: 2400, ...reader })).toBe(true);
  });

  it("ignores the browser pulling the timeline up while rows re-measure", () => {
    // Scroll events recorded in the QA sandbox while following a send: the
    // content shrank for a few frames under a smooth follow scroll, and the
    // browser later moved the scroll back to that shrink's clamp, with no
    // reader input. At turn end the same happens as the working rows collapse.
    const noReader = { readerInput: () => false };
    const scrolledUp = createUpwardScrollDetector({ top: 1863, height: 2777 });
    expect(scrolledUp({ top: 1864, height: 2702, ...noReader })).toBe(false);
    expect(scrolledUp({ top: 1970, height: 2777, ...noReader })).toBe(false);
    expect(scrolledUp({ top: 1954, height: 2777, ...noReader })).toBe(false);
    expect(scrolledUp({ top: 1720, height: 2793, ...noReader })).toBe(false);

    // The same movement chained out of a hovered or focused frame is the reader's.
    const chained = createUpwardScrollDetector({ top: 1970, height: 2777 });
    expect(chained({ top: 1954, height: 2777, ...reader })).toBe(true);
  });
});

describe("createUpwardWheelIntent", () => {
  const wheel = (deltaY: number, timeStamp: number, deltaMode = 0) => ({
    deltaY,
    deltaMode,
    timeStamp,
  });

  it("ignores a brush of the trackpad but breaks on a real upward swipe", () => {
    const intent = createUpwardWheelIntent();
    expect(intent(wheel(-2, 0))).toBe(false);
    expect(intent(wheel(-3, 16))).toBe(false);
    // A swipe keeps adding up within the window.
    expect(intent(wheel(-12, 32))).toBe(false);
    expect(intent(wheel(-10, 48))).toBe(true);
  });

  it("breaks on the first event of a mouse notch or a line-mode wheel", () => {
    expect(createUpwardWheelIntent()(wheel(-100, 0))).toBe(true);
    expect(createUpwardWheelIntent()(wheel(-1, 0, 1))).toBe(true);
  });

  it("starts over after a pause or a downward wheel", () => {
    const intent = createUpwardWheelIntent();
    expect(intent(wheel(-20, 0))).toBe(false);
    expect(intent(wheel(-20, 900))).toBe(false);
    expect(intent(wheel(4, 910))).toBe(false);
    expect(intent(wheel(-20, 920))).toBe(false);
    expect(intent(wheel(-4, 930))).toBe(true);
  });
});

describe("isLongTimelineJump", () => {
  const makeState = (overrides: Record<string, unknown> = {}) =>
    ({
      scroll: 0,
      scrollLength: 800,
      contentLength: 100_000,
      data: Array.from({ length: 100 }),
      positionAtIndex: (index: number) => (index < 100 ? index * 1_000 : undefined),
      ...overrides,
    }) as never;

  it("keeps short scrolls smooth and jumps directly over long distances", () => {
    expect(isLongTimelineJump(makeState({ scroll: 97_000 }))).toBe(false);
    expect(isLongTimelineJump(makeState({ scroll: 10_000 }))).toBe(true);
    expect(isLongTimelineJump(makeState({ scroll: 10_000 }), 12)).toBe(false);
    expect(isLongTimelineJump(makeState({ scroll: 90_000 }), 2)).toBe(true);
  });

  it("skips the animation across a gap even when the rows are only two screens apart", () => {
    const gaps = [{ rowIndex: 12 }];
    const older = makeState({ scroll: 10_000, start: 10 });
    const newer = makeState({ scroll: 13_000, start: 13 });
    expect(isLongTimelineJump(older, 11, gaps)).toBe(false);
    expect(isLongTimelineJump(older, 12, gaps)).toBe(true);
    expect(isLongTimelineJump(newer, 12, gaps)).toBe(false);
    expect(isLongTimelineJump(newer, 11, gaps)).toBe(true);
  });

  it("treats a newly appended tail row without a measured position as jumping to the end", () => {
    expect(isLongTimelineJump(makeState({ scroll: 1_000 }), 100)).toBe(true);
    expect(isLongTimelineJump(makeState({ scroll: 98_500 }), 100)).toBe(false);
  });

  it("checks explicit target offsets against the viewport height", () => {
    expect(isLongTimelineJumpOffset({ scroll: 10_000, scrollLength: 800 }, 8_000)).toBe(false);
    expect(isLongTimelineJumpOffset({ scroll: 50_000, scrollLength: 800 }, 80)).toBe(true);
  });
});
