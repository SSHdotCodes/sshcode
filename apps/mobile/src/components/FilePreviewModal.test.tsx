// @vitest-environment jsdom
import { setLoadMarkSink } from "@t3tools/client-runtime/load-marks";
import { EnvironmentId } from "@t3tools/contracts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { FilePreviewSource, ResolvedFilePreviewSource } from "./FilePreviewModal.types";
import { FilePreviewGallery } from "./FilePreviewGallery";
import { FilePreviewModal } from "./FilePreviewModal";

interface Viewer {
  source: ResolvedFilePreviewSource;
  onIndexChange: (index: number) => void;
}
const screen = vi.hoisted(() => ({ current: null as Viewer | null }));
vi.mock("./FilePreview", () => ({
  FILE_PREVIEW_RESOLVES_LAZILY: true,
  FilePreview: (props: Viewer) => {
    screen.current = props;
    return null;
  },
}));
vi.mock("../lib/useEnvironmentFile", () => ({
  useEnvironmentFile: (uri: string | null) => ({ uri, error: null }),
}));
vi.mock("../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../state/session", () => ({ usePreparedConnection: () => ({ _tag: "None" }) }));
const refresh = vi.hoisted(() => new Map<string, () => Promise<string>>());
vi.mock("../state/assets", () => ({
  useRefreshAssetUrl: (_environment: unknown, resource: { attachmentId: string } | null) =>
    resource ? refresh.get(resource.attachmentId) : undefined,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Keyboard: { dismiss: vi.fn() } }));

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  setLoadMarkSink(null);
  refresh.clear();
  vi.useRealTimers();
  screen.current = null;
  vi.unstubAllGlobals();
});

it.each([1, 2, 5])(
  "opens the tapped picture in the first batch with %i available request slots",
  async (slots) => {
    vi.useFakeTimers();
    const root = createRoot(document.createElement("div"));
    const queue: Array<() => void> = [];
    const gallery = ["a", "b", "c", "d", "e"].map((attachmentId) => {
      refresh.set(
        attachmentId,
        () =>
          new Promise<string>((resolve) => {
            queue.push(() => resolve(`file:///cache/${attachmentId}.png`));
          }),
      );
      return {
        kind: "image" as const,
        environmentId: EnvironmentId.make("test"),
        resource: { _tag: "attachment" as const, attachmentId },
      };
    });
    const source = { ...gallery[2]!, gallery };
    let prepared: number | undefined;
    setLoadMarkSink((name, at) => {
      if (name === "media.preview.prepared") prepared = at;
    });
    try {
      await act(async () =>
        root.render(createElement(FilePreviewModal, { source, onRequestClose: vi.fn() })),
      );
      expect(queue).toHaveLength(5);
      // Model an occupied connection with one fixed round trip per batch.
      for (let i = 0; i < gallery.length; i += slots) {
        await act(async () => {
          vi.advanceTimersByTime(60);
          for (const finish of queue.splice(0, slots)) finish();
        });
      }
      expect(screen.current!.source.galleryIndex).toBe(2);
      expect(screen.current!.source.gallery?.map((item) => item.uri)).toEqual(
        gallery.map(({ resource }) => `file:///cache/${resource.attachmentId}.png`),
      );
      expect(queue).toHaveLength(0);
      expect(prepared).toBe(60);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

function gallery(length: number): FilePreviewSource {
  const items = Array.from({ length }, (_, i) => ({
    kind: "image" as const,
    occurrenceId: `picture-${i}`,
    uri: `file:///cache/picture-${i}.png`,
  }));
  return { ...items[Math.floor(length / 2)]!, gallery: items };
}

it("resolves only the selected page and its neighbours, retaining them when paging and extending history", async () => {
  const sink = vi.fn();
  setLoadMarkSink(sink);
  const root = createRoot(document.createElement("div"));
  const source = gallery(12);
  const open = (next: FilePreviewSource) =>
    act(async () => {
      root.render(createElement(FilePreviewModal, { source: next, onRequestClose: vi.fn() }));
    });
  const loaded = () =>
    screen.current!.source.gallery!.filter((item) => item.uri).map((item) => item.occurrenceId);
  try {
    await open(source);
    expect(screen.current!.source.galleryIndex).toBe(6);
    expect(loaded()).toEqual(["picture-4", "picture-5", "picture-6", "picture-7", "picture-8"]);
    await act(async () => screen.current!.onIndexChange(10));
    expect(loaded()).toEqual(Array.from({ length: 8 }, (_, i) => `picture-${i + 4}`));
    await open({
      ...source,
      gallery: [
        { kind: "video", uri: "file:///clip.mp4", occurrenceId: "clip" },
        { kind: "image", uri: "file:///hidden.svg", occurrenceId: "vector" },
        ...source.gallery!,
        source.gallery![4]!,
      ],
    });
    expect(screen.current!.source.galleryIndex).toBe(7);
    expect(screen.current!.source.gallery).toHaveLength(13);
    expect(loaded()).toEqual(Array.from({ length: 8 }, (_, i) => `picture-${i + 4}`));
    await act(async () => screen.current!.onIndexChange(0));
    expect(screen.current!.source.gallery![0]?.uri).toBe("file:///clip.mp4");
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith("media.preview.prepared", expect.any(Number), {
      kind: "image",
      encrypted: false,
      startMs: expect.any(Number),
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("pins the opening gallery outside a chat even as the surrounding group changes", async () => {
  const root = createRoot(document.createElement("div"));
  const selected = { kind: "image", uri: "file:///selected.png" } as const;
  const render = (other: string) =>
    act(async () => {
      root.render(
        createElement(
          FilePreviewGallery.Provider,
          {
            value: [{ kind: "image", uri: other }, selected],
          },
          createElement(FilePreviewModal, { source: selected, onRequestClose: vi.fn() }),
        ),
      );
    });
  try {
    await render("file:///earlier.png");
    expect(screen.current!.source.galleryIndex).toBe(1);
    await render("file:///replacement.png");
    expect(screen.current!.source.gallery?.map((item) => item.uri)).toEqual([
      "file:///earlier.png",
      selected.uri,
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

// PHONE_GALLERY_BENCH=1 pnpm exec vp test run src/components/FilePreviewModal.test.tsx
it.skipIf(process.env.PHONE_GALLERY_BENCH !== "1").each([40, 500, 2000])(
  "opens and pages %i local gallery items",
  async (count) => {
    const source = gallery(count);
    const open: number[] = [],
      page: number[] = [];
    for (let i = -3; i < 15; i++) {
      const root = createRoot(document.createElement("div"));
      try {
        const start = performance.now();
        await act(async () => {
          root.render(createElement(FilePreviewModal, { source, onRequestClose: vi.fn() }));
        });
        const opened = performance.now();
        await act(async () => screen.current!.onIndexChange(0));
        const paged = performance.now();
        expect(screen.current!.source.gallery![0]?.uri).toBe("file:///cache/picture-0.png");
        if (i >= 0) {
          open.push(opened - start);
          page.push(paged - opened);
        }
      } finally {
        await act(async () => root.unmount());
      }
    }
    const summary = (samples: number[]) => {
      samples.sort((a, b) => a - b);
      return { p50Ms: samples[7], p90Ms: samples[13] };
    };
    process.stdout.write(
      JSON.stringify({ count, open: summary(open), page: summary(page) }) + "\n",
    );
  },
);
