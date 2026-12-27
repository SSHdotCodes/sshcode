// @vitest-environment jsdom

import { act, memo, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { KeptChatPane } from "./KeptChatPane";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

// React before 19.3 only looked at a store again when it told its listeners something. A view
// behind another chat has no listeners, so what changed meanwhile (light to dark, say) stayed
// unseen: code blocks came back in the colors of the old theme. See patches/react-dom@19.2.6.patch.
it("shows a returning chat what changed in a store while it was hidden", async () => {
  let theme = "light";
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const read = () => theme;
  const rendered = vi.fn();
  const CodeBlock = memo(function CodeBlock() {
    const [, setCount] = useState(0);
    const currentTheme = useSyncExternalStore(subscribe, read);
    rendered();
    return <button onClick={() => setCount((count) => count + 1)}>{currentTheme}</button>;
  });
  const show = (hidden: boolean) =>
    act(async () =>
      root.render(
        <KeptChatPane hidden={hidden}>
          <CodeBlock />
        </KeptChatPane>,
      ),
    );

  await show(false);
  // A second render with the same store and the same value.
  await act(async () => container.querySelector("button")!.click());
  const before = rendered.mock.calls.length;
  expect(before).toBe(2);
  await show(true);
  expect(listeners.size).toBe(0);
  await show(false);
  expect(rendered).toHaveBeenCalledTimes(before);

  await show(true);
  theme = "dark";
  await show(false);
  expect(container.textContent).toBe("dark");
  expect(rendered).toHaveBeenCalledTimes(before + 1);
});
