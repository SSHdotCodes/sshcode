// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useWorkspaceControlsWidthRef } from "./useWorkspaceControlsWidth";

function View({ panel }: { panel: boolean }) {
  const ref = useWorkspaceControlsWidthRef();
  const controls = (
    <div ref={ref}>
      <button aria-label="Terminal" />
      <button aria-label="Panel" />
    </div>
  );
  return (
    <>
      {panel ? controls : null}
      <header>{panel ? null : controls}</header>
      <input />
    </>
  );
}

it("keeps focus on the window control that moves when the panel opens and closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (panel: boolean) => act(async () => root.render(<View panel={panel} />));
  const toggle = () => host.querySelector<HTMLButtonElement>('[aria-label="Panel"]')!;
  try {
    await show(false);
    toggle().focus();
    await show(true);
    expect(document.activeElement).toBe(toggle());
    await show(false);
    expect(document.activeElement).toBe(toggle());
    const editor = host.querySelector("input")!;
    editor.focus();
    await show(true);
    expect(document.activeElement).toBe(editor);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
