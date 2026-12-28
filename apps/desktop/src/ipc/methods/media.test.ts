// @effect-diagnostics nodeBuiltinImport:off -- The temp-store test inspects its disposable files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { afterEach, describe, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as Effect from "effect/Effect";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";

vi.mock("electron", () => ({ nativeImage: { createFromNamedImage: vi.fn() } }));
import * as Electron from "electron";
import { isTrustedMediaSender, mediaIpcMethods, startDesktopMediaDrag } from "./media.ts";
import {
  DesktopMediaStore,
  MAX_DESKTOP_MEDIA_BYTES,
  MAX_TEMP_MEDIA_FILES,
  validateDesktopMediaInput,
} from "./mediaStore.ts";

const stores: DesktopMediaStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.dispose()));
});

describe("desktop media ipc", () => {
  it("requires the exact main web contents, main frame, and trusted origin", () => {
    const frame = { url: "t3code://app/chat", isDestroyed: () => false };
    const main = {
      isDestroyed: () => false,
      webContents: { id: 7, mainFrame: frame, isDestroyed: () => false },
    };
    expect(
      isTrustedMediaSender(
        { sender: main.webContents, senderFrame: main.webContents.mainFrame },
        main,
        "t3code://app/",
      ),
    ).toBe(true);
    expect(
      isTrustedMediaSender(
        { sender: main.webContents, senderFrame: main.webContents.mainFrame },
        main,
        "t3code-dev://app/",
      ),
    ).toBe(false);
    expect(
      isTrustedMediaSender({ sender: { id: 7 }, senderFrame: main.webContents.mainFrame }, main),
    ).toBe(false);
    expect(
      isTrustedMediaSender(
        { sender: main.webContents, senderFrame: { url: "t3code://app/" } },
        main,
      ),
    ).toBe(false);
    expect(isTrustedMediaSender({ sender: main.webContents }, main)).toBe(false);
    expect(isTrustedMediaSender(undefined, main)).toBe(false);
    const untrustedFrame = { url: "file:///tmp/evil.html", isDestroyed: () => false };
    const driftedMain = {
      isDestroyed: () => false,
      webContents: { id: 7, mainFrame: untrustedFrame, isDestroyed: () => false },
    };
    expect(
      isTrustedMediaSender(
        { sender: driftedMain.webContents, senderFrame: untrustedFrame },
        driftedMain,
      ),
    ).toBe(false);
  });
  it("rejects invalid payloads and bounds the materialized bytes", () => {
    expect(
      validateDesktopMediaInput({
        name: "a.png",
        mimeType: "image/png",
        bytes: new Uint8Array([1]),
      }),
    ).toBe(true);
    expect(
      validateDesktopMediaInput({ name: "a", mimeType: "text/html", bytes: new Uint8Array([1]) }),
    ).toBe(false);
    expect(
      validateDesktopMediaInput({ name: "a", mimeType: "image/png", bytes: new Uint8Array() }),
    ).toBe(false);
    expect(
      validateDesktopMediaInput({
        name: "a",
        mimeType: "image/png",
        bytes: new Uint8Array(MAX_DESKTOP_MEDIA_BYTES + 1),
      }),
    ).toBe(false);
  });
  const temp = useTempDirs();
  it("drags the original only with a file ticket accepted by this Mac for the requesting window", async () => {
    const store = await DesktopMediaStore.create();
    stores.push(store);
    const file = NodePath.join(temp("drag-local-"), "report.txt");
    await NodeFSP.writeFile(file, "original");
    const info = await NodeFSP.stat(file, { bigint: true });
    const ticket = (fields: Record<string, unknown> = {}) =>
      Buffer.from(
        JSON.stringify({
          version: 1,
          kind: "file-save",
          fileName: "report.txt",
          filePath: file,
          device: String(info.dev),
          inode: String(info.ino),
          ...fields,
        }),
      ).toString("base64url") + ".signature";
    const check = vi.fn(async () => true);
    expect(await store.prepareOriginal(file, 7, check)).toBeNull();
    expect(await store.prepareOriginal(ticket({ kind: "attachment" }), 7, check)).toBeNull();
    expect(await store.prepareOriginal(ticket(), 7, async () => false)).toBeNull();
    expect(await store.prepareOriginal(ticket({ inode: "0" }), 7, check)).toBeNull();
    expect(await store.prepareOriginal(ticket({ fileName: "alias.txt" }), 7, check)).toBeNull();
    const original = await store.prepareOriginal(ticket(), 7, check);
    expect(original?.path).toBe(file);
    const token = original?.token;
    expect(token).toBeTruthy();
    expect(check).toHaveBeenCalledWith("/api/assets/" + ticket() + "/download");
    expect(store.get(token)).toBeNull();
    expect(store.get(token, "drag", 8)).toBeNull();
    expect(store.get(token, "drag", 7)).toBe(file);
    expect(store.get(token, "drag", 7)).toBeNull();
    await store.prepareOriginal(ticket(), 7, check);
    await store.dispose();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("original");
  });
  it("keeps an iPhone photo's own extension", async () => {
    const store = await DesktopMediaStore.create();
    stores.push(store);
    const name = async (input: { name: string; mimeType: string }) =>
      NodePath.basename(
        store.get(await store.prepare({ ...input, bytes: new Uint8Array([1]) })) ?? "",
      );
    expect(await name({ name: "IMG_0001.HEIC", mimeType: "image/heic" })).toBe("IMG_0001.HEIC");
    expect(await name({ name: "photo", mimeType: "image/heic" })).toBe("photo.heic");
    expect(await name({ name: "notes.txt", mimeType: "image/png" })).toBe("notes.txt.png");
  });
  // macOS empties its temp folder of what was not used for three days, while the app runs on.
  it("still prepares a picture after the system removed its folder", async () => {
    const store = await DesktopMediaStore.create();
    stores.push(store);
    const prepare = () =>
      store.prepare({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array([1]) });
    const first = store.get(await prepare())!;
    await NodeFSP.rm(NodePath.dirname(NodePath.dirname(first)), { recursive: true });
    const second = store.get(await prepare())!;
    expect((await NodeFSP.readFile(second)).byteLength).toBe(1);
  });
  // Every hovered picture is prepared for dragging, so sweeping over a gallery fills the store.
  it("makes room for the next picture instead of refusing it", async () => {
    const store = await DesktopMediaStore.create();
    stores.push(store);
    const prepare = (index: number) =>
      store.prepare({
        name: `${index}.png`,
        mimeType: "image/png",
        bytes: new Uint8Array([index % 256]),
      });
    const previewed = await prepare(0);
    store.pinPreview(previewed);
    const second = await prepare(1);
    const secondFile = store.get(second)!;
    let last = second;
    for (let index = 2; index <= MAX_TEMP_MEDIA_FILES; index += 1) last = await prepare(index);
    expect(NodePath.basename(store.get(last)!)).toBe(`${MAX_TEMP_MEDIA_FILES}.png`);
    // The oldest goes, but never the one Quick Look shows.
    expect(store.get(previewed)).not.toBeNull();
    expect(store.get(second)).toBeNull();
    await expect(NodeFSP.stat(secondFile)).rejects.toThrow();
  });
  it.effect("materializes supplied bytes only for the main frame, using opaque tokens", () =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => DesktopMediaStore.create());
      stores.push(store);
      const mainFrame = { url: "t3code://app/chat", isDestroyed: () => false };
      const main = {
        isDestroyed: () => false,
        webContents: { id: 7, mainFrame, isDestroyed: () => false },
        previewFile: vi.fn(),
        closeFilePreview: vi.fn(),
      };
      const windowLayer = {
        main: Effect.succeedSome(main),
      } as unknown as ElectronWindow.ElectronWindow["Service"];
      const methods = mediaIpcMethods(store);
      const input = {
        name: "../../danger.png",
        mimeType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
      };
      const wrongFrame = { sender: main.webContents, senderFrame: { url: "t3code://app/chat" } };
      const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
      const denied = yield* methods.prepare
        .handler(input, wrongFrame)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer), Effect.exit);
      expect(denied._tag).toBe("Failure");
      const token = yield* methods.prepare
        .handler(input, valid)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer));
      expect(token).not.toContain("danger");
      const file = store.get(token);
      expect(file).not.toBeNull();
      expect(NodePath.basename(file!)).toBe("_.._danger.png");
      const bytes = yield* Effect.promise(() => NodeFSP.readFile(file!));
      expect([...bytes]).toEqual([1, 2, 3]);
      const invalid = yield* methods.preview
        .handler("/tmp/anything", valid)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer));
      expect(invalid).toBe(false);
      const opened = yield* methods.preview
        .handler(token, valid)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer));
      expect(opened).toBe(true);
      expect(main.previewFile).toHaveBeenCalledWith(file);
      const startDrag = vi.fn();
      const mainWithDrag = { ...main, webContents: { ...main.webContents, startDrag } };
      const dragEvent = {
        sender: mainWithDrag.webContents,
        senderFrame: mainWithDrag.webContents.mainFrame,
      };
      const icon = { isEmpty: () => false, resize: () => ({}) };
      const window = mainWithDrag as unknown as import("electron").BrowserWindow;
      const makeIcon = () => icon as unknown as import("electron").NativeImage;
      expect(
        startDesktopMediaDrag({ ...dragEvent, senderFrame: {} }, window, token, store, makeIcon),
      ).toBe(false);
      expect(startDesktopMediaDrag(dragEvent, window, "/tmp/anything", store, makeIcon)).toBe(
        false,
      );
      expect(startDesktopMediaDrag(dragEvent, window, token, store, makeIcon)).toBe(true);
      expect(startDrag).toHaveBeenCalledOnce();
      // The Mac may have the app's ICNS but no separate PNG.
      const empty = () => ({ isEmpty: () => true }) as Electron.NativeImage;
      vi.mocked(Electron.nativeImage.createFromNamedImage).mockReturnValueOnce(makeIcon());
      expect(startDesktopMediaDrag(dragEvent, window, token, store, empty)).toBe(true);
      expect(startDrag).toHaveBeenCalledTimes(2);
      const document = {
        name: "notes.txt",
        bytes: new Uint8Array([0, 1, 2, 255]),
        mimeType: "application/octet-stream",
        dragOnly: true,
      };
      const dragToken = yield* methods.prepare
        .handler(document, valid)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer));
      expect(startDesktopMediaDrag(dragEvent, window, dragToken, store, makeIcon)).toBe(true);
      const dragged = startDrag.mock.calls.at(-1)![0].file as string;
      expect(NodePath.basename(dragged)).toBe("notes.txt");
      expect([...(yield* Effect.promise(() => NodeFSP.readFile(dragged)))]).toEqual([
        ...document.bytes,
      ]);
      const quickLook = yield* methods.preview
        .handler(dragToken, valid)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer));
      expect(quickLook).toBe(false);
      expect(main.previewFile).toHaveBeenCalledOnce();
      yield* methods.close
        .handler(token, valid)
        .pipe(Effect.provideService(ElectronWindow.ElectronWindow, windowLayer));
      expect(main.closeFilePreview).toHaveBeenCalledOnce();
      yield* Effect.promise(() => store.dispose());
      const exists = yield* Effect.promise(() =>
        NodeFSP.stat(file!).then(
          () => true,
          () => false,
        ),
      );
      expect(exists).toBe(false);
    }),
  );
});
