import { AuthFilesystemReadScope, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

const mint = vi.hoisted(() => vi.fn());
vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null, useAtomRefresh: () => vi.fn() }));
vi.mock("../hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
vi.mock("../hooks/useFileMetadata", () => ({ useFileMetadata: () => undefined }));
vi.mock("../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useSettings")>();
  const settings = { ...actual.getClientSettings(), websiteIconsEnabled: true };
  return {
    ...actual,
    useClientSettings: (select: (value: typeof settings) => unknown) => select(settings),
  };
});
vi.mock("./ui/tooltip", async () => {
  const { cloneElement, isValidElement } = await import("react");
  return {
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    TooltipTrigger({
      render,
      children,
    }: ComponentProps<typeof import("./ui/tooltip").TooltipTrigger>) {
      if (!isValidElement(render)) return <>{children}</>;
      return children === undefined ? render : cloneElement(render, undefined, children);
    },
    TooltipPopup: () => null,
  };
});
vi.mock("../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { authenticated: true, scopes: [AuthFilesystemReadScope] },
    error: null,
  }),
}));
vi.mock("./media/MediaActions", async (original) => ({
  ...(await original<typeof import("./media/MediaActions")>()),
  MediaActions: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
const requestedAssets = vi.hoisted(() => [] as unknown[]);
const asset = vi.hoisted(() => ({
  state: { _tag: "Loading" } as unknown,
  refresh: vi.fn(async () => null),
}));
vi.mock("../assets/assetUrls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../assets/assetUrls")>()),
  useAssetUrlState: (_environmentId: unknown, resource: unknown) => {
    requestedAssets.push(resource);
    return asset.state;
  },
  useAssetUrlRefresh: () => asset.refresh,
}));
const encryptedFetch = vi.hoisted(() =>
  vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("~/lib/environmentFetch", () => ({
  isEncryptedEnvironmentUrl: (url: string) => url.startsWith("https://encrypted.test/"),
  environmentFetch: encryptedFetch,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => mint }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/session")>()),
  readEnvironmentScope: vi.fn(() => false),
  readPreparedConnection: () => ({ httpBaseUrl: "https://host.test" }),
  useEnvironmentScope: () => false,
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => false,
  readThreadShell: () => null,
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
}));
vi.mock("../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
  usePreferredEditor: () => [null, vi.fn()],
}));
vi.mock("~/lib/openPullRequestLink", () => ({
  findProjectForChangeRequest: () => undefined,
  matchesLinkedPullRequestUrl: () => false,
  parseChangeRequestUrl: () => null,
  useOpenChangeRequestLink: () => vi.fn(),
}));

import { OpeningImageSizes } from "./chat/OpeningImageSizes";
import ChatMarkdown, { ChatMarkdownAssetImage } from "./ChatMarkdown";
import { FileMarkdownPreview } from "./files/FileMarkdownPreview";

