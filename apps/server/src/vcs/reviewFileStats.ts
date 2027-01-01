// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.stat follows links and rounds timestamps to milliseconds.
import * as NodeFS from "node:fs";
import type { ReviewDiffFileStat, ReviewDiffFileStatus } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { isBinaryFormat } from "./binaryFormatDiff.ts";

/**
 * Line counts of every file that differs between a commit and the working tree.
 *
 * On a branch far from its base Git spends seconds counting thousands of files, nearly all the
 * same as last time and the same in every worktree of the repository. So the counts are kept by
 * content, and after the first read Git only counts files that are new or changed.
 */

/** Smaller diffs are counted by Git in one step every time. */
const MIN_REMEMBERED_FILES = 300;
const MAX_REMEMBERED_FILES = 60_000;
/** Each holds a few MB. One per repository and base commit. */
const MAX_REMEMBERED_BASES = 4;
const MAX_KNOWN_BASES = 256;
const MAX_REMEMBERED_DELETIONS = 8;
/** Bounds the lookups of edited files, and the pathspecs of a partial read (Windows: 32 KB). */
const MAX_EDITED_FILES = 2_000;
const MAX_PARTIAL_PATHS = 400;
const MAX_PARTIAL_PATH_CHARS = 20_000;
/** A file written this shortly before a read could be written again with the same timestamps. */
const SETTLED_MS = 100;

interface GitOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunDiff<E> = (
  options: ReadonlyArray<string>,
  pathspecs: ReadonlyArray<string>,
) => Effect.Effect<GitOutput, E>;

interface RawEntry {
  readonly status: string;
  readonly path: string;
  readonly previousPath: string | null;
  readonly oldId: string;
  /** All zeros for a file Git reads from the working tree. */
  readonly newId: string;
  readonly newMode: string;
}

interface Counts {
  readonly additions: number;
  readonly deletions: number;
}

interface Rename {
  /** The new file's key as an added file. Empty when its content could not be pinned down. */
  readonly key: string;
  readonly previousPath: string;
  readonly counts: Counts;
}

interface Renames {
  /** Renames by their new path. Every one must still hold for the rest to be reused. */
  readonly pairs: Map<string, Rename>;
  /** Added files known not to come from any of the deleted ones. */
  readonly unpaired: Set<string>;
}

interface RememberedBase {
  readonly attributes: string;
  counts: Map<string, Counts>;
  readonly renamesByDeletions: Map<string, Renames>;
}

const isZeros = (id: string) => /^0+$/.test(id);
// 80 bits keep the keys of a few thousand files apart at half the memory.
const shortId = (id: string) => id.slice(0, 20);
const NO_ID = "0".repeat(20);
const keyOf = (oldId: string, newId: string, path: string) => `${oldId} ${newId} ${path}`;
const isCommitId = (ref: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref);

/** Splits `--raw -z` records from the `--numstat -z` records that follow them. */
export function parseRawDiff(stdout: string): {
  readonly entries: ReadonlyArray<RawEntry>;
  readonly numstat: string;
} {
  const entries: Array<RawEntry> = [];
  let at = 0;
  const next = () => {
    const end = stdout.indexOf("\0", at);
    const field = stdout.slice(at, end === -1 ? stdout.length : end);
    at = end === -1 ? stdout.length : end + 1;
    return field;
  };
  while (stdout[at] === ":") {
    const [, newMode = "", oldId = "", newId = "", status = ""] = next().split(" ");
    const first = next();
    const renamed = status.startsWith("R") || status.startsWith("C");
    entries.push({
      status: status.slice(0, 1),
      path: renamed ? next() : first,
      previousPath: renamed ? first : null,
      oldId,
      newId,
      newMode,
    });
  }
  return { entries, numstat: stdout.slice(at) };
}

function toReviewFileStatus(status: string, previousPath: string | null): ReviewDiffFileStatus {
  if (previousPath !== null || status === "R" || status === "C") return "renamed";
  if (status === "A") return "added";
  if (status === "D") return "deleted";
  return "modified";
}

