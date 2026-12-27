type Prepare = (key: string) => (() => void) | undefined;
let prepare: Prepare | undefined;

/** The chat surface listens only while it is on screen. */
export function onChatIntent(listener: Prepare) {
  let stop: (() => void) | undefined;
  prepare = (key) => {
    stop?.();
    const release = listener(key);
    stop = release;
    return () => {
      if (release === stop) {
        stop?.();
        stop = undefined;
      }
    };
  };
  return () => {
    stop?.();
    prepare = undefined;
  };
}

/** A press can come before the hover delay. Start the same read in either case,
 * so the opening picture has its dimensions by the time the button comes up. */
export function hoverChat(key: string) {
  const listener = prepare;
  if (!listener) return;
  let stop: (() => void) | undefined;
  const start = () => {
    if (!stop && prepare === listener) stop = listener(key);
  };
  const timer = setTimeout(start, 120);
  return {
    press() {
      clearTimeout(timer);
      start();
    },
    leave() {
      clearTimeout(timer);
      stop?.();
    },
  };
}

// A quick press can finish loading the messages before the pictures have sizes.
// The route can join that read without starting another one for a kept chat.
let sizing: { key: string; done: Promise<void> } | undefined;

export function trackOpeningImages(key: string, read: Promise<void>) {
  const done = read.catch(() => {});
  sizing = { key, done };
  void done.then(() => {
    if (sizing?.done === done) sizing = undefined;
  });
}

export function pendingOpeningImages(key: string) {
  return sizing?.key === key ? sizing.done : undefined;
}
