import {
  LINK_FILE_OP_CAPABILITY,
  LINK_FOLDER_ACCESS_LADDER,
  LINK_FRAME_TYPES,
  LINK_LIMITS,
  LINK_PROTOCOL_VERSIONS,
  LinkFrame,
  type LinkFactsFrame,
  type LinkFileOp,
  type LinkFolderAccessLevel,
  type LinkFrameType,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

/**
 * What the receiving server does with one text frame of `sshcode-link/1`.
 * - `frame`: a known frame, unknown fields dropped.
 * - `ignored`: an unknown frame type. Not an error; the socket still counts it for size and rate.
 * - `rejected`: `size` and `nul` before parsing, `version` for a hello/welcome this build cannot
 *   speak, `malformed` for anything else (counts toward closing the socket). A message over the
 *   message limit is `size` with its id so the sender can be told which one.
 */
export type LinkFrameVerdict =
  | { readonly kind: "frame"; readonly frame: LinkFrame }
  | { readonly kind: "ignored"; readonly type: string }
  | {
      readonly kind: "rejected";
      readonly reason: "size" | "nul" | "version" | "malformed";
      readonly id?: string;
    };

const decodeFrame = Schema.decodeUnknownExit(LinkFrame);
const knownTypes: ReadonlySet<string> = new Set<LinkFrameType>(LINK_FRAME_TYPES);
const encoder = new TextEncoder();

const utf8Length = (text: string) => {
  // Cheap bound first: UTF-8 never takes more than 3 bytes per UTF-16 unit.
  if (text.length * 3 <= LINK_LIMITS.frameBytes) return text.length;
  return encoder.encode(text).byteLength;
};

/** Deepest nesting of arrays and objects a frame may have; deeper is malformed. */
export const LINK_FRAME_MAX_DEPTH = 32;

/**
 * One linear pass over the raw text, no recursion: whether it holds a NUL (raw, or a `\u0000`
 * escape inside a string; an escaped backslash before `u0000` is not one) and whether arrays and
 * objects nest deeper than `LINK_FRAME_MAX_DEPTH` outside strings.
 */
const scanRaw = (raw: string): "nul" | "deep" | "ok" => {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code === 0) return "nul";
    if (inString) {
      if (code === 0x5c /* \ */) {
        const next = raw.charCodeAt(index + 1);
        if (next === 0x75 /* u */ && /^0000$/.test(raw.slice(index + 2, index + 6))) return "nul";
        index += 1;
      } else if (code === 0x22 /* " */) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) inString = true;
    else if (code === 0x5b /* [ */ || code === 0x7b /* { */) {
      depth += 1;
      if (depth > LINK_FRAME_MAX_DEPTH) return "deep";
    } else if (code === 0x5d /* ] */ || code === 0x7d /* } */) depth -= 1;
  }
  return "ok";
};

const MALFORMED = { kind: "rejected", reason: "malformed" } as const;

/**
 * Checks one received text frame: size, NUL, nesting depth, JSON, type, version, schema, message
 * size. Returns a verdict for every input and never throws.
 */
export const decodeLinkFrame = (raw: string): LinkFrameVerdict => {
  try {
    return decodeChecked(raw);
  } catch {
    return MALFORMED;
  }
};

const decodeChecked = (raw: string): LinkFrameVerdict => {
  if (typeof raw !== "string") return MALFORMED;
  if (utf8Length(raw) > LINK_LIMITS.frameBytes) return { kind: "rejected", reason: "size" };
  const scanned = scanRaw(raw);
  if (scanned === "nul") return { kind: "rejected", reason: "nul" };
  if (scanned === "deep") return MALFORMED;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return MALFORMED;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return MALFORMED;
  const type = (parsed as { readonly t?: unknown }).t;
  if (typeof type !== "string") return MALFORMED;
  if (!knownTypes.has(type)) return { kind: "ignored", type };

  const decoded = decodeFrame(parsed);
  if (Exit.isFailure(decoded)) return MALFORMED;
  const frame = decoded.value;
  if (frame.t === "hello" && !frame.versions.some(isSpokenVersion)) {
    return { kind: "rejected", reason: "version" };
  }
  if (frame.t === "welcome" && !isSpokenVersion(frame.v)) {
    return { kind: "rejected", reason: "version" };
  }
  if (frame.t === "msg" && encoder.encode(frame.text).byteLength > LINK_LIMITS.messageBytes) {
    return { kind: "rejected", reason: "size", id: frame.id };
  }
  return { kind: "frame", frame };
};

const isSpokenVersion = (version: number) =>
  (LINK_PROTOCOL_VERSIONS as ReadonlyArray<number>).includes(version);

/** Highest folder access this build implements. */
export const LINK_FOLDER_ACCESS_IMPLEMENTED: LinkFolderAccessLevel = "write";

/**
 * The folder access a peer's facts grant, as this build understands it: a level above what this
 * build implements reads as the highest implemented level (a stage 1 build reads `write` as
 * `read`); a level that is not on the ladder, or no folder at all, reads as `off`.
 */
export const readLinkFolderAccess = (
  facts: LinkFactsFrame,
  implemented: LinkFolderAccessLevel = LINK_FOLDER_ACCESS_IMPLEMENTED,
): LinkFolderAccessLevel => {
  const access = facts.folder?.access;
  const rank = LINK_FOLDER_ACCESS_LADDER.findIndex((level) => level === access);
  if (rank < 0) return "off";
  const implementedRank = LINK_FOLDER_ACCESS_LADDER.indexOf(implemented);
  return LINK_FOLDER_ACCESS_LADDER[Math.min(rank, implementedRank)] ?? "off";
};

const FILE_OP_MIN_ACCESS: Record<LinkFileOp, LinkFolderAccessLevel> = {
  list: "read",
  read: "read",
  search: "read",
  write: "write",
};

/**
 * Whether a file op on the peer's folder is offered: both builds list its capability and the
 * folder owner's latest facts allow it. Re-evaluated on every facts frame, so a policy change
 * applies without a reconnect.
 */
export const linkFileOpOffered = (input: {
  readonly op: LinkFileOp;
  readonly localCaps: ReadonlyArray<string>;
  readonly peerCaps: ReadonlyArray<string>;
  readonly ownerFacts: LinkFactsFrame | undefined;
}): boolean => {
  const capability = LINK_FILE_OP_CAPABILITY[input.op];
  if (!input.localCaps.includes(capability) || !input.peerCaps.includes(capability)) return false;
  if (!input.ownerFacts) return false;
  const granted = LINK_FOLDER_ACCESS_LADDER.indexOf(readLinkFolderAccess(input.ownerFacts));
  return granted >= LINK_FOLDER_ACCESS_LADDER.indexOf(FILE_OP_MIN_ACCESS[input.op]);
};
