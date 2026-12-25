/**
 * One timer for everything in the window that counts seconds, so a list of running agents
 * wakes the computer once a second and not once per label. Nobody reads a clock in a hidden
 * window: the timer rests there, and every label is brought up to date as the window is shown.
 */
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

const isHidden = () => typeof document !== "undefined" && document.hidden;

function tick() {
  for (const listener of listeners) listener();
}

function sync() {
  const wanted = listeners.size > 0 && !isHidden();
  if (wanted && timer === undefined) timer = globalThis.setInterval(tick, 1_000);
  else if (!wanted && timer !== undefined) {
    globalThis.clearInterval(timer);
    timer = undefined;
  }
}

function onVisibilityChange() {
  sync();
  if (!isHidden()) tick();
}

/** Calls `listener` every second while the window can be seen. Returns the stop. */
export function everySecond(listener: () => void): () => void {
  // Its own function, so two labels that pass the same one are both called.
  const own = () => listener();
  if (listeners.size === 0 && typeof document !== "undefined")
    document.addEventListener("visibilitychange", onVisibilityChange);
  listeners.add(own);
  sync();
  return () => {
    listeners.delete(own);
    sync();
    if (listeners.size === 0 && typeof document !== "undefined")
      document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
