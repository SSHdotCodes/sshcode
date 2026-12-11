// @vitest-environment jsdom

import { MessageId, ThreadId } from "@t3tools/contracts";
import { Activity, StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { type OptimisticUserMessage, useOptimisticUserMessages } from "./optimisticUserMessages";
import type { SendInFlightRef } from "./sendInFlight";

const THREAD_ID = ThreadId.make("megathread");
let routeThreadKey = "";
let chatCount = 0;
let root: Root;
let container: HTMLDivElement;
let shown: ReadonlyArray<OptimisticUserMessage> = [];
let send: ((text: string) => void) | null = null;
const sendInFlight: SendInFlightRef = { current: null };

function Chat() {
  const [messages, setMessages] = useOptimisticUserMessages({
    routeThreadKey,
    threadId: THREAD_ID,
    sendInFlight,
  });
  shown = messages;
  send = (text) =>
    setMessages((existing) => [
      ...existing,
      {
        id: MessageId.make(text),
        role: "user",
        text,
        runId: null,
        createdAt: "2026-12-08T23:19:53.000Z",
        updatedAt: "2026-12-08T23:19:53.000Z",
        streaming: false,
      },
    ]);
  return null;
}

const render = (view: "shown" | "hidden" | "gone") =>
  act(async () => {
    root.render(
      <StrictMode>
        <AppAtomRegistryProvider>
          {view === "gone" ? null : (
            <Activity mode={view === "hidden" ? "hidden" : "visible"}>
              <Chat />
            </Activity>
          )}
        </AppAtomRegistryProvider>
      </StrictMode>,
    );
  });

const texts = () => shown.map((message) => message.text);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Each test gets its own chat in the shared app registry.
  routeThreadKey = `tower:chat-${++chatCount}`;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  sendInFlight.current = null;
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps an unconfirmed message when its kept chat is shown again", async () => {
  await render("shown");
  sendInFlight.current = { generation: 1, deadlineMs: Date.now() + 180_000 };
  await act(async () => send!("still there?"));
  expect(texts()).toEqual(["still there?"]);

  await render("hidden");
  await render("shown");
  expect(texts()).toEqual(["still there?"]);
});

it("gives a remounted chat the message of a send still in flight, and drops a settled one", async () => {
  await render("shown");
  sendInFlight.current = { generation: 1, deadlineMs: Date.now() + 180_000 };
  await act(async () => send!("still there?"));

  await render("gone");
  await render("shown");
  expect(texts()).toEqual(["still there?"]);

  sendInFlight.current = null;
  await render("gone");
  await render("shown");
  expect(texts()).toEqual([]);
});
