import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import * as NodeURL from "node:url";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { CopiedFiles, droppedFileExecuteBits } from "./copiedFiles.ts";

class CopyFileError extends Schema.TaggedError<CopyFileError>()("CopyFileError", {
  cause: Schema.Defect(),
}) {
  // The window tells a full disk from other faults by these words.
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : "The file could not be copied.";
  }
}

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new CopyFileError({ cause }) });

export function copyFileIpcMethods(
  files: CopiedFiles,
  allowOriginal: () => Effect.Effect<boolean> = () => Effect.succeed(true),
) {
  const callers = DesktopIpc.ANY_APP_WINDOW;
  return [
    DesktopIpc.makeIpcMethod({
      channel: Channels.DROPPED_FILE_EXECUTE_BITS_CHANNEL,
      callers,
      payload: Schema.String,
      result: Schema.Int,
      handler: (file) => attempt(() => droppedFileExecuteBits(file)),
    }),
    DesktopIpc.makeIpcMethod({
      channel: Channels.COPY_ORIGINAL_FILE_CHANNEL,
      callers,
      payload: Schema.String,
      result: Schema.Boolean,
      handler: (file) =>
        Effect.gen(function* () {
          if (!(yield* allowOriginal())) return false;
          return yield* attempt(() => files.original(file));
        }),
    }),
    DesktopIpc.makeIpcMethod({
      channel: Channels.START_FILE_COPY_CHANNEL,
      callers,
      payload: Schema.Void,
      result: Schema.String,
      handler: () => attempt(() => files.start()),
    }),
    DesktopIpc.makeIpcMethod({
      channel: Channels.WRITE_FILE_COPY_CHANNEL,
      callers,
      payload: Schema.Struct({ token: Schema.String, bytes: Schema.Uint8Array }),
      result: Schema.Boolean,
      handler: ({ token, bytes }) => attempt(() => files.write(token, bytes)),
    }),
    DesktopIpc.makeIpcMethod({
      channel: Channels.FINISH_FILE_COPY_CHANNEL,
      callers,
      payload: Schema.Struct({ token: Schema.String, name: Schema.String }),
      result: Schema.Boolean,
      handler: ({ token, name }) => attempt(() => files.finish(token, name)),
    }),
    DesktopIpc.makeIpcMethod({
      channel: Channels.DROP_FILE_COPY_CHANNEL,
      callers,
      payload: Schema.String,
      result: Schema.Void,
      handler: (token) => attempt(() => files.drop(token)),
    }),
  ] as const;
}

/** "Copy file" in the Mac app's menus: the file itself on the clipboard, for Finder and other apps. */
export const installCopyFileIpc = Effect.fn("desktop.ipc.installCopyFile")(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return;
  const ipc = yield* DesktopIpc.DesktopIpc;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const files = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new CopiedFiles((file) =>
          Electron.clipboard.write([
            // Electron puts this type on the clipboard the way Finder's own Copy does.
            new Electron.ClipboardItem({ "text/uri-list": NodeURL.pathToFileURL(file).href }),
          ]),
        ),
    ),
    // The copy on the clipboard stays: it can still be pasted when the app is closed.
    (copies) => Effect.promise(() => copies.drop().catch(() => undefined)),
  );
  const allowOriginal = () =>
    appSettings.get.pipe(Effect.map((settings) => settings.localEnvironmentEnabled));
  for (const method of copyFileIpcMethods(files, allowOriginal)) yield* ipc.handle(method);
});
