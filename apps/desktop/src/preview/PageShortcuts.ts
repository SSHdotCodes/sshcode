// @effect-diagnostics globalTimers:off - Runs in the page, outside an Effect runtime.
import { isPageShortcut, shortcutId } from "./GuestProtocol.ts";

const isField = (target: EventTarget | undefined) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

/**
 * Runs in the page and says for each app-like key whether the page used it.
 * Editing that Chromium does by itself counts too: Cmd+B makes text bold and
 * Option+Up moves the caret without anything cancelling the key.
 */
export function answerPageShortcuts(answer: (id: string, used: boolean) => void) {
  let last: { edited: boolean } | undefined;
  window.addEventListener(
    "beforeinput",
    (event) => {
      // Plain text has a key of its own, or comes from an agent typing meanwhile.
      if (last && !/^insert(Composition)?Text$/.test(event.inputType)) last.edited = true;
    },
    true,
  );
  return (event: KeyboardEvent) => {
    const press = (last = { edited: false });
    if (!isPageShortcut(event)) return;
    const movesCaret = event.key.startsWith("Arrow") && isField(event.composedPath()[0]);
    // Microtasks can run between listeners. Check cancellation after the page's
    // capture and bubble handlers, including handlers on window itself.
    setTimeout(
      () => answer(shortcutId(event), event.defaultPrevented || press.edited || movesCaret),
      0,
    );
  };
}
