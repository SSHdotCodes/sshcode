// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { DesktopUpdateStatusIcon } from "./DesktopUpdateStatusIcon";

it("lets the arrow finish its turn once a check is over", () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const turned = vi.fn();
  const show = (isChecking: boolean) =>
    act(() =>
      root.render(
        <DesktopUpdateStatusIcon
          status="checking"
          isCheckAnimating
          isChecking={isChecking}
          onCheckTurned={turned}
        />,
      ),
    );
  try {
    // A click shows the arrow before the check itself has begun.
    show(false);
    vi.advanceTimersByTime(400);
    show(true);
    vi.advanceTimersByTime(2_900);
    expect(turned).not.toHaveBeenCalled();
    show(false);
    vi.advanceTimersByTime(699);
    expect(turned).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(turned).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
