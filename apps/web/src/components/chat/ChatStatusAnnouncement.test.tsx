// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useAnnouncements } from "../../lib/announce";
import { ScreenReaderAnnouncer } from "../ScreenReaderAnnouncer";
import { ChatStatusAnnouncement } from "./ChatStatusAnnouncement";

type Thread = Parameters<typeof ChatStatusAnnouncement>[0]["thread"];
const chat = (runtime: string, over: object = {}) =>
  ({
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    runtime: { status: runtime },
    latestRun: { status: runtime === "completed" ? "completed" : "running" },
    ...over,
  }) as unknown as Thread;

let root: Root;
let host: HTMLElement;
const show = (thread: Thread, chatKey = "chat-1") =>
  act(() =>
    root.render(
      <>
        <ScreenReaderAnnouncer />
        <ChatStatusAnnouncement chatKey={chatKey} thread={thread} />
      </>,
    ),
  );
const spoken = () => [...host.querySelectorAll("[aria-live] p")].map((line) => line.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  useAnnouncements.setState({ spoken: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("says when the open chat starts, asks and finishes, and nothing in between", () => {
  show(chat("completed"));
  // The region is there before its first words, or a screen reader would miss them.
  expect(host.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
  expect(spoken()).toEqual([]);

  show(chat("running"));
  // Text streams in: the shell changes, the status does not.
  show(chat("running"));
  expect(spoken()).toEqual(["Working"]);
  show(chat("running", { hasPendingUserInput: true }));
  show(chat("running"));
  // Subagents still work on their own; the turn after them is the one that finishes.
  show(chat("idle"));
  show(chat("completed"));
  expect(spoken()).toEqual(["Working", "Question for you", "Working", "Finished"]);

  act(() => vi.advanceTimersByTime(10_000));
  expect(spoken()).toEqual([]);
});

it("tells a stopped and a failed answer from a finished one", () => {
  show(chat("running"));
  show(chat("cancelled", { latestRun: { status: "interrupted" } }));
  show(chat("running"));
  show(chat("failed"));
  expect(spoken()).toEqual(["Stopped", "Working", "Failed"]);
});

it("is quiet when another chat opens in the same place", () => {
  show(chat("running"));
  show(chat("completed"), "chat-2");
  expect(spoken()).toEqual([]);
});
