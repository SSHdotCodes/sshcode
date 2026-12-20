import * as Schema from "effect/Schema";
import { CommandId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
// The dependency-free leaf re-exported by @t3tools/shared/sessionBoxes. Importing
// the whole barrel here would initialize its classifiers in every wire decoder.
import { SESSION_AURA_EFFECTS } from "../../shared/src/sessionBoxes/aura.ts";
import { titleLook } from "../../shared/src/sessionBoxes/titleLook.ts";

export const THREAD_PICTURE_MAX_BYTES = 1024 * 1024;
const ImageMime = Schema.Literals([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);
const AssetId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export const ThreadPicture = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("auto") }),
  Schema.Struct({ kind: Schema.Literal("topic") }),
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("image"), assetId: AssetId, mimeType: ImageMime }),
]);
export type ThreadPicture = typeof ThreadPicture.Type;
const HexColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/i));
export const ThreadBackground = Schema.Struct({
  effect: Schema.Literals(["auto", "none", ...SESSION_AURA_EFFECTS]),
  color: Schema.Union([Schema.Literal("auto"), HexColor]),
});
export type ThreadBackground = typeof ThreadBackground.Type;
export const ThreadTitleLook = Schema.String.check(
  Schema.makeFilter((code) => titleLook(code) !== null),
);
export const ThreadAppearance = Schema.Struct({
  picture: Schema.optional(ThreadPicture),
  background: Schema.optional(ThreadBackground),
  /** Only used for the fields the owner left on Auto. */
  titleLook: Schema.optional(ThreadTitleLook),
});
export type ThreadAppearance = typeof ThreadAppearance.Type;
export const DetectedThreadPicture = Schema.Struct({
  assetId: AssetId,
  mimeType: Schema.Literals([...ImageMime.literals, "image/x-icon"]),
  color: Schema.NullOr(HexColor),
});
export type DetectedThreadPicture = typeof DetectedThreadPicture.Type;

const target = { threadId: ThreadId, commandId: CommandId };
export const ThreadAppearanceCommand = Schema.Union([
  Schema.Struct({
    ...target,
    type: Schema.Literal("picture"),
    picture: Schema.NullOr(
      Schema.Union([
        Schema.Struct({ kind: Schema.Literals(["auto", "topic", "none"]) }),
        Schema.Struct({ kind: Schema.Literal("image"), assetId: AssetId }),
        Schema.Struct({
          kind: Schema.Literal("upload"),
          base64: Schema.String.check(
            Schema.isMaxLength(Math.ceil(THREAD_PICTURE_MAX_BYTES / 3) * 4),
          ),
        }),
      ]),
    ),
  }),
  Schema.Struct({
    ...target,
    type: Schema.Literal("background"),
    background: Schema.NullOr(ThreadBackground),
  }),
  Schema.Struct({ ...target, type: Schema.Literal("rescan") }),
]);
export type ThreadAppearanceCommand = typeof ThreadAppearanceCommand.Type;
export class ThreadAppearanceError extends Schema.TaggedError<ThreadAppearanceError>()(
  "ThreadAppearanceError",
  {
    message: Schema.String,
  },
) {}
