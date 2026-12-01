// @effect-diagnostics nodeBuiltinImport:off
/**
 * LinkFolderReader - the strict, read-only folder server for Link across computers (design
 * §8.2-8.6). It answers `list`, `read` and `search` for one folder, given the folder's stored real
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
  LinkFileErrorCode,
  LinkFileListArgs,
  type LinkFileListEntry,
  type LinkFileListResult,
  LinkFileReadArgs,
  type LinkFileReadResult,
  LinkFileSearchArgs,
  type LinkFileSearchMatch,
  type LinkFileSearchResult,
  linkFilePathWithinLimits,
} from "@t3tools/contracts";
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

const refuse = (code: LinkFileErrorCode) => Effect.fail(new LinkFolderError({ code }));
const DENIED = () => new LinkFolderError({ code: "denied" });
const deny = () => Effect.fail(DENIED());

interface FolderInput {
  /** The folder's real path, fixed when the link was approved. Must match exactly. */
  readonly folder: string;
  /** Per-link additions to the built-in secret list. */
  readonly extraSecretPatterns?: ReadonlyArray<string>;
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
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f:\\]/;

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
  readonly repos: Map<string, { readonly at: number; readonly evaluation: RepoEvaluation }>;
  lastUsed: number;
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
  const folders = new Map<string, FolderState>();

  /** Drops the caches of folders with no request for `folderCacheIdleMs`. */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, state] of folders) {
      if (now - state.lastUsed >= LINK_LIMITS.folderCacheIdleMs) folders.delete(key);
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
        repos: new Map(),
        lastUsed: now,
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
    extra?: { readonly stdin: string; readonly okExitCodes: ReadonlyArray<number> },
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
        ...(extra ? { stdin: extra.stdin, allowNonZeroExit: true } : {}),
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
        return cached && now - cached.at < LINK_LIMITS.gitCacheMs ? cached.evaluation : undefined;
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
          if (state.repos.size >= LINK_LIMITS.gitRepositoriesPerFolder) {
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
  const openChecked = (checked: Checked) =>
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
        if (stats.value.size > BigInt(LINK_LIMITS.readFileBytes)) return yield* refuse("too_large");
        const bytes = yield* settle(() => readBounded(handle, LINK_LIMITS.readFileBytes));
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

  const read: LinkFolderReaderShape["read"] = (input) =>
    Effect.gen(function* () {
      const args = yield* decodeArgs(input.args, decodeReadArgs);
      const { root, segments, state, memo } = yield* begin(input, args.path, false);
      const checked = yield* check(state, memo, root, segments, "file", input.extraSecretPatterns);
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
            if (!haystack.includes(needle)) continue;
            const match = {
              path: checked.value.realSegments.join("/"),
              line: index + 1,
              text: clipChars(line, LINK_LIMITS.searchLineChars),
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

  return Object.assign(LinkFolderReader.of({ list, read, search }), {
    /** Test seam: folders whose caches are held. */
    cachedFolderCount: () => folders.size,
  });
});

export const layer = Layer.effect(LinkFolderReader, make()).pipe(Layer.provide(VcsProcess.layer));
