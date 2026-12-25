import {
  type DesktopPreviewTabState,
  EnvironmentId,
  PreviewReportStatusInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Listener = (tabId: string, state: DesktopPreviewTabState) => void;
const mocks = vi.hoisted(() => ({
  listeners: new Set<Listener>(),
  report:
    vi.fn<
      (target: { input: PreviewReportStatusInput }) => Promise<{ _tag: "Success" | "Failure" }>
    >(),
}));
vi.mock("./previewBridge", () => ({
  previewBridge: {
    onStateChange: (listener: Listener) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
  },
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mocks.report }));
vi.mock("~/state/session", () => ({ usePreparedConnection: () => Option.none() }));
vi.mock("~/browserFaviconStore", () => ({
  flushPendingFaviconsForThread: () => {},
  recordFaviconForThread: () => {},
  useFaviconProjectRefForThread: () => null,
}));

import { usePreviewBridge } from "./usePreviewBridge";

const isReport = Schema.is(PreviewReportStatusInput);
const threadRef = {
  environmentId: EnvironmentId.make("computer"),
  threadId: ThreadId.make("chat"),
};
function Tab() {
  usePreviewBridge({ threadRef, tabId: "tab", runtimeTabId: "runtime-tab" });
  return null;
}
let renderer: ReactTestRenderer | undefined;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", globalThis);
  mocks.report.mockReset().mockResolvedValue({ _tag: "Success" });
  await act(async () => {
    renderer = create(<Tab />);
  });
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});
const show = async (navStatus: DesktopPreviewTabState["navStatus"]) => {
  for (const listener of mocks.listeners)
    listener("runtime-tab", {
      tabId: "runtime-tab",
      webContentsId: 1,
      navStatus,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: false,
      audible: false,
      controller: "none",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
  // The answer to the report.
  await Promise.resolve();
};
const said = () => mocks.report.mock.calls.map(([{ input }]) => input.navStatus);

it("tells the server the title a page gives itself after it moved on without loading", async () => {
  const url = "https://app.example.com/settings";
  // What Electron reports for history.pushState followed by a new document.title.
  await show({ kind: "Success", url: "https://app.example.com/inbox", title: "Inbox" });
  await show({ kind: "Success", url, title: "Inbox" });
  await show({ kind: "Success", url, title: "Settings" });
  expect(said().at(-1)).toEqual({ _tag: "Success", url, title: "Settings" });
});

it("tells the server of an address and title longer than it takes", async () => {
  await show({
    kind: "Success",
    url: `https://login.example.com/authorize?state=${"a".repeat(5_000)}`,
    title: "Sign in ".repeat(200),
  });
  const input = mocks.report.mock.lastCall![0].input;
  expect(isReport(input)).toBe(true);
  expect(input.navStatus).toMatchObject({
    _tag: "Success",
    url: expect.stringMatching(/^https:\/\/login\.example\.com\/authorize\?state=a+$/),
  });
});

it("says again where the page is when the server did not hear it", async () => {
  const page = { kind: "Success", url: "https://app.example.com/", title: "App" } as const;
  mocks.report.mockResolvedValueOnce({ _tag: "Failure" });
  await show(page);
  await show(page);
  await show(page);
  expect(said()).toHaveLength(2);
});
