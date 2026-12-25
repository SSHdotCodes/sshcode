// @effect-diagnostics nodeBuiltinImport:off -- realpath and lstat fix the link's folder at approval (§8.2).
import * as NodeFSP from "node:fs/promises";

import {
  CommandId,
  LINK_LIMITS,
  type LinkFileErrorCode,
  type LinkFileFrame,
  type LinkFileListArgs,
  type LinkFileListResult,
  type LinkFileReadArgs,
  type LinkFileReadResult,
  type LinkFileSearchArgs,
  type LinkFileSearchResult,
  LinkFileWriteArgs,
  type LinkFileWriteResult,
  type ThreadId,
  type ThreadLinkWorkspace,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { linkPeerTitle } from "@t3tools/provider-core/server/linkedPeerText";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import type { LinkFileRequestInput, LinkFileSeam } from "./LinkRuntime.ts";
import type { LinkFileResponsePayload } from "./LinkSocketSession.ts";
import type { LinkFolderError, LinkFolderReaderShape } from "../workspace/LinkFolderReader.ts";

/**
 * Slice L7a: answering side for incoming `file` frames (`makeLinkFileSeam`) and asking-side
 * validation, formatting, defensive §8.6 clipping, and plain-sentence error mapping for
 * `t3_link_files` (design §7, §8.1, §8.2, §8.6, §10, §11).
 *
 * Per-link rate and concurrency limits (60/min, 1,200/day, 4 concurrent, 20 s) are enforced by
 * L4's socket session (`LinkSocketSession`); this module never adds a second limit.
 */

export const LINK_FILE_DENIED_MESSAGE = "That file cannot be read over this link.";

export interface LinkFilesToolInput {
  readonly op: "list" | "read" | "search" | "write" | "delete";
  readonly link?: string | undefined;
  readonly path?: string | undefined;
  readonly depth?: number | undefined;
  readonly startLine?: number | undefined;
  readonly lineCount?: number | undefined;
  readonly query?: string | undefined;
  readonly caseSensitive?: boolean | undefined;
  readonly baseVersion?: string | null | undefined;
  readonly content?: string | undefined;
}

const DEFAULT_READ_START_LINE = 1;
const DEFAULT_READ_LINE_COUNT = 300;
const DEFAULT_LIST_DEPTH = 1;

const encoder = new TextEncoder();
const decodeWrite = Schema.decodeUnknownExit(LinkFileWriteArgs);

/**
 * Resolves a thread's folder candidate (`worktreePath ?? workspaceRoot`) to its real directory
 * path at link approval (§8.2). Returns an empty workspace when the chat has no usable folder.
 */
export const resolveFolderRealPath = (
  threadId: ThreadId,
  candidate: string | null | undefined,
): Effect.Effect<ThreadLinkWorkspace> =>
  Effect.promise(async (): Promise<ThreadLinkWorkspace> => {
    const trimmed = candidate?.trim();
    if (!trimmed) return { ownerThreadId: null, directory: null };
    try {
      const real = await NodeFSP.realpath(trimmed);
      const stats = await NodeFSP.lstat(real);
      if (!stats.isDirectory()) return { ownerThreadId: null, directory: null };
      return { ownerThreadId: threadId, directory: TrimmedNonEmptyString.make(real) };
    } catch {
      return { ownerThreadId: null, directory: null };
    }
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Extracts only the allowlisted §8.1 fields from an incoming `file` frame: `op`, `path`,
 * `depth`, `startLine`, `lineCount`, `query`, `caseSensitive`. Any other field (such as
 * `folder`, `root`, `cwd`, `regex`, or `extraSecretPatterns`) is ignored.
 */
function extractAllowlistedFileRequest(frame: LinkFileFrame): LinkFileRequestInput | undefined {
  if (!isRecord(frame) || !isRecord(frame.args)) return undefined;
  const raw = frame.args as Record<string, unknown>;
  switch (frame.op) {
    case "list": {
      if (raw.path !== undefined && typeof raw.path !== "string") return undefined;
      if (raw.depth !== undefined && typeof raw.depth !== "number") return undefined;
      const args: LinkFileListArgs = {
        ...(raw.path !== undefined ? { path: raw.path } : {}),
        ...(raw.depth !== undefined ? { depth: raw.depth } : {}),
      };
      return { op: "list", args };
    }
    case "read": {
      if (typeof raw.path !== "string") return undefined;
      if (raw.startLine !== undefined && typeof raw.startLine !== "number") return undefined;
      if (raw.lineCount !== undefined && typeof raw.lineCount !== "number") return undefined;
      const args: LinkFileReadArgs = {
        path: raw.path,
        ...(raw.startLine !== undefined ? { startLine: raw.startLine } : {}),
        ...(raw.lineCount !== undefined ? { lineCount: raw.lineCount } : {}),
      };
      return { op: "read", args };
    }
    case "search": {
      if (typeof raw.query !== "string") return undefined;
      if (raw.path !== undefined && typeof raw.path !== "string") return undefined;
      if (raw.caseSensitive !== undefined && typeof raw.caseSensitive !== "boolean") {
        return undefined;
      }
      const args: LinkFileSearchArgs = {
        query: raw.query,
        ...(raw.path !== undefined ? { path: raw.path } : {}),
        ...(raw.caseSensitive !== undefined ? { caseSensitive: raw.caseSensitive } : {}),
      };
      return { op: "search", args };
    }
    case "write": {
      let input = raw;
      if (typeof raw.contentBase64 === "string") {
        const bytes = Buffer.from(raw.contentBase64, "base64");
        const content = bytes.toString("utf8");
        if (bytes.toString("base64") !== raw.contentBase64 || !Buffer.from(content).equals(bytes))
          return undefined;
        input = { path: raw.path, baseVersion: raw.baseVersion, content };
      }
      const args = decodeWrite(input);
      return Exit.isSuccess(args) ? { op: "write", args: args.value } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Builds L4's `LinkFileSeam` answering incoming `file` frames on either side (host or dialer).
 * `resolveFolder` must return `{ folder }` only when require encryption is off, the link is
 * `active`, this owner's `policy.folder === "read"`, and the link holds a stored real folder
 * fixed at approval (§8.2).
 */
export const makeLinkFileSeam = (input: {
  readonly reader: Pick<LinkFolderReaderShape, "list" | "read" | "search">;
  readonly resolveFolder: (
    linkId: CommandId,
  ) => Effect.Effect<{ readonly folder: string } | undefined>;
  readonly write?: (
    linkId: CommandId,
    args: LinkFileWriteArgs,
  ) => Effect.Effect<LinkFileResponsePayload>;
}): LinkFileSeam => ({
  onFileRequest: (linkId, frame): Effect.Effect<LinkFileResponsePayload> =>
    Effect.gen(function* () {
      const id = CommandId.make(linkId);
      const allowed = yield* input.resolveFolder(id);
      if (allowed === undefined) {
        return { ok: false as const, error: "policy" as const };
      }
      const request = extractAllowlistedFileRequest(frame);
      if (request === undefined) {
        return { ok: false as const, error: "invalid" as const };
      }
      if (request.op === "write") {
        return yield* (
          input.write?.(id, request.args) ??
            Effect.succeed({ ok: false as const, error: "policy" as const })
        );
      }
      const run: Effect.Effect<
        LinkFileListResult | LinkFileReadResult | LinkFileSearchResult,
        LinkFolderError
      > =
        request.op === "list"
          ? input.reader.list({ folder: allowed.folder, args: request.args })
          : request.op === "read"
            ? input.reader.read({ folder: allowed.folder, args: request.args })
            : input.reader.search({ folder: allowed.folder, args: request.args });
      const result = yield* run.pipe(
        Effect.map((value): LinkFileResponsePayload => ({ ok: true, result: value })),
        Effect.catchTags({
          LinkFolderError: (error) =>
            Effect.succeed<LinkFileResponsePayload>({ ok: false, error: error.code }),
        }),
        Effect.catchCause(() =>
          Effect.succeed<LinkFileResponsePayload>({ ok: false, error: "denied" }),
        ),
      );
      if (!result.ok) return result;
      // Re-check before returning bytes in case policy flipped to Off or require turned on mid-op.
      const stillAllowed = yield* input.resolveFolder(id);
      if (stillAllowed === undefined || stillAllowed.folder !== allowed.folder) {
        return { ok: false as const, error: "policy" as const };
      }
      return result;
    }),
});

/** Validates `t3_link_files` tool arguments and applies §8.1 defaults. */
export function validateLinkFilesInput(
  input: LinkFilesToolInput,
):
  | { readonly ok: true; readonly request: LinkFileRequestInput }
  | { readonly ok: false; readonly message: string } {
  switch (input.op) {
    case "list": {
      const depth = input.depth ?? DEFAULT_LIST_DEPTH;
      if (!Number.isInteger(depth) || depth < 1 || depth > LINK_LIMITS.listDepth) {
        return {
          ok: false,
          message: `depth must be an integer between 1 and ${LINK_LIMITS.listDepth}.`,
        };
      }
      const args: LinkFileListArgs = {
        ...(input.path !== undefined && input.path.length > 0 ? { path: input.path } : {}),
        depth,
      };
      return { ok: true, request: { op: "list", args } };
    }
    case "read": {
      if (input.path === undefined || input.path.length === 0) {
        return { ok: false, message: "read requires path." };
      }
      const startLine = input.startLine ?? DEFAULT_READ_START_LINE;
      if (!Number.isInteger(startLine) || startLine < 1) {
        return { ok: false, message: "startLine must be a positive integer." };
      }
      const lineCount = input.lineCount ?? DEFAULT_READ_LINE_COUNT;
      if (!Number.isInteger(lineCount) || lineCount < 1 || lineCount > LINK_LIMITS.readLines) {
        return {
          ok: false,
          message: `lineCount must be an integer between 1 and ${LINK_LIMITS.readLines}.`,
        };
      }
      return {
        ok: true,
        request: { op: "read", args: { path: input.path, startLine, lineCount } },
      };
    }
    case "search": {
      if (
        input.query === undefined ||
        input.query.length === 0 ||
        input.query.length > LINK_LIMITS.searchQueryChars
      ) {
        return {
          ok: false,
          message: `search requires query (1 to ${LINK_LIMITS.searchQueryChars} characters).`,
        };
      }
      const args: LinkFileSearchArgs = {
        query: input.query,
        ...(input.path !== undefined && input.path.length > 0 ? { path: input.path } : {}),
        ...(input.caseSensitive !== undefined ? { caseSensitive: input.caseSensitive } : {}),
      };
      return { ok: true, request: { op: "search", args } };
    }
    case "write":
    case "delete": {
      const args = decodeWrite({
        path: input.path,
        baseVersion: input.baseVersion,
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.op === "delete" ? { delete: true } : {}),
      });
      if (!Exit.isSuccess(args))
        return {
          ok: false,
          message:
            input.op === "write"
              ? "Write needs path, content and baseVersion (null to create)."
              : "Delete needs path and the current baseVersion.",
        };
      return { ok: true, request: { op: "write", args: args.value } };
    }
  }
}

/** One plain sentence for every §7 closed error code; denials never explain why or leak paths. */
export function linkFileErrorMessage(code: LinkFileErrorCode, writing = false): string {
  if (writing) {
    if (code === "conflict") return "The file changed. Read it for the current version.";
    if (code === "policy") return "Writing is off on this link.";
    if (code === "denied" || code === "not_found")
      return "That file cannot be changed over this link.";
    if (code === "too_large") return "That edit exceeds the file size limit.";
    // Also a full undo history, which can last until its edits age out (14 days).
    if (code === "rate_limited")
      return "This link's edit limit is reached, or its undo history on the other side is full.";
  }
  switch (code) {
    case "denied":
    case "not_found":
    case "policy":
    case "conflict":
      return LINK_FILE_DENIED_MESSAGE;
    case "binary":
      return "That file is binary and cannot be read as text over this link.";
    case "too_large":
      return "That file is too large to read over this link.";
    case "rate_limited":
      return "Too many folder requests on this link; try again shortly.";
    case "offline":
      return "The other computer is offline. A message to its chat arrives when it is back.";
    case "invalid":
      return "Invalid folder request.";
  }
}

/** One-line pointer returned when `t3_link_files` targets a local link on this computer. */
export function formatLocalLinkFolderPointer(title: string, folder: string | null): string {
  const safeTitle = linkPeerTitle(title);
  if (folder === null || folder.trim().length === 0) {
    return `“${safeTitle}” is on this computer; it has no folder.`;
  }
  return `“${safeTitle}” is on this computer: read its folder directly at ${folder}.`;
}

const stripSingleLineBreaks = (value: string) =>
  value
    .replaceAll("\u0000", "")
    .replace(/[\r\n]+/g, " ")
    .trim();

const clipChars = (value: string, max: number): string => {
  if (value.length <= max) return value;
  const sliced = value.slice(0, max);
  return /[\ud800-\udbff]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
};

/** Clips UTF-8 text to at most `maxBytes` without splitting a code point. */
function clipUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly clipped: boolean } {
  if (encoder.encode(text).byteLength <= maxBytes) return { text, clipped: false };
  let used = 0;
  let out = "";
  for (const ch of text) {
    const size = encoder.encode(ch).byteLength;
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return { text: out, clipped: true };
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isListResult(value: unknown): value is LinkFileListResult {
  return isRecord(value) && Array.isArray(value.entries) && typeof value.truncated === "boolean";
}

function isReadResult(value: unknown): value is LinkFileReadResult {
  return (
    isRecord(value) &&
    typeof value.text === "string" &&
    typeof value.version === "string" &&
    typeof value.totalLines === "number"
  );
}

function isSearchResult(value: unknown): value is LinkFileSearchResult {
  return isRecord(value) && Array.isArray(value.matches) && typeof value.truncated === "boolean";
}

/**
 * Formats a peer's `file-res` payload into agent-facing text and defensively clips to §8.6
 * limits, appending `truncated` when either the peer or local clipping cut the answer short.
 */
export function formatLinkFileResult(input: {
  readonly peerName: string;
  readonly request: LinkFileRequestInput;
  readonly result:
    | LinkFileListResult
    | LinkFileReadResult
    | LinkFileSearchResult
    | LinkFileWriteResult;
}):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: LinkFileErrorCode } {
  const { request, result } = input;
  switch (request.op) {
    case "write": {
      if (!("version" in result)) return { ok: false, error: "invalid" };
      if (request.args.delete === true && result.version === null)
        return { ok: true, text: "Deleted." };
      if (typeof result.version !== "string" || !/^[0-9a-f]{32}$/u.test(result.version)) {
        return { ok: false, error: "invalid" };
      }
      return { ok: true, text: `Written. Version ${result.version}` };
    }
    case "read": {
      if (!isReadResult(result)) return { ok: false, error: "invalid" };
      const sanitized = result.text.replaceAll("\u0000", "");
      let truncated = result.truncated === true;
      let body = sanitized;

      // Enforce §8.6 max lines per read defensively.
      const maxLines = Math.min(
        request.args.lineCount ?? LINK_LIMITS.readLines,
        LINK_LIMITS.readLines,
      );
      const rawLines = body.length === 0 ? [] : body.split("\n");
      const hadTrailingNewline = body.endsWith("\n");
      if (hadTrailingNewline) rawLines.pop();
      if (rawLines.length > maxLines) {
        body = `${rawLines.slice(0, maxLines).join("\n")}\n`;
        truncated = true;
      }

      // Enforce §8.6 max 128 KiB per read defensively.
      const byteClipped = clipUtf8Bytes(body, LINK_LIMITS.readBytes);
      if (byteClipped.clipped) {
        body = byteClipped.text;
        truncated = true;
      }

      const finalLines = body.length === 0 ? [] : body.split("\n");
      if (body.endsWith("\n")) finalLines.pop();
      const startLine = request.args.startLine ?? DEFAULT_READ_START_LINE;
      const lineStart = finalLines.length === 0 ? 0 : startLine;
      const lineEnd = finalLines.length === 0 ? 0 : startLine + finalLines.length - 1;
      const totalLines = Math.max(0, Math.floor(result.totalLines));
      const peer = linkPeerTitle(input.peerName);
      const path = stripSingleLineBreaks(request.args.path);
      const version = stripSingleLineBreaks(result.version).slice(0, 64);
      const header = `“${peer}” (another computer) · ${path} · lines ${lineStart} to ${lineEnd} of ${totalLines} · version ${version}`;
      if (body.length === 0) {
        return { ok: true, text: truncated ? `${header}\ntruncated` : header };
      }
      const trailer = truncated ? `${body.endsWith("\n") ? "" : "\n"}truncated` : "";
      return { ok: true, text: `${header}\n${body}${trailer}` };
    }
    case "list": {
      if (!isListResult(result)) return { ok: false, error: "invalid" };
      let truncated = result.truncated;
      const lines: Array<string> = [];
      let bytes = 0;
      for (const entry of result.entries) {
        if (lines.length >= LINK_LIMITS.listEntries) {
          truncated = true;
          break;
        }
        const path = stripSingleLineBreaks(entry.path);
        const line =
          entry.kind === "directory" ? `${path}/` : `${path}  ${formatByteSize(entry.size)}`;
        const lineBytes = encoder.encode(line).byteLength + (lines.length > 0 ? 1 : 0);
        if (bytes + lineBytes > LINK_LIMITS.readBytes) {
          truncated = true;
          break;
        }
        lines.push(line);
        bytes += lineBytes;
      }
      if (lines.length === 0) {
        return { ok: true, text: truncated ? "(empty)\ntruncated" : "(empty)" };
      }
      return { ok: true, text: truncated ? `${lines.join("\n")}\ntruncated` : lines.join("\n") };
    }
    case "search": {
      if (!isSearchResult(result)) return { ok: false, error: "invalid" };
      let truncated = result.truncated;
      const lines: Array<string> = [];
      let bytes = 0;
      for (const match of result.matches) {
        if (lines.length >= LINK_LIMITS.searchMatches) {
          truncated = true;
          break;
        }
        const path = stripSingleLineBreaks(match.path);
        const lineText = clipChars(
          match.text.replace(/[\r\n]+/g, " ").replaceAll("\u0000", ""),
          LINK_LIMITS.searchLineChars,
        );
        const line = `${path}:${match.line}: ${lineText}`;
        const lineBytes = encoder.encode(line).byteLength + (lines.length > 0 ? 1 : 0);
        if (bytes + lineBytes > LINK_LIMITS.readBytes) {
          truncated = true;
          break;
        }
        lines.push(line);
        bytes += lineBytes;
      }
      if (lines.length === 0) {
        return { ok: true, text: truncated ? "No matches.\ntruncated" : "No matches." };
      }
      return { ok: true, text: truncated ? `${lines.join("\n")}\ntruncated` : lines.join("\n") };
    }
  }
}
