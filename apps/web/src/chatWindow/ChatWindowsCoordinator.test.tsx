import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate }) }));

import { OPEN_PATH_EVENT, useChatWindowsStore } from "./chatWindows";
import { ChatWindowsCoordinator } from "./ChatWindowsCoordinator";
import { receiveWindowMessage } from "./windowMessages";

afterEach(() => {
  vi.unstubAllGlobals();
  useChatWindowsStore.setState({ windows: [] });
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const page = new EventTarget();
  vi.stubGlobal("window", Object.assign(page, { localStorage: {}, name: "" }));
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(<ChatWindowsCoordinator />);
  });
  return { page, unmount: () => act(async () => renderer.unmount()) };
}

it("shows the page a popup asks for, and only pages of the app", async () => {
  const { page, unmount } = await mount();
  // A popup makes the event with its own classes, so it is no CustomEvent to this window.
  const ask = async (detail: unknown) => {
    page.dispatchEvent(Object.assign(new Event(OPEN_PATH_EVENT), { detail }));
    await Promise.resolve();
  };
  await ask("//evil.test");
  await ask("https://evil.test");
  await ask({ path: "/settings" });
  expect(navigate).not.toHaveBeenCalled();
  await ask("/settings/connections");
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ href: "/settings/connections" });
  await unmount();
});

it("follows popups as they open, change chat, lose focus and close", async () => {
  const { unmount } = await mount();
  const say = (name: string, threadId: string, focused: boolean) =>
    receiveWindowMessage({
      type: "chat-popup",
      name,
      environmentId: "env",
      threadId,
      focused,
      place: { left: 0, top: 0 },
    });
  const open = () =>
    useChatWindowsStore.getState().windows.map((w) => `${w.name}:${w.threadId}:${w.focused}`);
  say("one", "lead", true);
  say("two", "other", true);
  say("one", "subagent", false);
  expect(open()).toEqual(["two:other:true", "one:subagent:false"]);
  receiveWindowMessage({ type: "chat-popup-gone", name: "two" });
  expect(open()).toEqual(["one:subagent:false"]);
  await unmount();
});
