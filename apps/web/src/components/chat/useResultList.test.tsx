// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ state: { location: { state: { __TSR_key: "team" } } } }),
}));
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => false }));
import { useResultList } from "./useResultList";

const ref = { environmentId: EnvironmentId.make("desk"), threadId: ThreadId.make("lead") };

it("comes back to the same row when older results arrive and earlier rows change height", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let layout = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: ResizeObserverCallback) {}
      observe(target: Element) {
        layout = () =>
          this.notify(
            [{ target, contentRect: new DOMRect(0, 0, 480, 600) } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      disconnect() {
        layout = () => {};
      }
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const chosen = ThreadId.make("chosen");
  function List({ before }: { before?: number }) {
    const { scroller, remember } = useResultList<HTMLDivElement>(ref);
    return (
      <div ref={scroller}>
        {before !== undefined && (
          <button onClick={() => remember(chosen)} data-team-row={chosen} data-before={before} />
        )}
      </div>
    );
  }
  vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLButtonElement,
  ) {
    return new DOMRect(0, Number(this.dataset.before) - this.parentElement!.scrollTop, 100, 40);
  });
  try {
    await act(() => root.render(<List before={6200} />));
    host.firstElementChild!.scrollTop = 6000;
    await act(() => host.querySelector("button")!.click());
    await act(() => root.render(null));
    await act(() => root.render(<List />));
    await act(() => root.render(<List before={6280} />));
    expect(host.querySelector("button")!.getBoundingClientRect().top).toBe(200);
    // The browser replaces the estimated sizes of wrapped rows and open reports before paint.
    const button = host.querySelector("button")!;
    button.dataset.before = "6690";
    await act(() => layout());
    expect(button.getBoundingClientRect().top).toBe(200);
    // Later resizes must not pull a reader back after scrolling away.
    host.firstElementChild!.scrollTop = 5000;
    await act(() => layout());
    expect(host.firstElementChild!.scrollTop).toBe(5000);
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps a windowed result at its offset as newer results arrive before it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const chosen = ThreadId.make("result");
  function Panel({ index }: { index: number }) {
    const { scroller, remember, restoreWindow } = useResultList<HTMLUListElement>(ref);
    useLayoutEffect(() => {
      restoreWindow((id) => (id === chosen ? index : -1), 40);
    });
    return (
      <ul ref={scroller}>
        <li>
          <button onClick={() => remember(chosen, index * 40)} />
        </li>
      </ul>
    );
  }
  try {
    await act(() => root.render(<Panel index={155} />));
    host.firstElementChild!.scrollTop = 6000;
    await act(() => host.querySelector("button")!.click());
    await act(() => root.render(null));
    await act(() => root.render(<Panel index={-1} />));
    await act(() => root.render(<Panel index={158} />));
    expect(host.firstElementChild!.scrollTop).toBe(6120);
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
