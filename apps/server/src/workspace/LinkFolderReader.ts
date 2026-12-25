// @effect-diagnostics nodeBuiltinImport:off
/**
 * LinkFolderReader - the strict folder server for Link across computers (design §8 and §9).
 * It answers `list`, `read`, `search` and `write` for one folder, given the folder's stored real
 * path and a peer-supplied relative path. Who may call it, and over what transport, is decided by
 * its callers.
 *
 * THE RULE FOR THE WHOLE MODULE: FOLD TO DENY, EXACT TO ALLOW.
 * Whether a real path is inside the folder is decided on the exact real paths the file system
 * returned, component by component; never on folded or normalized strings, and never by slicing
 * one string by another's length. Case folding and Unicode normalization only make the deny rules
 * (secret list, version-control internals, path-shape refusals) match more. They never make an
 * inside-check, a folder check or an admission pass.
 *
 * New code on purpose: it does not rely on `WorkspaceFileSystem` or `WorkspaceEntries` checks.
 * Every failure is one closed error code with no host path and no file text. In stage 1 everything
 * the reader will not serve answers `denied` (absent, ignored, secret, link, outside), so a peer
 * learns nothing about what exists; `invalid` is for malformed arguments only. `list` and `search`
 * admit an entry only through the same `check` that `read` uses.
 *
 * Residual (§8.3 step 5): a local process that swaps an intermediate directory for a link between
 * the check and the open is not detected; the final component is (O_NOFOLLOW plus identity).
 *
 * @module LinkFolderReader
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  LINK_LIMITS,
  T3ProjectFile,
  T3_PROJECT_FILE_NAME,
  LinkFileErrorCode,
  LinkFileListArgs,
  type LinkFileListEntry,
  type LinkFileListResult,
  LinkFileReadArgs,
  type LinkFileReadResult,
  LinkFileSearchArgs,
  type LinkFileSearchMatch,
  type LinkFileSearchResult,
  LinkFileWriteArgs,
  type LinkFileWriteResult,
  linkFilePathWithinLimits,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  linkCommandPaths,
  linkPathIsNeverWritable,
  linkPathMatchesReference,
} from "@t3tools/shared/linkFolderRules";
import {
  foldLinkPathSegment,
  linkPathIsSecret,
  linkPathIsVersionControl,
} from "@t3tools/shared/linkFolderSecrets";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export class LinkFolderError extends Schema.TaggedError<LinkFolderError>()("LinkFolderError", {
  code: LinkFileErrorCode,
}) {
  override get message(): string {
    return `Link folder request refused: ${this.code}`;
  }
}

const decodeListArgs = Schema.decodeUnknownExit(LinkFileListArgs);
const decodeReadArgs = Schema.decodeUnknownExit(LinkFileReadArgs);
const decodeSearchArgs = Schema.decodeUnknownExit(LinkFileSearchArgs);
const decodeWriteArgs = Schema.decodeUnknownExit(LinkFileWriteArgs);
const decodeProjectFile = Schema.decodeUnknownExit(Schema.fromJsonString(T3ProjectFile));
const CONFIG_BYTES = 128 * 1024;
const REPOSITORY_COMMAND_KEYS =
  "^(core\\.hookspath|filter\\..*\\.(clean|smudge|process)|diff\\..*\\.textconv|merge\\..*\\.driver|include\\.path|includeif\\..*\\.path)$";
const MAX_COMMAND_PATHS = 1024;
/** A named file is refused only by a Git listing younger than this. */
const REFUSAL_LISTING_MS = 3_000;

const refuse = (code: LinkFileErrorCode) => Effect.fail(new LinkFolderError({ code }));
const DENIED = () => new LinkFolderError({ code: "denied" });
const deny = () => Effect.fail(DENIED());

interface FolderInput {
  /** The folder's real path, fixed when the link was approved. Must match exactly. */
  readonly folder: string;
  /** Per-link additions to the built-in secret list. */
  readonly extraSecretPatterns?: ReadonlyArray<string>;
}

export interface LinkFolderEdit extends LinkFileWriteResult {
  readonly path: string;
  readonly before: string | null;
  readonly beforeMode?: number;
  readonly after: string | null;
}

interface WriteInput extends FolderInput {
  readonly args: LinkFileWriteArgs;
  readonly linkId?: string;
  readonly authorize?: Effect.Effect<boolean>;
  readonly beforeCommit?: (edit: LinkFolderEdit) => Effect.Effect<void, LinkFolderError>;
  readonly afterCommit?: (edit: LinkFolderEdit) => Effect.Effect<void>;
  /** Bytes the caller stores to undo this edit; the write quota is charged at least this much. */
  readonly journalBytes?: (edit: LinkFolderEdit) => number;
  /** Names the temporary file, so recovery after a crash can find and remove it. */
  readonly tempId?: string;
  readonly activity?: {
    readonly load: Effect.Effect<ReadonlyArray<LinkWriteActivity>, LinkFolderError>;
    readonly save: (
      entries: ReadonlyArray<LinkWriteActivity>,
    ) => Effect.Effect<void, LinkFolderError>;
  };
}

export interface LinkWriteActivity {
  readonly at: number;
  readonly bytes: number;
  readonly createOrDelete: boolean;
}

interface RestoreEdit {
  readonly path: string;
  readonly before: string | null;
  readonly beforeMode?: number | undefined;
  readonly afterVersion: string | null;
}

export interface LinkFolderReaderShape {
  readonly list: (
    input: FolderInput & { readonly args: LinkFileListArgs },
  ) => Effect.Effect<LinkFileListResult, LinkFolderError>;
  readonly read: (
    input: FolderInput & { readonly args: LinkFileReadArgs },
  ) => Effect.Effect<LinkFileReadResult, LinkFolderError>;
  readonly search: (
    input: FolderInput & { readonly args: LinkFileSearchArgs },
  ) => Effect.Effect<LinkFileSearchResult, LinkFolderError>;
  readonly write: (
    input: WriteInput & { readonly linkId: string },
  ) => Effect.Effect<LinkFolderEdit, LinkFolderError>;
  readonly restore: (
    input: FolderInput & {
      readonly edits: ReadonlyArray<RestoreEdit>;
      readonly afterCommit: (index: number, edit: LinkFolderEdit) => Effect.Effect<void>;
    },
  ) => Effect.Effect<ReadonlyArray<string>, LinkFolderError>;
  /** The file's version; first removes the temporary file a crashed write `tempId` left. */
  readonly inspectVersion: (
    input: FolderInput & { readonly path: string; readonly tempId?: string },
  ) => Effect.Effect<string | null, LinkFolderError>;
}

export class LinkFolderReader extends Context.Service<LinkFolderReader, LinkFolderReaderShape>()(
  "t3/workspace/LinkFolderReader",
) {}

export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Device and inode compared as bigints, so 64-bit inodes compare exactly. */
export const sameFileIdentity = (left: FileIdentity, right: FileIdentity) =>
  left.dev === right.dev && left.ino === right.ino;

// ---------------------------------------------------------------------------------------------
// Paths

// eslint-disable-next-line no-control-regex -- control characters are what this refuses.
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\p{Cf}:\\]/u;
const WRITE_TEMP_PREFIX = ".sshcode-link-";
const WRITE_TEMP_NAME_LENGTH = WRITE_TEMP_PREFIX.length + 36;
const TEMP_ID = /^[a-f0-9-]{36}$/u;

/** §8.3 step 1 for one segment; applied to requested, real and discovered names alike. */
const segmentAllowed = (segment: string) =>
  segment.length > 0 &&
  Buffer.byteLength(segment, "utf8") <= LINK_LIMITS.pathSegmentBytes &&
  !segment.startsWith("~") &&
  !UNSAFE_CHARACTERS.test(segment) &&
  !segment.endsWith(".") &&
  !segment.endsWith(" ");

/** `undefined` is the folder itself where the op allows it; null means refused. */
const parseRelativePath = (path: string | undefined, allowRoot: boolean) => {
  if (path === undefined) return allowRoot ? [] : null;
  // Byte bounds first, before any split, pattern or file-system work on the peer's string.
  if (!linkFilePathWithinLimits(path)) return null;
  const segments = path.split("/");
  return pathShapeAllowed(segments) ? segments : null;
};

const pathShapeAllowed = (segments: ReadonlyArray<string>) =>
  segments.length <= LINK_LIMITS.pathSegments && segments.every(segmentAllowed);

/**
 * The components of `candidate` below `root`, compared exactly component by component on the real
 * paths the file system returned; null when `candidate` is not `root` or inside it.
 */
const exactRelative = (root: string, candidate: string): ReadonlyArray<string> | null => {
  const rootParts = root.split(NodePath.sep).filter((part) => part.length > 0);
  const candidateParts = candidate.split(NodePath.sep).filter((part) => part.length > 0);
  if (candidateParts.length < rootParts.length) return null;
  for (let index = 0; index < rootParts.length; index += 1) {
    if (rootParts[index] !== candidateParts[index]) return null;
  }
  return candidateParts.slice(rootParts.length);
};

