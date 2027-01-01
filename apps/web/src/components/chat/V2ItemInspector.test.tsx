// @vitest-environment jsdom
import {
  EnvironmentId,
  RunId,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { V2ItemInspector } from "./V2ItemInspector";
vi.mock("./CommandOutputPanel", () => ({ useCommandOutputStreaming: () => false }));
vi.mock("../../state/queries", () => ({
  useTurnItemDetail: () => ({ data: null, error: null, isPending: false }),
}));
vi.mock("../../state/v2ItemSupport", () => ({ useV2ItemSupport: () => ({}) }));
vi.mock("../../browser/useOpenLink", () => ({ useOpenLink: () => vi.fn() }));
vi.mock("../ChatMarkdown", () => ({ default: () => null }));
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const base = {
  id: TurnItemId.make("activity"),
  threadId: ThreadId.make("example"),
  runId: RunId.make("turn"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};
const path = TrimmedNonEmptyString.make("marble/package.ts");
const url = TrimmedNonEmptyString.make("https://marble.example/report");
const page = "https://marble.example/notes";
const postUrl = "https://x.com/marble/status/123";
const items = [
  {
    ...base,
    type: "file_change",
    fileName: path,
    changes: [
      {
        operation: TrimmedNonEmptyString.make("rename"),
        path,
        oldPath: TrimmedNonEmptyString.make("marble/old.ts"),
      },
    ],
  },
  {
    ...base,
    type: "file_search",
    results: [{ fileName: TrimmedNonEmptyString.make("marble/other.ts") }],
  },
  {
    ...base,
    type: "web_search",
    patterns: [url, "find a phrase", page, "javascript:alert(1)"],
    results: [{ url }, { title: "Marble report" }, { snippet: "No matches found." }],
  },
  {
    ...base,
    type: "dynamic_tool",
    toolName: "t3-code.read_x_post",
    // Agents also write the address without https://.
    input: { url: "x.com/marble/status/123" },
    output: { url: postUrl, post: `The post stays visible.\n${postUrl}` },
  },
] satisfies OrchestrationV2TurnItem[];

it("opens complete X post links in tool text, including a post cut by Show more", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  try {
    const first = "https://x.com/example/status/123";
    const last = "https://x.com/example/status/1234567890123456789";
    const posts = `First: ${first}.\n`.padEnd(2_360, "x") + "\n" + last;
    const item = {
      ...base,
      type: "dynamic_tool" as const,
      toolName: "t3-code.search_x",
      input: {},
      output: { posts },
    };
    await act(async () =>
      root.render(
        <V2ItemInspector
          environmentId={EnvironmentId.make("test")}
          projectedItem={{
            position: 0,
            visibility: "local",
            sourceThreadId: base.threadId,
            sourceItemId: base.id,
            item,
          }}
          onOpenThread={vi.fn()}
          onOpenTurnDiff={vi.fn()}
        />,
      ),
    );
    const links = () => Array.from(host.querySelectorAll("a"), (link) => link.href);
    expect(links()).toEqual([first]);
    await act(async () => host.querySelector("button")!.click());
    expect(links()).toEqual([first, last]);
    expect(host.textContent).toContain(posts);
    await act(async () => host.querySelector("button")!.click());
    expect(links()).toEqual([first]);
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.textContent).not.toContain("x.com/example");
    expect(links()).toEqual([first]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});

it("redraws expanded file changes and search results without changing the diff or link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const openDiff = vi.fn();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  try {
    await act(async () =>
      root.render(
        items.map((item) => (
          <V2ItemInspector
            key={item.type}
            environmentId={EnvironmentId.make("test")}
            projectedItem={{
              position: 0,
              visibility: "local",
              sourceThreadId: base.threadId,
              sourceItemId: base.id,
              item,
            }}
            onOpenThread={vi.fn()}
            onOpenTurnDiff={openDiff}
          />
        )),
      ),
    );
    for (const word of [path, "marble/old.ts", "marble/other.ts", url, "Marble report"])
      expect(host.textContent).toContain(word);
    const links = () => Array.from(host.querySelectorAll("a"), (link) => link.href);
    expect(links()).toEqual([page, url, postUrl]);
    expect(host.textContent).toContain(postUrl);
    expect(host.textContent).toContain("No matches found.");
    expect(host.textContent).not.toContain("Search result");
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.textContent).not.toMatch(/marble/i);
    expect(host.textContent).toMatch(/File \w+/);
    expect(host.textContent).toMatch(/Site \w+/);
    expect(links()).toEqual([page, url, postUrl]);
    expect(host.textContent).toContain("The post stays visible.");
    expect(host.textContent).toContain("find a phrase");
    await act(async () => host.querySelector("button")!.click());
    expect(openDiff).toHaveBeenCalledWith(base.runId, path);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
