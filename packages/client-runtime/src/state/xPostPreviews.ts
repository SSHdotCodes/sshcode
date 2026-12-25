import type { XPostPreview } from "@t3tools/contracts";

/**
 * What each linked X post looks like, kept for the session so a chat scrolled
 * back into view draws its cards at once. In memory only, and small.
 */
const MAX_REMEMBERED = 200;
const remembered = new Map<string, XPostPreview | null>();
const loading = new Map<string, Promise<XPostPreview | null | undefined>>();

/** `undefined`: not looked up yet. `null`: looked up, nothing to show. */
export function rememberedXPostPreview(key: string): XPostPreview | null | undefined {
  return remembered.has(key) ? (remembered.get(key) ?? null) : undefined;
}

/**
 * One lookup per post, however many cards ask at once. `read` resolves
 * `undefined` for a failed call (offline, or a server without the lookup);
 * that is not remembered, so the card can still appear the next time it is drawn.
 */
export function loadXPostPreview(
  key: string,
  read: () => Promise<XPostPreview | null | undefined>,
): Promise<XPostPreview | null | undefined> {
  const running = loading.get(key);
  if (running) return running;
  const request = read()
    .then(
      (value) => {
        if (value !== undefined) {
          remembered.delete(key);
          remembered.set(key, value);
          const oldest = remembered.keys().next().value;
          if (remembered.size > MAX_REMEMBERED && oldest !== undefined) remembered.delete(oldest);
        }
        return value;
      },
      () => undefined,
    )
    .finally(() => {
      loading.delete(key);
    });
  loading.set(key, request);
  return request;
}

const RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

/**
 * Looks a post up for a card on screen and tells `onFound` once there is something to draw. A
 * network that just came back often still fails the first call, so a failed one is made a few more
 * times. `again` starts over at once; `stop` ends it.
 */
export function watchXPostPreview(
  key: string,
  read: () => Promise<XPostPreview | null | undefined>,
  onFound: () => void,
): { readonly again: () => void; readonly stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turn = 0;
  const ask = (failures: number) => {
    clearTimeout(timer);
    if (rememberedXPostPreview(key) !== undefined) return;
    const mine = ++turn;
    void loadXPostPreview(key, read).then((value) => {
      if (mine !== turn) return;
      if (value) onFound();
      const delay = value === undefined ? RETRY_DELAYS_MS[failures] : undefined;
      // @effect-diagnostics-next-line globalTimers:off
      if (delay !== undefined) timer = setTimeout(() => ask(failures + 1), delay);
    });
  };
  ask(0);
  return {
    again: () => ask(0),
    stop: () => {
      turn += 1;
      clearTimeout(timer);
    },
  };
}
