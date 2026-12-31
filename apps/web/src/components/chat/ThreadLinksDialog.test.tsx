// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <p data-markdown>{text}</p>,
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  usePrimarySettings: (select: (settings: { timestampFormat: string }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));

import { ThreadLinksDialog } from "./ThreadLinksDialog";

const threadId = ThreadId.make("thread");
const row = (id: string, text: string): OrchestrationV2ProjectedTurnItem => {
  const at = DateTime.makeUnsafe("2026-12-27T20:00:00Z");
  return {
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make(id),
    visibility: "local",
    position: 0,
    item: {
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "assistant_message",
      messageId: MessageId.make(id),
      text,
      streaming: false,
    },
  };
};

let root: Root;
let container: HTMLElement;
const onLoadEarlier = vi.fn();
const onShowInChat = vi.fn();
const done = { hasMoreHistory: false, loading: false, error: null };

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onLoadEarlier.mockReset();
  onShowInChat.mockReset();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.unstubAllGlobals();
});

const show = (
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  history: { hasMoreHistory: boolean; loading: boolean; error: string | null } = done,
) =>
  act(async () =>
    root.render(
      <ThreadLinksDialog
        projection={{ visibleTurnItems: rows, messages: [] }}
        threadRef={{ environmentId: EnvironmentId.make("computer"), threadId }}
        cwd="/repo"
        history={history}
        onLoadEarlier={onLoadEarlier}
        onShowInChat={onShowInChat}
        onClose={() => {}}
      />,
    ),
  );
const links = () =>
  [...document.querySelectorAll("[data-markdown]")].map(({ textContent }) => textContent);
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
  )!;

it("shows words with marks in them as written and leads to the message", async () => {
  await show([
    row("first", "[a *b* \\[c\\]](https://example.com/a_(b)) and https://example.com/x"),
  ]);
  expect(links()).toEqual([
    "[example.com/x](<https://example.com/x>)",
    "[a b \\[c\\]](<https://example.com/a_(b)>)",
  ]);
  await act(async () => button("Show in chat").click());
  expect(onShowInChat).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ target: expect.objectContaining({ messageId: "first" }) }),
  );
});

it("reads older pages until one has another link", async () => {
  const more = { hasMoreHistory: true, loading: false, error: null };
  const newest = [row("new", "https://example.com/new")];
  await show(newest, more);
  expect(onLoadEarlier).not.toHaveBeenCalled();
  await act(async () => button("Look in older messages").click());
  expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  await show(newest, { ...more, loading: true });
  expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  // That page had none, the next one has.
  const second = [row("middle", "no link"), ...newest];
  await show(second, { ...more });
  expect(onLoadEarlier).toHaveBeenCalledTimes(2);
  await show(second, { ...more, loading: true });
  await show([row("old", "https://example.com/old"), ...second], more);
  expect(onLoadEarlier).toHaveBeenCalledTimes(2);
  expect(links()).toHaveLength(2);
  expect(button("Look in older messages").disabled).toBe(false);
});

it("stops at an error and tries again on a click", async () => {
  const failed = { hasMoreHistory: true, loading: false, error: "offline" };
  await show([], failed);
  const retry = button("Could not load older messages. Try again");
  expect(onLoadEarlier).not.toHaveBeenCalled();
  await act(async () => retry.click());
  expect(onLoadEarlier).toHaveBeenCalledTimes(1);
});

it("caps empty older pages loaded per click so a long linkless chat does not loop endlessly", async () => {
  const more = { hasMoreHistory: true, loading: false, error: null };
  const rows = [row("newest", "https://example.com/new")];
  await show([...rows], more);
  await act(async () => button("Look in older messages").click());
  for (let page = 1; page <= 10; page += 1) {
    await show([...rows], { ...more, loading: true });
    rows.unshift(row(`empty-${page}`, "no links here"));
    await show([...rows], more);
  }
  expect(onLoadEarlier).toHaveBeenCalledTimes(5);
  expect(button("Look in older messages").disabled).toBe(false);
});

it("opens on the list instead of its first link, whose tooltip covers the title", async () => {
  await show([row("first", "https://example.com/x")]);
  await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body));
  expect(document.activeElement?.getAttribute("role")).toBe("dialog");
});

it("keeps link names and destinations off the list but navigates back to the real message", async () => {
  const url = "https://zuqhost.invalid/zuqproject";
  await show([row("first", `[Zuqname](${url})`)]);
  expect(links()[0]).toContain("Zuqname");
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
  expect(links()[0]).toMatch(/^\[Site \w+\]/);
  expect(links()[0]).toContain(url);
  expect(document.body.textContent?.replace(url, "")).not.toMatch(/zuq/i);
  await act(async () => button("Show in chat").click());
  expect(onShowInChat.mock.lastCall?.[0]).toMatchObject({ url, label: "Zuqname" });
});
