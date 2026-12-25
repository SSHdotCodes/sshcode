// @vitest-environment jsdom
import { MessageId, RunId } from "@t3tools/contracts";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { ACCEPTED_SEND_SHOWN_WITHIN_MS } from "../ChatView.logic";
import { useLocalDispatchState } from "./useLocalDispatchState";

const thread = makeThreadFixture();
const messageId = MessageId.make("sent");
const run = {
  runId: RunId.make("run-1"),
  status: "running",
  requestedAt: null,
  startedAt: null,
  completedAt: null,
  assistantMessageId: null,
} as const;
let root: Root;
const state = { dispatch: null as unknown as ReturnType<typeof useLocalDispatchState> };

function Chat({ running }: { running: boolean }) {
  const dispatch = useLocalDispatchState({
    activeThread: thread,
    activeLatestRun: running ? run : null,
    latestUserMessageId: null,
    serverUserItems: [],
    phase: running ? "running" : "disconnected",
    activePendingApproval: null,
    activePendingUserInput: null,
    threadError: null,
  });
  useLayoutEffect(() => {
    state.dispatch = dispatch;
  });
  return null;
}
const show = (running: boolean) => act(async () => root.render(<Chat running={running} />));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  await show(false);
  await act(async () => state.dispatch.beginLocalDispatch({ messageId }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps showing a sent message as on its way until the chat shows its turn", async () => {
  await act(async () => state.dispatch.acceptLocalDispatch(messageId));
  expect(state.dispatch).toMatchObject({ isSendBusy: true, localDispatchAccepted: true });
  await show(true);
  expect(state.dispatch.isSendBusy).toBe(false);
});

it("frees the composer when the chat never shows it", async () => {
  await act(async () => state.dispatch.acceptLocalDispatch(messageId));
  await act(async () => vi.advanceTimersByTime(ACCEPTED_SEND_SHOWN_WITHIN_MS - 1));
  expect(state.dispatch.isSendBusy).toBe(true);
  await act(async () => vi.advanceTimersByTime(1));
  expect(state.dispatch.isSendBusy).toBe(false);
});