/** Deny rules on one spelling: path shape, version-control internals, secrets (folded inside). */
const pathDenied = (segments: ReadonlyArray<string>, extra: ReadonlyArray<string> | undefined) =>
  !pathShapeAllowed(segments) ||
  segments.some((segment) => foldLinkPathSegment(segment).startsWith(WRITE_TEMP_PREFIX)) ||
  linkPathIsVersionControl(segments) ||
  linkPathIsSecret(segments, extra);

type Settled<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly code?: string };

const settle = <A>(run: () => Promise<A>): Effect.Effect<Settled<A>> =>
  Effect.promise(() =>
    run().then(
      (value): Settled<A> => ({ ok: true, value }),
      (error: unknown): Settled<A> => ({
        ok: false,
        ...(typeof (error as { code?: unknown })?.code === "string"
          ? { code: (error as { code: string }).code }
          : {}),
      }),
    ),
  );

const isMissing = (result: { readonly code?: string }) =>
  result.code === "ENOENT" || result.code === "ENOTDIR";

const fold = foldLinkPathSegment;

// ---------------------------------------------------------------------------------------------
// Ignore rules

interface RepoRules {
  /** Paths relative to the listing directory, exactly as `git ls-files -co --exclude-standard` gave them. */
  readonly files: ReadonlySet<string>;
  readonly foldedFiles: ReadonlySet<string>;
  /** Every ancestor directory of a listed path, plus untracked nested repositories. */
  readonly dirs: ReadonlySet<string>;
  readonly foldedDirs: ReadonlySet<string>;
  /** Untracked nested repositories the listing names as `dir/`. */
  readonly nestedRepos: ReadonlySet<string>;
  /** Files and nested repositories with their NFC spelling, sorted by it once (enumeration only). */
  readonly sortedItems: ReadonlyArray<{ readonly key: string; readonly raw: string }>;
}

type RepoEvaluation = { readonly ok: true; readonly rules: RepoRules } | { readonly ok: false };

interface FolderState {
  readonly lock: Semaphore.Semaphore;
  readonly writeLock: Semaphore.Semaphore;
  readonly repos: Map<
    string,
    { readonly at: number; readonly evaluation: RepoEvaluation; stale?: boolean }
  >;
  lastUsed: number;
  pendingWrites: number;
}

/** A repository on a path's ancestor walk: its work tree, Git directory and listing directory. */
interface Repository {
  /** Number of path segments above the work tree root (0 for the folder or an enclosing repo). */
  readonly depth: number;
  readonly workTree: string;
  readonly gitDir: string;
  /** Where `ls-files` runs; its output is relative to this directory. */
  readonly cwd: string;
}

const parseLsFiles = (stdout: string): RepoRules => {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const nestedRepos = new Set<string>();
  const addAncestors = (path: string) => {
    let slash = path.lastIndexOf("/");
    while (slash > 0) {
      const dir = path.slice(0, slash);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      slash = dir.lastIndexOf("/");
    }
  };
  for (const raw of stdout.split("\0")) {
    if (raw.length === 0) continue;
    const entry = raw;
    if (entry.endsWith("/")) {
      const dir = entry.slice(0, -1);
      nestedRepos.add(dir);
      dirs.add(dir);
      addAncestors(dir);
    } else {
      files.add(entry);
      addAncestors(entry);
    }
  }
  const foldAll = (values: Iterable<string>) => new Set(Array.from(values, fold));
  return {
    files,
    foldedFiles: foldAll(files),
    dirs,
    foldedDirs: foldAll(dirs),
    nestedRepos,
    sortedItems: [...files, ...nestedRepos]
      .map((raw) => ({ key: raw.normalize("NFC"), raw }))
      .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)),
  };
};

