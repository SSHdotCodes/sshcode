import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts";
import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AttachmentFilePreview } from "./AttachmentFilePreview";

const { refresh, environmentFetch } = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<string | null>>(),
  environmentFetch: vi.fn<typeof globalThis.fetch>(),
}));

vi.mock("~/lib/environmentFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/environmentFetch")>()),
  environmentFetch,
}));

vi.mock("~/assets/assetUrls", () => ({ useAssetUrlRefresh: () => refresh }));
vi.mock("~/hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: vi.fn(), isCopied: false }),
}));
vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("~/components/ChatMarkdown", () => ({ default: () => null }));
vi.mock("~/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./ReadOnlySourcePreview", () => ({
  default: ({ text }: { text: string }) => <pre>{text}</pre>,
}));
vi.mock("./fileSurfaceChrome", async (importOriginal) => ({
  FileSurfaceNoPreview: (await importOriginal<typeof import("./fileSurfaceChrome")>())
    .FileSurfaceNoPreview,
  FILE_SURFACE_SUBHEADER_CLASS: "",
  FileSurfaceAction: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button aria-label={label} onClick={onPress} />
  ),
  FileSurfaceFailure: ({ message }: { message: string }) => <div role="alert">{message}</div>,
  FileSurfaceLoading: () => <div role="status">Loading</div>,
  FileSurfaceNotice: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

/** What remembering an answer needs of a browser window. */
const browserWindow = () => {
  const stored = new Map<string, string>();
  return Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
  });
};

describe("a picture this browser cannot draw", () => {
  it.each([
    ["scan.tiff", "image/tiff", "Save it to open in an app that supports tiff files."],
    ["photo.png", "image/png", "Could not load image."],
  ])("says for %s what the person can do", async (name, mimeType, message) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", browserWindow());
    refresh.mockReset().mockResolvedValue("https://environment.test/picture");
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AttachmentFilePreview
          name={name}
          mimeType={mimeType}
          sizeBytes={100}
          asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "picture" }}
        />,
      );
    });
    await act(async () => renderer.root.findByType("img").props.onError());
    expect(JSON.stringify(renderer.toJSON())).toContain(message);
    await act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });
});