/** Parses combined `--raw --no-abbrev --numstat -z` output, preserving each file's change kind. */
export function parseReviewStats(stdout: string): ReviewDiffFileStat[] {
  const { entries, numstat } = parseRawDiff(stdout);
  const statusByPath = new Map<string, ReviewDiffFileStatus>();
  for (const entry of entries) {
    const next = toReviewFileStatus(entry.status, entry.previousPath);
    const previous = statusByPath.get(entry.path);
    statusByPath.set(entry.path, previous === undefined || previous === next ? next : "modified");
  }
  return parseReviewNumstat(numstat).map((file) => {
    const status = statusByPath.get(file.path);
    return status ? { ...file, status } : file;
  });
}

// -z preserves tabs/newlines in paths and gives renames two separate path fields.
export function parseReviewNumstat(stdout: string): ReviewDiffFileStat[] {
  const fields = stdout.split("\0");
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const previousPath = match[3] === "" ? fields[++index]! : null;
    const path = previousPath !== null ? fields[++index]! : match[3]!;
    if (!path) continue;
    const binary = match[1] === "-" || match[2] === "-" || isBinaryFormat(path);
    files.push({
      path,
      previousPath,
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
    });
  }
  return files;
}

/**
 * The leading files whose patch is sure to fill `maxBytes`, or null when they are not worth
 * naming. A bounded patch of a huge diff then starts at once instead of after a search for
 * renames among all of its files.
 */
export function filesFillingPatch(
  files: ReadonlyArray<ReviewDiffFileStat>,
  maxBytes: number,
): ReadonlyArray<ReviewDiffFileStat> | null {
  if (files.length < MIN_REMEMBERED_FILES) return null;
  let bytes = 0;
  let pathChars = 0;
  for (const [index, file] of files.entries()) {
    // A changed line is a sign and a newline at least, and the header names the file twice.
    bytes += 2 * (file.additions + file.deletions + file.path.length);
    pathChars += file.path.length + (file.previousPath?.length ?? 0);
    if (index >= MAX_PARTIAL_PATHS || pathChars > MAX_PARTIAL_PATH_CHARS) return null;
    if (bytes > maxBytes) return files.slice(0, index + 1);
  }
  return null;
}

/**
 * Gives each file a version that changes whenever its patch against `commit` may have changed.
 * Left out for folders (a submodule's own edits do not show on it), for files written a moment
 * ago, and for all after the first few thousand. Clients read a file without one again each time.
 */
export const withVersions = Effect.fn("reviewFileStats.withVersions")(function* (
  root: string,
  commit: string,
  files: ReadonlyArray<ReviewDiffFileStat>,
) {
  if (commit === "") return files;
  const now = yield* Clock.currentTimeMillis;
  const versioned = yield* Effect.promise(() =>
    Promise.all(
      files.slice(0, MAX_EDITED_FILES).map(async (file): Promise<ReviewDiffFileStat> => {
        const base = shortId(commit);
        try {
          const stat = await NodeFS.promises.lstat(`${root}/${file.path}`, { bigint: true });
          if (stat.isDirectory() || Number(stat.ctimeNs / 1_000_000n) >= now - SETTLED_MS)
            return file;
          const id = [stat.ino, stat.size, stat.ctimeNs].map((part) => part.toString(36));
          return { ...file, version: [base, ...id].join(":") };
        } catch (cause) {
          const gone = (cause as NodeJS.ErrnoException).code === "ENOENT";
          return gone ? { ...file, version: base } : file;
        }
      }),
    ),
  );
  return [...versioned, ...files.slice(MAX_EDITED_FILES)];
});

export const literalPathspec = (path: string) => `:(top,literal)${path}`;

