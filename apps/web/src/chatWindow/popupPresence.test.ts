import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";
import { tellPopupPresence } from "./popupPresence";
import { connectWindows, receiveWindowMessage, type WindowMessage } from "./windowMessages";

const chat = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("chat") };
const said: WindowMessage[] = [];

beforeEach(() => {
  said.length = 0;
  vi.stubGlobal(
    "BroadcastChannel",
    class extends EventTarget {
      postMessage(message: WindowMessage) {
        said.push(message);
      }
    },
  );
  vi.stubGlobal("localStorage", createMemoryStorage());
  vi.stubGlobal("document", { hasFocus: () => true });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { name: "sshcode-chat:1" }));
  connectWindows();
});
afterEach(() => vi.unstubAllGlobals());

it("says nothing more after goodbye, unless the browser brings the page back", () => {
  const stop = tellPopupPresence(chat);
  const types = () => said.splice(0).map(({ type }) => type);
  receiveWindowMessage({ type: "chat-popup-who" });
  expect(types()).toEqual(["chat-popup", "chat-popup"]);

  window.dispatchEvent(new Event("pagehide"));
  // A window that closes loses the focus as well, now and then only after that.
  window.dispatchEvent(new Event("blur"));
  receiveWindowMessage({ type: "chat-popup-who" });
  expect(types()).toEqual(["chat-popup-gone"]);

  window.dispatchEvent(new Event("pageshow"));
  expect(types()).toEqual(["chat-popup"]);
  stop();
});

it("still tells the main window when a popup opens and closes with storage full", () => {
  localStorage.setItem = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  const stop = tellPopupPresence(chat);
  window.dispatchEvent(new Event("pagehide"));
  expect(said.map(({ type }) => type)).toEqual(["chat-popup", "chat-popup-gone"]);
  stop();
});
