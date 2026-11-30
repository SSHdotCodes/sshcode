// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  resolveRememberedNewChatComputer,
  useNewChatComputerPreference,
} from "./useNewChatComputer";

it("shares the explicit computer across entry points and keeps it when another chat opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mac = EnvironmentId.make("mac");
  const tower = EnvironmentId.make("tower");
  const container = document.createElement("div");
  const root = createRoot(container);
  function EntryPoint({
    current,
    connected = true,
  }: {
    current: EnvironmentId;
    connected?: boolean;
  }) {
    const [remembered, remember] = useNewChatComputerPreference();
    const preferred = resolveRememberedNewChatComputer(remembered, [
      { environmentId: mac, connection: { phase: "connected" } },
      { environmentId: tower, connection: { phase: connected ? "connected" : "offline" } },
    ]);
    return (
      <>
        <button type="button" onClick={() => remember(tower)}>
          Choose Tower
        </button>
        <output>{preferred ?? current}</output>
      </>
    );
  }
  const renderedComputer = () => container.querySelector("output")?.textContent;
  try {
    await act(() => root.render(<EntryPoint key="draft" current={mac} />));
    expect(renderedComputer()).toBe(mac);
    await act(() => container.querySelector("button")?.click());
    expect(renderedComputer()).toBe(tower);

    await act(() => root.render(<EntryPoint key="next-chat" current={mac} />));
    expect(renderedComputer()).toBe(tower);
    await act(() => root.render(<EntryPoint key="next-chat" current={mac} connected={false} />));
    expect(renderedComputer()).toBe(mac);
    await act(() => root.render(<EntryPoint key="next-chat" current={mac} />));
    expect(renderedComputer()).toBe(tower);
  } finally {
    await act(() => root.unmount());
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
