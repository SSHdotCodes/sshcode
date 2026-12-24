import { describe, expect, it } from "vite-plus/test";
import type { PreviewSessionSnapshot, ProjectScript } from "@t3tools/contracts";
import {
  getConfiguredPreviewUrls,
  shouldShowPreviewEmptyState,
} from "./previewEmptyStateLogic";

function makeSnapshot(navStatus: PreviewSessionSnapshot["navStatus"]): PreviewSessionSnapshot {
  return {
    threadId: "thread-1",
    tabId: "tab-1",
    navStatus,
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-15T10:30:00Z",
  } as PreviewSessionSnapshot;
}

describe("shouldShowPreviewEmptyState", () => {
  it("returns true when snapshot is null", () => {
    expect(shouldShowPreviewEmptyState(null)).toBe(true);
  });

  it("returns true when navStatus is Idle", () => {
    const snapshot = makeSnapshot({ _tag: "Idle" });
    expect(shouldShowPreviewEmptyState(snapshot)).toBe(true);
  });

  it("returns false when navStatus is Loading", () => {
    const snapshot = makeSnapshot({ _tag: "Loading", url: "https://example.com", title: "Test" });
    expect(shouldShowPreviewEmptyState(snapshot)).toBe(false);
  });

  it("returns false when navStatus is Success", () => {
    const snapshot = makeSnapshot({ _tag: "Success", url: "https://example.com", title: "Test" });
    expect(shouldShowPreviewEmptyState(snapshot)).toBe(false);
  });

  it("returns false when navStatus is LoadFailed", () => {
    const snapshot = makeSnapshot({
      _tag: "LoadFailed",
      url: "https://example.com",
      title: "Test",
      code: 500,
      description: "Network error",
    });
    expect(shouldShowPreviewEmptyState(snapshot)).toBe(false);
  });
});

describe("getConfiguredPreviewUrls", () => {
  it("returns empty array for undefined scripts", () => {
    expect(getConfiguredPreviewUrls(undefined)).toEqual([]);
  });

  it("returns empty array for empty scripts", () => {
    expect(getConfiguredPreviewUrls([])).toEqual([]);
  });

  it("returns URLs from scripts with previewUrl", () => {
    const scripts = [
      { id: "s1", name: "Script 1", previewUrl: "https://example.com/1" },
      { id: "s2", name: "Script 2", previewUrl: "https://example.com/2" },
    ] as ProjectScript[];
    expect(getConfiguredPreviewUrls(scripts)).toEqual([
      "https://example.com/1",
      "https://example.com/2",
    ]);
  });

  it("skips scripts without previewUrl", () => {
    const scripts = [
      { id: "s1", name: "Script 1", previewUrl: "https://example.com/1" },
      { id: "s2", name: "Script 2" },
      { id: "s3", name: "Script 3", previewUrl: "https://example.com/3" },
    ] as ProjectScript[];
    expect(getConfiguredPreviewUrls(scripts)).toEqual([
      "https://example.com/1",
      "https://example.com/3",
    ]);
  });

  it("returns empty array when no scripts have previewUrl", () => {
    const scripts = [
      { id: "s1", name: "Script 1" },
      { id: "s2", name: "Script 2" },
    ] as ProjectScript[];
    expect(getConfiguredPreviewUrls(scripts)).toEqual([]);
  });

  it("handles scripts with empty previewUrl", () => {
    const scripts = [
      { id: "s1", name: "Script 1", previewUrl: "" },
      { id: "s2", name: "Script 2", previewUrl: "https://example.com" },
    ] as ProjectScript[];
    // Empty string is falsy, so it should be skipped
    expect(getConfiguredPreviewUrls(scripts)).toEqual(["https://example.com"]);
  });
});
