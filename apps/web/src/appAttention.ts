/** A window nobody has touched this long is likely left open, as overnight beside working agents. */
const LEFT_ALONE_MS = 5 * 60_000;
const INPUTS = ["pointermove", "pointerdown", "wheel", "keydown"] as const;

let lastInputAt = 0;
let leftAlone = false;
const aloneListeners = new Set<() => void>();

function setLeftAlone(next: boolean) {
  if (leftAlone === next) return;
  leftAlone = next;
  for (const listener of aloneListeners) listener();
}

/** One timer that only re-arms, so input costs a clock read and an idle window nothing. */
function watchInput(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms: number) => {
    timer = setTimeout(() => {
      const quiet = performance.now() - lastInputAt;
      timer = undefined;
      if (quiet < LEFT_ALONE_MS) wait(LEFT_ALONE_MS - quiet);
      else setLeftAlone(true);
    }, ms);
  };
  const onInput = () => {
    lastInputAt = performance.now();
    setLeftAlone(false);
    if (timer === undefined) wait(LEFT_ALONE_MS);
  };
  onInput();
  // Coming back to the window counts too, before anything in it is touched.
  const events = [...INPUTS, "focus"] as const;
  for (const event of events)
    window.addEventListener(event, onInput, { capture: true, passive: true });
  return () => {
    clearTimeout(timer);
    leftAlone = false;
    for (const event of events) window.removeEventListener(event, onInput, { capture: true });
  };
}

/** A webview stays the active element when a different window comes to the front. */
export function appWindowHasFocus(): boolean {
  return (
    document.visibilityState === "visible" &&
    (window.desktopBridge?.windowFocus?.get() ?? document.hasFocus())
  );
}

/**
 * Whether anyone can be watching the window. Decorative motion (working shimmers, badge
 * dabs, mascot sprites) runs only while it is visible, focused and used now and then: an
 * endless animation keeps Chromium drawing frames at the display's rate even with another app
 * in front or nobody there.
 */
export function appHasAttention(): boolean {
  if (document.hidden) return false;
  if (document.hasFocus()) return !leftAlone;
  // The in-app browser's <webview> takes focus from this document; it is still our window.
  return (
    document.activeElement?.tagName === "WEBVIEW" &&
    (window.desktopBridge?.windowFocus?.get() ?? true)
  );
}

export function subscribeAppAttention(listener: () => void): () => void {
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  document.addEventListener("visibilitychange", listener);
  aloneListeners.add(listener);
  // While the browser panel has the focus, only the app's own window tells that it left the front.
  const stopNative = window.desktopBridge?.windowFocus?.subscribe(listener);
  return () => {
    stopNative?.();
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
    document.removeEventListener("visibilitychange", listener);
    aloneListeners.delete(listener);
  };
}

function isEndless(animation: Animation): boolean {
  return animation.effect?.getTiming().iterations === Infinity;
}

/**
 * The loops that play while agents work: chat auras, the list's glow and spinner, live marks, the
 * board's badges and paint strokes.
 * A sheen, a meteor and lightning move fast, but rest for most of their loop.
 */
const WORKING_MOTION =
  /^(aura-(?!sheen|meteor|flash|strike)|row-glow-|working-strip|live-(status|activity)-|session-box-(dab|wet-paint)$)/;
/** At this rate a step moves these loops two pixels at most, usually less than one. */
export const MOTION_STEP_MS = 1000 / 30;

export function motionStep(time: number) {
  return Math.round(time / MOTION_STEP_MS) * MOTION_STEP_MS;
}

/**
 * Moves a working loop 30 times a second, on steps it shares with every other one. Left alone
 * each draws at the display's rate, up to 120 times a second for as long as an agent works, and
 * two that move in far corners redraw the whole window. The curve stays the loop's own.
 */