it("drags the linked document as a Mac file and checks the connection again at drop", async () => {
  const { readEnvironmentScope } = await import("../state/session");
  const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
  const copy = vi.spyOn(await import("../lib/copyFile"), "canCopyFile").mockReturnValue(true);
  const sign = vi.spyOn(await import("../lib/saveLinkedFile"), "signFile").mockResolvedValue({
    url: "https://host.test/document",
    revision: "one",
  });
  const prepareDrag = vi.fn(async () => "document");
  const dragDesktopMedia = vi.fn();
  vi.stubGlobal("window", { desktopBridge: { copyFile: { prepareDrag }, dragDesktopMedia } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = { environmentId: EnvironmentId.make("files"), threadId: ThreadId.make("chat") };
  const bytes = new Uint8Array([0, 9, 255]);
  encryptedFetch.mockImplementation(async () => new Response(bytes));
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown cwd="/repo" threadRef={threadRef} text="[Notes](/repo/notes.txt)" />,
      );
    });
    const target = renderer!.root.findByType("a").props;
    await target.onMouseDown?.({ button: 0 });
    expect(sign).toHaveBeenCalledWith({ ...threadRef, absolutePath: "/repo/notes.txt" });
    expect(prepareDrag).toHaveBeenCalledWith("notes.txt", bytes);
    const preventDefault = vi.fn();
    target.onDragStart({ preventDefault });
    expect(dragDesktopMedia).toHaveBeenCalledWith("document");
    allowed.mockReturnValue(false);
    target.onDragStart({ preventDefault });
    expect(dragDesktopMedia).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledTimes(2);
  } finally {
    allowed.mockReset();
    copy.mockRestore();
    sign.mockRestore();
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("drags a linked picture as the original file on this Mac without downloading it for Quick Look", async () => {
  const { readEnvironmentScope } = await import("../state/session");
  const scope = vi.mocked(readEnvironmentScope).mockReturnValue(true);
  const copy = await import("../lib/copyFile");
  const access = vi.spyOn(copy, "canCopyFile").mockReturnValue(true);
  const local = vi.spyOn(copy, "isLocalFileSource").mockResolvedValue(true);
  const sign = vi.spyOn(await import("../lib/saveLinkedFile"), "signFile").mockResolvedValue({
    url: "https://sample.invalid/api/assets/asset/download",
    revision: "one",
  });
  const prepareOriginalDrag = vi.fn(async () => ({ token: "original", path: "/canonical/file" }));
  const dragDesktopMedia = vi.fn();
  const prepareDesktopMedia = vi.fn();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      desktopBridge: {
        getClientPlatform: () => "darwin",
        copyFile: { prepareOriginalDrag, prepareDrag: vi.fn() },
        prepareDesktopMedia,
        dragDesktopMedia,
        previewDesktopMedia: vi.fn(),
      },
    }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let renderer: ReactTestRenderer | undefined;
  const environmentId = EnvironmentId.make("computer");
  const threadId = ThreadId.make("chat");
  try {
    await act(async () => {
      asset.state = {
        _tag: "Success",
        url: "https://sample.invalid/picture",
        fileRevision: "same",
      };
      renderer = create(
        <ChatMarkdownAssetImage
          environmentId={environmentId}
          resource={{ _tag: "media-file", threadId, path: "/work/chart.png" }}
          standalone={false}
          alt="Chart"
        />,
      );
    });
    const image = renderer!.root.findByType("img").props;
    await act(async () => image.onMouseDown({ button: 0 }));
    await act(async () => image.onDragStart({ preventDefault: vi.fn() }));
    expect(sign).toHaveBeenCalledWith({ environmentId, threadId, absolutePath: "/work/chart.png" });
    expect(prepareOriginalDrag).toHaveBeenCalledWith("asset");
    expect(prepareDesktopMedia).not.toHaveBeenCalled();
    expect(dragDesktopMedia).toHaveBeenCalledExactlyOnceWith("original");
  } finally {
    scope.mockReset();
    access.mockRestore();
    sign.mockRestore();
    local.mockRestore();
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it.each([
  { kind: "link", released: false },
  { kind: "image", released: false },
  { kind: "image", released: true },
])(
  "drags a message $kind as its file and checks access again (released early: $released)",
  async ({ kind, released }) => {
    const { readEnvironmentScope } = await import("../state/session");
    const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
    let finish!: (value: string) => void;
    const prepared = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const prepareDesktopMedia = vi.fn(() => prepared);
    const dragDesktopMedia = vi.fn();
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        desktopBridge: {
          getClientPlatform: () => "darwin",
          prepareDesktopMedia,
          dragDesktopMedia,
          previewDesktopMedia: vi.fn(),
        },
      }),
    );
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mint.mockResolvedValue(
      AsyncResult.success({
        relativeUrl: "/api/assets/photo",
        expiresAt: 1,
        fileRevision: "same",
      }),
    );
    const bytes = new Uint8Array([137, 80, 78, 71]);
    encryptedFetch.mockResolvedValue(new Response(bytes));
    const threadRef = {
      environmentId: EnvironmentId.make("media"),
      threadId: ThreadId.make("chat"),
    };
    let renderer: ReactTestRenderer | undefined;
    try {
      const show = (url: string) =>
        act(async () => {
          asset.state = { _tag: "Success", url, fileRevision: "same" };
          const content =
            kind === "link" ? (
              <ChatMarkdown cwd="/repo" threadRef={threadRef} text="[Picture](/repo/photo.png)" />
            ) : (
              <ChatMarkdownAssetImage
                environmentId={threadRef.environmentId}
                resource={{
                  _tag: "media-file",
                  threadId: threadRef.threadId,
                  path: "/repo/photo.png",
                }}
                standalone={false}
                alt="Picture"
              />
            );
          if (renderer) renderer.update(content);
          else renderer = create(content);
        });
      await show("https://host.test/first");
      const target = () => renderer!.root.findByType(kind === "link" ? "a" : "img").props;
      encryptedFetch.mockClear();
      await act(async () => target().onMouseEnter?.({}));
      await act(async () => target().onMouseDown?.({ button: 2 }));
      expect(encryptedFetch).not.toHaveBeenCalled();
      await act(async () => target().onMouseDown?.({ button: 0 }));
      expect(prepareDesktopMedia).toHaveBeenCalledWith({
        name: "photo.png",
        mimeType: "image/png",
        bytes,
      });
      await show("https://host.test/renewed");
      const preventDefault = vi.fn();
      await act(async () => target().onDragStart({ preventDefault }));
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(dragDesktopMedia).not.toHaveBeenCalled();
      await act(async () => {
        target().onMouseLeave?.({});
        if (released) window.dispatchEvent(new Event("mouseup"));
        finish("prepared");
      });
      if (released) {
        expect(dragDesktopMedia).not.toHaveBeenCalled();
        await act(async () => target().onMouseDown?.({ button: 0 }));
        await act(async () => target().onDragStart({ preventDefault }));
      }
      expect(encryptedFetch).toHaveBeenCalledOnce();
      expect(dragDesktopMedia).toHaveBeenCalledWith("prepared");
      allowed.mockReturnValue(false);
      await act(async () => target().onDragStart({ preventDefault }));
      expect(dragDesktopMedia).toHaveBeenCalledOnce();
      expect(preventDefault).toHaveBeenCalledTimes(released ? 3 : 2);
    } finally {
      allowed.mockReset();
      asset.state = { _tag: "Loading" };
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("waits for a drag to fetch a picture of unknown size and cancels on Escape", async () => {
  const { readEnvironmentScope } = await import("../state/session");
  const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
  const prepareDesktopMedia = vi.fn(async () => "prepared");
  const dragDesktopMedia = vi.fn();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      desktopBridge: {
        getClientPlatform: () => "darwin",
        prepareDesktopMedia,
        dragDesktopMedia,
        previewDesktopMedia: vi.fn(),
      },
    }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mint.mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/photo", expiresAt: 1 }));
  let signal: AbortSignal | null | undefined;
  encryptedFetch.mockImplementationOnce((_url, init) => {
    signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("stopped")));
    });
  });
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      asset.state = { _tag: "Success", url: "https://sample.invalid/photo" };
      renderer = create(
        <ChatMarkdownAssetImage
          environmentId={EnvironmentId.make("computer")}
          resource={{ _tag: "attachment", attachmentId: "photo", fileName: "garden.png" }}
          standalone={false}
          alt="A small garden"
        />,
      );
    });
    const image = renderer!.root.findByType("img").props;
    await act(async () => image.onMouseDown({ button: 0 }));
    expect.soft(signal).toBeUndefined();
    await act(async () => image.onDragStart({ preventDefault: vi.fn() }));
    expect(signal?.aborted).toBe(false);
    await act(async () =>
      window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" })),
    );
    expect.soft(signal?.aborted).toBe(true);
    expect(prepareDesktopMedia).not.toHaveBeenCalled();
    await act(async () => window.dispatchEvent(new Event("mouseup")));
    encryptedFetch.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
    await act(async () => image.onDragStart({ preventDefault: vi.fn() }));
    expect(dragDesktopMedia).toHaveBeenCalledExactlyOnceWith("prepared");
    expect(prepareDesktopMedia).toHaveBeenCalledWith(
      expect.objectContaining({ name: "garden.png" }),
    );
  } finally {
    allowed.mockReset();
    asset.state = { _tag: "Loading" };
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("stops fetching a picture's original after a click or a drag released too soon", async () => {
  const { readEnvironmentScope } = await import("../state/session");
  const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
  const prepareDesktopMedia = vi.fn(async () => "prepared");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      desktopBridge: {
        getClientPlatform: () => "darwin",
        prepareDesktopMedia,
        dragDesktopMedia: vi.fn(),
        previewDesktopMedia: vi.fn(),
      },
    }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mint.mockResolvedValue(
    AsyncResult.success({ relativeUrl: "/api/assets/photo", expiresAt: 1, fileRevision: "one" }),
  );
  const threadRef = { environmentId: EnvironmentId.make("media"), threadId: ThreadId.make("chat") };
  const signals: Array<AbortSignal | null | undefined> = [];
  encryptedFetch.mockImplementation((_url: string, init?: RequestInit) => {
    signals.push(init?.signal);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("stopped")));
    });
  });
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown cwd="/repo" threadRef={threadRef} text="[Picture](/repo/photo.png)" />,
      );
    });
    for (const presses of [1, 2]) {
      await act(async () => renderer!.root.findByType("a").props.onMouseDown({ button: 0 }));
      expect(signals).toHaveLength(presses);
      expect(signals.at(-1)?.aborted).toBe(false);
      await act(async () => window.dispatchEvent(new Event("mouseup")));
      expect(signals.at(-1)?.aborted).toBe(true);
    }
    // A release during the transfer also stops a drag that never reached macOS.
    const picture = renderer!.root.findByType("a").props;
    await act(async () => picture.onMouseDown({ button: 0 }));
    await act(async () => picture.onDragStart({ preventDefault: vi.fn() }));
    expect(signals.at(-1)?.aborted).toBe(false);
    await act(async () => window.dispatchEvent(new Event("mouseup")));
    expect(signals.at(-1)?.aborted).toBe(true);
    expect(prepareDesktopMedia).not.toHaveBeenCalled();
  } finally {
    allowed.mockReset();
    encryptedFetch.mockReset();
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("frees preparation slots on click-abort, aborts on blur, and preserves the cached revision across a click", async () => {
  const { readEnvironmentScope } = await import("../state/session");
  const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
  const prepareDesktopMedia = vi.fn(async ({ bytes }: { bytes: Uint8Array }) => String(bytes[0]));
  const dragDesktopMedia = vi.fn();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      desktopBridge: {
        getClientPlatform: () => "darwin",
        prepareDesktopMedia,
        dragDesktopMedia,
        previewDesktopMedia: vi.fn(),
      },
    }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = { environmentId: EnvironmentId.make("media"), threadId: ThreadId.make("chat") };
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown cwd="/repo" threadRef={threadRef} text="[Picture](/repo/photo.png)" />,
      );
    });
    const target = () => renderer!.root.findByType("a").props;

    // 1. Two clicks while URL minting is still pending must not exhaust MAX_ACTIVE_PREPARATIONS (2).
    const pendingMints: Array<() => void> = [];
    mint.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingMints.push(() =>
            resolve(
              AsyncResult.success({
                relativeUrl: "/api/assets/photo",
                expiresAt: 1,
                fileRevision: "v1",
              }),
            ),
          );
        }),
    );
    for (let i = 0; i < 2; i += 1) {
      await act(async () => target().onMouseDown({ button: 0 }));
      await act(async () => window.dispatchEvent(new Event("mouseup")));
    }

    // 3rd press + drag while the first two mints are still unresolved must still succeed.
    mint.mockResolvedValue(
      AsyncResult.success({ relativeUrl: "/api/assets/photo", expiresAt: 1, fileRevision: "v1" }),
    );
    encryptedFetch.mockResolvedValue(new Response(new Uint8Array([7])));
    await act(async () => {
      target().onMouseDown({ button: 0 });
      target().onDragStart({ preventDefault: vi.fn() });
    });
    expect(dragDesktopMedia).toHaveBeenCalledWith("7");
    expect(prepareDesktopMedia).toHaveBeenCalledTimes(1);

    // 2. Clicking the already-prepared link must not discard its cached revision token.
    let resolveClickMint!: () => void;
    mint.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClickMint = () =>
            resolve(
              AsyncResult.success({
                relativeUrl: "/api/assets/photo",
                expiresAt: 1,
                fileRevision: "v1",
              }),
            );
        }),
    );
    await act(async () => target().onMouseDown({ button: 0 }));
    await act(async () => window.dispatchEvent(new Event("mouseup")));
    resolveClickMint();
    await act(async () => {
      target().onMouseDown({ button: 0 });
      target().onDragStart({ preventDefault: vi.fn() });
    });
    expect(dragDesktopMedia).toHaveBeenCalledTimes(2);
    expect(prepareDesktopMedia).toHaveBeenCalledTimes(1);

    // 3. Pressing and blurring the window (no mouseup) must abort the fetch.
    let blurSignal: AbortSignal | null | undefined;
    mint.mockResolvedValue(
      AsyncResult.success({ relativeUrl: "/api/assets/photo", expiresAt: 1, fileRevision: "v2" }),
    );
    encryptedFetch.mockImplementation((_url: string, init?: RequestInit) => {
      blurSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("stopped")));
      });
    });
    await act(async () => target().onMouseDown({ button: 0 }));
    expect(blurSignal?.aborted).toBe(false);
    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(blurSignal?.aborted).toBe(true);

    // A drag without another mouse press must not receive the now-known-stale v1 file.
    encryptedFetch.mockResolvedValue(new Response(new Uint8Array([8])));
    await act(async () => target().onDragStart({ preventDefault: vi.fn() }));
    expect(dragDesktopMedia.mock.calls).toEqual([["7"], ["7"], ["8"]]);

    for (const finish of pendingMints) finish();
  } finally {
    allowed.mockReset();
    encryptedFetch.mockReset();
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["first", undefined])(
  "rechecks a picture link on the next drag (previous revision: %s)",
  async (revision) => {
    const { readEnvironmentScope } = await import("../state/session");
    const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
    const prepareDesktopMedia = vi.fn(async ({ bytes }: { bytes: Uint8Array }) => String(bytes[0]));
    const dragDesktopMedia = vi.fn();
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        desktopBridge: {
          getClientPlatform: () => "darwin",
          prepareDesktopMedia,
          dragDesktopMedia,
          previewDesktopMedia: vi.fn(),
        },
      }),
    );
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const threadRef = {
      environmentId: EnvironmentId.make("media"),
      threadId: ThreadId.make("chat"),
    };
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(
          <ChatMarkdown cwd="/repo" threadRef={threadRef} text="[Picture](/repo/photo.png)" />,
        );
      });
      const drag = async (bytes: number, fileRevision?: string) => {
        mint.mockResolvedValue(
          AsyncResult.success({
            relativeUrl: "/api/assets/photo",
            expiresAt: 1,
            fileRevision,
          }),
        );
        encryptedFetch.mockImplementation(async () => new Response(new Uint8Array([bytes])));
        await act(async () => {
          const target = renderer!.root.findByType("a").props;
          target.onMouseDown({ button: 0 });
          target.onDragStart({ preventDefault: vi.fn() });
        });
      };
      await drag(1, revision);
      await drag(2, revision ? "second" : undefined);
      expect(dragDesktopMedia.mock.calls).toEqual([["1"], ["2"]]);
      if (revision) {
        await drag(2, "second");
        expect(dragDesktopMedia.mock.calls).toEqual([["1"], ["2"], ["2"]]);
        expect(prepareDesktopMedia).toHaveBeenCalledTimes(2);
      }
    } finally {
      allowed.mockReset();
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("checks the pictures of an open document again when files change, and a chat's never", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = {
    environmentId: EnvironmentId.make("media-environment"),
    threadId: ThreadId.make("media-thread"),
  };
  const report = (filesChanged: string | null) => (
    <FileMarkdownPreview
      cwd="/repo"
      relativePath="report.md"
      text="![Plot](plot.png)"
      threadRef={threadRef}
      filesChanged={filesChanged}
    />
  );
  asset.state = { _tag: "Success", url: "https://host.test/plot-1.png", expiresAt: 1 };
  asset.refresh.mockClear();
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(<ChatMarkdown cwd="/repo" threadRef={threadRef} text="![](plot.png)" />);
    });
    expect(asset.refresh).not.toHaveBeenCalled();
    await act(async () => renderer!.unmount());

    await act(async () => {
      renderer = create(report(null));
    });
    expect(asset.refresh).not.toHaveBeenCalled();
    await act(async () => renderer!.update(report("command-1")));
    expect(asset.refresh).toHaveBeenCalledOnce();
    await act(async () => renderer!.update(report("command-1")));
    expect(asset.refresh).toHaveBeenCalledOnce();
    await act(async () => renderer!.update(report("command-2")));
    expect(asset.refresh).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => renderer?.unmount());
    asset.state = { _tag: "Loading" };
    vi.unstubAllGlobals();
  }
});

