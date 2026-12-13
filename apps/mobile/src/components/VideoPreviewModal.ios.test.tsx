// @vitest-environment jsdom
import { setLoadMarkSink } from "@t3tools/client-runtime/load-marks";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { resolveMarkdownMediaPreview } from "../lib/markdownMedia";
import { requestVideoPreview, type MediaVideoPreviewSource } from "../lib/videoPreviewSource";
import { EnvironmentFileError, loadEnvironmentFile } from "../lib/environmentFileCache";
import { VideoPreviewModal } from "./VideoPreviewModal.ios";

const native = vi.hoisted(() => ({
  presentVideo: vi.fn((_uri: string) => new Promise<void>(() => {})),
  dismissVideo: vi.fn(async () => {}),
  alert: vi.fn(),
  focused: true,
}));
vi.mock("expo", () => ({ requireNativeModule: () => native }));
vi.mock("../lib/environmentFileCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/environmentFileCache")>()),
  loadEnvironmentFile: vi.fn(),
}));
vi.mock("../lib/localAttachmentPreview", () => ({}));
vi.mock("../lib/videoAudioSession", () => ({
  fullscreenVideoOpened: vi.fn(),
  fullscreenVideoClosed: vi.fn(),
}));
vi.mock("../state/session", () => ({
  usePreparedConnection: () => ({ _tag: "Some", value: { e2e: true } }),
}));
vi.mock("../state/assets", () => ({
  useAssetUrlState: () => ({
    _tag: "Success",
    url: "https://mac.e2e.invalid/api/assets/token/review_draft1.mp4",
  }),
  useRefreshAssetUrl: () => vi.fn(),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => native.focused,
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
}));
vi.mock("react-native-screens", () => ({
  FullWindowOverlay: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: "div",
  SafeAreaProvider: "div",
}));
vi.mock("./AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Keyboard: { dismiss: vi.fn() },
  Alert: { alert: native.alert },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));

function Chat() {
  const [source, setSource] = useState<MediaVideoPreviewSource | null>(null);
  function tap() {
    const media = resolveMarkdownMediaPreview("/project/review_draft1.mp4", {
      environmentId: EnvironmentId.make("mac"),
      threadId: ThreadId.make("episode"),
      workspaceRoot: "/project",
    });
    if (media?.kind !== "video") throw new Error("Expected video");
    setSource((current) => requestVideoPreview(current, media.source));
  }
  return (
    <>
      <button onClick={tap}>Play</button>
      <VideoPreviewModal source={source} onRequestClose={() => setSource(null)} />
    </>
  );
}

const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
let download: PromiseWithResolvers<string>;
const load = vi.mocked(loadEnvironmentFile);
const tap = () => act(() => host.querySelector("button")!.click());
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const options = () => load.mock.calls[0]![2]!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  native.focused = true;
  download = Promise.withResolvers<string>();
  load.mockReturnValue(download.promise);
  root = createRoot(host);
  act(() => root.render(<Chat />));
});

afterEach(() => {
  setLoadMarkSink(null);
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits 300 ms, shows bytes, then hands only the finished file to AVKit", async () => {
  const sink = vi.fn();
  setLoadMarkSink(sink);
  tap();
  advance(299);
  expect(host.textContent).toBe("Play");
  advance(1);
  expect(host.textContent).toContain("review_draft1.mp4");
  expect(host.textContent).toContain("Downloading…");
  act(() => options().onBytes?.(12 * 1024 ** 2, 148 * 1024 ** 2));
  expect(host.textContent).toContain("12 of 148 MB");
  expect(native.presentVideo).not.toHaveBeenCalled();
  expect(sink).not.toHaveBeenCalled();
  await act(async () => download.resolve("file:///cache/video.mp4"));
  expect(host.textContent).toBe("Play");
  expect(native.presentVideo.mock.calls[0]?.[0]).toBe("file:///cache/video.mp4");
  expect(sink).toHaveBeenCalledWith("media.video.handoff", 300, { startMs: 0, encrypted: true });
});

it("brings the same transfer forward on a second tap and cancels without playback", async () => {
  tap();
  advance(100);
  tap();
  expect(host.textContent).toContain("Cancel");
  expect(load).toHaveBeenCalledTimes(1);
  act(() => host.querySelectorAll("button")[1]!.click());
  expect(options().signal?.aborted).toBe(true);
  expect(host.textContent).toBe("Play");
  await act(async () => download.resolve("file:///cache/late.mp4"));
  expect(native.alert).not.toHaveBeenCalled();
  expect(native.presentVideo).not.toHaveBeenCalled();
});

it("aborts only after 30 seconds without progress, including an unknown length body", () => {
  tap();
  advance(29_000);
  act(() => options().onBytes?.(1024 ** 2, undefined));
  advance(29_999);
  expect(options().signal?.aborted).toBe(false);
  advance(1);
  expect(options().signal?.aborted).toBe(true);
  expect(native.alert).toHaveBeenCalledWith(
    "Could not open video",
    expect.stringMatching(/stalled/i),
  );
  expect(host.textContent).toBe("Play");
});

it("shows connection loss on a mid-stream error and allows retry", async () => {
  tap();
  advance(500);
  await act(async () => download.reject(new TypeError("session closed")));
  expect(native.alert).toHaveBeenCalledWith(
    "Could not open video",
    expect.stringMatching(/connection.*lost/i),
  );
  load.mockResolvedValueOnce("file:///cache/retry.mp4");
  await act(async () => {
    tap();
  });
  expect(native.presentVideo).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("Play");
});

it.each([
  "This file is too large for the phone cache (221 MB). The limit is 200 MB.",
  "The server refused the download (HTTP 403).",
])("preserves the cache's explanation: %s", async (message) => {
  tap();
  await act(async () => download.reject(new EnvironmentFileError(message)));
  expect(native.alert).toHaveBeenCalledWith("Could not open video", message);
  expect(host.textContent).toBe("Play");
  expect(native.presentVideo).not.toHaveBeenCalled();
});

it("uses the focused card even when the presentation envelope is unfocused", async () => {
  native.focused = false;
  load.mockResolvedValueOnce("file:///cache/cached.mp4");
  await act(async () => {
    tap();
  });
  expect(native.presentVideo).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("Play");
});
