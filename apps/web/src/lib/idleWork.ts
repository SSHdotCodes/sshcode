/** Longest stretch of idle work before the page gets a chance to handle input again. */
const MAX_SLICE_MS = 6;
/** On a page that is never idle, work still moves ahead this often. */
const IDLE_TIMEOUT_MS = 400;

/** Runs `work` once the page has nothing more urgent to do, or shortly after at the latest. */
export function whenIdle(work: () => void): void {
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(() => work(), { timeout: IDLE_TIMEOUT_MS });
  } else {
    setTimeout(work, 0);
  }
}

const nextIdleSlice = () => new Promise<void>((resolve) => whenIdle(resolve));

/** Runs work that pauses often, a few milliseconds at a time, while the page is idle. */
export async function runWhileIdle<T>(steps: Generator<void, T>): Promise<T> {
  for (;;) {
    await nextIdleSlice();
    const end = performance.now() + MAX_SLICE_MS;
    do {
      const step = steps.next();
      if (step.done) return step.value;
    } while (performance.now() < end);
  }
}