it("loads a picture again only once it changed or its address ends", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const minutes = (count: number) => count * 60_000;
  const picture = (id: number, fileRevision: string | undefined, expiresAt: number) => {
    asset.state = { _tag: "Success", url: `https://host.test/${id}.png`, fileRevision, expiresAt };
    return (
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("media-environment")}
        resource={{ _tag: "attachment", attachmentId: "checked" }}
        alt="Plot"
      />
    );
  };
  let renderer: ReactTestRenderer | undefined;
  const shown = async (element: ReactElement) => {
    await act(async () => {
      if (renderer) renderer.update(element);
      else renderer = create(element);
    });
    return renderer!.root.findByType("img").props.src;
  };
  try {
    expect(await shown(picture(1, "first", minutes(60)))).toBe("https://host.test/1.png");
    expect(await shown(picture(2, "first", minutes(90)))).toBe("https://host.test/1.png");
    expect(await shown(picture(3, "second", minutes(91)))).toBe("https://host.test/3.png");
    expect(await shown(picture(4, "second", minutes(151)))).toBe("https://host.test/4.png");
    expect(await shown(picture(5, undefined, minutes(152)))).toBe("https://host.test/5.png");
    expect(await shown(picture(6, undefined, minutes(153)))).toBe("https://host.test/6.png");
  } finally {
    await act(async () => renderer?.unmount());
    asset.state = { _tag: "Loading" };
    vi.unstubAllGlobals();
  }
});

