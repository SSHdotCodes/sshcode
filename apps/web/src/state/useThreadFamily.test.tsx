import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

import { threadFamilies, useThreadFamily } from "./threads";

const computer = EnvironmentId.make("local");
const chat = ThreadId.make("chat");

function Pane() {
  useThreadFamily(computer, chat, "newest");
  return null;
}

it("keeps a single family through quick returns and releases it a minute after the last pane leaves", async () => {
  vi.useFakeTimers();
  let open = 0;
  const mount = vi.spyOn(threadFamilies, "mount").mockImplementation(() => {
    open++;
    return () => {
      open--;
    };
  });
  let view: ReactTestRenderer | undefined;
  const show = (panes: number) =>
    act(async () => {
      const next = (
        <>
          {Array.from({ length: panes }, (_, i) => (
            <Pane key={i} />
          ))}
        </>
      );
      if (view) view.update(next);
      else view = create(next);
    });
  try {
    for (let visit = 0; visit < 10; visit++) {
      await show(1);
      await show(0);
      vi.advanceTimersByTime(1_000);
    }
    expect(open).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await show(2);
    await show(1);
    vi.advanceTimersByTime(60_000);
    expect(open).toBe(1);
    await show(0);
    vi.advanceTimersByTime(59_999);
    expect(open).toBe(1);
    vi.advanceTimersByTime(1);
    expect(open).toBe(0);
  } finally {
    await act(async () => view?.unmount());
    vi.advanceTimersByTime(60_000);
    mount.mockRestore();
    vi.useRealTimers();
  }
});
