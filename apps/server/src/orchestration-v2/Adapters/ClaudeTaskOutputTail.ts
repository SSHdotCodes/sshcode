import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { fromLenientJson } from "@t3tools/shared/schemaJson";

/**
 * Live output for a foreground Claude Bash call.
 *
 * The Agent SDK sends no stdout until the tool result. Claude Code does write
 * each running command's combined output to
 * `<tmp>/claude-<uid>/<project>/<session_id>/tasks/<task_id>.output`, naming
 * the task in its `task_started` frame (`task_type: "local_bash"`). This path is
 * Claude Code's private layout, not SDK API, so every step degrades to "no live
 * output": the row still gets its full output from the tool result.
 */

/** How often the file is checked while its command runs. */
const CLAUDE_TASK_OUTPUT_POLL_MS = 250;
/** Give up looking for a file Claude Code never wrote (a newer layout, or Windows). */
const MAX_LOCATE_ATTEMPTS = 40;
/** The folder named after the chat's cwd is checked every time, all the others only this often. */
const SCAN_EVERY_ATTEMPTS = 4;
/** Bytes read per poll. A faster writer skips ahead: only the tail is shown anyway. */
const MAX_READ_BYTES = 256 * 1024;

/**
 * Claude Code's per-user temp roots, most likely first; none where it has no
 * uid (Windows). Linux builds follow the chat's own TMPDIR, macOS ones stay in /tmp.
 */
export function claudeTaskOutputRoots(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  path: Path.Path,
): ReadonlyArray<string> {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const configured = environment?.CLAUDE_CODE_TMPDIR?.trim();
  const bases = configured ? [configured] : [environment?.TMPDIR?.trim() || "/tmp", "/tmp"];
  return [...new Set(bases)].map((base) => path.join(base, `claude-${uid}`));
}

interface TaskSettings {
  readonly files: readonly string[];
  readonly launch?: string | null | undefined;
}

const decodeSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({
      env: Schema.Struct({
        CLAUDE_CODE_TMPDIR: Schema.optional(Schema.String),
        TMPDIR: Schema.optional(Schema.String),
        TMP: Schema.optional(Schema.String),
        TEMP: Schema.optional(Schema.String),
      }),
    }),
  ),
);

// Claude applies settings inside its process. Look for these overrides once,
// only when the command's output wasn't in the launch environment's folders.
const configuredRoots = Effect.fnUntraced(function* (settings: TaskSettings, cwd = ".") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = [...settings.files];
  for (const file of settings.files) {
    if (path.basename(file) !== "managed-settings.json") continue;
    const dir = path.join(path.dirname(file), "managed-settings.d");
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    for (const name of names) if (name.endsWith(".json")) files.push(path.join(dir, name));
  }
  const launch = settings.launch?.trim();
  const sources: string[] = [];
  if (launch?.startsWith("{")) sources.push(launch);
  else if (launch) files.push(path.resolve(cwd, launch));
  for (const file of files) {
    const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
    if (raw) sources.push(raw);
  }
  return sources.flatMap((raw) => {
    const env = Option.getOrUndefined(decodeSettings(raw))?.env;
    const base = env?.CLAUDE_CODE_TMPDIR || env?.TMPDIR || env?.TMP || env?.TEMP;
    return base?.trim()
      ? claudeTaskOutputRoots({ CLAUDE_CODE_TMPDIR: path.resolve(cwd, base.trim()) }, path)
      : [];
  });
});

const locate = Effect.fn("ClaudeTaskOutputTail.locate")(function* (input: {
  readonly roots: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly sessionId: string;
  readonly taskId: string;
  readonly scan: boolean;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const find = (root: string, project: string) => {
    const file = path.join(root, project, input.sessionId, "tasks", `${input.taskId}.output`);
    return fileSystem.exists(file).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((exists) => (exists ? Option.some(file) : Option.none<string>())),
    );
  };
  if (input.cwd !== undefined) {
    const project = input.cwd.replace(/[^a-zA-Z0-9]/g, "-");
    for (const root of input.roots) {
      const found = yield* find(root, project);
      if (Option.isSome(found)) return found;
    }
  }
  if (!input.scan) return Option.none<string>();
  for (const root of input.roots) {
    const projects = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    for (const project of projects) {
      // Claude Code leaves one of these behind per start, over a thousand on a busy computer.
      if (project.startsWith("fswatch-probe-")) continue;
      const found = yield* find(root, project);
      if (Option.isSome(found)) return found;
    }
  }
  return Option.none<string>();
});

/**
 * Reads appended output until `stop` completes, then reads once more so the
 * last bytes written before the command exited still reach live viewers. The
 * caller completes `stop` when the tool result arrives or the turn ends, and
 * awaits the returned effect.
 */
export const tailClaudeTaskOutput = Effect.fn("ClaudeTaskOutputTail.tail")(function* (input: {
  readonly roots: ReadonlyArray<string>;
  readonly settings?: TaskSettings;
  /** The chat's folder, which names the project folder its output lands in. */
  readonly cwd?: string | undefined;
  readonly sessionId: string;
  readonly taskId: string;
  readonly stop: Deferred.Deferred<void>;
  readonly onChunk: (chunk: string) => Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  // True once stopped: the next read is the last.
  const pause = Effect.raceFirst(
    Effect.sleep(CLAUDE_TASK_OUTPUT_POLL_MS).pipe(Effect.as(false)),
    Deferred.await(input.stop).pipe(Effect.as(true)),
  );
  let file = Option.none<string>();
  let roots = input.roots;
  for (let attempt = 0; Option.isNone(file); attempt += 1) {
    file = yield* locate({ ...input, roots, scan: attempt % SCAN_EVERY_ATTEMPTS === 0 });
    if (attempt === 0 && Option.isNone(file) && input.settings) {
      const fallback = yield* configuredRoots(input.settings, input.cwd).pipe(
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => []),
      );
      const extra = [...new Set(fallback)].filter((root) => !roots.includes(root));
      if (extra.length) {
        roots = [...roots, ...extra];
        file = yield* locate({ ...input, roots: extra, scan: true });
      }
    }
    if (Option.isSome(file)) break;
    if (attempt + 1 >= MAX_LOCATE_ATTEMPTS || (yield* pause)) return;
  }
  const filePath = file.value;
  // `stream: true` keeps a multi-byte character split across reads intact;
  // invalid bytes become U+FFFD.
  let decoder = new TextDecoder("utf-8", { fatal: false });
  let offset = 0;
  let last = yield* Deferred.isDone(input.stop);
  while (true) {
    const size = yield* fileSystem.stat(filePath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => offset),
    );
    if (size < offset) offset = 0;
    if (size > offset) {
      const start = size - offset > MAX_READ_BYTES ? size - MAX_READ_BYTES : offset;
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fileSystem.open(filePath, { flag: "r" });
          yield* handle.seek(BigInt(start), "start");
          return yield* handle.readAlloc(size - start);
        }),
      ).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      if (Option.isSome(bytes)) {
        // Skipped output must not splice two unrelated lines together.
        const skipped = start > offset;
        // Bytes held from before the gap belong to a character we never finished reading.
        if (skipped) decoder = new TextDecoder("utf-8", { fatal: false });
        offset = start + bytes.value.byteLength;
        const text = (skipped ? "\n" : "") + decoder.decode(bytes.value, { stream: true });
        if (text.length > 0) yield* input.onChunk(text);
      }
    }
    if (last) {
      // A command that ended mid-character still shows a replacement character.
      const rest = decoder.decode();
      if (rest.length > 0) yield* input.onChunk(rest);
      return;
    }
    last = yield* pause;
  }
});
