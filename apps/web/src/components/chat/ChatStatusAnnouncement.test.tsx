// @vitest-environment jsdom
import { act, Activity } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const asking = vi.hoisted(() => ({ children: [] as unknown[] }));
vi.mock("../../state/entities", () => ({ useChildThreadInputs: () => asking.children }));

import { useAnnouncements } from "../../lib/announce";
import { ScreenReaderAnnouncer } from "../ScreenReaderAnnouncer";
import { ChatStatusAnnouncement } from "./ChatStatusAnnouncement";
import { DiscordTypingIndicator } from "./DiscordTypingIndicator";

vi.mock("~/hooks/useTheme", () => ({ useUiMode: () => ["discord"] }));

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
const show = (thread: Thread, chatKey = "chat-1", chatTitle?: string) =>
  act(() =>
    root.render(
      <>
        <ScreenReaderAnnouncer />
        <ChatStatusAnnouncement chatKey={chatKey} thread={thread} chatTitle={chatTitle} />
      </>,
    ),
  );
const spoken = () => [...host.querySelectorAll("[aria-live] p")].map((line) => line.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  useAnnouncements.setState({ spoken: [] });
  asking.children = [];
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

it("reports a turn once while the Discord composer also shows who is working", () => {
  const turn = (working: boolean) =>
    act(() =>
      root.render(
        <>
          <ScreenReaderAnnouncer />
          <ChatStatusAnnouncement
            chatKey="sample"
            thread={chat(working ? "running" : "completed")}
          />
          <DiscordTypingIndicator working={working} startedAt={null} providerName="Sample" />
        </>,
      ),
    );
  turn(false);
  turn(true);
  expect(host.textContent).toContain("Sample is working…");
  const updates = [...host.querySelectorAll('[role="status"],[aria-live="polite"]')]
    .map((region) => region.textContent)
    .filter(Boolean);
  expect(updates).toEqual(["Working"]);
  turn(false);
  expect(spoken()).toEqual(["Working", "Finished"]);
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

it("does not repeat a hidden chat's news when its pane is shown again", () => {
  const pane = (status: string, hidden = false) =>
    act(() =>
      root.render(
        <>
          <ScreenReaderAnnouncer />
          <Activity mode={hidden ? "hidden" : "visible"}>
            <ChatStatusAnnouncement chatKey="chat-1" thread={chat(status)} />
          </Activity>
        </>,
      ),
    );
  pane("running");
  pane("running", true);
  pane("completed", true);
  pane("completed");
  expect(spoken()).toEqual([]);
  pane("running");
  pane("completed");
  expect(spoken()).toEqual(["Working", "Finished"]);
});

it("announces Plan ready, Secret needed, API key needed, and back-to-back cards with new ids", () => {
  show(chat("running"));
  show(chat("completed", { hasActionableProposedPlan: true }));
  expect(spoken()).toEqual(["Plan ready"]);

  show(
    chat("running", {
      hasPendingUserInput: true,
      source: { pendingRuntimeRequest: { id: "turn-item:secret-request:deploy-token" } },
    }),
  );
  // A second card arrives without leaving the input state.
  show(
    chat("running", {
      hasPendingUserInput: true,
      source: { pendingRuntimeRequest: { id: "turn-item:secret-request:api-key:openai" } },
    }),
  );
  show(
    chat("running", {
      hasPendingUserInput: true,
      source: { pendingRuntimeRequest: { id: "req-question-2" } },
    }),
  );
  expect(spoken()).toEqual(["Plan ready", "Secret needed", "API key needed", "Question for you"]);
});

it("names the chat when two chats are visible side by side", () => {
  show(chat("running"), "chat-1", "Release prep");
  show(chat("completed"), "chat-1", "Release prep");
  expect(spoken()).toEqual(["Release prep: Finished"]);
});

it("says each request of a subagent, also when the next one follows without a gap", () => {
  const child = (id: string, approval: boolean) => ({
    hasPendingApprovals: approval,
    hasPendingUserInput: !approval,
    source: { pendingRuntimeRequest: { id } },
  });
  show(chat("running"));
  const ask = (request: "approval" | "user_input", over: object, ...children: unknown[]) => {
    asking.children = children;
    show(chat("running", { pendingSubagentRequest: request, ...over }));
  };
  ask("approval", {}, child("approval-1", true));
  ask("approval", {}, child("approval-2", true));
  // The same request, while the lead works on.
  ask("approval", {}, child("approval-2", true));
  expect(spoken()).toEqual(["Approval needed", "Approval needed"]);

  const key = child("turn-item:secret-request:api-key:openai", false);
  ask("user_input", {}, key);
  ask("user_input", {}, child("turn-item:secret-request:deploy-token", false));
  expect(spoken().slice(2)).toEqual(["API key needed", "Secret needed"]);

  // The lead's own question comes before a subagent's, a subagent's approval before both.
  const own = {
    hasPendingUserInput: true,
    source: { pendingRuntimeRequest: { id: "own-question" } },
  };
  ask("user_input", own, key);
  ask("approval", own, key, child("approval-3", true));
  expect(spoken().slice(4)).toEqual(["Question for you", "Approval needed"]);
});