describe("attachment HTML preview recovery", () => {
  const originalUrl = "https://environment.test/original.html";
  const renewedUrl = "https://environment.test/renewed.html";
  let now = 0;
  let renderer: ReactTestRenderer;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", browserWindow());
    now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    refresh.mockReset().mockResolvedValueOnce(originalUrl).mockResolvedValue(renewedUrl);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<p>Captured HTML</p>")),
    );
    environmentFetch.mockReset().mockImplementation((...args) => globalThis.fetch(...args));
  });

  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const openRemote = async () => {
    await act(async () => {
      renderer = create(
        <AttachmentFilePreview
          name="document.html"
          mimeType="text/html"
          sizeBytes={100}
          asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "html" }}
        />,
      );
    });
  };

  it("redraws the filename and frame title without loading a different attachment", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await openRemote();
    const shown = () => JSON.stringify(renderer.toJSON());
    expect(shown()).toContain("document.html");
    try {
      await act(async () =>
        persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
      );
      expect(shown()).not.toContain("document.html");
      expect(shown()).toMatch(/File \w+/);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () =>
        persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
      );
    }
    expect(shown()).toContain("document.html");
  });

  const toggleMode = async (label: string) => {
    await act(async () => {
      renderer.root.findByProps({ "aria-label": label }).props.onClick();
    });
  };

  it("keeps a renewed URL for subsequent rendered and source views", async () => {
    await openRemote();
    now = 61 * 60_000;
    await toggleMode("Show HTML source");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(renewedUrl, expect.any(Object));

    await toggleMode("Show rendered page");
    expect(renderer.root.findByType("iframe").props.src).toBe(renewedUrl);
    await toggleMode("Show HTML source");
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([renewedUrl, renewedUrl]);
  });

  it("never navigates an iframe to the encrypted origin and revokes its blob on unmount", async () => {
    const url = `${pseudoOrigin("test-environment")}/api/assets/signed/document.html`;
    refresh.mockReset().mockResolvedValue(url);
    environmentFetch.mockResolvedValue(new Response("<p>Encrypted HTML</p>"));
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:document");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL");

    await openRemote();
    expect(fetch).not.toHaveBeenCalled();
    expect(environmentFetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(renderer.root.findByType("iframe").props.src).toBe("blob:document");
    await act(() => renderer.unmount());
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:document");
  });

  it("does not fetch or mark an expired URL fresh when reauthorization is unavailable", async () => {
    await openRemote();
    now = 61 * 60_000;
    refresh.mockResolvedValue(null);
    await toggleMode("Show HTML source");
    expect(fetch).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ role: "alert" }).children).toEqual([
      "Reconnect to the computer and try again.",
    ]);

    await toggleMode("Show rendered page");
    await toggleMode("Show HTML source");
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
  });

  const sandbox = () => String(renderer.root.findByType("iframe").props.sandbox);
  const choose = async (label: string) => {
    await act(async () => {
      renderer.root
        .findAllByType("button")
        .find((button) => button.children.includes(label))!
        .props.onClick();
    });
  };

  it("asks before a draft's page runs scripts, and can turn them off again", async () => {
    const open = (file: Blob) => (
      <AttachmentFilePreview
        name="document.html"
        mimeType="text/html"
        sizeBytes={file.size}
        file={file}
      />
    );
    await act(async () => {
      renderer = create(open(new Blob(["<script>1</script>"], { type: "text/html" })));
    });
    expect(sandbox()).not.toContain("allow-scripts");
    await choose("Run");
    expect(sandbox()).toContain("allow-scripts");
    await choose("Turn scripts off");
    expect(sandbox()).not.toContain("allow-scripts");
    await choose("Run");
    // Another file in the same place is another question.
    await act(async () => {
      renderer.update(open(new Blob(["<script>2</script>"], { type: "text/html" })));
    });
    expect(sandbox()).not.toContain("allow-scripts");
  });

  it("remembers the answer for an attachment that is opened again", async () => {
    await openRemote();
    expect(sandbox()).not.toContain("allow-scripts");
    await choose("Run");
    expect(sandbox()).toContain("allow-scripts");
    await act(() => renderer.unmount());
    await openRemote();
    expect(sandbox()).toContain("allow-scripts");
    await choose("Turn scripts off");
    await act(() => renderer.unmount());
    await openRemote();
    expect(sandbox()).not.toContain("allow-scripts");
  });

  it("can return to rendered HTML after local source decoding fails", async () => {
    const bytes = new Uint8Array([0x3c, 0x70, 0x3e, 0x00]);
    const file = new Blob([bytes], { type: "text/html" });
    vi.spyOn(file, "stream").mockImplementation(
      () =>
        new ReadableStream({
          start: (controller) => {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
    );
    await act(async () => {
      renderer = create(
        <AttachmentFilePreview
          name="document.html"
          mimeType="text/html"
          sizeBytes={file.size}
          file={file}
        />,
      );
    });
    await toggleMode("Show HTML source");
    expect(renderer.root.findByProps({ role: "alert" }).children.join("")).toContain("binary data");

    await toggleMode("Show rendered page");
    expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(renderer.root.findByType("iframe").props.title).toBe("document.html");
  });

  it("passes a stable revision to AudioPreview for remote attachments", async () => {
    const audioUrl = "https://environment.test/audio.mp3";
    refresh.mockReset().mockResolvedValue(audioUrl);
    await act(async () => {
      renderer = create(
        <AttachmentFilePreview
          name="clip.mp3"
          mimeType="audio/mpeg"
          sizeBytes={100}
          asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "aud-1" }}
        />,
      );
    });
    const audio = renderer.root.findByType("audio");
    expect(audio.props.src).toBe(audioUrl);
    // Simulate playing then pausing across a retry-free render: playback holds the initial source.
    await act(async () => {
      audio.props.onPlay();
    });
    await act(async () => {
      audio.props.onPause();
    });
    expect(renderer.root.findByType("audio").props.src).toBe(audioUrl);
  });
});
