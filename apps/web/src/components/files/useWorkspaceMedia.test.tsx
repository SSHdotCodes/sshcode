// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { WorkspaceBrowserPreview, WorkspaceImagePreview } from "./FilePreviewPanel";

const state = vi.hoisted(() => ({
  url: "/first",
  revision: "v1" as string | undefined,
  refresh: vi.fn(async () => null),
  failed: false,
}));

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrlRefresh: () => state.refresh,
  useAssetUrlState: () =>
    state.failed
      ? { _tag: "Failure" }
      : {
          _tag: "Success",
          url: state.url,
          expiresAt: Number.MAX_SAFE_INTEGER,
          fileRevision: state.revision,
        },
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

it("loads an open PDF again only when it changed, not after each command", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("environment:test");
  const threadRef = { environmentId, threadId: ThreadId.make("thread:test") };
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (workspaceMutationId: string) => {
    const props = {
      environmentId,
      threadRef,
      draft: false,
      workspaceRoot: "/repo",
      absolutePath: "/repo/paper.pdf",
      title: "paper.pdf",
      workspaceMutationId,
    };
    return act(async () => root.render(<WorkspaceBrowserPreview {...props} />));
  };
  const frame = () => container.querySelector("iframe")!;
  try {
    state.url = "/signed-1";
    state.revision = "v1";
    await render("command-1");
    const reading = frame();
    const { src } = reading;
    expect(src).toContain("/signed-1");

    state.url = "/signed-2";
    await render("command-2");
    expect(frame()).toBe(reading);
    expect(frame().src).toBe(src);

    state.url = "/signed-3";
    state.revision = "v2";
    await render("command-3");
    expect(frame().src).toContain("/signed-3");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("loads a picture or a page that failed once more without closing its panel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("environment:test");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const props = {
    environmentId,
    threadRef: { environmentId, threadId: ThreadId.make("thread:test") },
    draft: false,
    workspaceRoot: "/repo",
    workspaceMutationId: "command-1",
  };
  const again = () =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Try again")!
        .click(),
    );
  try {
    state.url = "/signed";
    state.revision = "v1";
    await act(async () =>
      root.render(
        <WorkspaceImagePreview
          {...props}
          absolutePath="/repo/chart.png"
          alt="chart"
          refreshRevision={0}
        />,
      ),
    );
    const failed = container.querySelector("img")!;
    await act(async () => failed.dispatchEvent(new Event("error")));
    expect(container.textContent).toContain("Could not load the image.");
    await again();
    expect(container.querySelector("img")!.src).not.toBe(failed.src);

    for (const absolutePath of ["/repo/paper.pdf", "/repo/page.html"]) {
      state.failed = true;
      await act(async () =>
        root.render(
          <WorkspaceBrowserPreview
            key={absolutePath}
            {...props}
            absolutePath={absolutePath}
            title={absolutePath}
          />,
        ),
      );
      expect(container.textContent).toContain("Could not load the preview.");
      state.failed = false;
      await again();
      expect(container.querySelector("iframe")!.src).toContain("/signed");
    }
  } finally {
    await act(async () => root.unmount());
    state.failed = false;
    vi.unstubAllGlobals();
    container.remove();
  }
});