/** First index of `items` (sorted) that is not below `prefix`. */
const lowerBound = (items: ReadonlyArray<{ readonly key: string }>, prefix: string) => {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((items[middle]?.key ?? "") < prefix) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** A directory's repository marker: none, a usable Git directory, or `error` (deny). */
type Marker = null | "error" | { readonly gitDir: string };

/** Memo for one op: markers seen while checking many paths. */
interface OpMemo {
  readonly markers: Map<string, Marker>;
  enclosing?: { readonly workTree: string; readonly gitDir: string } | null | "error";
}

const makeMemo = (): OpMemo => ({ markers: new Map() });

const readGitFile = async (path: string) => {
  const handle = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const buffer = new Uint8Array(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    return new TextDecoder().decode(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close().catch(() => undefined);
  }
};

/**
 * Whether `dir` (inside the folder) is a repository root. A `.git` (any case) that is a symlink,
 * a `.git` file whose `gitdir` is not inside the folder, or anything unreadable is `error`; so is a
 * directory shaped like a bare repository (`HEAD`, `objects/`, `refs/`), whose `config` may hold
 * credentials. Missing directories hold none.
 */
const markerOf = (memo: OpMemo, root: string, dir: string) =>
  Effect.gen(function* () {
    const known = memo.markers.get(dir);
    if (known !== undefined) return known;
    const marker = yield* computeMarker(root, dir);
    memo.markers.set(dir, marker);
    return marker;
  });

const computeMarker = (root: string, dir: string): Effect.Effect<Marker> =>
  Effect.gen(function* () {
    const listing = yield* settle(() => NodeFSP.readdir(dir));
    if (!listing.ok) return isMissing(listing) ? null : "error";
    const folded = new Set(listing.value.map(fold));
    if (folded.has("head") && folded.has("objects") && folded.has("refs")) return "error";
    const name = listing.value.find((entry) => fold(entry) === ".git");
    if (name === undefined) return null;
    const entryPath = NodePath.join(dir, name);
    const stats = yield* settle(() => NodeFSP.lstat(entryPath));
    if (!stats.ok || stats.value.isSymbolicLink()) return "error";
    if (stats.value.isDirectory()) {
      const real = yield* settle(() => NodeFSP.realpath(entryPath));
      if (!real.ok || exactRelative(root, real.value) === null) return "error";
      return { gitDir: real.value };
    }
    if (!stats.value.isFile()) return "error";
    const text = yield* settle(() => readGitFile(entryPath));
    const target = text.ok ? /^gitdir: (.+)$/m.exec(text.value)?.[1]?.trim() : undefined;
    if (!target) return "error";
    const real = yield* settle(() => NodeFSP.realpath(NodePath.resolve(dir, target)));
    if (!real.ok) return "error";
    if (exactRelative(root, real.value) !== null) return { gitDir: real.value };
    return (yield* isLinkedWorktreeGitDir(entryPath, NodePath.resolve(dir, target)))
      ? { gitDir: real.value }
      : "error";
  });

/** A small file read without following a final symlink, resolved against its own directory. */
const readPointer = (directory: string, name: string) =>
  Effect.gen(function* () {
    const text = yield* settle(() => readGitFile(NodePath.join(directory, name)));
    const line = text.ok ? text.value.split("\n")[0]?.trim() : undefined;
    return line ? NodePath.resolve(directory, line) : undefined;
  });

/** realpath of `path`, only when no component of it is a link (realpath changes nothing). */
const linkFreeRealPath = (path: string) =>
  Effect.gen(function* () {
    const real = yield* settle(() => NodeFSP.realpath(path));
    return real.ok && real.value === path ? real.value : undefined;
  });

/**
 * The one `.git` file outside the folder that is trusted: the git directory of a linked worktree
 * (`git worktree add`). Its target must be `<main>/.git/worktrees/<name>`, a real directory under a
 * real `<main>/.git` directory, with no link anywhere on the way; its `gitdir` file must point back
 * at exactly this `.git` file and its `commondir` at `<main>/.git`. A repository cloned from the
 * internet cannot put a matching back-pointer outside the shared folder, so anything else is denied.
 */
const isLinkedWorktreeGitDir = (gitFile: string, target: string) =>
  Effect.gen(function* () {
    const gitDir = yield* linkFreeRealPath(target);
    if (!gitDir) return false;
    const worktrees = NodePath.dirname(gitDir);
    const mainGit = NodePath.dirname(worktrees);
    if (NodePath.basename(worktrees) !== "worktrees" || NodePath.basename(mainGit) !== ".git") {
      return false;
    }
    for (const path of [mainGit, worktrees, gitDir]) {
      const stats = yield* settle(() => NodeFSP.lstat(path));
      if (!stats.ok || stats.value.isSymbolicLink() || !stats.value.isDirectory()) return false;
    }
    const realGitFile = yield* settle(() => NodeFSP.realpath(gitFile));
    if (!realGitFile.ok) return false;
    const backPointer = yield* readPointer(gitDir, "gitdir");
    if (!backPointer || (yield* linkFreeRealPath(backPointer)) !== realGitFile.value) return false;
    const commonDir = yield* readPointer(gitDir, "commondir");
    return commonDir !== undefined && (yield* linkFreeRealPath(commonDir)) === mainGit;
  });

/**
 * The repository Git would discover above the folder. A `.git` directory there is used; a `.git`
 * symlink or file (it necessarily points outside the folder) is `error`.
 */
const enclosingRepository = (memo: OpMemo, root: string) =>
  Effect.gen(function* () {
    if (memo.enclosing !== undefined) return memo.enclosing;
    let value: OpMemo["enclosing"] = null;
    let dir = NodePath.dirname(root);
    for (;;) {
      const marker = NodePath.join(dir, ".git");
      const stats = yield* settle(() => NodeFSP.lstat(marker));
      if (stats.ok) {
        value = stats.value.isDirectory() ? { workTree: dir, gitDir: marker } : "error";
        break;
      }
      if (!isMissing(stats)) {
        value = "error";
        break;
      }
      const parent = NodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    memo.enclosing = value;
    return value;
  });

/** Every `GIT_*` variable of the server, unset for the child (the runner merges over process.env). */
const scrubbedGitEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(process.env)
      .filter((key) => /^GIT_/i.test(key))
      .map((key) => [key, undefined]),
  );

// ---------------------------------------------------------------------------------------------
// Content

const RESULT_ENVELOPE_RESERVE_BYTES = 512;
/** What one result may encode to so that its `file-res` frame fits `LINK_LIMITS.frameBytes`. */
const RESULT_BUDGET_BYTES = LINK_LIMITS.frameBytes - RESULT_ENVELOPE_RESERVE_BYTES;
const LINE_DEADLINE_STRIDE = 4096;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
/** Bytes a string adds inside a JSON string literal. */
const jsonStringBytes = (text: string) => jsonBytes(text) - 2;

/** Reads to EOF; `too_large` past `limit`, `binary` when the first chunk holds a NUL. */
const readBounded = async (handle: NodeFSP.FileHandle, limit: number) => {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  for (;;) {
    const buffer = new Uint8Array(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    if (total === 0 && chunk.subarray(0, LINK_LIMITS.binarySniffBytes).includes(0)) {
      return "binary" as const;
    }
    total += bytesRead;
    if (total > limit) return "too_large" as const;
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Text, or null for binary: a NUL anywhere (no frame may carry one), or not valid UTF-8. */
const decodeText = (bytes: Uint8Array) => {
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
};

/** First 16 bytes of the SHA-256, hex. */
const versionOf = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32);

const encoder = new TextEncoder();

const clipChars = (line: string, max: number) => {
  if (line.length <= max) return line;
  const clipped = line.slice(0, max);
  // Never end on half a surrogate pair.
  return /[\ud800-\udbff]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
};

/** At most `max` characters of a line that hold the hit at `index`, with some words before it. */
const clipAround = (line: string, index: number, length: number, max: number) => {
  let start = index + length <= max ? 0 : Math.max(0, index - 60);
  if (start === 0) return clipChars(line, max);
  // Never start on half a surrogate pair.
  if (/^[\udc00-\udfff]/.test(line.slice(start, start + 1))) start += 1;
  return `…${clipChars(line.slice(start), max - 1)}`;
};

/** The longest prefix whose raw UTF-8 and JSON-encoded sizes stay within both bounds. */
const clipToBudget = (line: string, maxRawBytes: number, maxEncodedBytes: number) => {
  let raw = 0;
  let encoded = 0;
  let out = "";
  for (const char of line) {
    const rawSize = encoder.encode(char).byteLength;
    const encodedSize = jsonStringBytes(char);
    if (raw + rawSize > maxRawBytes || encoded + encodedSize > maxEncodedBytes) break;
    raw += rawSize;
    encoded += encodedSize;
    out += char;
  }
  return out;
};

const renderRange = (
  text: string,
  version: string,
  startLine: number,
  lineCount: number,
): LinkFileReadResult => {
  const lines = text.length === 0 ? [] : text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  if (endsWithNewline) lines.pop();
  const totalLines = lines.length;
  const encodedBudget =
    RESULT_BUDGET_BYTES - jsonBytes({ text: "", version, totalLines, truncated: true });
  let out = "";
  let rawBytes = 0;
  let encodedBytes = 0;
  let truncated = false;
  const end = Math.min(totalLines, startLine - 1 + lineCount);
  for (let index = startLine - 1; index < end; index += 1) {
    const isLast = index === totalLines - 1;
    const piece = `${lines[index] ?? ""}${isLast && !endsWithNewline ? "" : "\n"}`;
    const rawSize = encoder.encode(piece).byteLength;
    const encodedSize = jsonStringBytes(piece);
    if (rawBytes + rawSize > LINK_LIMITS.readBytes || encodedBytes + encodedSize > encodedBudget) {
      if (out.length === 0) out = clipToBudget(piece, LINK_LIMITS.readBytes, encodedBudget);
      truncated = true;
      break;
    }
    out += piece;
    rawBytes += rawSize;
    encodedBytes += encodedSize;
  }
  return { text: out, version, totalLines, ...(truncated ? { truncated: true as const } : {}) };
};

// ---------------------------------------------------------------------------------------------

export interface LinkFolderReaderOptions {
  /** Test seam: runs between the confinement check and the open, to race a swap. */
  readonly afterResolve?: (absolutePath: string) => Effect.Effect<void>;
}

export const make = Effect.fn("LinkFolderReader.make")(function* (
  options?: LinkFolderReaderOptions,
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const systemPathLimit = platform === "win32" ? 32_767 : platform === "darwin" ? 1024 : 4096;
  const writePathFits = (path: string) =>
    (platform === "win32" ? path.length : Buffer.byteLength(path, "utf8")) < systemPathLimit;
  const folders = new Map<string, FolderState>();
  const writeHistory = new Map<string, ReadonlyArray<LinkWriteActivity>>();
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;

  /** Drops the caches of folders with no request for `folderCacheIdleMs`. */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, state] of folders) {
      if (state.pendingWrites === 0 && now - state.lastUsed >= LINK_LIMITS.folderCacheIdleMs)
        folders.delete(key);
    }
    for (const [linkId, history] of writeHistory) {
      const last = history.at(-1);
      if (last === undefined || now - last.at >= dayMs) writeHistory.delete(linkId);
    }
  });
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep(`${LINK_LIMITS.folderCacheIdleMs / 5} millis`).pipe(Effect.andThen(sweep)),
    ),
  );

  /** Keyed by the exact real path; created synchronously so two first requests share one lock. */
  const folderState = (root: string, now: number) => {
    let state = folders.get(root);
    if (!state) {
      state = {
        lock: Semaphore.makeUnsafe(LINK_LIMITS.gitConcurrentPerFolder),
        writeLock: Semaphore.makeUnsafe(1),
        repos: new Map(),
        lastUsed: now,
        pendingWrites: 0,
      };
      folders.set(root, state);
    }
    state.lastUsed = now;
    return state;
  };

  const runGit = (
    repo: { workTree: string; gitDir: string; cwd: string },
    args: ReadonlyArray<string>,
    maxOutputBytes: number,
    extra?: { readonly stdin?: string; readonly okExitCodes: ReadonlyArray<number> },
  ) =>
    vcs
      .run({
        operation: "LinkFolderReader.git",
        command: "git",
        args: [
          `--git-dir=${repo.gitDir}`,
          `--work-tree=${repo.workTree}`,
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        cwd: repo.cwd,
        env: scrubbedGitEnv(),
        timeoutMs: LINK_LIMITS.gitTimeoutMs,
        maxOutputBytes,
        outputMode: "error",
        ...(extra ? { allowNonZeroExit: true } : {}),
        ...(extra?.stdin !== undefined ? { stdin: extra.stdin } : {}),
      })
      .pipe(
        Effect.exit,
        Effect.map((exit) => {
          if (Exit.isFailure(exit)) return null;
          const output = exit.value;
          if (
            !(extra?.okExitCodes ?? [0]).includes(output.exitCode) ||
            output.stdoutTruncated ||
            output.stdoutInvalidUtf8
          ) {
            return null;
          }
          return output.stdout;
        }),
      );

  /**
   * One repository's listing: explicit Git and work-tree paths, a scrubbed environment, the top
   * level Git reports must be the expected work tree, then `ls-files`. Anything else: `ok: false`.
   */
  const runLsFiles = (repo: { workTree: string; gitDir: string; cwd: string }) =>
    Effect.gen(function* () {
      const topLevel = yield* runGit(repo, ["rev-parse", "--show-toplevel"], 64 * 1024);
      if (topLevel === null || topLevel.replace(/\n$/, "") !== repo.workTree) {
        return { ok: false } satisfies RepoEvaluation;
      }
      const listing = yield* runGit(
        repo,
        ["ls-files", "-co", "--exclude-standard", "-z"],
        LINK_LIMITS.gitOutputBytes,
      );
      if (listing === null) return { ok: false } satisfies RepoEvaluation;
      // Git on macOS matches ignore rules against NFC names; on Linux it compares bytes, so a
      // name stored in NFD escapes a rule written in NFC. Such names are checked again in NFC and
      // dropped when that spelling is ignored, so both systems admit the same files (L5).
      const entries = listing.split("\0").filter((entry) => entry.length > 0);
      const twins = entries.filter((entry) => entry.normalize("NFC") !== entry);
      if (twins.length === 0)
        return { ok: true, rules: parseLsFiles(listing) } satisfies RepoEvaluation;
      const ignored = yield* runGit(
        repo,
        ["check-ignore", "-z", "--stdin"],
        LINK_LIMITS.gitOutputBytes,
        {
          stdin: twins.map((entry) => `${entry.normalize("NFC")}\0`).join(""),
          // 1: none of them is ignored.
          okExitCodes: [0, 1],
        },
      );
      if (ignored === null) return { ok: false } satisfies RepoEvaluation;
      const ignoredNfc = new Set(ignored.split("\0").filter((entry) => entry.length > 0));
      const kept = entries.filter((entry) => !ignoredNfc.has(entry.normalize("NFC")));
      return {
        ok: true,
        rules: parseLsFiles(kept.map((entry) => `${entry}\0`).join("")),
      } satisfies RepoEvaluation;
    });

  /**
   * The ignore rules of one repository: one Git run at a time per folder, cached 30 s from when the
   * run started (failures too), one entry per real repository, at most 8 per folder in that window.
   */
  const evaluateRepo = (state: FolderState, repo: Repository) =>
    Effect.gen(function* () {
      const cwd = yield* settle(() => NodeFSP.realpath(repo.cwd));
      const workTree = yield* settle(() => NodeFSP.realpath(repo.workTree));
      if (!cwd.ok || !workTree.ok) return { ok: false } satisfies RepoEvaluation;
      const key = `${cwd.value}\u0000${repo.gitDir}`;
      const fresh = (now: number) => {
        const cached = state.repos.get(key);
        return cached && !cached.stale && now - cached.at < LINK_LIMITS.gitCacheMs
          ? cached.evaluation
          : undefined;
      };
      const early = fresh(yield* Clock.currentTimeMillis);
      if (early) return early;
      return yield* state.lock.withPermits(1)(
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          const cached = fresh(startedAt);
          if (cached) return cached;
          for (const [repoKey, entry] of state.repos) {
            if (startedAt - entry.at >= LINK_LIMITS.gitCacheMs) state.repos.delete(repoKey);
          }
          if (!state.repos.has(key) && state.repos.size >= LINK_LIMITS.gitRepositoriesPerFolder) {
            return { ok: false } satisfies RepoEvaluation;
          }
          const evaluation = yield* runLsFiles({
            workTree: workTree.value,
            gitDir: repo.gitDir,
            cwd: cwd.value,
          });
          state.repos.set(key, { at: startedAt, evaluation });
          return evaluation;
        }),
      );
    });

  /**
   * Every repository on a path's ancestor walk, nearest first, then the enclosing one when no
   * repository roots at the folder. `error` when any marker cannot be trusted.
   */
  const repositoryChain = (
    memo: OpMemo,
    root: string,
    segments: ReadonlyArray<string>,
    kind: "file" | "directory",
  ) =>
    Effect.gen(function* () {
      const chain: Array<Repository> = [];
      const deepest = kind === "file" ? segments.length - 1 : segments.length;
      for (let depth = deepest; depth >= 0; depth -= 1) {
        const dir = NodePath.join(root, ...segments.slice(0, depth));
        const marker = yield* markerOf(memo, root, dir);
        if (marker === "error") return "error" as const;
        if (marker) chain.push({ depth, workTree: dir, gitDir: marker.gitDir, cwd: dir });
      }
      if (chain.at(-1)?.depth !== 0) {
        const enclosing = yield* enclosingRepository(memo, root);
        if (enclosing === "error") return "error" as const;
        if (enclosing) chain.push({ depth: 0, ...enclosing, cwd: root });
      }
      return chain;
    });

  /**
   * §8.4 ignore rules for one spelling of a path, on every repository of its ancestor walk: the
   * nearest must list the path; each outer one must list the inner repository's directory.
   * `exact` compares the NFC path as Git lists it (real paths); otherwise case-folded (requested).
   */
  const ignoreAdmits = (
    state: FolderState,
    memo: OpMemo,
    root: string,
    segments: ReadonlyArray<string>,
    kind: "file" | "directory",
    exact: boolean,
    missing = false,
  ) =>
    Effect.gen(function* () {
      const chain = yield* repositoryChain(memo, root, segments, kind);
      if (chain === "error") return false;
      for (let index = 0; index < chain.length; index += 1) {
        const repo = chain[index]!;
        const evaluation = yield* evaluateRepo(state, repo);
        if (!evaluation.ok) return false;
        const { rules } = evaluation;
        const inner = chain[index - 1];
        const relativeSegments = segments.slice(repo.depth, inner ? inner.depth : segments.length);
        if (relativeSegments.length === 0) continue;
        const relative = relativeSegments.join("/");
        const asFile = inner === undefined && kind === "file";
        if (missing && asFile) {
          const paths = [...new Set([relative, relative.normalize("NFC")])];
          const ignored = yield* state.lock.withPermits(1)(
            runGit(repo, ["check-ignore", "-z", "--stdin"], LINK_LIMITS.gitOutputBytes, {
              stdin: `${paths.join("\0")}\0`,
              okExitCodes: [0, 1],
            }),
          );
          if (ignored !== "") return false;
          continue;
        }
        const listed = exact
          ? asFile
            ? yield* listedExactly(repo, rules.files, relative)
            : (yield* listedExactly(repo, rules.dirs, relative)) ||
              (inner !== undefined && (yield* listedExactly(repo, rules.files, relative)))
          : asFile
            ? rules.foldedFiles.has(fold(relative))
            : rules.foldedDirs.has(fold(relative)) ||
              (inner !== undefined && rules.foldedFiles.has(fold(relative)));
        if (!listed) return false;
      }
      return true;
    });

  /**
   * Whether Git listed this exact real spelling. Git on macOS lists names in NFC while the disk may
   * hold NFD; the NFC entry admits the file only when both spellings are the same file on disk, so
   * a distinct NFD twin (Linux) never borrows a listed file's admission.
   */
  const listedExactly = (repo: Repository, set: ReadonlySet<string>, relative: string) =>
    Effect.gen(function* () {
      if (set.has(relative)) return true;
      const nfc = relative.normalize("NFC");
      if (nfc === relative || !set.has(nfc)) return false;
      const asStored = yield* settle(() =>
        NodeFSP.lstat(NodePath.join(repo.cwd, relative), { bigint: true }),
      );
      const asListed = yield* settle(() =>
        NodeFSP.lstat(NodePath.join(repo.cwd, nfc), { bigint: true }),
      );
      return asStored.ok && asListed.ok && sameFileIdentity(asStored.value, asListed.value);
    });

  /**
   * The spelling the disk stores. APFS finds a name in either Unicode spelling; ext4 compares
   * bytes. A missing segment with composable characters takes the one entry of its directory with
   * the same NFC spelling, so a path resolves the same on both systems (L5). Two such entries, or
   * none, leave the segment as asked, and the checks that follow deny it.
   */
  const onDiskSpelling = (
    root: string,
    segments: ReadonlyArray<string>,
    extra: ReadonlyArray<string> | undefined,
  ) =>
    Effect.gen(function* () {
      const resolved: Array<string> = [];
      for (const segment of segments) {
        const nfc = segment.normalize("NFC");
        const parent = NodePath.join(root, ...resolved);
        if (nfc === segment.normalize("NFD")) {
          resolved.push(segment);
          continue;
        }
        // Nothing under a directory outside the folder or a denied one is looked at (M3): the
        // parent's real path must be the folder or inside it and pass the deny rules first.
        if (resolved.length > 0) {
          const real = yield* settle(() => NodeFSP.realpath(parent));
          const inside = real.ok ? exactRelative(root, real.value) : null;
          if (inside === null || pathDenied(inside, extra)) return segments;
        }
        const exact = yield* settle(() => NodeFSP.lstat(NodePath.join(parent, segment)));
        if (exact.ok) {
          resolved.push(segment);
          continue;
        }
        const names = yield* settle(() => NodeFSP.readdir(parent));
        const matches = names.ok ? names.value.filter((name) => name.normalize("NFC") === nfc) : [];
        resolved.push(matches.length === 1 ? matches[0]! : segment);
      }
      return resolved;
    });

  /** The folder must still be exactly its stored real path, and a directory. */
  const verifyFolder = (folder: string) =>
    Effect.gen(function* () {
      const real = yield* settle(() => NodeFSP.realpath(folder));
      if (!real.ok || real.value !== folder) return yield* deny();
      const stats = yield* settle(() => NodeFSP.lstat(real.value));
      if (!stats.ok || !stats.value.isDirectory()) return yield* deny();
      return real.value;
    });

  interface Checked {
    readonly realPath: string;
    readonly realSegments: ReadonlyArray<string>;
    readonly stats: NodeFS.BigIntStats;
  }

  /**
   * §8.3 steps 1-3, the one admission rule for read, list and search: path shape and deny rules on
   * the requested path, on every component's real path and on the final real path; no final
   * symlink, no component outside the folder (exact), a regular file with one link or a directory,
   * then the ignore rules on the requested and the real path. Absent paths are denied.
   */
  const check = (
    state: FolderState,
    memo: OpMemo,
    root: string,
    segments: ReadonlyArray<string>,
    kind: "file" | "directory",
    extra: ReadonlyArray<string> | undefined,
  ): Effect.Effect<Checked, LinkFolderError> =>
    Effect.gen(function* () {
      if (pathDenied(segments, extra)) return yield* deny();
      for (let index = 0; index < segments.length; index += 1) {
        const componentPath = NodePath.join(root, ...segments.slice(0, index + 1));
        const stats = yield* settle(() => NodeFSP.lstat(componentPath, { bigint: true }));
        if (!stats.ok) return yield* deny();
        if (stats.value.isSymbolicLink() && index === segments.length - 1) return yield* deny();
        const real = yield* settle(() => NodeFSP.realpath(componentPath));
        if (!real.ok) return yield* deny();
        const realComponent = exactRelative(root, real.value);
        if (realComponent === null || pathDenied(realComponent, extra)) return yield* deny();
      }
      const realTarget = yield* settle(() => NodeFSP.realpath(NodePath.join(root, ...segments)));
      if (!realTarget.ok) return yield* deny();
      const realSegments = exactRelative(root, realTarget.value);
      if (realSegments === null || pathDenied(realSegments, extra)) return yield* deny();
      const realPath = realTarget.value;
      // Reference identity: lstat of the real path (§8.3 step 2).
      const stats = yield* settle(() => NodeFSP.lstat(realPath, { bigint: true }));
      if (!stats.ok || stats.value.isSymbolicLink()) return yield* deny();
      if (kind === "directory" ? !stats.value.isDirectory() : !stats.value.isFile()) {
        return yield* deny();
      }
      if (kind === "file" && stats.value.nlink !== 1n) return yield* deny();
      for (const [spelling, exact] of [
        [segments, false],
        [realSegments, true],
      ] as const) {
        if (!(yield* ignoreAdmits(state, memo, root, spelling, kind, exact))) return yield* deny();
      }
      return { realPath, realSegments, stats: stats.value };
    });

  const afterResolve = (path: string) => options?.afterResolve?.(path) ?? Effect.void;

  /** §8.3 step 4 for a file: open without following, then the opened file must be the checked one. */
  const openChecked = (checked: Checked, limit: number = LINK_LIMITS.readFileBytes) =>
    Effect.gen(function* () {
      yield* afterResolve(checked.realPath);
      const flags =
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
      const opened = yield* settle(() => NodeFSP.open(checked.realPath, flags));
      if (!opened.ok) return yield* deny();
      const handle = opened.value;
      return yield* Effect.gen(function* () {
        const stats = yield* settle(() => handle.stat({ bigint: true }));
        if (
          !stats.ok ||
          !stats.value.isFile() ||
          stats.value.nlink !== 1n ||
          !sameFileIdentity(stats.value, checked.stats)
        ) {
          return yield* deny();
        }
        if (stats.value.size > BigInt(limit)) return yield* refuse("too_large");
        const bytes = yield* settle(() => readBounded(handle, limit));
        if (!bytes.ok) return yield* deny();
        if (bytes.value === "too_large" || bytes.value === "binary") {
          return yield* refuse(bytes.value);
        }
        return bytes.value;
      }).pipe(Effect.ensuring(Effect.promise(() => handle.close().catch(() => undefined))));
    });

  /** §8.3 step 4 for a directory: the opened directory must be the checked one. */
  const verifyDirectory = (checked: Checked) =>
    Effect.gen(function* () {
      const flags =
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_DIRECTORY;
      const opened = yield* settle(() => NodeFSP.open(checked.realPath, flags));
      if (!opened.ok) return yield* deny();
      const stats = yield* settle(() => opened.value.stat({ bigint: true }));
      yield* Effect.promise(() => opened.value.close().catch(() => undefined));
      if (
        !stats.ok ||
        !stats.value.isDirectory() ||
        !sameFileIdentity(stats.value, checked.stats)
      ) {
        return yield* deny();
      }
    });

  /** The directory must still be the checked one after reading its entries. */
  const verifyDirectoryAfter = (checked: Checked) =>
    Effect.gen(function* () {
      const after = yield* settle(() => NodeFSP.lstat(checked.realPath, { bigint: true }));
      if (!after.ok || !sameFileIdentity(after.value, checked.stats)) return yield* deny();
    });

  /**
   * Args are decoded again here: unknown fields (a newer peer's `regex`) drop, bounds hold. A path
   * over the byte bounds is a refused path, like one with too many segments, checked before
   * anything else reads it.
   */
  const decodeArgs = <A>(args: unknown, decode: (args: unknown) => Exit.Exit<A, unknown>) => {
    const path = typeof args === "object" && args !== null ? Reflect.get(args, "path") : undefined;
    if (typeof path === "string" && !linkFilePathWithinLimits(path)) return deny();
    const decoded = decode(args);
    return Exit.isSuccess(decoded) ? Effect.succeed(decoded.value) : refuse("invalid");
  };

  const begin = (input: FolderInput, path: string | undefined, allowRoot: boolean) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* sweep;
      const root = yield* verifyFolder(input.folder);
      const requested = parseRelativePath(path, allowRoot);
      // Confinement and deny rules on the path as asked, before anything it names is touched.
      if (!requested || pathDenied(requested, input.extraSecretPatterns)) return yield* deny();
      const segments = yield* onDiskSpelling(root, requested, input.extraSecretPatterns);
      return { root, segments, state: folderState(root, now), memo: makeMemo() };
    });

  // Inspect ancestors one at a time, before accessing anything beneath them. Missing suffixes
  // are allowed for a create. No existing symlink is traversed, even within the shared folder.
  const resolveWritePath = (
    input: FolderInput,
    requested: ReadonlyArray<string>,
    created?: Array<{ readonly path: string; readonly identity: FileIdentity }>,
  ) =>
    Effect.gen(function* () {
      const root = yield* verifyFolder(input.folder);
      const realSegments: string[] = [];
      let missing = false;
      let file: Checked | undefined;
      for (const [index, segment] of requested.entries()) {
        const final = index === requested.length - 1;
        if (missing) {
          realSegments.push(segment);
          continue;
        }
        const parent = NodePath.join(root, ...realSegments);
        let path = NodePath.join(parent, segment);
        let stats = yield* settle(() => NodeFSP.lstat(path, { bigint: true }));
        const nfc = segment.normalize("NFC");
        if (!stats.ok && stats.code === "ENOENT" && nfc !== segment.normalize("NFD")) {
          const children = yield* settle(() => NodeFSP.readdir(parent));
          if (!children.ok) return yield* deny();
          const matches = children.value.filter((child) => child.normalize("NFC") === nfc);
          if (matches.length > 1) return yield* deny();
          if (matches[0] !== undefined) {
            path = NodePath.join(parent, matches[0]);
            stats = yield* settle(() => NodeFSP.lstat(path, { bigint: true }));
            if (!stats.ok) return yield* deny();
          }
        }
        if (!stats.ok && stats.code === "ENOENT" && created !== undefined && !final) {
          const made = yield* settle(() => NodeFSP.mkdir(path));
          if (!made.ok && made.code !== "EEXIST") return yield* deny();
          stats = yield* settle(() => NodeFSP.lstat(path, { bigint: true }));
          if (made.ok && stats.ok && stats.value.isDirectory()) {
            created.push({ path, identity: stats.value });
          }
        }
        if (!stats.ok) {
          if (stats.code !== "ENOENT") return yield* deny();
          realSegments.push(segment);
          missing = true;
          continue;
        }
        if (
          final ? !stats.value.isFile() || stats.value.nlink !== 1n : !stats.value.isDirectory()
        ) {
          return yield* deny();
        }
        const real = yield* settle(() => NodeFSP.realpath(path));
        const inside = real.ok ? exactRelative(root, real.value) : null;
        if (
          !real.ok ||
          inside === null ||
          inside.length !== index + 1 ||
          !pathShapeAllowed(inside) ||
          linkPathIsNeverWritable(inside, input.extraSecretPatterns)
        ) {
          return yield* deny();
        }
        const identity = yield* settle(() => NodeFSP.lstat(real.value, { bigint: true }));
        if (!identity.ok || !sameFileIdentity(identity.value, stats.value)) return yield* deny();
        realSegments.splice(0, realSegments.length, ...inside);
        if (final) file = { realPath: real.value, realSegments, stats: identity.value };
      }
      return { path: NodePath.join(root, ...realSegments), realSegments, file };
    });

  const currentText = (file: Checked | undefined) =>
    Effect.gen(function* () {
      if (file === undefined) return { version: null, text: null } as const;
      const bytes = yield* openChecked(file, LINK_LIMITS.journalEntryBytes);
      if (decodeText(bytes) === null) return yield* refuse("binary");
      return { version: versionOf(bytes), text: Buffer.from(bytes).toString("utf8") };
    });

  const checkWriteRate = (
    previous: ReadonlyArray<LinkWriteActivity>,
    at: number,
    bytes: number,
    createOrDelete: boolean,
  ) => {
    const history = previous.filter((entry) => at - entry.at < dayMs);
    if (
      history.filter((entry) => at - entry.at < hourMs).length >= LINK_LIMITS.writesPerHour ||
      (createOrDelete &&
        history.filter((entry) => entry.createOrDelete).length >=
          LINK_LIMITS.createsAndDeletesPerDay) ||
      history.reduce((total, entry) => total + entry.bytes, bytes) > LINK_LIMITS.writtenBytesPerDay
    )
      return refuse("rate_limited");
    return Effect.succeed([...history, { at, bytes, createOrDelete }]);
  };

  const commitWrite = (
    path: string,
    bytes: Buffer | null,
    mode: number,
    replacing: boolean,
    verify: Effect.Effect<void, LinkFolderError>,
    tempId: string,
  ) =>
    Effect.gen(function* () {
      if (bytes === null) {
        yield* verify;
        const removed = yield* settle(() => NodeFSP.unlink(path));
        if (!removed.ok) return yield* refuse(removed.code === "ENOENT" ? "conflict" : "denied");
        return;
      }
      const temp = NodePath.join(NodePath.dirname(path), `${WRITE_TEMP_PREFIX}${tempId}`);
      const opened = yield* settle(() => NodeFSP.open(temp, "wx", 0o600));
      if (!opened.ok) return yield* deny();
      yield* Effect.gen(function* () {
        const written = yield* settle(async () => {
          try {
            await opened.value.writeFile(bytes);
            await opened.value.chmod(mode);
          } finally {
            await opened.value.close();
          }
        });
        if (!written.ok) return yield* deny();
        yield* verify;
        // link() publishes a create atomically without ever replacing a concurrently created file.
        const published = yield* settle(() =>
          replacing ? NodeFSP.rename(temp, path) : NodeFSP.link(temp, path),
        );
        if (!published.ok)
          return yield* refuse(published.code === "EEXIST" ? "conflict" : "denied");
      }).pipe(Effect.ensuring(settle(() => NodeFSP.unlink(temp))));
    }).pipe(Effect.uninterruptible);

  const projectCommands = (root: string) =>
    Effect.gen(function* () {
      const path = NodePath.join(root, T3_PROJECT_FILE_NAME);
      const opened = yield* settle(() =>
        NodeFSP.open(
          path,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
        ),
      );
      if (!opened.ok) return opened.code === "ENOENT" ? [] : yield* deny();
      const handle = opened.value;
      const raw = yield* Effect.gen(function* () {
        const stats = yield* settle(() => handle.stat({ bigint: true }));
        if (
          !stats.ok ||
          !stats.value.isFile() ||
          stats.value.nlink !== 1n ||
          stats.value.size > BigInt(CONFIG_BYTES)
        )
          return yield* deny();
        const result = yield* settle(() => readBounded(handle, CONFIG_BYTES));
        if (!result.ok || typeof result.value === "string") return yield* deny();
        return decodeText(result.value);
      }).pipe(Effect.ensuring(settle(() => handle.close())));
      if (raw === null) return yield* deny();
      const decoded = decodeProjectFile(raw);
      // An invalid project file cannot register scripts with the project loader.
      return Exit.isSuccess(decoded)
        ? [
            ...(decoded.value.scripts ?? []).map((entry) => entry.command),
            ...(decoded.value.mergeChecks ?? []),
          ]
        : [];
    });

  const expandConfiguredPath = (name: string) =>
    name.startsWith("~/") ? NodePath.join(home, name.slice(2)) : name;

  // Configuration can name a file through a local alias even when the peer asks for its real name.
  const realConfiguredPath = (path: string) =>
    Effect.gen(function* () {
      let current = path;
      const missing: string[] = [];
      for (let depth = 0; depth <= LINK_LIMITS.pathSegments; depth++) {
        const real = yield* settle(() => NodeFSP.realpath(current));
        if (real.ok) return NodePath.join(real.value, ...missing.toReversed());
        if (real.code !== "ENOENT") return undefined;
        const parent = NodePath.dirname(current);
        if (parent === current) return undefined;
        missing.push(NodePath.basename(current));
        current = parent;
      }
      return undefined;
    });

  const checkConfiguredCommands = (
    state: FolderState,
    memo: OpMemo,
    root: string,
    requested: ReadonlyArray<string>,
    real: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const references = new Map<string, boolean>();
      const addCommand = (command: string, cwd: string) => {
        for (const { path, directories } of linkCommandPaths(command)) {
          if (references.size > MAX_COMMAND_PATHS) return;
          let base = cwd;
          const bases = [cwd];
          for (const directory of directories) {
            base = NodePath.resolve(base, expandConfiguredPath(directory));
            bases.push(base);
          }
          for (const base of bases) {
            const candidate = NodePath.resolve(base, expandConfiguredPath(path));
            if (!references.has(candidate)) references.set(candidate, false);
          }
        }
      };
      for (const command of yield* projectCommands(root)) addCommand(command, root);
      const chain = yield* repositoryChain(memo, root, real, "file");
      if (chain === "error") return yield* deny();
      for (const repo of chain) {
        const config = yield* state.lock.withPermits(1)(
          runGit(
            repo,
            [
              "-c",
              "core.hooksPath=/dev/null",
              "config",
              "--local",
              "--no-includes",
              "-z",
              "--get-regexp",
              REPOSITORY_COMMAND_KEYS,
            ],
            CONFIG_BYTES,
            { okExitCodes: [0, 1] },
          ),
        );
        if (config === null) return yield* deny();
        for (const line of config.split("\0")) {
          if (!line) continue;
          const separator = line.indexOf("\n");
          if (separator === -1) return yield* deny();
          const key = line.slice(0, separator);
          const value = line.slice(separator + 1).trim();
          if (key === "core.hookspath") {
            if (value)
              references.set(NodePath.resolve(repo.workTree, expandConfiguredPath(value)), true);
          } else if (key.startsWith("include")) {
            // The command may be configured in another file. Do not follow config includes.
            return yield* deny();
          } else {
            addCommand(value, repo.workTree);
            if (repo.workTree !== root) addCommand(value, root);
          }
        }
      }
      if (references.size > MAX_COMMAND_PATHS) return yield* deny();
      const matches = (candidate: string, directory: boolean) => {
        const relative = exactRelative(root, candidate);
        return (
          relative !== null &&
          (linkPathMatchesReference(requested, relative, directory) ||
            linkPathMatchesReference(real, relative, directory))
        );
      };
      for (const [candidate, directory] of references) {
        if (matches(candidate, directory)) return yield* deny();
        const resolved = yield* realConfiguredPath(candidate);
        if (resolved !== undefined && matches(resolved, directory)) return yield* deny();
      }
    });

  const prepareWrite = (input: FolderInput, state: FolderState, path: string) =>
    Effect.gen(function* () {
      const requested = parseRelativePath(path, false);
      if (!requested || linkPathIsNeverWritable(requested, input.extraSecretPatterns)) {
        return yield* deny();
      }
      const target = yield* resolveWritePath(input, requested);
      const sibling = NodePath.join(
        NodePath.dirname(target.path),
        "x".repeat(WRITE_TEMP_NAME_LENGTH),
      );
      if (!writePathFits(target.path) || !writePathFits(sibling)) return yield* deny();
      const memo = makeMemo();
      for (const [spelling, exact] of [
        [requested, false],
        [target.realSegments, true],
      ] as const) {
        if (
          !(yield* ignoreAdmits(state, memo, input.folder, spelling, "file", exact, !target.file))
        ) {
          return yield* deny();
        }
      }
      yield* checkConfiguredCommands(state, memo, input.folder, requested, target.realSegments);
      return { requested, target, memo };
    });

  const writeLocked = (
    input: WriteInput,
    state: FolderState,
    restoring?: { readonly mode: number | undefined },
  ) =>
    Effect.gen(function* () {
      const args = yield* decodeArgs(input.args, decodeWriteArgs);
      if (
        args.content !== undefined &&
        Buffer.byteLength(args.content, "utf8") > LINK_LIMITS.writeFileBytes
      ) {
        return yield* refuse("too_large");
      }
      const sent = args.content === undefined ? null : Buffer.from(args.content, "utf8");
      if (sent !== null && args.content !== sent.toString("utf8")) return yield* refuse("invalid");
      if (sent?.includes(0)) return yield* refuse("binary");
      const authorize = input.authorize ?? Effect.succeed(true);
      if (!(yield* authorize)) return yield* refuse("policy");
      const { requested, target, memo } = yield* prepareWrite(input, state, args.path);
      if (args.baseVersion === null && target.file !== undefined) return yield* refuse("conflict");
      const before = yield* currentText(target.file);
      if (before.version !== args.baseVersion) return yield* refuse("conflict");
      // `read` gives the text without the file's byte-order mark, so a rewrite cannot send it back.
      const bytes =
        sent !== null &&
        restoring === undefined &&
        before.text?.startsWith("\uFEFF") &&
        !args.content?.startsWith("\uFEFF")
          ? Buffer.from(`\uFEFF${args.content}`, "utf8")
          : sent;
      const edit: LinkFolderEdit = {
        path: target.realSegments.join("/"),
        before: before.text,
        ...(target.file === undefined
          ? {}
          : { beforeMode: Number(target.file.stats.mode & 0o777n) }),
        after: bytes === null ? null : bytes.toString("utf8"),
        version: bytes === null ? null : versionOf(bytes),
      };
      const at = yield* Clock.currentTimeMillis;
      const previous =
        input.linkId === undefined
          ? []
          : input.activity
            ? yield* input.activity.load
            : (writeHistory.get(input.linkId) ?? []);
      const history =
        input.linkId === undefined
          ? undefined
          : yield* checkWriteRate(
              previous,
              at,
              Math.max(
                bytes?.length ?? 0,
                input.journalBytes?.(edit) ?? Buffer.byteLength(before.text ?? "", "utf8"),
              ),
              args.baseVersion === null || bytes === null,
            );
      if (!(yield* authorize)) return yield* refuse("policy");
      const verify = Effect.gen(function* () {
        yield* checkConfiguredCommands(state, memo, input.folder, requested, target.realSegments);
        const latest = yield* resolveWritePath(input, requested);
        if (
          latest.path !== target.path ||
          (target.file &&
            (!latest.file ||
              !sameFileIdentity(target.file.stats, latest.file.stats) ||
              target.file.stats.mode !== latest.file.stats.mode)) ||
          (yield* currentText(latest.file)).version !== args.baseVersion
        )
          return yield* refuse("conflict");
        if (!(yield* authorize)) return yield* refuse("policy");
      });
      const created: Array<{ readonly path: string; readonly identity: FileIdentity }> = [];
      let applied = false;
      let reserved = false;
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* input.beforeCommit?.(edit) ?? Effect.void;
          if (!(yield* authorize)) return yield* refuse("policy");
          if (input.activity !== undefined && history !== undefined) {
            yield* input.activity.save(history);
            reserved = true;
          }
          const latest = yield* resolveWritePath(
            input,
            requested,
            args.baseVersion === null ? created : undefined,
          );
          if (latest.path !== target.path) return yield* refuse("conflict");
          yield* commitWrite(
            target.path,
            bytes,
            (edit.beforeMode ?? restoring?.mode ?? 0o644) & 0o777,
            target.file !== undefined,
            verify,
            input.tempId !== undefined && TEMP_ID.test(input.tempId)
              ? input.tempId
              : NodeCrypto.randomUUID(),
          );
          applied = true;
          if (input.linkId !== undefined && input.activity === undefined && history !== undefined)
            writeHistory.set(input.linkId, history);
          const repos = yield* repositoryChain(memo, input.folder, target.realSegments, "file");
          if (repos !== "error") {
            const changedGitDirs = new Set(repos.map((repo) => repo.gitDir));
            for (const cached of folders.values()) {
              for (const [key, entry] of cached.repos) {
                if (changedGitDirs.has(key.slice(key.indexOf("\0") + 1))) entry.stale = true;
              }
            }
          }
          yield* input.afterCommit?.(edit) ?? Effect.void;
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (applied) return;
              for (const { path, identity } of created.toReversed()) {
                const current = yield* settle(() => NodeFSP.lstat(path, { bigint: true }));
                if (
                  !current.ok ||
                  !current.value.isDirectory() ||
                  !sameFileIdentity(identity, current.value)
                )
                  continue;
                const real = yield* settle(() => NodeFSP.realpath(path));
                if (real.ok && real.value === path) yield* settle(() => NodeFSP.rmdir(path));
              }
              if (reserved && input.activity)
                yield* input.activity.save(previous).pipe(
                  Effect.catchTags({
                    LinkFolderError: () =>
                      Effect.logWarning("Could not release a Link write quota reservation."),
                  }),
                );
            }),
          ),
        ),
      );
      return edit;
    });

  const write: LinkFolderReaderShape["write"] = (input) =>
    Effect.gen(function* () {
      const state = folderState(input.folder, yield* Clock.currentTimeMillis);
      return yield* withWriteLock(state, writeLocked(input, state));
    }).pipe(Effect.withSpan("LinkFolderReader.write"));

  const withWriteLock = <A, E>(state: FolderState, body: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        state.pendingWrites++;
      }),
      () => state.writeLock.withPermits(1)(body),
      () =>
        Effect.sync(() => {
          state.pendingWrites--;
        }),
    );

  const restore: LinkFolderReaderShape["restore"] = (input) =>
    Effect.gen(function* () {
      const state = folderState(input.folder, yield* Clock.currentTimeMillis);
      return yield* withWriteLock(
        state,
        Effect.gen(function* () {
          const versions = new Map<string, string | null>();
          const conflicts = new Set<string>();
          for (const edit of input.edits) {
            const checked = yield* prepareWrite(input, state, edit.path).pipe(Effect.result);
            if (checked._tag === "Failure") {
              conflicts.add(edit.path);
              continue;
            }
            const { target } = checked.success;
            if (!versions.has(target.path)) {
              const current = yield* currentText(target.file).pipe(Effect.result);
              if (current._tag === "Failure") {
                conflicts.add(edit.path);
                continue;
              }
              versions.set(target.path, current.success.version);
            }
            if (versions.get(target.path) !== edit.afterVersion) conflicts.add(edit.path);
            versions.set(
              target.path,
              edit.before === null ? null : versionOf(Buffer.from(edit.before)),
            );
          }
          if (conflicts.size > 0) return [...conflicts];
          for (const [index, edit] of input.edits.entries()) {
            const args: LinkFileWriteArgs =
              edit.before === null
                ? { path: edit.path, baseVersion: edit.afterVersion!, delete: true }
                : { path: edit.path, baseVersion: edit.afterVersion, content: edit.before };
            yield* writeLocked(
              {
                folder: input.folder,
                ...(input.extraSecretPatterns === undefined
                  ? {}
                  : { extraSecretPatterns: input.extraSecretPatterns }),
                args,
                afterCommit: (restored) => input.afterCommit(index, restored),
              },
              state,
              { mode: edit.beforeMode },
            );
          }
          return [];
        }),
      );
    }).pipe(Effect.withSpan("LinkFolderReader.restore"));

  // A crash between creating the temporary file and removing it leaves it behind, possibly as a
  // second hard link of the new file. Its parent must be its exact, symlink-free path.
  const removeTemp = (folder: string, path: string, tempId: string) =>
    Effect.gen(function* () {
      const requested = parseRelativePath(path, false);
      if (!requested || !TEMP_ID.test(tempId)) return yield* deny();
      const dir = NodePath.join(yield* verifyFolder(folder), ...requested.slice(0, -1));
      const real = yield* settle(() => NodeFSP.realpath(dir));
      if (!real.ok) return isMissing(real) ? undefined : yield* deny();
      if (real.value !== dir) return yield* deny();
      const temp = NodePath.join(dir, `${WRITE_TEMP_PREFIX}${tempId}`);
      const stats = yield* settle(() => NodeFSP.lstat(temp));
      if (!stats.ok) return isMissing(stats) ? undefined : yield* deny();
      if (!stats.value.isFile()) return yield* deny();
      const removed = yield* settle(() => NodeFSP.unlink(temp));
      if (!removed.ok && !isMissing(removed)) return yield* deny();
    });

  const inspectVersion: LinkFolderReaderShape["inspectVersion"] = (input) =>
    Effect.gen(function* () {
      const state = folderState(input.folder, yield* Clock.currentTimeMillis);
      return yield* withWriteLock(
        state,
        Effect.gen(function* () {
          if (input.tempId !== undefined) yield* removeTemp(input.folder, input.path, input.tempId);
          const { target } = yield* prepareWrite(input, state, input.path);
          return (yield* currentText(target.file)).version;
        }),
      );
    });

  /** A directory checked for list or search: steps 1-4 like any other path. */
  const checkDirectory = (
    state: FolderState,
    memo: OpMemo,
    root: string,
    segments: ReadonlyArray<string>,
    extra: ReadonlyArray<string> | undefined,
  ) =>
    Effect.gen(function* () {
      const checked = yield* check(state, memo, root, segments, "directory", extra);
      yield* afterResolve(checked.realPath);
      yield* verifyDirectory(checked);
      return checked;
    });

  /**
   * Lists the repositories on a refused path again when their listing is not from just now: the
   * file may have been made since, and its path sent over the link. False when nothing was old.
   * Git runs for an absent path too, so the time taken does not tell it from an ignored one.
   */
  const listAgain = (state: FolderState, root: string, segments: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let old = false;
      for (const entry of state.repos.values()) {
        if (now - entry.at < REFUSAL_LISTING_MS) continue;
        entry.stale = true;
        old = true;
      }
      if (!old) return false;
      const chain = yield* repositoryChain(makeMemo(), root, segments, "file");
      if (chain !== "error") for (const repo of chain) yield* evaluateRepo(state, repo);
      return true;
    });

  const read: LinkFolderReaderShape["read"] = (input) =>
    Effect.gen(function* () {
      const args = yield* decodeArgs(input.args, decodeReadArgs);
      const { root, segments, state, memo } = yield* begin(input, args.path, false);
      const extra = input.extraSecretPatterns;
      const checked = yield* check(state, memo, root, segments, "file", extra).pipe(
        Effect.catch((refused) =>
          Effect.flatMap(listAgain(state, root, segments), (listed) =>
            listed ? check(state, makeMemo(), root, segments, "file", extra) : Effect.fail(refused),
          ),
        ),
      );
      const bytes = yield* openChecked(checked);
      const text = decodeText(bytes);
      if (text === null) return yield* refuse("binary");
      return renderRange(
        text,
        versionOf(bytes),
        args.startLine ?? 1,
        args.lineCount ?? LINK_LIMITS.readLines,
      );
    }).pipe(Effect.withSpan("LinkFolderReader.read"));

  const list: LinkFolderReaderShape["list"] = (input) =>
    Effect.gen(function* () {
      const args = yield* decodeArgs(input.args, decodeListArgs);
      const { root, segments, state, memo } = yield* begin(input, args.path, true);
      const extra = input.extraSecretPatterns;
      const top = yield* checkDirectory(state, memo, root, segments, extra);
      const entries: Array<LinkFileListEntry> = [];
      let encoded = jsonBytes({ entries: [], truncated: true });
      let truncated = false;

      const walk = (dir: Checked, depthLeft: number): Effect.Effect<boolean, LinkFolderError> =>
        Effect.gen(function* () {
          const names = yield* settle(() => NodeFSP.readdir(dir.realPath, { withFileTypes: true }));
          if (!names.ok) return yield* deny();
          yield* verifyDirectoryAfter(dir);
          const sorted = names.value.toSorted((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
          );
          for (const entry of sorted) {
            yield* Effect.yieldNow;
            const kind = entry.isFile() ? "file" : entry.isDirectory() ? "directory" : null;
            if (kind === null) continue;
            const childSegments = [...dir.realSegments, entry.name];
            // The same admission as `read`: anything `read` would refuse is omitted.
            const child = yield* Effect.option(
              check(state, memo, root, childSegments, kind, extra),
            );
            if (child._tag === "None") continue;
            const item: LinkFileListEntry = {
              path: childSegments.join("/"),
              kind,
              size: Number(child.value.stats.size),
            };
            const itemBytes = jsonBytes(item) + 1;
            if (
              entries.length >= LINK_LIMITS.listEntries ||
              encoded + itemBytes > RESULT_BUDGET_BYTES
            ) {
              truncated = true;
              return true;
            }
            entries.push(item);
            encoded += itemBytes;
            if (kind === "directory" && depthLeft > 1) {
              yield* afterResolve(child.value.realPath);
              const verified = yield* Effect.exit(verifyDirectory(child.value));
              if (Exit.isFailure(verified)) continue;
              if (yield* walk(child.value, depthLeft - 1)) return true;
            }
          }
          return false;
        });

      yield* walk(top, args.depth ?? 1);
      yield* verifyDirectoryAfter(top);
      return { entries, truncated };
    }).pipe(Effect.withSpan("LinkFolderReader.list"));

  const search: LinkFolderReaderShape["search"] = (input) =>
    Effect.gen(function* () {
      const args = yield* decodeArgs(input.args, decodeSearchArgs);
      const deadline = (yield* Clock.currentTimeMillis) + LINK_LIMITS.searchTimeMs;
      const { root, segments, state, memo } = yield* begin(input, args.path, true);
      const extra = input.extraSecretPatterns;
      const scope = yield* checkDirectory(state, memo, root, segments, extra);
      const needle = args.caseSensitive ? args.query : args.query.toLowerCase();
      const matches: Array<LinkFileSearchMatch> = [];
      let encoded = jsonBytes({
        matches: [],
        truncated: true,
        filesScanned: LINK_LIMITS.searchFiles,
      });
      let filesScanned = 0;
      let bytesScanned = 0;
      let truncated = false;

      /** Yields, then says whether the 2 s deadline has passed (and marks the result truncated). */
      const overtime = Effect.gen(function* () {
        yield* Effect.yieldNow;
        if ((yield* Clock.currentTimeMillis) < deadline) return false;
        truncated = true;
        return true;
      });

      /**
       * Scans one candidate file; true stops the search. A file `read` would refuse (denied,
       * binary, too large) counts for nothing and never stops the scan.
       */
      const scan = (fileSegments: ReadonlyArray<string>): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (yield* overtime) return true;
          const checked = yield* Effect.option(
            check(state, memo, root, fileSegments, "file", extra),
          );
          if (checked._tag === "None") return false;
          const size = Number(checked.value.stats.size);
          if (size > LINK_LIMITS.readFileBytes) return false;
          const opened = yield* Effect.option(openChecked(checked.value));
          if (opened._tag === "None") return false;
          const text = decodeText(opened.value);
          if (text === null) return false;
          if (
            filesScanned >= LINK_LIMITS.searchFiles ||
            bytesScanned + opened.value.byteLength > LINK_LIMITS.searchBytes
          ) {
            truncated = true;
            return true;
          }
          filesScanned += 1;
          bytesScanned += opened.value.byteLength;
          const lines = text.split("\n");
          for (let index = 0; index < lines.length; index += 1) {
            if (index > 0 && index % LINE_DEADLINE_STRIDE === 0 && (yield* overtime)) return true;
            const line = (lines[index] ?? "").replace(/\r$/, "");
            const haystack = args.caseSensitive ? line : line.toLowerCase();
            const hit = haystack.indexOf(needle);
            if (hit === -1) continue;
            const match = {
              path: checked.value.realSegments.join("/"),
              line: index + 1,
              text: clipAround(line, hit, needle.length, LINK_LIMITS.searchLineChars),
            };
            const matchBytes = jsonBytes(match) + 1;
            if (
              matches.length >= LINK_LIMITS.searchMatches ||
              encoded + matchBytes > RESULT_BUDGET_BYTES
            ) {
              truncated = true;
              return true;
            }
            matches.push(match);
            encoded += matchBytes;
          }
          return false;
        });

      /** Files of one repository from its cached listing, nested repositories in turn. */
      const walkRepo = (
        repo: Repository,
        repoSegments: ReadonlyArray<string>,
        under: ReadonlyArray<string>,
      ): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (yield* overtime) return true;
          const evaluation = yield* evaluateRepo(state, repo);
          if (!evaluation.ok) return false;
          const { sortedItems, nestedRepos } = evaluation.rules;
          const prefix = under.length === 0 ? "" : `${under.join("/").normalize("NFC")}/`;
          for (
            let index = lowerBound(sortedItems, prefix);
            index < sortedItems.length;
            index += 1
          ) {
            const { key, raw: item } = sortedItems[index]!;
            if (!key.startsWith(prefix)) break;
            if (yield* overtime) return true;
            const itemSegments = [...repoSegments, ...item.split("/")];
            if (pathDenied(itemSegments, extra)) continue;
            if (nestedRepos.has(item) || (yield* isNestedRepository(itemSegments))) {
              if (yield* walkNested(itemSegments)) return true;
              continue;
            }
            if (yield* scan(itemSegments)) return true;
          }
          return false;
        });

      const walkNested = (dirSegments: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const dir = NodePath.join(root, ...dirSegments);
          const marker = yield* markerOf(memo, root, dir);
          if (marker === null || marker === "error") return false;
          return yield* walkRepo(
            { depth: dirSegments.length, workTree: dir, gitDir: marker.gitDir, cwd: dir },
            dirSegments,
            [],
          );
        });

      /** A tracked submodule is listed as a plain path; it is a directory with its own `.git`. */
      const isNestedRepository = (itemSegments: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const dir = NodePath.join(root, ...itemSegments);
          const stats = yield* settle(() => NodeFSP.lstat(dir));
          if (!stats.ok || !stats.value.isDirectory()) return false;
          return (yield* markerOf(memo, root, dir)) !== null;
        });

      /** A bounded walk of a folder part no repository covers. */
      const walkPlain = (dirSegments: ReadonlyArray<string>): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (yield* overtime) return true;
          const dir = NodePath.join(root, ...dirSegments);
          const marker = yield* markerOf(memo, root, dir);
          if (marker === "error") return false;
          if (marker) return yield* walkNested(dirSegments);
          const names = yield* settle(() => NodeFSP.readdir(dir, { withFileTypes: true }));
          if (!names.ok) return false;
          const sorted = names.value.toSorted((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
          );
          for (const entry of sorted) {
            if (yield* overtime) return true;
            const childSegments = [...dirSegments, entry.name];
            if (pathDenied(childSegments, extra)) continue;
            if (entry.isDirectory()) {
              if (yield* walkPlain(childSegments)) return true;
            } else if (entry.isFile()) {
              if (yield* scan(childSegments)) return true;
            }
          }
          return false;
        });

      const chain = yield* repositoryChain(memo, root, scope.realSegments, "directory");
      const nearest = chain === "error" ? undefined : chain[0];
      if (chain === "error") {
        // Nothing under the scope can be admitted.
      } else if (nearest === undefined) {
        yield* walkPlain(scope.realSegments);
      } else {
        yield* walkRepo(
          nearest,
          scope.realSegments.slice(0, nearest.depth),
          scope.realSegments.slice(nearest.depth),
        );
      }
      return { matches, truncated, filesScanned };
    }).pipe(Effect.withSpan("LinkFolderReader.search"));

  return Object.assign(
    LinkFolderReader.of({ list, read, search, write, restore, inspectVersion }),
    {
      /** Test seam: folders whose caches are held. */
      cachedFolderCount: () => folders.size,
    },
  );
});

export const layer = Layer.effect(LinkFolderReader, make()).pipe(Layer.provide(VcsProcess.layer));
