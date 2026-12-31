// @vitest-environment jsdom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { createHarnessMascotPlayer } from "@t3tools/shared/harnessMascots";
import {
  HarnessMascot,
  HarnessMascotAgentId,
  HarnessMascotDriver,
  preloadHarnessMascot,
} from "./HarnessMascot";

beforeAll(() =>
  Promise.all(
    [
      "claude",
      "codex",
      "grok",
      "muse",
      "cursor",
      "opencode",
      "pi",
      "gemini",
      "kimi",
      "mistral",
      "acp",
      "devin",
    ].map((id) => preloadHarnessMascot(id as Parameters<typeof preloadHarnessMascot>[0])),
  ),
);

let root: Root;
let host: HTMLDivElement;
let intersect: (visible: boolean) => void;
let reduced = false;
let motionChanged: () => void;
let hidden = false;
let focused = true;

/** What the compositor does with the sheets, on the tests' clock. */
class PlayedSheet {
  static running = new Set<PlayedSheet>();
  private at = 0;
  private since: number | null = performance.now();
  constructor(
    readonly sheet: Element,
    readonly keyframes: ReadonlyArray<Keyframe>,
    readonly timing: { duration: number; iterations: number },
  ) {
    PlayedSheet.running.add(this);
  }
  get currentTime() {
    return this.at + (this.since === null ? 0 : performance.now() - this.since);
  }
  set currentTime(at: number) {
    this.at = at;
    if (this.since !== null) this.since = performance.now();
  }
  pause() {
    // Pausing even a cancelled Web Animation puts it back on the document timeline.
    played.set(this.sheet, this);
    this.at = this.currentTime;
    this.since = null;
    PlayedSheet.running.delete(this);
  }
  cancel() {
    this.pause();
    if (played.get(this.sheet) === this) played.delete(this.sheet);
  }
  place() {
    const { duration, iterations } = this.timing;
    const over = this.currentTime >= duration * iterations;
    const progress = over ? 1 : (this.currentTime % duration) / duration;
    return String(this.keyframes.findLast(({ offset }) => offset! <= progress)!.transform);
  }
}
const played = new Map<Element, PlayedSheet>();

beforeEach(() => {
  PlayedSheet.running.clear();
  played.clear();
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value(this: Element, keyframes: Keyframe[], timing: { duration: number; iterations: number }) {
      const animation = new PlayedSheet(this, keyframes, timing);
      played.set(this, animation);
      return animation;
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(Math, "random").mockReturnValue(0);
  hidden = false;
  focused = true;
  reduced = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return reduced;
    },
    addEventListener: (_: string, listener: () => void) => {
      motionChanged = listener;
    },
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = (visible) => callback([{ isIntersecting: visible }]);
      }
      observe() {
        intersect(true);
      }
      disconnect() {}
    },
  );
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(HTMLElement.prototype, "animate");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sprite = () => host.querySelector<HTMLSpanElement>("[data-harness-mascot-sheet]")!;
const sheet = () => sprite().style.backgroundImage;
const place = () => played.get(sprite())?.place() ?? sprite().style.transform;

it("keeps working cards on the Board's 30 Hz steps without drifting over successive loops", async () => {
  await act(async () =>
    root.render(<HarnessMascot id="acp" state="working" size={17} workingCard />),
  );
  const { keyframes, timing } = played.get(sprite())!;
  // An 820 ms loop takes 24.6 steps. Rounding the whole loop would lose time on every repeat.
  const step = 1000 / 30;
  const player = createHarnessMascotPlayer("acp", { random: () => 0 });
  for (const key of keyframes) {
    const ticks = (key.offset! * timing.duration) / step;
    expect(ticks).toBeCloseTo(Math.round(ticks));
  }
  for (let ms = 0; ms < 10_000; ms += 10) {
    const frame = player.frame("working", ms);
    if (frame.nextMs > step / 2 && frame.durations[frame.index]! - frame.nextMs > step / 2) {
      const [x, y] = place()
        .match(/-?[\d.]+(?=px)/g)!
        .map(Number);
      expect(Math.abs(x!)).toBe(frame.column * 17);
      expect(Math.abs(y!)).toBe(frame.row * 17);
    }
    act(() => vi.advanceTimersByTime(10));
  }
});

