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

/** The script that does not finish before its window goes; none by default. */
const heldScript = vi.hoisted(() => ({
  name: "no script",
  started: undefined as (() => void) | undefined,
}));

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
        // As Electron does it: a script that runs when its window is destroyed is never answered.
        executeJavaScript: vi.fn((script: string) =>
          script.includes(heldScript.name)
            ? new Promise<void>(() => heldScript.started?.())
            : Promise.resolve(undefined),
        ),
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
    heldScript.name = "no script";
  });

  const begin = (transition: SnapShotTransition, id: string) =>
    transition.begin(
      id,
      { x: 10, y: 20, width: 200, height: 100 },
      "data:image/png;base64,AA==",
      false,
    );
  const holdScript = (name: string) => {
    heldScript.name = name;
    return new Promise<void>((resolve) => {
      heldScript.started = resolve;
    });
  };

  it("lets a snapshot be confirmed when the next one cuts its flight short", async () => {
    const transition = new SnapShotTransition();
    active.push(transition);
    await begin(transition, "first");
    const playing = holdScript("playCaptureTransition()");
    transition.animateTo("first", {
      frame: { x: 0, y: 0, width: 40, height: 20 },
      backgroundColor: "#fff",
      borderColor: "#fff",
      borderWidth: 0,
      cornerRadius: 0,
      scaleFactor: 1,
    });
    await playing;
    const confirmed = transition.complete("first");
    transition.dispose();
    await confirmed;
  });

  it("goes on when the overlay is dropped before it could show the snapshot", async () => {
    const transition = new SnapShotTransition();
    active.push(transition);
    const decoding = holdScript("setCaptureSnapshot");
    const begun = begin(transition, "first");
    await decoding;
    transition.dispose();
    await begun;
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
