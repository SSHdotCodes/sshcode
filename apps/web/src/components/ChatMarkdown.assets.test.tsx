import { AuthFilesystemReadScope, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ComponentProps, type ReactNode } from "react";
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
const asset = vi.hoisted(() => ({ state: { _tag: "Loading" } as unknown }));
vi.mock("../assets/assetUrls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../assets/assetUrls")>()),
  useAssetUrlState: (_environmentId: unknown, resource: unknown) => {
    requestedAssets.push(resource);
    return asset.state;
  },
  useAssetUrlRefresh: () => async () => null,
}));
const encryptedFetch = vi.hoisted(() => vi.fn<(url: string) => Promise<Response>>());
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

import ChatMarkdown, { ChatMarkdownAssetImage } from "./ChatMarkdown";

it.each(["link", "image"])(
  "drags a message %s as its file and checks access again after hover",
  async (kind) => {
    const { readEnvironmentScope } = await import("../state/session");
    const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
    const prepareDesktopMedia = vi.fn(async () => "prepared");
    const dragDesktopMedia = vi.fn();
    vi.stubGlobal("window", {
      desktopBridge: {
        getClientPlatform: () => "darwin",
        prepareDesktopMedia,
        dragDesktopMedia,
        previewDesktopMedia: vi.fn(),
      },
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mint.mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/photo", expiresAt: 1 }));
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
      await act(async () => target().onMouseEnter?.({}));
      expect(prepareDesktopMedia).toHaveBeenCalledWith({
        name: "photo.png",
        mimeType: "image/png",
        bytes,
      });
      await show("https://host.test/renewed");
      const preventDefault = vi.fn();
      await act(async () => target().onDragStart({ preventDefault }));
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(dragDesktopMedia).toHaveBeenCalledWith("prepared");
      allowed.mockReturnValue(false);
      await act(async () => target().onDragStart({ preventDefault }));
      expect(dragDesktopMedia).toHaveBeenCalledOnce();
      expect(preventDefault).toHaveBeenCalledTimes(2);
    } finally {
      allowed.mockReset();
      asset.state = { _tag: "Loading" };
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  },
);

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
