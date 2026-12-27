import { EnvironmentId, type PreviewSessionSnapshot, ThreadId } from "@t3tools/contracts";
import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { isBrowserPreviewFile, openFileInPreview } from "./openFileInPreview";

const { downloadEnvironmentFile } = vi.hoisted(() => ({
  downloadEnvironmentFile: vi.fn(async () => undefined),
}));

vi.mock("~/lib/environmentDownload", () => ({ downloadEnvironmentFile }));
vi.mock("~/browser/previewRuntime", () => ({
  isPreviewAvailableFor: () => true,
  previewRuntimeFor: () => "server",
}));
vi.mock("./browserDefaults", () => ({
  resolveBrowserDefaults: async () => ({}),
  browserDefaultOpenProfileId: () => undefined,
  browserDefaultOpenViewport: () => undefined,
}));

it("recognizes documents by the literal filename, even with # or ? in the path", () => {
  expect(isBrowserPreviewFile("docs#2/report.PDF")).toBe(true);
  expect(isBrowserPreviewFile("docs/page?2.html")).toBe(true);
  expect(isBrowserPreviewFile("report.pdf#2.txt")).toBe(false);
});

it.each(["page.html", "unsafe.SVG"])(
  "downloads encrypted %s without opening a browser tab",
  async (name) => {
    const environmentId = EnvironmentId.make("preview-environment");
    const httpBaseUrl = pseudoOrigin(environmentId);
    const relativeUrl = `/api/assets/signed/${name}`;
    downloadEnvironmentFile.mockClear();
    const openPreview = vi.fn(async () =>
      AsyncResult.failure<PreviewSessionSnapshot, Error>(
        Cause.fail(new Error("Unexpected navigation")),
      ),
    );
    const result = await openFileInPreview({
      threadRef: { environmentId, threadId: ThreadId.make("preview-thread") },
      filePath: `/workspace/${name}`,
      workspaceRoot: "/workspace",
      httpBaseUrl,
      createAssetUrl: async () => AsyncResult.success({ relativeUrl, expiresAt: 0 }),
      openPreview,
    });
    expect(result._tag).toBe("Success");
    expect(downloadEnvironmentFile).toHaveBeenCalledExactlyOnceWith(
      `${httpBaseUrl}${relativeUrl}`,
      name,
    );
    expect(openPreview).not.toHaveBeenCalled();
  },
);

it("withholds encrypted PDF asset URLs from the integrated browser until it can redeem them", async () => {
  const environmentId = EnvironmentId.make("preview-environment");
  const createAssetUrl = vi.fn(async () =>
    AsyncResult.success({ relativeUrl: "/api/assets/signed/test.pdf", expiresAt: 0 }),
  );
  const openPreview = vi.fn(async () =>
    AsyncResult.failure<PreviewSessionSnapshot, Error>(
      Cause.fail(new Error("Unexpected navigation")),
    ),
  );
  const result = await openFileInPreview({
    threadRef: { environmentId, threadId: ThreadId.make("preview-thread") },
    filePath: "/workspace/test.pdf",
    workspaceRoot: "/workspace",
    httpBaseUrl: pseudoOrigin(environmentId),
    createAssetUrl,
    openPreview,
  });
  expect(result._tag).toBe("Failure");
  expect(createAssetUrl).not.toHaveBeenCalled();
  expect(openPreview).not.toHaveBeenCalled();
});
