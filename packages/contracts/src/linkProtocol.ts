/**
 * Wire format `sshcode-link/1`: JSON text frames between two SSHCode servers that share a link.
 * Shipped unchanged in every build, so nothing here may be private to one of them.
 *
 * Forward compatibility: a frame whose `t` is not in `LINK_FRAME_TYPES` and any field a schema
 * does not name are ignored, never an error (decoding drops unknown fields). A known frame that
 * fails its schema is malformed. Limits live in `linkLimits.ts`.
 */
import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt } from "./baseSchemas.ts";
import { LINK_LIMITS } from "./linkLimits.ts";

export const LINK_PROTOCOL_NAME = "sshcode-link";
/** Versions this build speaks. */
export const LINK_PROTOCOL_VERSIONS = [1] as const;

/** What a build implements (never policy; live policy travels in `facts`). */
export const LINK_CAPABILITIES = {
  msg: "msg/1",
  facts: "facts/1",
  filesRead: "files.read/1",
  filesWrite: "files.write/1",
} as const;
/** Capabilities this build lists in `hello` and `welcome`. */
export const LINK_BUILD_CAPABILITIES: ReadonlyArray<string> = Object.values(LINK_CAPABILITIES);

/**
 * Folder access levels, lowest first. A level the receiver does not implement reads as the highest
 * implemented level not above it; a value missing from this ladder reads as `off`.
 */
export const LINK_FOLDER_ACCESS_LADDER = ["off", "read", "write"] as const;
export type LinkFolderAccessLevel = (typeof LINK_FOLDER_ACCESS_LADDER)[number];

/** Closed list. Outside the folder, secret, ignored, hard link, symlink and dangling link: `denied`. */
export const LinkFileErrorCode = Schema.Literals([
  "denied",
  "not_found",
  "binary",
  "conflict",
  "too_large",
  "rate_limited",
  "policy",
  "offline",
  "invalid",
]);
export type LinkFileErrorCode = typeof LinkFileErrorCode.Type;

/** Message and file-request ids chosen by the sender. */
export const LinkFrameId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9:_-]{1,64}$/));

const frameType = <T extends string>(t: T) => Schema.Literal(t);

export const LinkHelloFrame = Schema.Struct({
  t: frameType("hello"),
  proto: Schema.Literal(LINK_PROTOCOL_NAME),
  versions: Schema.Array(PositiveInt),
  caps: Schema.Array(Schema.String),
  build: Schema.String,
});

export const LinkWelcomeFrame = Schema.Struct({
  t: frameType("welcome"),
  v: PositiveInt,
  caps: Schema.Array(Schema.String),
  status: Schema.Literals(["pending", "active"]),
  /** Four digits, the shape the host generates; anything else makes the frame malformed. */
  matchCode: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{4}$/))),
});

export const LinkApprovedFrame = Schema.Struct({ t: frameType("approved") });

export const LinkFactsFolder = Schema.Struct({
  label: Schema.String,
  // Any string decodes: a level this build does not know is read, not rejected.
  access: Schema.String,
});

export const LinkFactsFrame = Schema.Struct({
  t: frameType("facts"),
  rev: NonNegativeInt,
  name: Schema.String,
  model: Schema.optionalKey(Schema.String),
  working: Schema.Boolean,
  folder: Schema.optionalKey(LinkFactsFolder),
});

export const LinkMsgFrame = Schema.Struct({
  t: frameType("msg"),
  id: LinkFrameId,
  text: Schema.String,
  sentAt: Schema.String,
});

export const LinkAckFrame = Schema.Struct({
  t: frameType("ack"),
  id: LinkFrameId,
  status: Schema.Literals(["delivered", "held", "queued"]),
});

export const LinkRefusedFrame = Schema.Struct({
  t: frameType("refused"),
  id: Schema.optionalKey(LinkFrameId),
  reason: Schema.Literals(["version", "rate", "busy", "size", "policy", "ended"]),
});

const utf8 = new TextEncoder();

/**
 * True when a peer's path fits the wire bounds. Characters never outnumber UTF-8 bytes, so an
 * over-long string is refused before anything is encoded.
 */
export const linkFilePathWithinLimits = (path: string) => {
  if (path.length > LINK_LIMITS.pathBytes) return false;
  if (utf8.encode(path).length > LINK_LIMITS.pathBytes) return false;
  return path
    .split("/")
    .every(
      (segment) =>
        segment.length <= LINK_LIMITS.pathSegmentBytes &&
        utf8.encode(segment).length <= LINK_LIMITS.pathSegmentBytes,
    );
};

/** A path inside the shared folder; one over the byte bounds makes the whole frame malformed. */
export const LinkFilePath = Schema.String.check(Schema.makeFilter(linkFilePathWithinLimits));

export const LinkFileListArgs = Schema.Struct({
  path: Schema.optionalKey(LinkFilePath),
  depth: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: LINK_LIMITS.listDepth })),
  ),
});
export type LinkFileListArgs = typeof LinkFileListArgs.Type;

export const LinkFileReadArgs = Schema.Struct({
  path: LinkFilePath,
  startLine: Schema.optionalKey(PositiveInt),
  lineCount: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: LINK_LIMITS.readLines })),
  ),
});
export type LinkFileReadArgs = typeof LinkFileReadArgs.Type;

/** Plain text only: no regular expressions from a peer, in any stage. */
export const LinkFileSearchArgs = Schema.Struct({
  query: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(LINK_LIMITS.searchQueryChars),
  ),
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  path: Schema.optionalKey(LinkFilePath),
});
export type LinkFileSearchArgs = typeof LinkFileSearchArgs.Type;

const LinkFileVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u));

