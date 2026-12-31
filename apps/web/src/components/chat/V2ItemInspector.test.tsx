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
  { ...base, type: "web_search", results: [{ url }, { title: "Marble report" }] },
] satisfies OrchestrationV2TurnItem[];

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
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.textContent).not.toMatch(/marble/i);
    expect(host.textContent).toMatch(/File \w+/);
    expect(host.textContent).toMatch(/Site \w+/);
    expect(host.querySelector("a")!.href).toBe(url);
    await act(async () => host.querySelector("button")!.click());
    expect(openDiff).toHaveBeenCalledWith(base.runId, path);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
