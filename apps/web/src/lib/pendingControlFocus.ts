const canTurnOff = (target: EventTarget | null) =>
  target instanceof HTMLButtonElement ||
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement;

/**
 * A button or a field that turns itself off while its work runs ("Save", a token being checked)
 * loses the keyboard focus, and the browser does not give it back: the next key press goes nowhere.
 * Call once per window; the control gets the focus again as soon as it works again, unless the
 * person went somewhere else in the meantime. Nothing changes for a button clicked with the mouse.
 */
export function installPendingControlFocus(): () => void {
  let control: HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement | null = null;
  const observer = new MutationObserver(() => {
    if (control === null || control.disabled || document.activeElement !== document.body) return;
    control.focus({ preventScroll: true });
  });
  const forget = () => {
    observer.disconnect();
    control = null;
  };
  const onFocusIn = ({ target }: FocusEvent) => {
    forget();
    if (!canTurnOff(target) || !target.matches(":focus-visible")) return;
    control = target;
    observer.observe(target, { attributeFilter: ["disabled"] });
  };
  // Focus that leaves a working control was moved by the person.
  const onFocusOut = () => {
    if (control?.disabled !== true) forget();
  };
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  document.addEventListener("pointerdown", forget, true);
  return () => {
    forget();
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("focusout", onFocusOut);
    document.removeEventListener("pointerdown", forget, true);
  };
}