function pace(animation: Animation) {
  if (!("animationName" in animation)) return;
  const name = String(animation.animationName);
  if (!WORKING_MOTION.test(name)) return;
  const { effect, startTime } = animation;
  // Let go within the last frame: it gets its start time with the next one.
  if (animation.pending) animation.ready.then(motionResumed, () => {});
  if (effect === null || typeof startTime !== "number" || !isEndless(animation)) return;
  const { duration, easing } = effect.getTiming();
  const steps = `steps(${Math.max(1, Math.round(Number(duration) / MOTION_STEP_MS))})`;
  // Strips already step once per picture. Stepping twice can skip a picture on rounding.
  if (name !== "working-strip" && name !== "session-box-wet-paint" && easing !== steps)
    effect.updateTiming({ easing: steps });
  const shared = motionStep(startTime);
  if (Math.abs(shared - startTime) > 0.1) animation.startTime = shared;
}

/** Holds or paces every loop as `installAppAttentionMotionPause` now wants it. */
let settleMotion: (() => void) | undefined;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * Call when a loop may have gone on because its CSS play state changed, which no event reports:
 * one that comes into view is held if nobody is watching, else moves in step with the others.
 */
export function motionResumed() {
  if (settleMotion === undefined || settleTimer !== undefined) return;
  settleTimer = setTimeout(() => {
    settleTimer = undefined;
    settleMotion?.();
  }, 200);
}

/**
 * Holds endless animations (working shimmers, badge dabs, bolt glows) while nobody can be
 * watching and resumes them on focus. One-shot animations keep running: a block fading in
 * as a reply streams must still reach full opacity behind another app.
 */
export function installAppAttentionMotionPause(): () => void {
  if (typeof document.getAnimations !== "function") return () => {};
  const held = new Set<Animation>();
  const hold = (animation: Animation) => {
    // CSS owns both window and row visibility for these loops. Calling play()
    // once overrides later CSS pauses when a row finishes or scrolls away.
    if (
      "animationName" in animation &&
      /^(aura-|row-glow-|live-(status|activity)-)/.test(String(animation.animationName))
    )
      return;
    if (animation.playState !== "running" || !isEndless(animation)) return;
    animation.pause();
    held.add(animation);
  };
  // Animations that start while unattended (a chat begins working) are held as they start.
  const holdStarted = (event: AnimationEvent) => {
    if (!(event.target instanceof Element)) return;
    // One whose row left the page is idle for good, and keeping it would keep that row in memory
    // until somebody comes back: all night beside working agents.
    for (const animation of held) if (animation.playState === "idle") held.delete(animation);
    for (const animation of event.target.getAnimations({ subtree: true })) {
      if ("animationName" in animation && animation.animationName === event.animationName) {
        hold(animation);
      }
    }
  };
  const paceStarted = (event: AnimationEvent) => {
    if (WORKING_MOTION.test(event.animationName)) motionResumed();
  };
  document.addEventListener("animationstart", paceStarted, true);
  let attended = true;
  const sync = () => {
    const next = appHasAttention();
    if (next === attended) return;
    attended = next;
    document.documentElement.toggleAttribute("data-live-motion-paused", !next);
    if (!next) {
      for (const animation of document.getAnimations()) hold(animation);
      document.addEventListener("animationstart", holdStarted, true);
      return;
    }
    document.removeEventListener("animationstart", holdStarted, true);
    // An animation whose element left the page or lost its style is idle; leave it ended.
    for (const animation of held) if (animation.playState === "paused") animation.play();
    held.clear();
    motionResumed();
  };
  settleMotion = () => {
    for (const animation of document.getAnimations()) (attended ? pace : hold)(animation);
  };
  sync();
  const unsubscribe = subscribeAppAttention(sync);
  const stopWatchingInput = watchInput();
  return () => {
    unsubscribe();
    stopWatchingInput();
    document.documentElement.removeAttribute("data-live-motion-paused");
    document.removeEventListener("animationstart", paceStarted, true);
    settleMotion = undefined;
    clearTimeout(settleTimer);
    settleTimer = undefined;
    document.removeEventListener("animationstart", holdStarted, true);
    for (const animation of held) if (animation.playState === "paused") animation.play();
    held.clear();
  };
}