export const make = Effect.gen(function* () {
  /** By repository and base commit. Small diffs are not worth remembering, huge ones too big. */
  type Base = RememberedBase | "small" | "huge";
  const bases = new Map<string, Base>();
  const firstReads = yield* KeyedLock.make<string>();

  const remember = (key: string, base: Base) => {
    bases.delete(key);
    bases.set(key, base);
    const remembered = [...bases].filter(([, value]) => typeof value !== "string");
    if (remembered.length > MAX_REMEMBERED_BASES) bases.delete(remembered[0]![0]);
    if (bases.size > MAX_KNOWN_BASES) bases.delete(bases.keys().next().value!);
  };

  /**
   * A key per entry that changes whenever its content may have changed, and whether it can be
   * kept: a file written in the same instant it was read may hold something else by now.
   */
  const identify = Effect.fnUntraced(function* (
    root: string,
    entries: ReadonlyArray<RawEntry>,
    startedAt: number,
  ) {
    const edited = entries.filter((entry) => entry.status !== "D" && isZeros(entry.newId));
    if (edited.length > MAX_EDITED_FILES) return null;
    const fileIds = new Map<string, { readonly id: string; readonly settled: boolean }>();
    yield* Effect.promise(() =>
      Promise.all(
        edited.map(async (entry) => {
          // A submodule's folder does not show a change inside it.
          if (entry.newMode === "160000") return;
          const stat = await NodeFS.promises
            .lstat(`${root}/${entry.path}`, { bigint: true })
            .catch(() => null);
          if (stat === null) return;
          const { dev, ino, size, mtimeNs, ctimeNs } = stat;
          const newest = Number((mtimeNs > ctimeNs ? mtimeNs : ctimeNs) / 1_000_000n);
          fileIds.set(entry.path, {
            id: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`,
            settled: newest < startedAt - SETTLED_MS,
          });
        }),
      ),
    );
    return entries.map((entry) => {
      const file =
        entry.status === "D" || !isZeros(entry.newId)
          ? { id: shortId(entry.newId), settled: true }
          : (fileIds.get(entry.path) ?? { id: "", settled: false });
      return {
        path: entry.path,
        previousPath: entry.previousPath,
        status: entry.status,
        oldId: shortId(entry.oldId),
        gitId: entry.newId,
        newId: file.id,
        key: keyOf(shortId(entry.oldId), file.id, entry.path),
        settled: file.settled,
      };
    });
  });
  type Entry = NonNullable<Effect.Success<ReturnType<typeof identify>>>[number];

  const attributesOf = (entries: ReadonlyArray<Entry>) =>
    entries
      .filter((entry) => /(?:^|\/)\.gitattributes$/.test(entry.path))
      .map((entry) => (entry.settled ? entry.key : `${entry.key} unsettled`))
      .join("\n");

  /** Names a set of deleted files, the old sides of renames included. */
  const deletionsOf = (entries: ReadonlyArray<Entry>) =>
    entries
      .flatMap((entry) =>
        entry.status === "D"
          ? [entry.key]
          : entry.previousPath === null
            ? []
            : [keyOf(entry.oldId, NO_ID, entry.previousPath)],
      )
      .toSorted()
      .join("\n");

  const rememberRenames = (base: RememberedBase, deletions: string, renames: Renames) => {
    base.renamesByDeletions.delete(deletions);
    base.renamesByDeletions.set(deletions, renames);
    if (base.renamesByDeletions.size > MAX_REMEMBERED_DELETIONS)
      base.renamesByDeletions.delete(base.renamesByDeletions.keys().next().value!);
  };

  const readAll = Effect.fnUntraced(function* <E>(key: string, root: string, runDiff: RunDiff<E>) {
    const startedAt = yield* Clock.currentTimeMillis;
    const result = yield* runDiff(["--raw", "--no-abbrev", "--numstat"], []);
    if (result.exitCode !== 0) return { ...result, files: [] };
    const { entries: rawEntries } = parseRawDiff(result.stdout);
    const files = parseReviewStats(result.stdout);
    const done = { ...result, files };
    // Whatever stops this from being remembered, later reads must not wait for each other.
    if (!bases.has(key)) remember(key, "small");
    if (rawEntries.length < MIN_REMEMBERED_FILES || rawEntries.length > MAX_REMEMBERED_FILES) {
      if (rawEntries.length > MAX_REMEMBERED_FILES) remember(key, "huge");
      return done;
    }
    // Conflicts and files that became links are counted by Git every time.
    if (rawEntries.some((entry) => !/^[AMDR]$/.test(entry.status))) return done;
    // The old side of a rename is a deletion in the comparison without renames.
    const entries = yield* identify(root, rawEntries, startedAt);
    if (entries === null) return done;
    const countsByPath = new Map(files.map((file) => [file.path, file]));
    const attributes = attributesOf(entries);
    const known = bases.get(key);
    const base: RememberedBase =
      typeof known === "object" && known.attributes === attributes
        ? known
        : { attributes, counts: new Map(), renamesByDeletions: new Map() };
    const pairs = new Map<string, Rename>();
    const unpaired = new Set<string>();
    for (const entry of entries) {
      const counts = countsByPath.get(entry.path);
      if (counts === undefined) return done;
      if (entry.previousPath !== null) {
        pairs.set(entry.path, {
          key: entry.settled ? keyOf(NO_ID, entry.newId, entry.path) : "",
          previousPath: entry.previousPath,
          counts,
        });
        continue;
      }
      if (!entry.settled) continue;
      base.counts.set(entry.key, counts);
      if (entry.status === "A") unpaired.add(entry.key);
    }
    rememberRenames(base, deletionsOf(entries), { pairs, unpaired });
    remember(key, base);
    return done;
  });

  /** Counts only what `base` does not know. Null when that would not give Git's own answer. */
  const readChanged = Effect.fnUntraced(function* <E>(
    base: RememberedBase,
    root: string,
    runDiff: RunDiff<E>,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const raw = yield* runDiff(["--no-renames", "--raw", "--no-abbrev"], []);
    if (raw.exitCode !== 0) return null;
    const { entries: rawEntries } = parseRawDiff(raw.stdout);
    if (
      rawEntries.length < MIN_REMEMBERED_FILES ||
      rawEntries.some((entry) => !/^[AMD]$/.test(entry.status))
    )
      return null;
    const entries = yield* identify(root, rawEntries, startedAt);
    if (entries === null || attributesOf(entries) !== base.attributes) return null;
    const deletions = deletionsOf(entries);
    const renames: Renames | undefined =
      deletions === ""
        ? { pairs: new Map(), unpaired: new Set() }
        : base.renamesByDeletions.get(deletions);
    if (renames === undefined) return null;

    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    const oldSides = new Set([...renames.pairs.values()].map((pair) => pair.previousPath));
    const uncounted = new Set<string>();
    let searchRenames = false;
    for (const entry of entries) {
      const mayBeRename = entry.status === "A" && deletions !== "";
      if (renames.pairs.get(entry.path)?.key === entry.key || oldSides.has(entry.path)) continue;
      if (base.counts.has(entry.key) && (!mayBeRename || renames.unpaired.has(entry.key))) continue;
      uncounted.add(entry.path);
      searchRenames ||= mayBeRename;
    }
    for (const [path, pair] of renames.pairs) {
      const entry = byPath.get(path);
      // Without its new file the old one is free to match any other file.
      if (entry === undefined) return null;
      searchRenames ||= entry.key !== pair.key;
    }

    const found = new Map<string, ReviewDiffFileStat>();
    if (uncounted.size > 0) {
      const paths = new Set(uncounted);
      if (searchRenames) {
        for (const entry of entries) if (entry.status === "D") paths.add(entry.path);
        for (const path of renames.pairs.keys()) paths.add(path);
      }
      let chars = 0;
      for (const path of paths) chars += path.length;
      if (paths.size > MAX_PARTIAL_PATHS || chars > MAX_PARTIAL_PATH_CHARS) return null;
      const partial = yield* runDiff(
        [...(searchRenames ? [] : ["--no-renames"]), "--raw", "--no-abbrev", "--numstat"],
        [...paths].map(literalPathspec),
      );
      if (partial.exitCode !== 0) return null;
      // A save or checkout between the two Git reads would cache the new counts under
      // the earlier blob, even for other worktrees. Count everything together then.
      const counted = parseRawDiff(partial.stdout);
      for (const entry of counted.entries) {
        // Rename detection can fill in a missing ID for a working file keyed by stat.
        const earlier = byPath.get(entry.path);
        if (!earlier || (!isZeros(earlier.gitId) && entry.newId !== earlier.gitId)) return null;
      }
      for (const file of parseReviewNumstat(counted.numstat)) found.set(file.path, file);
      for (const path of uncounted) if (!found.has(path)) return null;
      // Files outside this read may only be left out while the known renames still hold.
      if (searchRenames) {
        for (const [path, pair] of renames.pairs)
          if (found.get(path)?.previousPath !== pair.previousPath) return null;
      }
    }

    const renamedFrom = new Set<string>();
    for (const [path, pair] of renames.pairs)
      if (!found.has(path)) renamedFrom.add(pair.previousPath);
    for (const file of found.values()) if (file.previousPath) renamedFrom.add(file.previousPath);
    const files: Array<ReviewDiffFileStat> = [];
    for (const entry of entries) {
      if (renamedFrom.has(entry.path)) continue;
      const fresh = found.get(entry.path);
      const pair = renames.pairs.get(entry.path);
      const counts = fresh ?? pair?.counts ?? base.counts.get(entry.key);
      if (counts === undefined) return null;
      const previousPath = fresh ? fresh.previousPath : (pair?.previousPath ?? null);
      files.push({
        path: entry.path,
        previousPath,
        additions: counts.additions,
        deletions: counts.deletions,
        status: toReviewFileStatus(entry.status, previousPath),
      });
      if (!fresh || !entry.settled) continue;
      if (fresh.previousPath === null) {
        base.counts.set(entry.key, fresh);
        if (entry.status === "A" && searchRenames) renames.unpaired.add(entry.key);
      } else if (pair) {
        renames.pairs.set(entry.path, { ...pair, key: entry.key, counts: fresh });
      }
    }
    // Edits of many worktrees add up. Keep what this one uses.
    if (base.counts.size > 2 * entries.length + MAX_EDITED_FILES) {
      const kept = new Map<string, Counts>();
      for (const entry of entries) {
        const counts = base.counts.get(entry.key);
        if (counts) kept.set(entry.key, counts);
      }
      base.counts = kept;
      base.renamesByDeletions.clear();
      rememberRenames(base, deletions, renames);
    }
    return { ...raw, files };
  });

  /**
   * Counts the files that differ between the commit `ref` and the working tree at `root`.
   * `runDiff` compares the two with the given options and pathspecs, NUL-delimited. A non-zero
   * exit is returned as it is, with no files.
   */
  return Effect.fn("reviewFileStats.read")(function* <E>(input: {
    readonly repository: string;
    readonly ref: string;
    readonly root: string;
    readonly runDiff: RunDiff<E>;
  }) {
    const { ref, root, runDiff } = input;
    const readPlain = Effect.suspend(() => runDiff(["--raw", "--no-abbrev", "--numstat"], [])).pipe(
      Effect.map((result) => ({ ...result, files: parseReviewStats(result.stdout) })),
    );
    // A name like HEAD can point to something else by the next read.
    if (!isCommitId(ref)) return yield* readPlain;
    const key = `${input.repository}\0${ref}`;
    // Forty worktrees opened after a start need one full read, not forty.
    if (!bases.has(key)) {
      const first = yield* firstReads.withLock(
        key,
        Effect.suspend(() => (bases.has(key) ? Effect.succeed(null) : readAll(key, root, runDiff))),
      );
      if (first !== null) return first;
    }
    const base = bases.get(key);
    if (base === "huge") return yield* readPlain;
    if (base === undefined || base === "small") return yield* readAll(key, root, runDiff);
    remember(key, base);
    return (yield* readChanged(base, root, runDiff)) ?? (yield* readAll(key, root, runDiff));
  });
});