export const LinkFileWriteArgs = Schema.Union([
  Schema.Struct({
    path: LinkFilePath,
    baseVersion: Schema.NullOr(LinkFileVersion),
    content: Schema.String,
    delete: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    path: LinkFilePath,
    baseVersion: LinkFileVersion,
    delete: Schema.Literal(true),
    content: Schema.optionalKey(Schema.Never),
  }),
]);
export type LinkFileWriteArgs = typeof LinkFileWriteArgs.Type;

// JSON escapes can exceed the frame limit for legal UTF-8 content. A base64 representation
// carries the same bytes when that would happen.
const LinkFileWriteWireArgs = Schema.Union([
  LinkFileWriteArgs,
  Schema.Struct({
    path: LinkFilePath,
    baseVersion: Schema.NullOr(LinkFileVersion),
    contentBase64: Schema.String.check(
      Schema.isMaxLength(Math.ceil(LINK_LIMITS.writeFileBytes / 3) * 4),
    ),
    content: Schema.optionalKey(Schema.Never),
    delete: Schema.optionalKey(Schema.Never),
  }),
]);

export const LinkFileWriteResult = Schema.Struct({ version: Schema.NullOr(LinkFileVersion) });
export type LinkFileWriteResult = typeof LinkFileWriteResult.Type;

export const LinkFileFrame = Schema.Union([
  Schema.Struct({
    t: frameType("file"),
    id: LinkFrameId,
    op: Schema.Literal("list"),
    args: LinkFileListArgs,
  }),
  Schema.Struct({
    t: frameType("file"),
    id: LinkFrameId,
    op: Schema.Literal("read"),
    args: LinkFileReadArgs,
  }),
  Schema.Struct({
    t: frameType("file"),
    id: LinkFrameId,
    op: Schema.Literal("search"),
    args: LinkFileSearchArgs,
  }),
  Schema.Struct({
    t: frameType("file"),
    id: LinkFrameId,
    op: Schema.Literal("write"),
    args: LinkFileWriteWireArgs,
  }),
]);

export const LinkFileListEntry = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
  size: NonNegativeInt,
  version: Schema.optionalKey(Schema.String),
});
export type LinkFileListEntry = typeof LinkFileListEntry.Type;

export const LinkFileListResult = Schema.Struct({
  entries: Schema.Array(LinkFileListEntry),
  /** More than `LINK_LIMITS.listEntries` admitted entries existed. */
  truncated: Schema.Boolean,
});
export type LinkFileListResult = typeof LinkFileListResult.Type;

export const LinkFileReadResult = Schema.Struct({
  text: Schema.String,
  /** First 16 bytes of the file's SHA-256, hex. */
  version: Schema.String,
  totalLines: NonNegativeInt,
  /** Present when the read byte cap cut the requested lines short. */
  truncated: Schema.optionalKey(Schema.Literal(true)),
});
export type LinkFileReadResult = typeof LinkFileReadResult.Type;

export const LinkFileSearchMatch = Schema.Struct({
  path: Schema.String,
  line: PositiveInt,
  text: Schema.String,
});
export type LinkFileSearchMatch = typeof LinkFileSearchMatch.Type;

export const LinkFileSearchResult = Schema.Struct({
  matches: Schema.Array(LinkFileSearchMatch),
  /** Only the admitted-scan limits set this; denied files never do. */
  truncated: Schema.Boolean,
  filesScanned: NonNegativeInt,
});
export type LinkFileSearchResult = typeof LinkFileSearchResult.Type;

export const LinkFileResFrame = Schema.Union([
  Schema.Struct({
    t: frameType("file-res"),
    id: LinkFrameId,
    ok: Schema.Literal(true),
    result: Schema.Union([
      LinkFileListResult,
      LinkFileReadResult,
      LinkFileSearchResult,
      LinkFileWriteResult,
    ]),
  }),
  Schema.Struct({
    t: frameType("file-res"),
    id: LinkFrameId,
    ok: Schema.Literal(false),
    error: LinkFileErrorCode,
  }),
]);

export const LinkUnlinkFrame = Schema.Struct({
  t: frameType("unlink"),
  reason: Schema.optionalKey(Schema.String),
});

export const LinkPingFrame = Schema.Struct({ t: frameType("ping"), n: NonNegativeInt });
export const LinkPongFrame = Schema.Struct({ t: frameType("pong"), n: NonNegativeInt });

export const LinkFrame = Schema.Union([
  LinkHelloFrame,
  LinkWelcomeFrame,
  LinkApprovedFrame,
  LinkFactsFrame,
  LinkMsgFrame,
  LinkAckFrame,
  LinkRefusedFrame,
  LinkFileFrame,
  LinkFileResFrame,
  LinkUnlinkFrame,
  LinkPingFrame,
  LinkPongFrame,
]);
export type LinkFrame = typeof LinkFrame.Type;
export type LinkFactsFrame = typeof LinkFactsFrame.Type;
export type LinkFileFrame = typeof LinkFileFrame.Type;
export type LinkFileOp = LinkFileFrame["op"];

/** Frame types this build knows; any other `t` is ignored. */
export const LINK_FRAME_TYPES = [
  "hello",
  "welcome",
  "approved",
  "facts",
  "msg",
  "ack",
  "refused",
  "file",
  "file-res",
  "unlink",
  "ping",
  "pong",
] as const satisfies ReadonlyArray<LinkFrame["t"]>;
export type LinkFrameType = (typeof LINK_FRAME_TYPES)[number];

/** The capability a file op needs from both builds. */
export const LINK_FILE_OP_CAPABILITY: Record<LinkFileOp, string> = {
  list: LINK_CAPABILITIES.filesRead,
  read: LINK_CAPABILITIES.filesRead,
  search: LINK_CAPABILITIES.filesRead,
  write: LINK_CAPABILITIES.filesWrite,
};
