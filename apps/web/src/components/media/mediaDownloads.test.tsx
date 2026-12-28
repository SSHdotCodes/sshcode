// @vitest-environment jsdom
import { StrictMode, act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ZoomableImage } from "../chat/ZoomableImage";
import { AudioPreview } from "../files/AudioPreview";
import { MediaVideoPlayer } from "./MediaVideoPlayer";

vi.mock("../../assets/useEnvironmentObjectUrl", () => ({
  useEnvironmentObjectUrl: (src: string) => ({
    url: src,
    encrypted: src.startsWith("blob:"),
    error: null,
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function closePreview(preview: ReactNode, selector: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StrictMode>{preview}</StrictMode>));
    const element = container.querySelector(selector)!;
    // Strict Mode detaches refs and runs cleanups once while the element is still visible.
    expect(element.hasAttribute("src")).toBe(true);
    await act(async () => root.render(null));
    expect(element.isConnected).toBe(false);
    return element;
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it("cancels a video download only after the player leaves the page", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const video = await closePreview(
    <MediaVideoPlayer src="/clip.mp4" label="clip" preload="metadata" />,
    "video",
  );
  expect(video.hasAttribute("src")).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
});

it.each([
  ["/recording.m4a", "audio"],
  ["blob:encrypted-audio", "video"],
])("releases the audio preview source on close (%s)", async (src, player) => {
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const audio = await closePreview(<AudioPreview src={src} name="recording" />, player);
  expect(audio.hasAttribute("src")).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
});

it("cancels an unfinished image when its expanded preview closes", async () => {
  const image = await closePreview(
    <ZoomableImage src="/pending-preview.png" name="preview" onError={vi.fn()} />,
    "img",
  );
  expect(image.hasAttribute("src")).toBe(false);
});

it("leaves an already loaded image alone", async () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  const image = await closePreview(
    <ZoomableImage src="/ready.png" name="preview" onError={vi.fn()} />,
    "img",
  );
  expect(image.getAttribute("src")).toBe("/ready.png");
});

it.each(["video", "audio"] as const)(
  "keeps paused %s playback across re-signing and refreshes only edited files",
  async (kind) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (src: string, revision: string) =>
      act(async () =>
        root.render(
          kind === "video" ? (
            <MediaVideoPlayer src={src} label="clip" revision={revision} preload="metadata" />
          ) : (
            <AudioPreview src={src} name="clip" revision={revision} />
          ),
        ),
      );
    try {
      await render("/first", "v1");
      const media = container.querySelector(kind)!;
      await act(async () => {
        media.dispatchEvent(new Event("loadedmetadata"));
      });
      media.currentTime = 10;
      await render("/renewed", "v1");
      expect(media.getAttribute("src")).toBe("/first");
      expect(media.currentTime).toBe(10);
      if (kind === "video") {
        await act(async () =>
          root.render(<MediaVideoPlayer src={null} label="clip" revision="pending" />),
        );
        expect(media.getAttribute("src")).toBe("/first");
      }
      await render("/edited", "v2");
      expect(media.getAttribute("src")).toBe("/edited");
      await render("/also-renewed", "v2");
      expect(media.getAttribute("src")).toBe("/edited");
      // If the retained grant expires, retry against the newly minted URL.
      await act(async () => {
        media.dispatchEvent(new Event("error"));
      });
      expect(media.getAttribute("src")).toBe("/also-renewed");
      await act(async () => {
        media.dispatchEvent(new Event("play"));
      });
      await render("/edited-again", "v3");
      expect(media.getAttribute("src")).toBe("/also-renewed");
      await act(async () => {
        media.dispatchEvent(new Event("pause"));
      });
      expect(media.getAttribute("src")).toBe("/edited-again");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  },
);

it("keeps picture-in-picture playing across tab switches and pauses when closed in the background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(<MediaVideoPlayer src="/clip.mp4" label="clip" preload="metadata" />),
    );
    const video = container.querySelector("video")!;
    Object.defineProperty(document, "pictureInPictureElement", {
      configurable: true,
      value: video,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pause).not.toHaveBeenCalled();

    Reflect.deleteProperty(document, "pictureInPictureElement");
    video.dispatchEvent(new Event("leavepictureinpicture"));
    hidden.mockReturnValue(false);
    vi.advanceTimersByTime(1000);
    expect(pause).not.toHaveBeenCalled();

    hidden.mockReturnValue(true);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    vi.advanceTimersByTime(1000);
    expect(pause).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(document, "pictureInPictureElement");
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});
