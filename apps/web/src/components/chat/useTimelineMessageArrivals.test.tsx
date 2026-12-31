// @vitest-environment jsdom
import { MessageId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useTimelineMessageArrivals } from "./useTimelineMessageArrivals";

it("opens in one render and counts messages that arrive as the reader scrolls away", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const renders: number[] = [];
  function Chat({ followingEnd, ids }: { followingEnd: boolean; ids: string[] }) {
    const count = useTimelineMessageArrivals({
      threadKey: "computer:chat",
      followingEnd,
      messages: ids.map((id) => ({ id: MessageId.make(id) })),
    });
    renders.push(count);
    return count;
  }
  try {
    await act(() => root.render(<Chat followingEnd ids={["prompt", "reply"]} />));
    expect(renders).toEqual([0]);
    await act(() => root.render(<Chat followingEnd={false} ids={["prompt", "reply", "next"]} />));
    expect(container.textContent).toBe("1");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