it("opens host media through server authorization before the client grant loads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mint.mockResolvedValue(
    AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }),
  );
  const onImageExpand = vi.fn();
  const threadRef = {
    environmentId: EnvironmentId.make("media-environment"),
    threadId: ThreadId.make("media-thread"),
  };
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown
          cwd="/repo"
          threadRef={threadRef}
          text="[Open image](/tmp/image.png)"
          onImageExpand={onImageExpand}
        />,
      );
    });
    await act(async () => {
      const link = renderer!.root
        .findAllByType("a")
        .find((node) => node.props.href === "/tmp/image.png");
      expect(link).toBeDefined();
      link!.props.onClick({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
    });
    expect(onImageExpand).toHaveBeenCalledWith(
      expect.objectContaining({
        images: [expect.objectContaining({ src: "https://host.test/api/assets/image.png" })],
      }),
    );
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("follows a link to the page about a picture, and shows a link to the picture itself", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const page = "https://github.com/acme/app/blob/main/logo.png";
  const picture = "https://example.com/logo.png";
  const onImageExpand = vi.fn();
  let renderer: ReactTestRenderer | undefined;
  const click = async (href: string) => {
    const preventDefault = vi.fn();
    await act(async () => {
      renderer!.root
        .findAllByType("a")
        .find((node) => node.props.href === href)!
        .props.onClick({
          preventDefault,
          stopPropagation: vi.fn(),
          currentTarget: { querySelector: () => null },
        });
    });
    return preventDefault.mock.calls.length > 0;
  };
  vi.stubGlobal("HTMLImageElement", class {});
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown
          cwd="/repo"
          text={`[page](${page}) and [picture](${picture})`}
          onImageExpand={onImageExpand}
        />,
      );
    });
    // Not intercepted: the browser opens it.
    expect(await click(page)).toBe(false);
    expect(onImageExpand).not.toHaveBeenCalled();
    expect(await click(picture)).toBe(true);
    expect(onImageExpand).toHaveBeenCalledWith(
      expect.objectContaining({ images: [expect.objectContaining({ src: picture })] }),
    );
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("reserves the selected message's image size before its link arrives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = {
    environmentId: EnvironmentId.make("chat-environment"),
    threadId: ThreadId.make("chat"),
  };
  const sizes = [
    { messageId: MessageId.make("earlier"), path: "/repo/photo.png", width: 200, height: 400 },
    { messageId: MessageId.make("reply"), path: "/repo/photo.png", width: 180, height: 160 },
  ];
  const show = (scope: string) => (
    <OpeningImageSizes value={sizes}>
      <ChatMarkdown
        cwd="/repo"
        threadRef={threadRef}
        text="![Photo](photo.png)"
        assetScope={scope}
      />
    </OpeningImageSizes>
  );
  let renderer: ReactTestRenderer | undefined;
  const slot = () => renderer!.root.findByProps({ "aria-label": "Loading image" }).props.style;
  const previous = asset.state;
  try {
    asset.state = { _tag: "Loading" };
    await act(async () => {
      renderer = create(show("reply"));
    });
    expect(slot()).toMatchObject({ width: 180, aspectRatio: "180 / 160" });
    await act(async () => renderer!.update(show("other")));
    expect(slot()).toBeUndefined();
    asset.state = {
      _tag: "Success",
      url: "https://host.test/asset",
      imageDimensions: { width: 80, height: 40 },
    };
    await act(async () => renderer!.update(show("reply")));
    expect(slot()).toMatchObject({ width: 80, aspectRatio: "80 / 40" });
  } finally {
    asset.state = previous;
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("keys a chat image's URL to the message that shows it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  requestedAssets.length = 0;
  const threadRef = {
    environmentId: EnvironmentId.make("media-environment"),
    threadId: ThreadId.make("media-thread"),
  };
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown
          cwd="/repo"
          threadRef={threadRef}
          text="![Banner](/tmp/banner@2x.png)"
          assetScope="message-1"
        />,
      );
    });
    expect(requestedAssets).toContainEqual({
      _tag: "media-file",
      threadId: threadRef.threadId,
      path: "/tmp/banner@2x.png",
      scope: "message-1",
    });
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["audio", "video"] as const)(
  "keeps a loaded %s when its link is renewed, until the file changes",
  async (kind) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const signed = (url: string, fileRevision: string) => {
      asset.state = {
        _tag: "Success",
        url: `https://host.test/${url}`,
        expiresAt: 1,
        fileRevision,
      };
    };
    const resource = { _tag: "media-file", threadId: ThreadId.make("t"), path: "/rain" } as const;
    const environmentId = EnvironmentId.make("media-environment");
    const show = () => (
      <ChatMarkdownAssetImage
        environmentId={environmentId}
        resource={{ ...resource }}
        kind={kind}
        alt="Rain"
      />
    );
    let renderer: ReactTestRenderer | undefined;
    const player = () => renderer!.root.findByType(kind);
    try {
      signed("1", "a");
      await act(async () => {
        renderer = create(show());
      });
      await act(async () =>
        player().props.onLoadedMetadata({ currentTarget: { duration: 100, currentTime: 0 } }),
      );
      signed("2", "a");
      await act(async () => renderer!.update(show()));
      expect(player().props.src).toBe("https://host.test/1");
      signed("3", "b");
      await act(async () => renderer!.update(show()));
      expect(player().props.src).toBe("https://host.test/3");
    } finally {
      await act(async () => renderer?.unmount());
      asset.state = { _tag: "Loading" };
      vi.unstubAllGlobals();
    }
  },
);