it("releases the animated sheet when a chat leaves the window", async () => {
  await act(async () => root.render(<HarnessMascot driver="codex" state="working" />));
  const element = sprite();
  expect(played.has(element)).toBe(true);
  act(() => root.render(null));
  expect(played.has(element)).toBe(false);
});

it("uses only visible time for idle drift and stops scheduling offscreen", async () => {
  await act(async () => root.render(<HarnessMascot driver="claudeAgent" />));
  const first = sheet();
  act(() => vi.advanceTimersByTime(10_000));
  act(() => intersect(false));
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(120_000));
  expect(sheet()).toBe(first);
  act(() => intersect(true));
  act(() => vi.advanceTimersByTime(9999));
  expect(sheet()).toBe(first);
  act(() => vi.advanceTimersByTime(2));
  expect(sheet()).not.toBe(first);
  act(() => {
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("holds a long idle pose without asking the compositor for frames between poses", async () => {
  await act(async () => root.render(<HarnessMascot driver="codex" state="idle" />));
  const first = place();
  const { nextMs } = createHarnessMascotPlayer("codex").frame("idle", 0);
  expect(PlayedSheet.running.size).toBe(0);
  act(() => vi.advanceTimersByTime(nextMs - 1));
  expect(place()).toBe(first);
  act(() => intersect(false));
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(10_000));
  act(() => intersect(true));
  expect(place()).toBe(first);
  act(() => vi.advanceTimersByTime(1));
  expect(place()).not.toBe(first);
  expect(PlayedSheet.running.size).toBe(0);
});

it("plays its frames without a render for each", async () => {
  let renders = 0;
  await act(async () =>
    root.render(
      <Profiler id="mascot" onRender={() => renders++}>
        <HarnessMascot driver="codex" state="working" size={48} />
      </Profiler>,
    ),
  );
  renders = 0;
  const places = new Set<string>();
  let moves = 0;
  let last = place();
  for (let ms = 0; ms < 60_000; ms += 20) {
    act(() => vi.advanceTimersByTime(20));
    const now = place();
    if (now !== last) moves++;
    places.add((last = now));
  }
  expect(moves).toBeGreaterThan(60);
  expect(places.size).toBeGreaterThan(3);
  // A render brings another sheet, never the next frame of the same one.
  expect(renders).toBeLessThan(moves / 20);

  // Another size or a still picture still lands on whole frames.
  act(() => root.render(<HarnessMascot driver="codex" state="working" size={24} still />));
  const [x = Number.NaN] =
    /-?[\d.]+/.exec(sprite().style.transform.replace("translate3d(", "")) ?? [];
  expect(Number(x) % 24).toBeCloseTo(0);
});

it("leaves its frames to the compositor instead of a timer for each", async () => {
  await act(async () =>
    root.render(<HarnessMascot driver="claudeAgent" state="working" size={48} />),
  );
  const timers = vi.spyOn(globalThis, "setTimeout");
  let moves = 0;
  let last = place();
  for (let ms = 0; ms < 30_000; ms += 20) {
    act(() => vi.advanceTimersByTime(20));
    if (place() !== last) moves++;
    last = place();
  }
  expect(moves).toBeGreaterThan(100);
  // Each timer that moves the sheet has the main thread draw the window again.
  expect(timers.mock.calls.length).toBeLessThan(moves / 10);
});

it("shows every frame for as long as the player's own clock does", async () => {
  await act(async () => root.render(<HarnessMascot driver="claudeAgent" state="done" size={36} />));
  const player = createHarnessMascotPlayer("claude");
  let same = 0;
  for (let ms = 0; ms < 12_000; ms += 10) {
    const wanted = player.frame("done", ms);
    const [x, y] = place()
      .match(/-?[\d.]+(?=px)/g)!
      .map((value) => Math.abs(Number(value)) / 36);
    // A frame may come up to one timer tick away from its moment, never at another place.
    if (sheet().includes(wanted.file) && x === wanted.column && y === wanted.row) same++;
    act(() => vi.advanceTimersByTime(10));
  }
  expect(same / 1200).toBeGreaterThan(0.95);
});

it("goes on from the frame it stopped at when it changes size, also while held", async () => {
  const render = (size: number) => <HarnessMascot driver="codex" state="working" size={size} />;
  await act(async () => root.render(render(48)));
  act(() => vi.advanceTimersByTime(1_300));
  const inUnits = (size: number) =>
    place()
      .match(/-?[\d.]+(?=px)/g)!
      .map((value) => Number(value) / size);
  const before = inUnits(48);
  expect(before).not.toEqual([-0, -0]);
  act(() => root.render(render(24)));
  expect(inUnits(24)).toEqual(before);
  act(() => {
    focused = false;
    window.dispatchEvent(new Event("blur"));
  });
  act(() => vi.advanceTimersByTime(5_000));
  act(() => root.render(render(96)));
  expect(inUnits(96)).toEqual(before);
  expect(PlayedSheet.running.size).toBe(0);
});

it("stops drawing frames while another app is in front and resumes on focus", async () => {
  await act(async () => root.render(<HarnessMascot driver="claudeAgent" />));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  expect(PlayedSheet.running.size).toBe(1);
  act(() => {
    focused = false;
    window.dispatchEvent(new Event("blur"));
  });
  expect(vi.getTimerCount()).toBe(0);
  expect(PlayedSheet.running.size).toBe(0);
  act(() => {
    focused = true;
    window.dispatchEvent(new Event("focus"));
  });
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  expect(PlayedSheet.running.size).toBe(1);
});

it("retains variant history across turn transitions and freezes reduced motion", async () => {
  await act(async () => root.render(<HarnessMascot driver="grok" state="done" />));
  const first = sheet();
  act(() => root.render(<HarnessMascot driver="grok" state="working" />));
  act(() => root.render(<HarnessMascot driver="grok" state="done" />));
  expect(sheet()).not.toBe(first);
  act(() => {
    reduced = true;
    motionChanged();
  });
  const poster = sheet();
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(120_000));
  expect(sheet()).toBe(poster);
  act(() => root.render(<HarnessMascot driver="grok" state="idea" still />));
  expect(sheet()).toContain("grok-idea.webp");
});

it.each([
  ["cursor", null, "cursor"],
  ["opencode", null, "opencode"],
  ["pi", null, "pi"],
  ["antigravity", null, "gemini"],
  ["acpRegistry", "kimi", "kimi"],
  ["acpRegistry", "devin", "devin"],
  ["acpRegistry", "mistral-vibe", "mistral"],
  ["acpRegistry", "future-agent", "acp"],
])("animates %s/%s and settles its celebration into idle", async (driver, agentId, id) => {
  await act(async () =>
    root.render(<HarnessMascot driver={driver} agentId={agentId} state="done" />),
  );
  expect(sheet()).toContain(`${id}-done.webp`);
  const initial = place();
  act(() => vi.advanceTimersByTime(151));
  expect(place()).not.toBe(initial);
  act(() => vi.advanceTimersByTime(4000));
  expect(sheet()).toContain(`${id}-idle.webp`);
});

it("inherits ACP identity, remounts on agent changes and isolates explicit drivers", async () => {
  const render = (agentId: string, explicit = false) => (
    <HarnessMascotDriver value="acpRegistry">
      <HarnessMascotAgentId value={agentId}>
        <HarnessMascot driver={explicit ? "acpRegistry" : undefined} state="working" />
      </HarnessMascotAgentId>
    </HarnessMascotDriver>
  );
  await act(async () => root.render(render("kimi")));
  expect(sheet()).toContain("kimi-working.webp");
  act(() => vi.advanceTimersByTime(500));
  await act(async () => root.render(render("mistral-vibe")));
  expect(sheet()).toContain("mistral-working.webp");
  expect(PlayedSheet.running.size).toBe(1);
  await act(async () => root.render(render("kimi", true)));
  expect(sheet()).toContain("acp-working.webp");
  act(() => root.render(<HarnessMascot driver={null} />));
  expect(host.innerHTML).toBe("");
  expect(PlayedSheet.running.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
