import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { SEND_DEADLINE_MS } from "./sendInFlight";
import { useSendWhenLoaded } from "./useSendWhenLoaded";

const send = vi.fn();
const onNotSent = vi.fn();
let draft = "hello";
const readDraftFingerprint = () => draft;
let result: ReturnType<typeof useSendWhenLoaded>;
function Chat({ threadKey, ready }: { readonly threadKey: string; readonly ready: boolean }) {
  result = useSendWhenLoaded({ threadKey, ready, readDraftFingerprint, send, onNotSent });
  return null;
}
let renderer: ReactTestRenderer;
const show = (threadKey: string, ready: boolean) =>
  act(() => {
    const element = <Chat threadKey={threadKey} ready={ready} />;
    if (renderer) renderer.update(element);
    else renderer = create(element);
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  draft = "hello";
});
afterEach(async () => {
  await act(() => renderer.unmount());
  renderer = undefined as never;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("sends once, as pressed, when the chat has loaded", async () => {
  await show("a", false);
  await act(() => result.hold("steer", "foreground"));
  expect(result.waiting).toBe(true);
  expect(send).not.toHaveBeenCalled();
  await show("a", true);
  await show("a", true);
  expect(send.mock.calls).toEqual([["steer", "foreground"]]);
  expect(result.waiting).toBe(false);
});

it("keeps a draft that changed while the chat loaded", async () => {
  await show("a", false);
  await act(() => result.hold("auto", "foreground"));
  draft = "hello and mo";
  await show("a", true);
  expect(send).not.toHaveBeenCalled();
  expect(onNotSent.mock.calls).toEqual([["changed"]]);
});

it("never sends into another chat, and does not send long after the person left", async () => {
  await show("a", false);
  await act(() => result.hold("auto", "foreground"));
  await show("b", true);
  expect(result.waiting).toBe(false);
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(SEND_DEADLINE_MS + 1);
  await show("a", true);
  expect(send).not.toHaveBeenCalled();
  expect(onNotSent.mock.calls).toEqual([["late"]]);
});

it("stops waiting for a chat that never loads, and says so", async () => {
  await show("a", false);
  await act(() => result.hold("auto", "foreground"));
  await act(() => {
    vi.advanceTimersByTime(SEND_DEADLINE_MS + 1);
  });
  expect(result.waiting).toBe(false);
  expect(onNotSent.mock.calls).toEqual([["late"]]);
  await show("a", true);
  expect(send).not.toHaveBeenCalled();
});