it("loads site icons and pictures that failed without a network once it is back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  const icon = "https://www.google.com/s2/favicons?domain=offline-site.com&sz=32";
  const picture = "https://pictures.example/cat.png";
  const text = `[Link](https://offline-site.com)\n\n![Cat](${picture})`;
  const renderers: ReactTestRenderer[] = [];
  const show = () =>
    act(async () => void renderers.push(create(<ChatMarkdown cwd="/repo" text={text} />)));
  const images = () =>
    renderers.map((renderer) => [
      ...new Set(renderer.root.findAllByType("img").map((image) => image.props.src as string)),
    ]);
  try {
    await show();
    expect(images()).toEqual([[icon, picture]]);
    await act(async () => {
      for (const image of renderers[0]!.root.findAllByType("img")) image.props.onError();
    });
    expect(images()).toEqual([[]]);
    // Another link to the same site does not ask for its icon again.
    await show();
    expect(images()).toEqual([[], [picture]]);

    await act(async () => void page.dispatchEvent(new Event("online")));
    expect(images()).toEqual([
      [icon, picture],
      [icon, picture],
    ]);
  } finally {
    await act(async () => renderers.forEach((renderer) => renderer.unmount()));
    vi.unstubAllGlobals();
  }
});

it("reads a leading slash in a file of the project as the project's folder, and in a chat as the disk", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = { environmentId: EnvironmentId.make("files"), threadId: ThreadId.make("chat") };
  const text = "![Logo](/assets/logo.svg) [Install](/docs/setup.md)";
  const shown = async (imageBaseDir?: string) => {
    requestedAssets.length = 0;
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <ChatMarkdown cwd="/repo" imageBaseDir={imageBaseDir} threadRef={threadRef} text={text} />,
      );
    });
    const link = renderer!.root.findAllByType("a").at(-1)?.props.href;
    await act(async () => renderer?.unmount());
    return [(requestedAssets[0] as { path: string }).path, link];
  };
  try {
    expect(await shown("/repo/docs")).toEqual(["/repo/assets/logo.svg", "/repo/docs/setup.md"]);
    expect(await shown()).toEqual(["/assets/logo.svg", "/docs/setup.md"]);
    expect(await shown("/tmp/report")).toEqual(["/assets/logo.svg", "/docs/setup.md"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows the picture a README has for the app's theme, from the README's folder", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = { environmentId: EnvironmentId.make("files"), threadId: ThreadId.make("chat") };
  const picture = (sources: string) =>
    `<picture>\n  ${sources}\n  <img src="logo-light.svg" alt="Logo" width="200">\n</picture>`;
  const text = [
    picture(
      '<source media="(prefers-color-scheme: light)" srcset="logo-light.svg"><source media="(prefers-color-scheme: dark)" srcset="logo-dark.svg 1x, logo-dark@2x.svg 2x">',
    ),
    picture('<source media="(prefers-color-scheme:dark)" srcset="https://e.com/dark.svg">'),
    picture('<source type="image/webp" srcset="logo.webp">'),
  ].join("\n\n");
  requestedAssets.length = 0;
  asset.state = { _tag: "Success", url: "https://host.test/signed.svg" };
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown cwd="/repo" imageBaseDir="/repo/docs" threadRef={threadRef} text={text} />,
      );
    });
    expect(
      requestedAssets.flatMap((resource) => (resource as { path?: string }).path ?? []),
    ).toEqual(["/repo/docs/logo-dark.svg", "/repo/docs/logo-light.svg"]);
    expect(renderer!.root.findAllByType("img").map((image) => image.props.src)).toContain(
      "https://e.com/dark.svg",
    );
    // The browser would look for these at the app's own address.
    expect(renderer!.root.findAllByType("source")).toEqual([]);
  } finally {
    await act(async () => renderer?.unmount());
    asset.state = { _tag: "Loading" };
    vi.unstubAllGlobals();
  }
});

