// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { WorkspaceImagePreview } from "./FilePreviewPanel";

const state = vi.hoisted(() => ({
  url: "/first",
  revision: "v1" as string | undefined,
  refresh: vi.fn(async () => null),
}));

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrlRefresh: () => state.refresh,
  useAssetUrlState: () => ({
    _tag: "Success",
    url: state.url,
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision: state.revision,
  }),
}));
vi.mock("~/assets/useEnvironmentObjectUrl", () => ({
  useEnvironmentObjectUrl: (url: string) => ({ url, error: null }),
}));
vi.mock("~/components/media/MediaActions", () => ({
  MediaActions: ({ children }: { children: ReactNode }) => children,
}));

it("keeps unchanged images loaded across commands and still reloads edits and manual refreshes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("environment:test");
  const threadRef = { environmentId, threadId: ThreadId.make("thread:test") };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (workspaceMutationId: string, refreshRevision = 0) => {
    const props = {
      environmentId,
      threadRef,
      draft: false,
      workspaceRoot: "/repo",
      absolutePath: "/repo/chart.png",
      alt: "chart",
      workspaceMutationId,
      refreshRevision,
    };
    return act(async () => root.render(<WorkspaceImagePreview {...props} />));
  };
  const image = () => container.querySelector("img")!;
  try {
    await render("command-1");
    const original = image();
    const pending = original.src;
    state.url = "/during-download";
    await render("another-command");
    expect(image().src).toBe(pending);
    await act(async () => {
      original.dispatchEvent(new Event("load"));
    });
    const source = original.src;
    state.url = "/renewed";
    await render("command-2");
    expect(image()).toBe(original);
    expect(image().src).toBe(source);
    expect(state.refresh).toHaveBeenCalledTimes(3);

    state.revision = "v2";
    await render("command-3");
    const edited = image().src;
    expect(edited).not.toBe(source);
    await render("command-3", 1);
    expect(image().src).not.toBe(edited);

    // A manual refresh can discover an edit. Never fetch the stale URL first.
    const previous = image().src;
    let finishRefresh!: () => void;
    state.refresh.mockReturnValueOnce(
      new Promise<null>((resolve) => {
        finishRefresh = () => resolve(null);
      }),
    );
    await render("command-3", 2);
    expect(image().src).toBe(previous);
    state.url = "/changed";
    state.revision = "v3";
    await render("command-3", 2);
    const changed = image().src;
    expect(changed).toContain("/changed");
    await act(async () => finishRefresh());
    expect(image().src).toBe(changed);

    state.revision = undefined;
    await render("legacy-1");
    const legacy = image().src;
    await render("legacy-2");
    expect(image().src).not.toBe(legacy);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    container.remove();
  }
});
