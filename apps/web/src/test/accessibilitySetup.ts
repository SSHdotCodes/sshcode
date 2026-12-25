import { afterEach, expect } from "vite-plus/test";

import { accessibilityFaults } from "./accessibilityFaults";

// Every component test in jsdom also checks what it drew, just before it is taken away. A fault
// fails that test and says what to change, in the app or in a stand-in the test made.
if (typeof document !== "undefined") {
  const { createRoot } = await import("react-dom/client");
  const roots = Object.getPrototypeOf(createRoot(document.createElement("div"))) as {
    unmount: () => void;
  };
  const unmount = roots.unmount;
  const faults = new Set<string>();
  roots.unmount = function checkedUnmount() {
    for (const fault of accessibilityFaults(document.body)) faults.add(fault);
    unmount.call(this);
  };
  // Setup files' hooks run last, so a test's own cleanup has unmounted by now.
  afterEach(() => {
    const found = [...faults];
    faults.clear();
    expect(found, "What the test drew cannot be used with a screen reader").toEqual([]);
  });
}
