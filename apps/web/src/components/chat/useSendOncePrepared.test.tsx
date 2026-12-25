// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { say } = vi.hoisted(() => ({ say: vi.fn<(toast: { title: string }) => void>() }));
vi.mock("../ui/toast", () => ({ toastManager: { add: say } }));

import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { type HeldSend, holdSend, useSendOncePrepared } from "./useSendOncePrepared";

let root: Root;
let prompt = "";
const held: { current: HeldSend<string> | null } = { current: null };
const send = vi.fn<(how: string) => void>();
const press = () => holdSend(held, { targetKey: "chat", prompt, args: "steer" });

function Composer(props: { targetKey: string; isPreparing: boolean }) {
  useSendOncePrepared({ ...props, held, send, readPrompt: () => prompt });
  return null;
}
const render = (targetKey: string, isPreparing: boolean) =>
  act(() => root.render(<Composer targetKey={targetKey} isPreparing={isPreparing} />));
const show = async (targetKey: string, isPreparing: boolean) => {
  await render(targetKey, isPreparing);
  vi.runAllTimers();
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  held.current = null;
  send.mockReset();
  say.mockReset();
  prompt = "look at this";
  root = createRoot(document.createElement("div"));
  await show("chat", true);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends by itself once the picture and its chip are in the message", async () => {
  press();
  expect(send).not.toHaveBeenCalled();
  prompt = `look at this ${formatInlineContextReference({ kind: "image", contextId: "a1", label: "a.png" })} `;
  await show("chat", false);
  expect(send).toHaveBeenCalledExactlyOnceWith("steer");
  expect(say).not.toHaveBeenCalled();

  await show("chat", true);
  await show("chat", false);
  expect(send).toHaveBeenCalledOnce();
});

it("waits for a picture that is still getting its chip, or that starts a second step", async () => {
  press();
  await render("chat", false);
  expect(send).not.toHaveBeenCalled();
  await show("chat", true);
  expect(send).not.toHaveBeenCalled();
  await show("chat", false);
  expect(send).toHaveBeenCalledOnce();
});

it("sends once however often it is pressed", async () => {
  press();
  press();
  expect(say.mock.calls[0]?.[0].title).toBe("Sending as soon as the picture is ready.");
  await show("chat", false);
  expect(send).toHaveBeenCalledOnce();
});

it("keeps the message when the picture failed", async () => {
  press();
  held.current = null;
  await show("chat", false);
  expect(send).not.toHaveBeenCalled();
});

it("keeps the message, and says so, when more was written or the chat was left", async () => {
  press();
  prompt = "look at this and that";
  await show("chat", false);
  expect(say).toHaveBeenCalledTimes(1);

  await show("chat", true);
  press();
  await show("other chat", false);
  expect(say).toHaveBeenCalledTimes(2);
  expect(say.mock.calls[1]?.[0].title).toBe("Message not sent yet.");
  expect(send).not.toHaveBeenCalled();
});
