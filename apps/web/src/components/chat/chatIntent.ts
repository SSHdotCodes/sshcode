type Prepare = (key: string) => (() => void) | undefined;
let prepare: Prepare | undefined;
let active: { key: string; stop: () => void } | undefined;

/** Once the route is listening for the same messages, only it needs to draw the chat. */
export function stopPreparingChat(key: string) {
  if (active?.key === key) active.stop();
}

/** The chat surface listens only while it is on screen. */
export function onChatIntent(listener: Prepare) {
  prepare = (key) => {
    active?.stop();
    const release = listener(key);
    const stop = () => {
      if (active?.stop !== stop) return;
      active = undefined;
      release?.();
    };
    if (release) active = { key, stop };
    return stop;
  };
  return () => {
    active?.stop();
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
