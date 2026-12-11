// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useBesideChat } from "./useBesideChat";

const privacy = vi.hoisted(() => ({ enabled: false }));
vi.mock("../../state/use-privacy-mode", () => ({ usePrivacyMode: () => privacy.enabled }));

describe("second chat in the adaptive sidebar or native primary column", () => {
  const mac = { environmentId: "mac", id: "same" } as EnvironmentThreadShell;
  const tower = { environmentId: "tower", id: "same" } as EnvironmentThreadShell;
  const onSelect = vi.fn();
  let root: ReturnType<typeof createRoot>;
  let current: ReturnType<typeof useBesideChat>;

  function Sidebar({
    mainKey,
    threads,
  }: {
    mainKey: string | null;
    threads: readonly EnvironmentThreadShell[];
  }) {
    const value = useBesideChat(threads, mainKey, onSelect);
    useLayoutEffect(() => {
      current = value;
    });
    return null;
  }

  function render(mainKey: string | null, threads = [mac, tower]) {
    act(() => root.render(<Sidebar mainKey={mainKey} threads={threads} />));
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    privacy.enabled = false;
    onSelect.mockClear();
    render("mac:same");
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("distinguishes computers and does not navigate until Open chat", () => {
    act(() => current.openBeside?.(mac));
    expect(current.beside).toBeNull();
    act(() => current.openBeside?.(tower));
    expect(current.beside?.thread).toBe(tower);
    expect(onSelect).not.toHaveBeenCalled();
    act(() => current.beside?.onOpen());
    expect(onSelect).toHaveBeenCalledWith(tower);
    expect(current.beside).toBeNull();
  });

  it("clears hidden conversations after privacy, filtering, or losing the main chat", () => {
    act(() => current.openBeside?.(tower));
    privacy.enabled = true;
    render("mac:same");
    expect(current.openBeside).toBeUndefined();
    expect(current.beside).toBeNull();
    privacy.enabled = false;
    render("mac:same");
    expect(current.beside).toBeNull();
    act(() => current.openBeside?.(tower));
    render("mac:same", [mac]);
    render("mac:same");
    expect(current.beside).toBeNull();
    act(() => current.openBeside?.(tower));
    render(null);
    expect(current.openBeside).toBeUndefined();
    render("mac:same");
    expect(current.beside).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });
});