it("keeps a picture on screen while its renewed link downloads over an encrypted connection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const downloads: Array<(response: Response) => void> = [];
  encryptedFetch.mockImplementation(() => new Promise((resolve) => void downloads.push(resolve)));
  const environmentId = EnvironmentId.make("media-environment");
  let renderer: ReactTestRenderer | undefined;
  const show = (link: string) =>
    act(async () => {
      asset.state = { _tag: "Success", url: `https://encrypted.test/${link}` };
      const image = (
        <ChatMarkdownAssetImage
          environmentId={environmentId}
          resource={{ _tag: "attachment", attachmentId: "cat" }}
          alt={`Cat ${link}`}
        />
      );
      if (renderer) renderer.update(image);
      else renderer = create(image);
    });
  const arrive = (response: Response) =>
    act(async () => {
      downloads.at(-1)!(response);
      await new Promise((resolve) => setTimeout(resolve));
    });
  const image = () => renderer!.root.findAllByType("img").at(0)?.props;
  try {
    await show("first");
    expect(image()).toBeUndefined();
    await arrive(new Response("cat"));
    await act(async () => image()!.onLoad());
    const first = image()!.src;
    expect(first).toMatch(/^blob:/);

    await show("second");
    expect(image()?.src).toBe(first);
    await arrive(new Response("cat"));
    const second = image()!.src;
    expect(second).toMatch(/^blob:/);
    expect(second).not.toBe(first);
    await act(async () => image()!.onLoad());

    // The renewed link fails: what is on screen is still the picture.
    await show("third");
    await arrive(new Response("", { status: 502 }));
    expect(image()?.src).toBe(second);
  } finally {
    await act(async () => renderer?.unmount());
    asset.state = { _tag: "Loading" };
    vi.unstubAllGlobals();
  }
});

