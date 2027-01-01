import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import type {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  ProjectEntry,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isExplicitRelativePath, isWindowsAbsolutePath } from "@t3tools/shared/path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as NetworkDrives from "../process/NetworkDrives.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { diskFiles as NodeFSP } from "./diskFiles.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

export class WorkspaceEntriesWindowsPathUnsupportedError extends Schema.TaggedError<WorkspaceEntriesWindowsPathUnsupportedError>()(
  "WorkspaceEntriesWindowsPathUnsupportedError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    platform: Schema.String,
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Windows-style workspace path '${this.partialPath}' is not supported on '${this.platform}'${cwd}.`;
  }
}

export class WorkspaceEntriesCurrentProjectRequiredError extends Schema.TaggedError<WorkspaceEntriesCurrentProjectRequiredError>()(
  "WorkspaceEntriesCurrentProjectRequiredError",
  {
    partialPath: Schema.String,
  },
) {
  override get message(): string {
    return `A current project is required to browse relative workspace path '${this.partialPath}'.`;
  }
}

export class WorkspaceEntriesReadDirectoryError extends Schema.TaggedError<WorkspaceEntriesReadDirectoryError>()(
  "WorkspaceEntriesReadDirectoryError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    parentPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Failed to read workspace directory '${this.parentPath}' while browsing '${this.partialPath}'${cwd}.`;
  }
}

export const WorkspaceEntriesBrowseError = Schema.Union([
  WorkspaceEntriesWindowsPathUnsupportedError,
  WorkspaceEntriesCurrentProjectRequiredError,
  WorkspaceEntriesReadDirectoryError,
]);
export type WorkspaceEntriesBrowseError = typeof WorkspaceEntriesBrowseError.Type;

export const WorkspaceEntriesError = Schema.Union([
  WorkspaceEntriesReadDirectoryError,
  WorkspacePaths.WorkspaceRootNotExistsError,
  WorkspacePaths.WorkspaceRootCreateFailedError,
  WorkspacePaths.WorkspaceRootStatFailedError,
  WorkspacePaths.WorkspaceRootNotDirectoryError,
  WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed,
]);
export type WorkspaceEntriesError = typeof WorkspaceEntriesError.Type;

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  {
    /**
     * Lists the folders in the folder `input` names. `resolvedParentPath` is read in its place:
     * the real path a scope check resolved, so a symlink swapped in after the check cannot
     * redirect the listing. Entries are still reported under the folder `input` names.
     */
    readonly browse: (
      input: FilesystemBrowseInput,
      options?: { readonly resolvedParentPath?: string },
    ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesBrowseError>;
    readonly list: (
      input: ProjectListEntriesInput,
    ) => Effect.Effect<ProjectListEntriesResult, WorkspaceEntriesError>;
    readonly search: (
      input: ProjectSearchEntriesInput,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
    readonly searchContents: (
      input: ProjectSearchContentsInput,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceEntriesError>;
    readonly refresh: (cwd: string) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceEntries") {}

/** Paths sent to one `git check-ignore` call when labelling a folder's children. */
const IGNORE_CHECK_CHUNK_SIZE = 1000;
const IGNORE_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * The library compares names byte by byte. A Mac stores some with "é" or "회" in parts (NFD), which
 * a keyboard types whole (NFC), so such a query is asked in both. It also answers with names that
 * hardly fit, so those of the two answers that hold every word go first.
 */
const searchSpellings = Effect.fnUntraced(function* <E>(
  query: string,
  limit: number,
  search: (query: string) => Effect.Effect<ProjectSearchEntriesResult, E>,
) {
  const whole = query.normalize("NFC");
  const parts = query.normalize("NFD");
  if (whole === parts) return yield* search(query);
  const found = yield* Effect.all([search(whole), search(parts)]);
  const byPath = new Map(
    found.flatMap(({ entries }) => entries.map((entry) => [entry.path, entry] as const)),
  );
  const words = whole.toLowerCase().split(/\s+/);
  const holdsWords = (entry: ProjectEntry) => {
    const name = entry.path.normalize("NFC").toLowerCase();
    return words.every((word) => name.includes(word));
  };
  const entries = [...byPath.values()];
  return {
    entries: [
      ...entries.filter(holdsWords),
      ...entries.filter((entry) => !holdsWords(entry)),
    ].slice(0, limit),
    truncated: entries.length > limit || found.some(({ truncated }) => truncated),
  };
});

const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<string, WorkspaceEntriesBrowseError> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
      cwd: input.cwd,
      partialPath: input.partialPath,
      platform,
    });
  }

  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, yield* HostProcess.HomeDirectory));
  }

  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(
    expandHomePath(input.cwd, yield* HostProcess.HomeDirectory),
    input.partialPath,
  );
});

