import type { DesktopPreviewTabState } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createPreviewStatusReporter, projectDesktopState } from "./usePreviewBridge";

const favicon = {
  dataUrl: "data:image/png;base64,AAAA",
  pageUrl: "http://localhost:3000/app",
  capturedAt: 1,
};

function state(navStatus: DesktopPreviewTabState["navStatus"]): DesktopPreviewTabState {
  return {
    tabId: "tab-1",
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
    favicon,
    updatedAt: "2026-08-09T00:00:00.000Z",
  };
}

describe("projectDesktopState", () => {
  it("shows a retained icon only while the current document has the captured origin", () => {
    expect(
      projectDesktopState(
        state({ kind: "Loading", url: "http://localhost:3000/reload", title: "" }),
      ).favicon,
    ).toEqual(favicon);
    expect(
      projectDesktopState(
        state({
          kind: "LoadFailed",
          url: "https://example.com/",
          title: "",
          code: -105,
          description: "failed",
        }),
      ).favicon,
    ).toBeNull();
    expect(projectDesktopState(state({ kind: "Idle" })).favicon).toBeNull();
  });
});

describe("createPreviewStatusReporter", () => {
  const url = "https://app.example.com/settings";
  const setup = () => {
    const report = vi.fn<(status: unknown) => Promise<{ _tag: "Success" }>>(async () => ({
      _tag: "Success",
    }));
    const reporter = createPreviewStatusReporter(report);
    return {
      reporter,
      show: (navStatus: DesktopPreviewTabState["navStatus"]) => reporter.update(state(navStatus)),
      said: () => report.mock.calls.map(([status]) => (status as { navStatus: unknown }).navStatus),
    };
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("says one address and state once", () => {
    const { show, said } = setup();
    show({ kind: "Idle" });
    show({ kind: "Loading", url, title: "" });
    show({ kind: "Loading", url, title: "Settings" });
    show({ kind: "Success", url, title: "Settings" });
    show({ kind: "Success", url, title: "Settings" });
    expect(said()).toEqual([
      { _tag: "Loading", url, title: "" },
      { _tag: "Success", url, title: "Settings" },
    ]);
  });

  it("does not report a failed navigation again when the previous page's title timer fires", () => {
    const { show, said } = setup();
    show({ kind: "Success", url, title: "Settings" });
    show({ kind: "Success", url, title: "Saved" });
    show({ kind: "LoadFailed", url, title: "", code: -105, description: "Offline" });
    vi.advanceTimersByTime(1_000);
    expect(said().map((status) => (status as { _tag: string })._tag)).toEqual([
      "Success",
      "Success",
      "LoadFailed",
    ]);
  });

  it("tells at most one title a second, and the last one always", () => {
    const { reporter, show, said } = setup();
    show({ kind: "Success", url, title: "0" });
    for (let tick = 1; tick <= 25; tick++) {
      show({ kind: "Success", url, title: String(tick) });
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(5_000);
    expect(said().map((status) => (status as { title: string }).title)).toEqual([
      "0",
      "1",
      "10",
      "20",
      "25",
    ]);
    show({ kind: "Success", url, title: "26" });
    show({ kind: "Success", url, title: "27" });
    reporter.dispose();
    vi.advanceTimersByTime(5_000);
    expect(said().at(-1)).toMatchObject({ title: "26" });
  });
});