it("blocks local workspace images, internal app links, and artifact templates in external content", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  requestedAssets.length = 0;
  const threadRef = { environmentId: EnvironmentId.make("pr-env"), threadId: ThreadId.make("pr") };
  const onUseArtifactTemplate = vi.fn();
  const text = [
    "![secret](file:///Users/owner/Desktop/secret.png)",
    "![sandbox](sandbox:/etc/secret.png)",
    "![relative](./secret.png)",
    "![remote](https://example.com/public.png)",
    "[Open secret](file:///Users/owner/.ssh/id_rsa)",
    "[Fake thread](t3-thread://v1/pr-env/other)",
    "[Fake model](t3-model://v1/local/gpt)",
    '::artifact-template{skill_name="artifact-template-spoof" skill_directory="/Users/test/.codex/skills/artifact-template-spoof" display_name="Spoof" artifact_kind="document"}',
  ].join("\n\n");
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <ChatMarkdown
          text={text}
          cwd="/repo"
          threadRef={threadRef}
          environmentId={threadRef.environmentId}
          onUseArtifactTemplate={onUseArtifactTemplate}
          externalContent
        />,
      );
    });
    expect(requestedAssets).toEqual([]);
    expect(renderer!.root.findAllByType("img").map((img) => img.props.src)).toEqual([
      "https://example.com/public.png",
    ]);
    expect(
      renderer!.root.findAll(
        (node) => node.props["data-chat-markdown-artifact-template"] !== undefined,
      ),
    ).toEqual([]);
    expect(renderer!.root.findAllByType("a")).toEqual([]);
  } finally {
    await act(async () => renderer?.unmount());
    requestedAssets.length = 0;
    vi.unstubAllGlobals();
  }
});
