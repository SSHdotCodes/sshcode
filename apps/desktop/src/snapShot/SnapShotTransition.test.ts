import * as NodeEvents from "node:events";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";

const createdOverlays = vi.hoisted(
  () =>
    [] as Array<{
      readonly options: Electron.BrowserWindowConstructorOptions;
      readonly loadedUrls: string[];
      readonly openHandler: ReturnType<typeof vi.fn>;
      readonly webContents: NodeEvents.EventEmitter;
      destroyed: boolean;
    }>,
);

vi.mock("electron", () => {
  class MockOverlayWindow {
    readonly webContents: NodeEvents.EventEmitter & {
      readonly executeJavaScript: ReturnType<typeof vi.fn>;
      readonly capturePage: ReturnType<typeof vi.fn>;
      readonly setWindowOpenHandler: ReturnType<typeof vi.fn>;
    };
    private readonly record: (typeof createdOverlays)[number];

    constructor(options: Electron.BrowserWindowConstructorOptions) {
      const openHandler = vi.fn();
      const webContents = Object.assign(new NodeEvents.EventEmitter(), {
        executeJavaScript: vi.fn(async () => undefined),
        capturePage: vi.fn(async () => undefined),
        setWindowOpenHandler: openHandler,
      });
      this.webContents = webContents;
      this.record = {
        options,
        loadedUrls: [],
        openHandler,
        webContents,
        destroyed: false,
      };
      createdOverlays.push(this.record);
    }

    getBounds() {
      return { x: 0, y: 0, width: 1280, height: 720 };
    }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents() {}
    showInactive() {}
    isDestroyed() {
      return this.record.destroyed;
    }
    destroy() {
      this.record.destroyed = true;
    }
    loadURL(url: string) {
      this.record.loadedUrls.push(url);
      return Promise.resolve();
    }
  }

  return {
    BrowserWindow: MockOverlayWindow,
    screen: {
      getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 } }),
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 } }],
    },
  };
});

import { SnapShotTransition } from "./SnapShotTransition.ts";

describe("SnapShotTransition isolation", () => {
  const active: SnapShotTransition[] = [];
  afterEach(() => {
    for (const transition of active.splice(0)) transition.dispose();
    createdOverlays.length = 0;
  });

  it("isolates overlay windows with strict webPreferences, CSP, and navigation blocks", async () => {
    const transition = new SnapShotTransition();
    active.push(transition);

    await transition.begin(
      "transition-1",
      { x: 10, y: 20, width: 200, height: 100 },
      "data:image/png;base64,AA==",
      false,
    );

    expect(createdOverlays).toHaveLength(1);
    const overlay = createdOverlays[0]!;
    expect(overlay.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      webviewTag: false,
    });
    expect(overlay.options.webPreferences?.preload).toBeUndefined();

    const openCallback = overlay.openHandler.mock.calls[0]?.[0] as
      | ((details: { url: string }) => { action: string })
      | undefined;
    expect(openCallback?.({ url: "https://example.com/" })).toEqual({ action: "deny" });

    for (const eventName of ["will-navigate", "will-redirect", "will-attach-webview"]) {
      const preventDefault = vi.fn();
      overlay.webContents.emit(eventName, { preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }

    const html = decodeURIComponent(
      overlay.loadedUrls[0]!.replace(/^data:text\/html;charset=utf-8,/, ""),
    );
    expect(html).toContain(
      `Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"`,
    );
  });
});
