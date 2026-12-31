// @vitest-environment jsdom
import { act } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { installUnheardAnimationLoops } from "./unheardAnimationLoops";

it("keeps React from listening for the end of every animation loop, in the page and in portals", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const heard = vi.spyOn(EventTarget.prototype, "addEventListener");
  const restore = installUnheardAnimationLoops();
  const [page, dialog] = [document.createElement("div"), document.createElement("div")];
  document.body.append(page, dialog);
  const root = createRoot(page);
  const pressed = vi.fn();
  const ended = vi.fn();
  try {
    act(() =>
      root.render(
        <>
          <button type="button" onClick={pressed} />
          {createPortal(<p onAnimationEnd={ended} />, dialog)}
        </>,
      ),
    );
    page.querySelector("button")!.click();
    const heardFor = (name: RegExp) =>
      heard.mock.calls.flatMap(([type]) => (name.test(type) ? [type] : []));
    // In jsdom React goes by the old prefixed names.
    const [end] = heardFor(/animationend$/i);
    dialog.querySelector("p")!.dispatchEvent(new Event(end!, { bubbles: true }));
    expect(pressed).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledOnce();
    expect(heardFor(/animationiteration$/i)).toEqual([]);
  } finally {
    act(() => root.unmount());
    restore();
    page.remove();
    dialog.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
