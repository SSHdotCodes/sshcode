import type { ChatAttachment } from "@t3tools/contracts";
import { audioInputKind } from "@t3tools/shared/audioInput";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { resolveAttachmentPath } from "../../attachmentStore.ts";

// Browsers and local file copies often give audio-only WebM a video MIME type.
// Check a bounded header for a WebM audio track without a video codec.
function isAudioWebM(fs: FileSystem.FileSystem, path: string) {
  return Effect.gen(function* () {
    const handle = yield* fs.open(path, { flag: "r" });
    const prefix = yield* handle.readAlloc(65_536);
    if (Option.isNone(prefix)) return false;
    const bytes = Buffer.from(prefix.value);
    if (bytes.length < 4 || bytes.readUInt32BE(0) !== 0x1a45dfa3) return false;
    const header = bytes.toString("latin1");
    return /A_(?:OPUS|VORBIS)/.test(header) && !/V_(?:VP8|VP9|AV1|MPEG|THEORA)/.test(header);
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  );
}

/** Input paths must refer to this server's stored copy, including delegated files
 * that arrived from another machine. No media data goes into the prompt text. */
export const codexAudioInputs = Effect.fn("codexAudioInputs")(function* (
  files: readonly ChatAttachment[],
  acceptsAudio: Effect.Effect<boolean>,
  fs: FileSystem.FileSystem,
  attachmentsDir: string,
) {
  const inputs: { type: "localAudio"; path: string }[] = [];
  if (!files.some((file) => audioInputKind(file) !== null) || !(yield* acceptsAudio)) return inputs;
  for (const file of files) {
    if (audioInputKind(file) === null) continue;
    const path = resolveAttachmentPath({ attachmentsDir, attachment: file });
    if (!path) continue;
    if (path.endsWith(".webm") && !(yield* isAudioWebM(fs, path))) continue;
    inputs.push({ type: "localAudio", path });
  }
  return inputs;
});
