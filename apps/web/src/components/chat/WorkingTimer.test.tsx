// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useNowSecond } from "../../hooks/useNowSecond";
import { AgentElapsed } from "./AgentElapsed";
import { WorkingTimer } from "./WorkingTimer";

const startedAt = "2026-12-24T12:00:00.000Z";
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(startedAt);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** How a chat's row in the list counts. */
function ListTime() {
  const seconds = Math.floor((useNowSecond() - Date.parse(startedAt)) / 1000);
  return <span>{`${seconds}s`}</span>;
}

it("shows the same second in the chat, its subagents and the chat list at every moment", async () => {
  const render = (chatOpen: boolean) =>
    act(async () =>
      root.render(
        <>
          <ListTime />
          {chatOpen ? (
            <>
              <WorkingTimer createdAt={startedAt} />
              <AgentElapsed agent={{ status: "running", startedAt, completedAt: null }} />
            </>
          ) : null}
        </>,
      ),
    );
  await render(false);
  // The chat opens between two ticks of the list's clock.
  await act(async () => vi.advanceTimersByTime(700));
  await render(true);

  const shown = new Set<string>();
  for (let step = 0; step < 30; step += 1) {
    await act(async () => vi.advanceTimersByTime(100));
    const [list, chat, subagent] = [...container.children].map((node) => node.textContent);
    expect([chat, subagent]).toEqual([list, list]);
    shown.add(list ?? "");
  }
  expect([...shown]).toEqual(["0s", "1s", "2s", "3s"]);
});
