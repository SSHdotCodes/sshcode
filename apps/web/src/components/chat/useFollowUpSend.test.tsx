// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useFollowUpSend } from "./useFollowUpSend";

let root: Root;
let draft = "";
let followUp: ReturnType<typeof useFollowUpSend>;
const send = vi.fn<(mode: string, intent: string) => void>();
const onNotSent = vi.fn<(reason: string) => void>();

function Chat(props: { threadKey: string; busy: boolean }) {
  // eslint-disable-next-line react-hooks/globals -- the test reads what the hook returned.
  followUp = useFollowUpSend({ ...props, readDraftFingerprint: () => draft, send, onNotSent });
  return null;
}
const show = (threadKey: string, busy: boolean) =>
  act(() => root.render(<Chat threadKey={threadKey} busy={busy} />));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  send.mockReset();
  onNotSent.mockReset();
  draft = "and one more thing";
  root = createRoot(document.createElement("div"));
  await show("chat", true);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("goes out once, after the message before it arrived and no longer blocks", async () => {
  await act(() => followUp.hold("queue", "foreground"));
  expect(followUp.waiting).toBe(true);
  await act(() => followUp.settle(true));
  expect(send).not.toHaveBeenCalled();
  await show("chat", false);
  expect(send).toHaveBeenCalledExactlyOnceWith("queue", "foreground");
  expect(followUp.waiting).toBe(false);

  await act(() => followUp.settle(true));
  expect(send).toHaveBeenCalledOnce();
  expect(onNotSent).not.toHaveBeenCalled();
});

it("does not go out when the message before it failed", async () => {
  await act(() => followUp.hold("queue", "foreground"));
  await act(() => followUp.settle(false));
  await show("chat", false);
  expect(send).not.toHaveBeenCalled();
  expect(followUp.waiting).toBe(false);
});

it("stays in the composer when it was changed since, or when the chat was left", async () => {
  await act(() => followUp.hold("queue", "foreground"));
  draft = "and one more thing, but";
  await act(() => followUp.settle(true));
  await show("chat", false);
  expect(onNotSent).toHaveBeenLastCalledWith("changed");

  await show("chat", true);
  await act(() => followUp.hold("queue", "foreground"));
  await show("other chat", false);
  await act(() => followUp.settle(true));
  expect(onNotSent).toHaveBeenLastCalledWith("left");
  expect(send).not.toHaveBeenCalled();
});
