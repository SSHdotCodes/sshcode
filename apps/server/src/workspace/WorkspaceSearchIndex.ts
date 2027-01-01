import * as NodeModule from "node:module";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Path has no matchesGlob for file filters.
import * as NodePath from "node:path";

import type {
  DirItem,
  DirSearchResult,
  FileItem,
  FileFinder as FileFinderType,
  GrepCursor,
  MixedItem,
  MixedSearchResult,
  Result,
  Score,
  SearchResult,
  WatchEvent,
} from "@ff-labs/fff-node";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Schema from "effect/Schema";

import type {
  ProjectEntry,
  ProjectEntryKind,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";

import * as VcsProcess from "../vcs/VcsProcess.ts";

// fff-node stays external to the CLI bundle because it dlopens a native
// library. A static `import` of an external package is a hard error inside a
// Node single-executable (only built-ins resolve there), so load it through
// `require`, which reads from the real filesystem in every runtime.
const requireForFff = NodeModule.createRequire(import.meta.url);
// Loaded with the first index, not at server start. `require` keeps the module.
const loadFileFinder = () =>
  (requireForFff("@ff-labs/fff-node") as typeof import("@ff-labs/fff-node")).FileFinder;

const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const WORKSPACE_INDEX_PAGE_SIZE = WORKSPACE_INDEX_MAX_ENTRIES + 2;
/** The library gives scores for a page of up to this size. */
const WORKSPACE_INDEX_SCORED_PAGE_SIZE = 200;
const WORKSPACE_INDEX_SCAN_TIMEOUT = "15 seconds";
const WORKSPACE_INDEX_SCAN_TIMEOUT_MS = 15_000;
export const WORKSPACE_INDEX_IDLE_TTL = "15 minutes";
/** The library's watcher is up within milliseconds of the first scan, or it hangs. */
const WATCHER_START_WAIT_MS = 2_000;
/** The library takes in this many new files after a scan, and drops the rest without a word. */
const WORKSPACE_INDEX_NEW_FILES_PER_SCAN = 1024;
/** A read answers from the previous scan when the one that takes in missed changes takes longer. */
const MISSED_CHANGES_WAIT = "2 seconds";
/** Nothing was missed as far as we know, so a folder too large to look through at once can answer. */
const ROUTINE_CHECK_WAIT = "200 millis";
const IGNORE_FILE = /[\\/]\.(?:git)?ignore$/;
const CONTENT_SEARCH_TIME_BUDGET_MS = 250;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100;

export class WorkspaceSearchIndexCreateFailed extends Schema.TaggedError<WorkspaceSearchIndexCreateFailed>()(
  "WorkspaceSearchIndexCreateFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexScanTimedOut extends Schema.TaggedError<WorkspaceSearchIndexScanTimedOut>()(
  "WorkspaceSearchIndexScanTimedOut",
  {
    cwd: Schema.String,
    timeout: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace search index for '${this.cwd}' did not finish scanning within ${this.timeout}`;
  }
}

export class WorkspaceSearchIndexSearchFailed extends Schema.TaggedError<WorkspaceSearchIndexSearchFailed>()(
  "WorkspaceSearchIndexSearchFailed",
  {
    cwd: Schema.String,
    queryLength: Schema.Number,
    pageSize: Schema.Number,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workspace search failed for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexRefreshFailed extends Schema.TaggedError<WorkspaceSearchIndexRefreshFailed>()(
  "WorkspaceSearchIndexRefreshFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to refresh the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexDestroyFailed extends Schema.TaggedError<WorkspaceSearchIndexDestroyFailed>()(
  "WorkspaceSearchIndexDestroyFailed",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to destroy the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndex extends Context.Service<
  WorkspaceSearchIndex,
  {
    readonly list: () => Effect.Effect<ProjectListEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly search: (
      query: string,
      limit: number,
      kind?: ProjectEntryKind,
      imageOnly?: boolean,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly searchContents: (
      input: Omit<ProjectSearchContentsInput, "cwd">,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceSearchIndexSearchFailed>;
    /** A scan that outlasts the wait goes on; until it is done, reads answer from the previous one. */
    readonly refresh: () => Effect.Effect<void, WorkspaceSearchIndexRefreshFailed>;
  }
>()("t3/workspace/WorkspaceSearchIndex") {}

function toPosixPath(input: string): string {
  return input.replaceAll("\\", "/");
}

function trimDirectorySeparator(input: string): string {
  return input.endsWith("/") ? input.slice(0, -1) : input;
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

/**
 * A name of nothing but spaces cannot be sent: it would cost the whole answer. `.git` is a file in
 * a linked worktree, and no more the project's than the folder it is elsewhere.
 */
const isUnlisted = (path: string) => /^(?:\s*|\.git)$/.test(path.slice(path.lastIndexOf("/") + 1));

function toProjectEntry(item: MixedItem): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.item.relativePath));
  if (isUnlisted(normalizedPath)) {
    return null;
  }

  return {
    path: normalizedPath,
    kind: item.type,
  };
}

function toFileEntry(item: FileItem): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath));
  return isUnlisted(normalizedPath) ? null : { path: normalizedPath, kind: "file" };
}

function toDirectoryEntry(item: DirItem): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath));
  return isUnlisted(normalizedPath) ? null : { path: normalizedPath, kind: "directory" };
}

/**
 * Many names fit a query equally well for the library, which leaves those in any order. The shortest
 * name is the closest to what was typed: `ChatView.tsx` before `ChatView.logic.test.ts`.
 */
function shortestNameFirst<
  Item,
  R extends { readonly items: Item[]; readonly scores: ReadonlyArray<Score> },
>(result: R, pathOf: (item: Item) => string): R {
  const items = result.items
    .map((item, index) => {
      const path = trimDirectorySeparator(toPosixPath(pathOf(item)));
      const nameLength = path.length - path.lastIndexOf("/") - 1;
      const score = result.scores[index]?.total ?? 0;
      return { item, score, nameLength, pathLength: path.length };
    })
    .toSorted(
      (left, right) =>
        right.score - left.score ||
        left.nameLength - right.nameLength ||
        left.pathLength - right.pathLength,
    );
  return { ...result, items: items.map(({ item }) => item) };
}

function mapFileSearchResult(
  result: SearchResult,
  limit: number,
  imageOnly = false,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toFileEntry(item);
    return entry && (!imageOnly || isProjectFaviconPath(entry.path)) ? [entry] : [];
  });
  return {
    entries: entries.slice(0, limit),
    truncated: entries.length > limit || result.totalMatched > result.items.length,
  };
}

function mapDirectorySearchResult(
  result: DirSearchResult,
  limit: number,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toDirectoryEntry(item);
    return entry ? [entry] : [];
  });
  const rootDirectoryCount = result.items.some((item) => item.relativePath.length === 0) ? 1 : 0;
  return {
    entries: entries.slice(0, limit),
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

function mapMixedSearchResult(
  result: MixedSearchResult,
  limit: number,
): { readonly entries: ProjectEntry[]; readonly truncated: boolean } {
  const entries: ProjectEntry[] = [];
  for (const item of result.items) {
    const entry = toProjectEntry(item);
    if (entry) {
      entries.push(entry);
    }
    if (entries.length >= limit) {
      break;
    }
  }

  const rootDirectoryCount = result.items.some(
    (item) => item.type === "directory" && item.item.relativePath.length === 0,
  )
    ? 1
    : 0;
  return {
    entries,
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

const WORD_CHARACTER = /[\p{Letter}\p{Mark}\p{Number}_]/u;

function codePointAt(line: string, index: number): string | undefined {
  const codePoint = line.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function codePointBefore(line: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previousCodeUnit = line.charCodeAt(index - 1);
  const previousIndex =
    previousCodeUnit >= 0xdc00 && previousCodeUnit <= 0xdfff ? index - 2 : index - 1;
  return codePointAt(line, previousIndex);
}

// fff reads leading folder, type and glob filters before the pattern.
// A slash alone is text, but the '?' in an inline regex flag can turn it into a glob.
function isGrepFilterWord(token: string): boolean {
  if (token === "type:") return false;
  const word = token.replace(/^!+/, "");
  if (word !== token && Buffer.byteLength(token.slice(1)) >= 3 && /[\p{L}\p{N}]/u.test(word))
    return true;
  if (word.startsWith("\\")) return false;
  if (word.startsWith("/")) return /[^/]/.test(word);
  if (!word.startsWith("*") && (word.endsWith("/") || word.startsWith("type:"))) return true;
  if (/^\*\.[^*?[{]+$/.test(word)) return true;
  if (!/[*?[{]/.test(word)) return false;
  if (word.includes("/")) return true;
  const open = word.indexOf("{");
  const close = word.lastIndexOf("}");
  const braces = open >= 0 && close > open ? word.slice(open + 1, close) : "";
  return braces.includes(",") && /[A-Za-z]/.test(braces);
}

/** Where the text to find starts, after any filter words. Null for a query of filters alone. */
function patternStart(query: string): RegExpExecArray | null {
  const words = [...query.matchAll(/\S+/g)];
  // A single folder name is a search for that literal path.
  const first = words[0];
  const lonePath = words.length === 1 && first && /^\/.*[^/]|^[^*!].*\/$/s.test(first[0]);
  return (lonePath ? first : words.find(([word]) => !isGrepFilterWord(word))) ?? null;
}

function preserveRegexSpacing(query: string) {
  if (!/^ | $|  |\t/.test(query)) return query;
  // In extended mode, escapes and quantifiers, a space can be part of the
  // syntax. A literal \{ does not begin a quantifier.
  if (
    /\(\?[A-Za-z]*x|\\[ \t]/.test(query) ||
    /(?<!\\)\{[^{}]*[ \t]/.test(query.replaceAll("\\\\", "_"))
  )
    return query;
  const pattern = searchText(query);
  if (!pattern) return query;
  const encoded = pattern.text.replaceAll(" ", "\\x20").replaceAll("\t", "\\x09");
  return pattern.prefix + (isGrepFilterWord(encoded) ? FORCED_TEXT : "") + encoded + pattern.suffix;
}

function regexQuery(rawQuery: string, caseSensitive: boolean): string {
  // fff consumes an empty type filter even in a regex. Escape just the first letter.
  const query = preserveRegexSpacing(rawQuery.replace(/(?<!\S)type:(?!\S)/g, "\\x74ype:"));
  const pattern = patternStart(query);
  // With `R` the end of a line, `$`, is also where a file has Windows line endings.
  const flags = `${caseSensitive ? "" : "i"}${query.includes("$") ? "R" : ""}`;
  // fff drops the backslash of a word that starts with `\*`; a flag in front keeps it.
  if (!pattern || (!flags && !pattern[0].startsWith("\\*"))) return query;
  const inline = `(?${flags || "-i"})`;
  const flag = isGrepFilterWord(`${inline}${pattern[0]}`) ? FORCED_TEXT + inline : inline;
  const regex = query.slice(pattern.index);
  return `${query.slice(0, pattern.index)}${flag}${caseSensitive ? regex : foldBeyondAscii(regex)}`;
}

/** The letter in every case it has, those of one letter only: `ß` in capitals is two. */
function caseForms(letter: string): string[] {
  const forms = new Set([letter, letter.toLowerCase(), letter.toUpperCase()]);
  if (forms.has("Σ")) forms.add("σ").add("ς");
  return [...forms].filter((form) => [...form].length === 1);
}

/** fff's `(?i)` folds the letters A to Z alone. Leaves escapes and square brackets as they are. */
function foldBeyondAscii(regex: string): string {
  return regex.replace(
    /\\[ -~]|\[(?:\\.|[^\]\\])*\]|\\?([^\0-\x7f])/gu,
    (part, letter?: string) => {
      const forms = letter === undefined ? [] : caseForms(letter);
      return forms.length > 1 ? `(?:${forms.join("|")})` : part;
    },
  );
}

/** An escaped first character forces text in fff. Match zero of them. */
const FORCED_TEXT = String.raw`\x00{0}`;

/**
 * The regex for `text` in any case, or null when plain search finds that by itself: fff takes only
 * the letters A to Z in both cases, so `Übersicht` and `übersicht` would each miss the other.
 */
function anyCaseRegexQuery(text: string): string | null {
  let beyondAscii = false;
  const fold = (letter: string) => {
    const forms = caseForms(letter);
    if (forms.length === 1) return letter.replace(/[\\^$.*+?()[\]{}|]/, "\\$&");
    if (letter > "\x7f") beyondAscii = true;
    // fff's regexes refuse these letters between square brackets.
    return `(?:${forms.join("|")})`;
  };
  const pattern = patternStart(text);
  if (!pattern) return null;
  const folded = Array.from(text.slice(pattern.index), fold).join("");
  return beyondAscii ? `${text.slice(0, pattern.index)}${FORCED_TEXT}${folded}` : null;
}

/** Keep fff's filters apart from the text. One space separates each filter from the pattern. */
function searchText(query: string) {
  const words = [...query.matchAll(/\S+/g)];
  // A statement such as `a = b/c[i];` can look like a glob to fff.
  const filter = (word: string) => !/[;()"']/u.test(word) && isGrepFilterWord(word);
  const first = words.findIndex(([word]) => !filter(word));
  if (first < 0) return undefined;
  const last = words.findLastIndex(([word]) => !filter(word));
  if (words.slice(first, last).some(([word]) => filter(word))) return undefined;
  const start = first === 0 ? 0 : words[first - 1]!.index + words[first - 1]![0].length + 1;
  const end = last === words.length - 1 ? query.length : words[last + 1]!.index - 1;
  return { prefix: query.slice(0, start), text: query.slice(start, end), suffix: query.slice(end) };
}

// fff splits even regex queries on whitespace, and treats backslash-n as a newline
// even after an escaped backslash. Hex escapes keep both in a single literal pattern.
function literalPattern(text: string, caseSensitive: boolean) {
  const escaped = text.replace(/[\\^$.*+?()[\]{}| \t]/g, (letter) => {
    if (letter === "\\") return "\\x5c";
    if (letter === " ") return "\\x20";
    if (letter === "\t") return "\\x09";
    return "\\" + letter;
  });
  return caseSensitive ? escaped : "(?i)" + foldBeyondAscii(escaped);
}

function buildContentSearchQuery(input: Omit<ProjectSearchContentsInput, "cwd">): {
  readonly searchQuery: string;
  readonly regexMode: boolean;
  readonly overlapping?: RegExp;
} {
  if (input.useRegex) {
    return { searchQuery: regexQuery(input.query, input.caseSensitive), regexMode: true };
  }
  const needsLiteral = /^ | $|  |\t|\\n|(?<!\S)type:(?!\S)/i.test(input.query);
  if (input.wholeWord || needsLiteral) {
    const pattern = searchText(input.caseSensitive ? input.query : input.query.toLowerCase());
    if (pattern) {
      const { prefix, text, suffix } = pattern;
      // Reject ASCII word continuations before fff's per-file limit. The Unicode
      // check below still decides which of the returned ranges to show.
      if (input.wholeWord && /^\w(?:[\x20-\x7e]*\w)?$/.test(text) && !text.includes("\\")) {
        const literal = literalPattern(text, true);
        const flags = input.caseSensitive ? "(?-u)" : "(?i-u)";
        return {
          searchQuery: `${prefix}${FORCED_TEXT}${flags}\\b${literal}\\b${suffix}`,
          regexMode: true,
          // A regex skips overlapping hits. Plain search finds "a a" twice in "a a a".
          ...(/\W/.test(text)
            ? { overlapping: new RegExp(`(?=(${literal}))`, input.caseSensitive ? "g" : "gi") }
            : {}),
        };
      }
      if (needsLiteral) {
        return {
          searchQuery: prefix + FORCED_TEXT + literalPattern(text, input.caseSensitive) + suffix,
          regexMode: true,
        };
      }
    }
  }
  if (input.caseSensitive) return { searchQuery: input.query, regexMode: false };
  const anyCase = anyCaseRegexQuery(input.query);
  // Plain mode relies on smart case: an all-lowercase needle matches
  // case-insensitively. Regex mode needs an explicit inline flag instead.
  return anyCase === null
    ? { searchQuery: input.query.toLowerCase(), regexMode: false }
    : { searchQuery: anyCase, regexMode: true };
}

/** Bare names match at any depth. Paths start at the project root, folders include descendants. */
function filePatterns(text: string) {
  return text.split(",").flatMap((value) => {
    const input = toPosixPath(value.trim());
    const rooted = input.includes("/");
    const pattern = input.replace(/^\.?\//, "");
    if (!pattern) return [];
    if (pattern.endsWith("/") && !/[*?]/.test(pattern))
      return [(path: string) => path.startsWith(pattern)];
    const glob = pattern.endsWith("/") ? pattern + "**" : pattern;
    // Only * and ? are special. Pasted paths like app/[id] must stay literal.
    const escaped = glob.replace(/[[({]/g, "[$&]");
    return [
      (path: string) =>
        NodePath.posix.matchesGlob(rooted ? path : NodePath.posix.basename(path), escaped),
    ];
  });
}

function contentFileFilter(filters: NonNullable<ProjectSearchContentsInput["fileFilters"]>) {
  const include = filePatterns(filters.include);
  const exclude = filePatterns(filters.exclude);
  // Grep groups lines by file. Match the path once, even for a file with hundreds of hits.
  let previous: string | undefined;
  let accepted = false;
  return (relativePath: string) => {
    if (previous === relativePath) return accepted;
    previous = relativePath;
    const path = toPosixPath(relativePath);
    accepted =
      (include.length === 0 || include.some((matches) => matches(path))) &&
      !exclude.some((matches) => matches(path));
    return accepted;
  };
}

function mapContentMatchRanges(
  line: string,
  byteRanges: ReadonlyArray<readonly [number, number]>,
): Array<{ readonly start: number; readonly end: number }> {
  const lineBytes = Buffer.from(line);
  // Grep normally reports ranges in order. Decode only the gap since the
  // previous boundary, and never carry a partial UTF-8 character forward.
  let byte = 0;
  let index = 0;
  const toStringIndex = (byteOffset: number) => {
    const end = Math.max(0, Math.min(lineBytes.length, byteOffset));
    if (lineBytes.length === line.length) return end;
    if (end < byte || (end < lineBytes.length && (lineBytes[end]! & 0xc0) === 0x80)) {
      return lineBytes.toString("utf8", 0, end).length;
    }
    index += lineBytes.toString("utf8", byte, end).length;
    byte = end;
    return index;
  };
  return byteRanges.map(([startByte, endByte]) => ({
    start: toStringIndex(startByte),
    end: toStringIndex(endByte),
  }));
}

/**
 * The grep's ASCII word boundaries miss Unicode letters and cannot match
 * punctuation-edged queries. Check every result here. Matching VS Code, a
 * match edge is a word boundary when it touches the line edge, the
 * neighbouring character is not a word character, or the match's own edge
 * character is not a word character.
 */
function isWholeWordRange(
  line: string,
  range: { readonly start: number; readonly end: number },
): boolean {
  if (range.end <= range.start) return false;
  const isWord = (character: string | undefined) =>
    character !== undefined && WORD_CHARACTER.test(character);
  const leftIsBoundary =
    range.start === 0 ||
    !isWord(codePointBefore(line, range.start)) ||
    !isWord(codePointAt(line, range.start));
  const rightIsBoundary =
    range.end >= line.length ||
    !isWord(codePointAt(line, range.end)) ||
    !isWord(codePointBefore(line, range.end));
  return leftIsBoundary && rightIsBoundary;
}

function withDirectoryAncestors(entries: ReadonlyArray<ProjectEntry>): ProjectEntry[] {
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of entries) {
    let parentPath = parentPathOf(entry.path);
    while (parentPath) {
      if (!entryByPath.has(parentPath)) {
        entryByPath.set(parentPath, { path: parentPath, kind: "directory" });
      }
      parentPath = parentPathOf(parentPath);
    }
  }
  return [...entryByPath.values()];
}

const IGNORED_PATHS_REUSE_MS = 10_000;
/** Each folder fff is told to skip costs it a millisecond or so in a very large project. */
const IGNORED_FOLDER_FILTERS_MAX = 16;

interface IgnoredPaths {
  readonly paths: ReadonlySet<string>;
  /** The outermost of the folders, as words fff reads before a query. Else they fill its pages. */
  readonly filters: string;
}

/** A name that begins with a dot, or anything in a folder with such a name. */
const HIDDEN_PATH = /(?:^|[\\/])\.[^\\/]/;

const NOTHING_IGNORED: IgnoredPaths = { paths: new Set(), filters: "" };

/**
 * What Git ignores in a folder below the top of its repository. fff reads the `.gitignore` files in
 * the folder it searches, not those above it, so a package would show all of `node_modules`.
 */
const listPathsIgnoredFromAbove = Effect.fn("WorkspaceSearchIndex.listPathsIgnoredFromAbove")(
  function* (cwd: string) {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const git = (args: ReadonlyArray<string>) =>
      vcsProcess
        .run({
          operation: "WorkspaceSearchIndex.listPathsIgnoredFromAbove",
          command: "git",
          args: ["-c", "core.fsmonitor=false", ...args],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 10_000,
          maxOutputBytes: 16 * 1024 * 1024,
        })
        .pipe(
          Effect.map((result) =>
            result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : "",
          ),
          Effect.orElseSucceed(() => ""),
        );
    if ((yield* git(["rev-parse", "--show-prefix"])).trim() === "") return NOTHING_IGNORED;
    // Git names nothing in a folder that is itself ignored, so there everything stays visible.
    const ignored = yield* git([
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]);
    const entries = ignored.split("\0").filter(Boolean);
    const filters = entries
      .filter((entry) => /^[^\s!*?[\]{}\\]+\/$/.test(entry))
      .toSorted((left, right) => left.split("/").length - right.split("/").length)
      .slice(0, IGNORED_FOLDER_FILTERS_MAX)
      .map((folder) => `!${folder}** `)
      .join("");
    return { paths: new Set(entries.map(trimDirectorySeparator)), filters };
  },
);

function isAtOrBelow(paths: ReadonlySet<string>, relativePath: string): boolean {
  let candidate: string | undefined = trimDirectorySeparator(toPosixPath(relativePath));
  while (candidate) {
    if (paths.has(candidate)) return true;
    candidate = parentPathOf(candidate);
  }
  return false;
}

const createFinder = Effect.fn("WorkspaceSearchIndex.createFinder")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant,
) {
  const result = yield* Effect.try({
    try: () =>
      loadFileFinder().create({
        basePath: cwd,
        disableMmapCache: true,
        // Content indexing costs scan CPU and memory, so only the on-demand
        // content-search index pays for it; path-only consumers (file tree,
        // composer path search, file picker) keep the lightweight index.
        disableContentIndexing: variant !== "content",
        aiMode: false,
        enableFsRootScanning: true,
        enableHomeDirScanning: true,
      }),
    catch: (cause) =>
      new WorkspaceSearchIndexCreateFailed({
        cwd,
        reason: "FileFinder.create threw unexpectedly.",
        cause,
      }),
  });
  if (result.ok) return result.value;
  return yield* new WorkspaceSearchIndexCreateFailed({
    cwd,
    reason: result.error,
  });
});

const waitForIndexReady = Effect.fn("WorkspaceSearchIndex.waitForIndexReady")(function* <E>(
  cwd: string,
  finder: FileFinderType,
  onFailure: (input: { readonly reason: string; readonly cause?: unknown }) => E,
): Effect.fn.Return<void, E | WorkspaceSearchIndexScanTimedOut> {
  const result = yield* Effect.tryPromise({
    try: () => finder.waitForIndexReady(WORKSPACE_INDEX_SCAN_TIMEOUT_MS),
    catch: (cause) =>
      onFailure({
        reason: "FileFinder.waitForIndexReady rejected unexpectedly.",
        cause,
      }),
  });
  if (!result.ok) {
    return yield* Effect.fail(onFailure({ reason: result.error }));
  }
  if (!result.value) {
    return yield* new WorkspaceSearchIndexScanTimedOut({
      cwd,
      timeout: WORKSPACE_INDEX_SCAN_TIMEOUT,
    });
  }
});

export const make = Effect.fn("WorkspaceSearchIndex.make")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant = "paths",
  listIgnoredPaths: Effect.Effect<IgnoredPaths> = Effect.succeed(NOTHING_IGNORED),
) {
  const finder = yield* Effect.acquireRelease(createFinder(cwd, variant), (finder) =>
    Effect.try({
      try: () => finder.destroy(),
      catch: (cause) => new WorkspaceSearchIndexDestroyFailed({ cwd, cause }),
    }).pipe(Effect.orDie),
  );
  let lastScanAt = yield* Clock.currentTimeMillis;
  // The native scan is already running. Do the first content search's Git read now,
  // before waitForIndexReady can spend a full 50 ms polling interval on a small folder.
  const firstIgnored = variant === "content" ? yield* listIgnoredPaths : undefined;
  let initialScanTimedOut = false;
  yield* waitForIndexReady(
    cwd,
    finder,
    ({ reason, cause }) =>
      new WorkspaceSearchIndexCreateFailed({
        cwd,
        reason,
        cause,
      }),
  ).pipe(
    Effect.catchTags({
      WorkspaceSearchIndexScanTimedOut: (error) =>
        variant === "paths"
          ? Effect.sync(() => {
              initialScanTimedOut = true;
            })
          : Effect.fail(error),
    }),
  );

  const readyAt = yield* Clock.currentTimeMillis;

  const hasIncompleteInitialScan = () => initialScanTimedOut && finder.isScanning();

  // Goes up with each change the library may not have followed: files past its limit, and any
  // change of the ignore rules but the first.
  let missedChanges = 0;
  let missedChangesScanned = 0;
  let newFiles = 0;
  const noteChanges = (events: ReadonlyArray<WatchEvent>) => {
    for (const { kind, path } of events) {
      if (kind === "created") newFiles++;
      if (kind === "rescan" || IGNORE_FILE.test(path)) missedChanges++;
    }
    if (newFiles >= WORKSPACE_INDEX_NEW_FILES_PER_SCAN) missedChanges++;
  };
  let watching: boolean | undefined;
  /**
   * Refused until the library's own watcher is up, which can be a moment after the first scan.
   * What changed in between is lost on it, so then a second scan is due.
   */
  const watch = Effect.suspend(() =>
    watching
      ? Effect.void
      : Effect.try(() => {
          const cameLate = watching === false;
          watching = finder.watch(noteChanges).ok;
          if (watching && cameLate) missedChanges++;
        }).pipe(Effect.ignore),
  );
  yield* watch;

  const runSearch = Effect.fn("WorkspaceSearchIndex.runSearch")(function* <A>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "grep" | "mixedSearch",
    execute: () => Result<A>,
  ): Effect.fn.Return<A, WorkspaceSearchIndexSearchFailed> {
    const result = yield* Effect.try({
      try: execute,
      catch: (cause) =>
        new WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: query.length,
          pageSize,
          reason: `FileFinder.${operation} threw unexpectedly.`,
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexSearchFailed({
        cwd,
        queryLength: query.length,
        pageSize,
        reason: result.error,
      });
    }
    return result.value;
  });

  /**
   * Without Git, fff's scans leave out all that is hidden. What appears there later still comes in
   * through its watcher (`.env` files everywhere, whole folders on macOS) until the next scan.
   */
  const leavesOutHidden = Effect.try(() => {
    const health = finder.healthCheck(cwd);
    return health.ok && !health.value.git.repositoryFound;
  }).pipe(Effect.orElseSucceed(() => false));

  const visiblePaths = Effect.fnUntraced(function* (ignored: IgnoredPaths, at: number) {
    const hides = (yield* leavesOutHidden)
      ? (path: string) => HIDDEN_PATH.test(path) || isAtOrBelow(ignored.paths, path)
      : (path: string) => isAtOrBelow(ignored.paths, path);
    return { value: { ...ignored, hides }, at };
  });
  let lastIgnored = firstIgnored && (yield* visiblePaths(firstIgnored, lastScanAt));
  const currentIgnoredPaths = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (lastIgnored === undefined || now - lastIgnored.at > IGNORED_PATHS_REUSE_MS) {
      lastIgnored = yield* visiblePaths(yield* listIgnoredPaths, now);
    }
    return lastIgnored.value;
  });

  /** A search without the ignored paths. Takes a larger page while they crowd out the others. */
  const runVisibleSearch = Effect.fnUntraced(function* <
    Item,
    R extends {
      readonly items: Item[];
      readonly scores: Score[];
      readonly totalMatched: number;
    },
  >(
    query: string,
    pageSize: number,
    wanted: number,
    operation: "directorySearch" | "fileSearch" | "mixedSearch",
    pathOf: (item: Item) => string,
    execute: (query: string, pageSize: number) => Result<R>,
  ) {
    const ignored = yield* currentIgnoredPaths;
    for (let size = pageSize; ; size = Math.min(size * 8, WORKSPACE_INDEX_PAGE_SIZE)) {
      const result = yield* runSearch(query, size, operation, () =>
        execute(`${ignored.filters}${query}`, size),
      );
      const kept = result.items.flatMap((item, index) =>
        ignored.hides(pathOf(item)) ? [] : [index],
      );
      if (kept.length === result.items.length) return result;
      if (
        kept.length < wanted &&
        result.items.length < result.totalMatched &&
        size < WORKSPACE_INDEX_PAGE_SIZE
      )
        continue;
      return {
        ...result,
        items: kept.map((index) => result.items[index]!),
        scores: kept.flatMap((index) => result.scores[index] ?? []),
        totalMatched: result.totalMatched - (result.items.length - kept.length),
      };
    }
  });

  const waitForScan = waitForIndexReady(
    cwd,
    finder,
    ({ reason, cause }) =>
      new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason,
        cause,
      }),
  );

  const scanIdle = Effect.try({
    try: () => finder.getScanProgress(),
    catch: (cause) =>
      new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason: "FileFinder.getScanProgress threw unexpectedly.",
        cause,
      }),
  }).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(!result.value.isScanning && result.value.isWarmupComplete)
        : Effect.fail(new WorkspaceSearchIndexRefreshFailed({ cwd, reason: result.error })),
    ),
  );
  const startScan = Effect.gen(function* () {
    const result = yield* Effect.try({
      try: () => finder.scanFiles(),
      catch: (cause) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason: "FileFinder.scanFiles threw unexpectedly.",
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason: result.error,
      });
    }
  });

  const scanAgain = Effect.fn("WorkspaceSearchIndex.refresh")(function* (forSearch = false) {
    if (!(yield* scanIdle)) yield* waitForScan;
    lastIgnored = undefined;
    newFiles = 0;
    const scanned = missedChanges;
    yield* startScan;
    // fff can accept a scan as the previous worker exits without ever starting
    // it. Allow one native readiness interval for a late start before asking again.
    if (yield* scanIdle) {
      yield* Effect.sleep("50 millis");
      if (yield* scanIdle) yield* startScan;
    }
    // A background refresh alone need not run Git.
    if (forSearch && variant === "content") yield* currentIgnoredPaths;
    yield* waitForScan;
    lastScanAt = yield* Clock.currentTimeMillis;
    missedChangesScanned = scanned;
  });

  const refresh: WorkspaceSearchIndex["Service"]["refresh"] = Effect.fn(
    "WorkspaceSearchIndex.takeInChanges",
  )(function* () {
    yield* watch;
    // While starting its watcher hangs, as on a very busy Mac, the library accepts scans and does
    // none, so its files stay as they were found first. Only a new index reads the folder again.
    const waited = (yield* Clock.currentTimeMillis) - readyAt;
    if (watching === false && !initialScanTimedOut && waited >= WATCHER_START_WAIT_MS) {
      return yield* new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason: "The file watcher has not started.",
      });
    }
    yield* scanAgain().pipe(
      Effect.catchTags({ WorkspaceSearchIndexScanTimedOut: () => Effect.void }),
    );
  });

  const scope = yield* Effect.scope;
  // A folder this large keeps the library's own following of changes, as each scan takes so long.
  let tooLargeToScanAgain = initialScanTimedOut;
  let takingIn: Deferred.Deferred<void> | undefined;
  /** Runs before each read. */
  const takeInMissedChanges = Effect.gen(function* () {
    yield* watch;
    if (takingIn === undefined) {
      if (tooLargeToScanAgain) return;
      // Even a watcher that started successfully can go silent. Reconcile on demand, sharing
      // the existing scan and its bounded wait. Never wake an unused index.
      const age = (yield* Clock.currentTimeMillis) - lastScanAt;
      const missed = missedChanges !== missedChangesScanned;
      if (!missed && age >= 0 && age < 30_000) return;
      const answer = yield* Deferred.make<void>();
      takingIn = answer;
      yield* scanAgain(true).pipe(
        Effect.catch((cause) => {
          tooLargeToScanAgain = cause._tag === "WorkspaceSearchIndexScanTimedOut";
          return Effect.logWarning("Failed to take missed changes into the search index", {
            cwd,
            cause,
          });
        }),
        Effect.ensuring(
          Effect.suspend(() => {
            takingIn = undefined;
            return Deferred.succeed(answer, undefined);
          }),
        ),
        Effect.forkIn(scope),
      );
      yield* Effect.sleep(missed ? MISSED_CHANGES_WAIT : ROUTINE_CHECK_WAIT).pipe(
        Effect.andThen(Deferred.succeed(answer, undefined)),
        Effect.forkIn(scope),
      );
    }
    if (takingIn !== undefined) yield* Deferred.await(takingIn);
  });

  const list: WorkspaceSearchIndex["Service"]["list"] = Effect.fn("WorkspaceSearchIndex.list")(
    function* () {
      yield* takeInMissedChanges;
      const incompleteBeforeQuery = hasIncompleteInitialScan();
      const result = yield* runVisibleSearch(
        "",
        WORKSPACE_INDEX_PAGE_SIZE,
        WORKSPACE_INDEX_PAGE_SIZE,
        "mixedSearch",
        ({ item }: MixedItem) => item.relativePath,
        (text, size) => finder.mixedSearch(text, { pageSize: size }),
      );
      const mapped = mapMixedSearchResult(result, WORKSPACE_INDEX_MAX_ENTRIES);
      const sortedEntries = withDirectoryAncestors(mapped.entries).toSorted((left, right) =>
        left.path.localeCompare(right.path),
      );
      const entries = sortedEntries.slice(0, WORKSPACE_INDEX_MAX_ENTRIES);
      return {
        entries,
        truncated:
          incompleteBeforeQuery || mapped.truncated || entries.length < sortedEntries.length,
      };
    },
  );

  const searchNames = Effect.fnUntraced(function* (
    query: string,
    limit: number,
    kind: "file" | "directory" | undefined,
    imageOnly: boolean | undefined,
  ) {
    const ranked = query.length > 0 && !imageOnly && limit <= WORKSPACE_INDEX_SCORED_PAGE_SIZE;
    const pageSize = ranked
      ? WORKSPACE_INDEX_SCORED_PAGE_SIZE
      : imageOnly
        ? WORKSPACE_INDEX_PAGE_SIZE
        : Math.max(1, limit + 1);
    const incompleteBeforeQuery = hasIncompleteInitialScan();
    if (kind === "file" || imageOnly) {
      const result = yield* runVisibleSearch(
        query,
        pageSize,
        limit + 1,
        "fileSearch",
        (item: FileItem) => item.relativePath,
        (text, size) => finder.fileSearch(text, { pageSize: size }),
      );
      const mapped = mapFileSearchResult(
        ranked ? shortestNameFirst(result, (item: FileItem) => item.relativePath) : result,
        limit,
        imageOnly,
      );
      return { ...mapped, truncated: incompleteBeforeQuery || mapped.truncated };
    }
    if (kind === "directory") {
      const result = yield* runVisibleSearch(
        query,
        pageSize,
        limit + 1,
        "directorySearch",
        (item: DirItem) => item.relativePath,
        (text, size) => finder.directorySearch(text, { pageSize: size }),
      );
      const mapped = mapDirectorySearchResult(
        ranked ? shortestNameFirst(result, (item: DirItem) => item.relativePath) : result,
        limit,
      );
      return { ...mapped, truncated: incompleteBeforeQuery || mapped.truncated };
    }
    const result = yield* runVisibleSearch(
      query,
      pageSize,
      limit + 1,
      "mixedSearch",
      ({ item }: MixedItem) => item.relativePath,
      (text, size) => finder.mixedSearch(text, { pageSize: size }),
    );
    const mapped = mapMixedSearchResult(
      ranked ? shortestNameFirst(result, ({ item }: MixedItem) => item.relativePath) : result,
      limit,
    );
    return { ...mapped, truncated: incompleteBeforeQuery || mapped.truncated };
  });

  const search: WorkspaceSearchIndex["Service"]["search"] = Effect.fn(
    "WorkspaceSearchIndex.search",
  )(function* (typed, limit, kind, imageOnly) {
    yield* takeInMissedChanges;
    // fff takes a word with "[" for a pattern and has no way to say otherwise. Letters only have
    // to appear in order, so "id]" still finds the folder "[id]".
    const query = typed.replaceAll("[", "");
    const found = yield* searchNames(query, limit, kind, imageOnly);
    if (found.entries.length > 0 || !query.includes("?")) return found;
    // fff takes a word with "?" for a pattern of the whole path. A "?" also ends a question
    // ("@src/main.ts?"), so only paths that hold it where the query has it count.
    const marked = query
      .toLowerCase()
      .split(/[\s/]+/)
      .filter((part) => part.includes("?"));
    const named = yield* searchNames(
      query.replaceAll("?", "").toLowerCase(),
      Math.max(limit, WORKSPACE_INDEX_SCORED_PAGE_SIZE),
      kind,
      imageOnly,
    );
    const entries = named.entries.filter(({ path }) => {
      const name = path.toLowerCase();
      return marked.every((part) => name.includes(part));
    });
    return {
      entries: entries.slice(0, limit),
      truncated: entries.length > limit || (named.truncated && entries.length > 0),
    };
  });

  const searchContents: WorkspaceSearchIndex["Service"]["searchContents"] = Effect.fn(
    "WorkspaceSearchIndex.searchContents",
  )(function* (input) {
    yield* takeInMissedChanges;
    const { searchQuery, regexMode, overlapping } = buildContentSearchQuery(input);
    const deadline = performance.now() + CONTENT_SEARCH_TIME_BUDGET_MS;
    // Grep cursors advance by file, so whole-word post-filtering needs enough
    // raw candidates from the current file before moving to the next one.
    const rawPageSize = input.wholeWord
      ? Math.max(input.limit, CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      : input.limit;
    const maxMatchesPerFile = Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize);
    const matchesPerFile = new Map<string, number>();
    let fileCutShort = false;
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    let nextCursor: GrepCursor | null = null;
    let regexFallbackError: string | undefined;
    const ignored = yield* currentIgnoredPaths;
    const accepts = input.fileFilters ? contentFileFilter(input.fileFilters) : null;
    // fff takes a query of one filter word alone for text. With others before it, it would filter.
    const filters = isGrepFilterWord(/\S+/.exec(input.query)?.[0] ?? "") ? "" : ignored.filters;

    do {
      const remainingTimeBudgetMs = Math.max(1, Math.ceil(deadline - performance.now()));
      const result = yield* runSearch(input.query, input.limit, "grep", () =>
        finder.grep(`${filters}${searchQuery}`, {
          mode: regexMode ? "regex" : "plain",
          smartCase: !input.caseSensitive && !regexMode,
          // A single dense file must not consume the whole result page.
          // One more than is shown tells whether there are more.
          maxMatchesPerFile: maxMatchesPerFile + 1,
          pageSize: rawPageSize,
          cursor: nextCursor,
          timeBudgetMs: remainingTimeBudgetMs,
        }),
      );

      for (const match of result.items) {
        if (ignored.hides(match.relativePath) || (accepts && !accepts(match.relativePath)))
          continue;
        const inFile = (matchesPerFile.get(match.relativePath) ?? 0) + 1;
        matchesPerFile.set(match.relativePath, inFile);
        if (inFile > maxMatchesPerFile) {
          fileCutShort = true;
          continue;
        }
        const ranges = overlapping
          ? Array.from(match.lineContent.matchAll(overlapping), (hit) => ({
              start: hit.index,
              end: hit.index + hit[1]!.length,
            }))
          : mapContentMatchRanges(match.lineContent, match.matchRanges);
        const matchRanges = ranges.filter(
          (range) => !input.wholeWord || isWholeWordRange(match.lineContent, range),
        );
        if (matchRanges.length === 0 || isUnlisted(match.relativePath)) continue;
        matches.push({
          path: toPosixPath(match.relativePath),
          lineNumber: match.lineNumber,
          lineContent: match.lineContent,
          matchRanges,
        });
      }
      nextCursor = result.nextCursor;
      regexFallbackError ??= result.regexFallbackError;
    } while (matches.length < input.limit && nextCursor !== null && performance.now() < deadline);

    return {
      matches: matches.slice(0, input.limit),
      truncated: matches.length > input.limit || fileCutShort || nextCursor !== null,
      ...(accepts ? { fileFiltersApplied: true as const } : {}),
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    };
  });

  return WorkspaceSearchIndex.of({ list, refresh, search, searchContents });
});

export const WORKSPACE_SEARCH_INDEX_VARIANTS = ["paths", "content"] as const;
export type WorkspaceSearchIndexVariant = (typeof WORKSPACE_SEARCH_INDEX_VARIANTS)[number];

/**
 * Composite LayerMap key so the lightweight path index and the on-demand
 * content-search index of the same workspace are separate resources with
 * independent lifecycles. `folder` tells the folder now at `cwd` from one that
 * was there before: an index keeps watching the folder it was made for. Only
 * `cwd` can hold a "\n".
 */
export const workspaceSearchIndexKey = (
  cwd: string,
  folder: string,
  variant: WorkspaceSearchIndexVariant,
) => `${variant}\n${folder}\n${cwd}`;

function parseWorkspaceSearchIndexKey(key: string): {
  readonly cwd: string;
  readonly variant: WorkspaceSearchIndexVariant;
} {
  const [variant, folder] = key.split("\n", 2) as [WorkspaceSearchIndexVariant, string];
  return { variant, cwd: key.slice(variant.length + folder.length + 2) };
}

/**
 * A layer factory is required because every index is scoped to a concrete
 * workspace root and variant. WorkspaceSearchIndexMap owns memoization and
 * idle cleanup; using a default cwd here would mix resources from different
 * workspaces.
 *
 * @public Service construction is part of the canonical Effect module API.
 */
export const layer = (key: string) => {
  const { cwd, variant } = parseWorkspaceSearchIndexKey(key);
  return Layer.effect(
    WorkspaceSearchIndex,
    Effect.flatMap(VcsProcess.VcsProcess, (vcsProcess) =>
      make(
        cwd,
        variant,
        listPathsIgnoredFromAbove(cwd).pipe(
          Effect.provideService(VcsProcess.VcsProcess, vcsProcess),
        ),
      ),
    ),
  );
};

export class WorkspaceSearchIndexMap extends LayerMap.Service<WorkspaceSearchIndexMap>()(
  "t3/workspace/WorkspaceSearchIndexMap",
  {
    lookup: layer,
    idleTimeToLive: WORKSPACE_INDEX_IDLE_TTL,
  },
) {}
