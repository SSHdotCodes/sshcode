/** The old prefixed name is the same event. */
const LOOP_ENDED = /^(webkit)?animationiteration$/i;

/**
 * React listens for every event it knows, used or not, on the root and on each portal. While
 * anything in a page listens for `animationiteration`, Chrome draws a main-thread frame at the end
 * of every loop of every animation, so the spinners and glows of working chats kept the window
 * busy: up to half of its frames while nobody types. Nobody here needs that event, so its listeners are
 * left out. `onAnimationIteration` therefore never fires; time a loop with a timer.
 */
export function installUnheardAnimationLoops(): () => void {
  const listen = Element.prototype.addEventListener;
  const own = Object.getOwnPropertyDescriptor(Element.prototype, "addEventListener");
  Element.prototype.addEventListener = function (
    this: Element,
    ...args: [
      string,
      EventListenerOrEventListenerObject | null,
      (boolean | AddEventListenerOptions)?,
    ]
  ) {
    if (!LOOP_ENDED.test(args[0])) listen.apply(this, args as never);
  } as typeof listen;
  return () => {
    if (own) Object.defineProperty(Element.prototype, "addEventListener", own);
    else delete (Element.prototype as Partial<Element>).addEventListener;
  };
}