const browsesTheFolderItself = (partialPath: string) =>
  /[\\/]$/.test(partialPath) || partialPath === "~";

/** The folder a browse lists: the path itself when it ends in a separator, else its parent. */
export const browseParentPath = Effect.fn("WorkspaceEntries.browseParentPath")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
) {
  const resolvedInputPath = yield* resolveBrowseTarget(input, path);
  return browsesTheFolderItself(input.partialPath)
    ? resolvedInputPath
    : path.dirname(resolvedInputPath);
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const driveOf = yield* NetworkDrives.driveFor;

  /** Whether a link leads to a folder. One to a drive that does not answer soon counts as no. */
  const linksToFolder = (link: string) =>
    Effect.gen(function* () {
      const target = path.resolve(
        path.dirname(link),
        yield* Effect.tryPromise(() => NodeFSP.readlink(link)),
      );
      const stat = Effect.tryPromise(() => NodeFSP.stat(target));
      const drive = driveOf(target);
      return (yield* drive === undefined ? stat : NetworkDrives.onDrive(drive, stat)).isDirectory();
    }).pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => false),
    );

  /** The path from the workspace to a real path inside it, or null for one outside or in `.git`. */
  const pathInWorkspace = (realRoot: string, realPath: string) => {
    const relative = path.relative(realRoot, realPath);
    return relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes(".git")
      ? null
      : relative;
  };

  /**
   * Whether a link leads to a file of the workspace. One that leads out is not followed: the drive
   * it names may never answer.
   */
  const linksToFileHere = async (cwd: string, realRoot: string, link: string) => {
    const leadsTo = path.resolve(path.dirname(link), await NodeFSP.readlink(link));
    if (pathInWorkspace(realRoot, leadsTo) === null && pathInWorkspace(cwd, leadsTo) === null)
      return false;
    const real = await NodeFSP.realpath(leadsTo);
    return pathInWorkspace(realRoot, real) !== null && (await NodeFSP.stat(real)).isFile();
  };

  /** The links Git tracks. The search library leaves every link out. */
  const trackedLinks = yield* Cache.make({
    capacity: 32,
    timeToLive: "1 minute",
    lookup: (cwd: string) =>
      vcsProcess
        .run({
          operation: "WorkspaceEntries.trackedLinks",
          command: "git",
          args: ["-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 32 * 1024 * 1024,
        })
        .pipe(
          Effect.map(({ stdout }) =>
            Array.from(stdout.matchAll(/(?:^|\0)120000 \w+ \d\t([^\0]+)/g), ([, link]) => link!),
          ),
          Effect.orElseSucceed((): string[] => []),
        ),
  });

  /** Adds the linked files that fit a search of plain words to what the library found. */
  const withLinkedFiles = Effect.fnUntraced(function* (
    found: ProjectSearchEntriesResult,
    input: { readonly cwd: string; readonly query: string; readonly limit: number },
  ) {
    if (input.query === "" || /[!*?{]/.test(input.query)) return found;
    const tracked = yield* Cache.get(trackedLinks, input.cwd);
    if (tracked.length === 0) return found;
    const matches = (file: string, words: string[]) => {
      const text = file.toLowerCase().replace(/[[{]/g, "");
      return words.every((word) => text.includes(word));
    };
    // A pasted line range may also be part of an actual filename.
    const { path: bare } = splitFilePathPosition(input.query);
    const typed = input.query.split(/\s+/);
    const words =
      bare &&
      bare !== input.query &&
      !found.entries.some((entry) => matches(entry.path, typed)) &&
      !tracked.some((link) => matches(link, typed))
        ? bare.split(/\s+/)
        : typed;
    const name = words.at(-1)!.split("/").at(-1)!;
    const nameOf = (file: string) => file.slice(file.lastIndexOf("/") + 1).toLowerCase();
    const shown = new Set(found.entries.map((entry) => entry.path));
    const fitting = tracked.filter((link) => !shown.has(link) && matches(link, words));
    if (fitting.length === 0) return found;
    const links = (yield* Effect.promise(async () => {
      const root = await NodeFSP.realpath(input.cwd).catch(() => input.cwd);
      return Promise.all(
        fitting.slice(0, input.limit + 1).map(async (link) => {
          const here = linksToFileHere(input.cwd, root, path.join(input.cwd, link));
          return (await here.catch(() => false)) ? [{ path: link, kind: "file" as const }] : [];
        }),
      );
    })).flat();
    const isNamed = (entry: ProjectEntry) => nameOf(entry.path).startsWith(name);
    const other = found.entries.findIndex((entry) => !isNamed(entry));
    const at = other === -1 ? found.entries.length : other;
    const entries = [
      ...found.entries.slice(0, at),
      ...links.filter(isNamed),
      ...found.entries.slice(at),
      ...links.filter((link) => !isNamed(link)),
    ];
    return {
      entries: entries.slice(0, input.limit),
      truncated: found.truncated || entries.length > input.limit,
    };
  });

  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
  ): Effect.fn.Return<string, WorkspaceEntriesError> {
    return yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  });

  /** The index key of the folder that is at `cwd` now. */
  const currentIndexKey = (
    cwd: string,
    variant: WorkspaceSearchIndex.WorkspaceSearchIndexVariant,
  ) =>
    Effect.promise(() =>
      NodeFSP.stat(cwd, { bigint: true }).then(
        // A deleted folder's number can go to the one made in its place, so its age counts too.
        ({ dev, ino, birthtimeNs }) =>
          WorkspaceSearchIndex.workspaceSearchIndexKey(
            cwd,
            `${dev}:${ino}:${birthtimeNs}`,
            variant,
          ),
        () => WorkspaceSearchIndex.workspaceSearchIndexKey(cwd, "missing", variant),
      ),
    );

  // A refresh takes the index out of the map as a search does, which restarts its idle time there.
  const lastUsedAt = new Map<string, number>();
  const indexIdleMs = Duration.toMillis(WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL);

  /** The key for a search or list. Counts as a use of the index. */
  const usedIndexKey = Effect.fnUntraced(function* (
    cwd: string,
    variant: WorkspaceSearchIndex.WorkspaceSearchIndexVariant,
  ) {
    const indexKey = yield* currentIndexKey(cwd, variant);
    const now = yield* Clock.currentTimeMillis;
    for (const [key, usedAt] of lastUsedAt) if (now - usedAt >= indexIdleMs) lastUsedAt.delete(key);
    lastUsedAt.set(indexKey, now);
    return indexKey;
  });

  const refresh: WorkspaceEntries["Service"]["refresh"] = Effect.fn("WorkspaceEntries.refresh")(
    function* (cwd) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
      );
      for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
        const indexKey = yield* currentIndexKey(normalizedCwd, variant);
        if (!(yield* RcMap.has(workspaceSearchIndexes.rcMap, indexKey))) {
          continue;
        }
        const usedAt = lastUsedAt.get(indexKey) ?? -Infinity;
        if ((yield* Clock.currentTimeMillis) - usedAt >= indexIdleMs) {
          yield* workspaceSearchIndexes.invalidate(indexKey);
          continue;
        }
        const recoverRefreshFailure = (
          cause:
            | WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed
            | WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut
            | WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed,
        ) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Failed to refresh workspace search index", {
              cwd,
              variant,
              cause,
            });
            yield* workspaceSearchIndexes.invalidate(indexKey);
          });
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          yield* searchIndex.refresh();
        }).pipe(
          Effect.provide(workspaceSearchIndexes.get(indexKey)),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: recoverRefreshFailure,
            WorkspaceSearchIndexScanTimedOut: recoverRefreshFailure,
            WorkspaceSearchIndexRefreshFailed: recoverRefreshFailure,
          }),
        );
      }
    },
  );

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input, options) {
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = browsesTheFolderItself(input.partialPath);
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);
      const resolvedParentPath = options?.resolvedParentPath;

      const dirents = yield* Effect.tryPromise({
        try: async () => {
          if (resolvedParentPath === undefined)
            return await NodeFSP.readdir(parentPath, { withFileTypes: true });
          const read = await NodeFSP.readdir(resolvedParentPath, { withFileTypes: true });
          // A folder on the checked path swapped for a symlink while it was read leaves it.
          if ((await NodeFSP.realpath(resolvedParentPath)) !== resolvedParentPath)
            throw new Error("The folder changed while it was listed.");
          return read;
        },
        catch: (cause) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: input.cwd,
            partialPath: input.partialPath,
            parentPath,
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
            return code === "EACCES" || code === "EPERM";
          },
          () => Effect.succeed([]),
        ),
      );

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.normalize("NFC").toLowerCase();
      const candidates = dirents.filter(
        (dirent) =>
          (dirent.isDirectory() || (dirent.isSymbolicLink() && resolvedParentPath === undefined)) &&
          dirent.name.trim() !== "" &&
          dirent.name.normalize("NFC").toLowerCase().startsWith(lowerPrefix) &&
          (showHidden || !dirent.name.startsWith(".")),
      );
      const folders = yield* Effect.filter(
        candidates,
        (dirent) =>
          dirent.isDirectory()
            ? Effect.succeed(true)
            : linksToFolder(path.join(parentPath, dirent.name)),
        { concurrency: 16 },
      );
      const entries = folders.map((dirent) => ({
        name: dirent.name,
        fullPath: path.join(parentPath, dirent.name),
      }));

      return {
        parentPath,
        entries: entries.toSorted((left, right) => left.name.localeCompare(right.name)),
      };
    },
  );

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      // fff uses smart case for fuzzy words and exact case for path globs. A bracket alone also
      // makes a glob, which never finds `app/[id]/page.tsx`, so a word without a wildcard drops it.
      const typed = input.query.trim();
      const wholePath = typed.startsWith(`${normalizedCwd}${path.sep}`);
      const normalizedQuery = (wholePath ? typed.slice(normalizedCwd.length) : typed)
        // A dot is only a prefix as "./" or "../". It is part of the name in ".env".
        .replace(/^(?:[@/]|\.{1,2}(?=\/|$))+/, "")
        .replace(/\S+/g, (word) =>
          /[*?]|\{[^}]*,/.test(word) ? word : word.toLowerCase().replace(/[[{]/g, ""),
        );
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        const found = yield* searchSpellings(normalizedQuery, input.limit, (query) =>
          searchIndex.search(query, input.limit, input.kind, input.imageOnly),
        );
        return input.kind === "directory" || input.imageOnly
          ? found
          : yield* withLinkedFiles(found, {
              cwd: normalizedCwd,
              query: normalizedQuery,
              limit: input.limit,
            });
      }).pipe(
        Effect.provide(workspaceSearchIndexes.get(yield* usedIndexKey(normalizedCwd, "paths"))),
      );
    },
  );

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    return yield* Effect.gen(function* () {
      const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
      return yield* searchIndex.searchContents(input);
    }).pipe(
      Effect.provide(workspaceSearchIndexes.get(yield* usedIndexKey(normalizedCwd, "content"))),
    );
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      if (input.directoryPath !== undefined) {
        const directoryPath = input.directoryPath;
        const toError = (cause: unknown) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: normalizedCwd,
            partialPath: directoryPath,
            parentPath: path.resolve(normalizedCwd, directoryPath),
            cause,
          });
        const target =
          directoryPath === ""
            ? { absolutePath: normalizedCwd, relativePath: "" }
            : yield* workspacePaths
                .resolveRelativePathWithinRoot({
                  workspaceRoot: normalizedCwd,
                  relativePath: directoryPath,
                })
                .pipe(Effect.mapError(toError));
        const { entries, throughSymlink } = yield* Effect.tryPromise({
          try: async () => {
            const root = await NodeFSP.realpath(normalizedCwd);
            const directory = await NodeFSP.realpath(target.absolutePath);
            const relative = pathInWorkspace(root, directory);
            if (relative === null || target.relativePath.split("/").includes(".git")) {
              throw new Error("Directory must be inside the workspace and outside .git.");
            }
            const children = await NodeFSP.readdir(directory, { withFileTypes: true });
            // A link to a file here shows as a file. One that leads out stays hidden. Nor does one
            // to a folder show: "Expand all folders" would go round in it.
            const linkedFiles = new Set<string>();
            const readLink = async (name: string) => {
              if (await linksToFileHere(normalizedCwd, root, path.join(directory, name)))
                linkedFiles.add(name);
            };
            await Promise.all(
              children.flatMap((child) =>
                child.isSymbolicLink() ? [readLink(child.name).catch(() => undefined)] : [],
              ),
            );
            return {
              entries: children.flatMap((child): ProjectEntry[] => {
                const kind = child.isDirectory()
                  ? "directory"
                  : child.isFile() || linkedFiles.has(child.name)
                    ? "file"
                    : undefined;
                if (child.name === ".git" || kind === undefined) return [];
                // A name of nothing but spaces cannot be sent: it would cost the whole answer.
                if (child.name.trim() === "") return [];
                return [
                  {
                    path: target.relativePath ? `${target.relativePath}/${child.name}` : child.name,
                    kind,
                  },
                ];
              }),
              // Git refuses to classify paths beyond a symbolic link.
              throughSymlink: relative !== target.relativePath.split("/").join(path.sep),
            };
          },
          catch: toError,
        });
        // Use stdin so large directories cannot exceed the command-line argument limit.
        // Ignore classification is optional in non-git workspaces or when git is unavailable.
        const checkIgnore = (paths: ReadonlyArray<string>, skipIndex = false) =>
          vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: [
                "-c",
                "core.fsmonitor=false",
                "check-ignore",
                "-z",
                "--stdin",
                ...(skipIndex ? ["--no-index"] : []),
              ],
              cwd: normalizedCwd,
              // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
              stdin: `${paths.map((entryPath) => `./${entryPath}`).join("\0")}\0`,
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: IGNORE_OUTPUT_BYTES,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
        // Git consults the index for every path it classifies, which costs hundreds of
        // milliseconds for a `node_modules`-sized folder. Asking about the folder itself answers
        // for every child: `check-ignore` exits 0 only when the folder is ignored and nothing
        // under it is tracked, and an ignored folder hides all of its children. Git reads paths as
        // pathspecs, so a folder whose path has magic (`:foo`) or glob (`[id]`) characters, or
        // one reached through a symlink, can get a different answer per child and still asks git
        // about each.
        if (
          entries.length > IGNORE_CHECK_CHUNK_SIZE &&
          target.relativePath !== "" &&
          !throughSymlink &&
          !/[*?[\\]/.test(target.relativePath) &&
          (yield* checkIgnore([target.relativePath]))?.exitCode === 0
        ) {
          return {
            entries: entries.map((entry) => ({ ...entry, ignored: true })),
            truncated: false,
          };
        }
        // check-ignore scans the index once per input path. For a wide folder, read the
        // tracked names once and skip them (including folders with tracked children).
        // Keep Git's per-path checks for pathspecs and links, and bound both replies.
        let tracked: Set<string> | undefined;
        if (
          entries.length > IGNORE_CHECK_CHUNK_SIZE &&
          !throughSymlink &&
          !entries.some((entry) => /[*?[\\]/.test(entry.path)) &&
          entries.reduce((size, entry) => size + Buffer.byteLength(entry.path) + 3, 0) <=
            IGNORE_OUTPUT_BYTES
        ) {
          const prefix = target.relativePath ? target.relativePath + "/" : "";
          const index = yield* vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: [
                "-c",
                "core.fsmonitor=false",
                "ls-files",
                "--cached",
                "-z",
                "--",
                "./" + prefix,
              ],
              cwd: normalizedCwd,
              timeoutMs: 10_000,
              maxOutputBytes: IGNORE_OUTPUT_BYTES,
              outputMode: "error",
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (index && !index.stdoutInvalidUtf8) {
            tracked = new Set<string>();
            for (const name of index.stdout.split("\0")) {
              const slash = name.indexOf("/", prefix.length);
              tracked.add(slash === -1 ? name : name.slice(0, slash));
            }
          }
        }
        const ignored = new Set<string>();
        const batchSize = tracked ? entries.length : IGNORE_CHECK_CHUNK_SIZE;
        for (let offset = 0; offset < entries.length; offset += batchSize) {
          const paths = entries.slice(offset, offset + batchSize).map((entry) => entry.path);
          const unchecked = tracked ? paths.filter((name) => !tracked.has(name)) : paths;
          if (unchecked.length === 0) continue;
          // Git scans its index once per path. In an ordinary source folder the ignore rules
          // match few children, so only those need a second check for force-tracked files.
          let candidates = unchecked;
          if (!tracked && !throughSymlink && unchecked.length >= 64) {
            const matches = yield* checkIgnore(unchecked, true);
            if (matches?.exitCode === 1) continue;
            if (matches?.exitCode === 0 && !matches.stdoutTruncated && !matches.stdoutInvalidUtf8) {
              candidates = matches.stdout
                .split("\0")
                .filter(Boolean)
                .map((name) => name.replace(/^\.\//, ""));
            }
          }
          const result = yield* checkIgnore(candidates, tracked !== undefined);
          if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) break;
          for (const ignoredPath of result.stdout.split("\0")) {
            ignored.add(ignoredPath.replace(/^\.\//, ""));
          }
        }
        return {
          entries: entries.map((entry) =>
            ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
          ),
          truncated: false,
        };
      }
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.list();
      }).pipe(
        Effect.provide(workspaceSearchIndexes.get(yield* usedIndexKey(normalizedCwd, "paths"))),
      );
    },
  );

  return WorkspaceEntries.of({ browse, list, refresh, search, searchContents });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
  Layer.provide(VcsProcess.layer),
);
