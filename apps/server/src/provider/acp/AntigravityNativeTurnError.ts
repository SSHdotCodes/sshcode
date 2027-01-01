import { readSqliteFile } from "@t3tools/shared/sqliteFileReader";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

const USER_INPUT_STEP = 14;
const PLANNER_RESPONSE_STEP = 15;
const ERROR_STEP = 17;
const DONE_STATUS = 3;
const MAX_PLANNER_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;

const query = <A extends object>(
  filename: string,
  statement: string,
  args: ReadonlyArray<number> = [],
) =>
  readSqliteFile<A>(filename, statement, args).pipe(
    Effect.orElseSucceed((): ReadonlyArray<A> => []),
  );

// In agy's binary step format field 20 is PLANNER_RESPONSE, whose repeated field 7
// contains the tool calls. DONE with calls is a model step, not the end of the turn.
function* fields(bytes: Uint8Array) {
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (field === 0 || field > 0x1fffffff) throw new Error("Invalid field");
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      yield [field, bytes.subarray(offset, offset + length)] as const;
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
}

/** "answer" has words of its own. "completed" left the reply field out. */
function finalPlanner(payload: Uint8Array): "answer" | "completed" | "blank" | undefined {
  try {
    let result: "answer" | "completed" | "blank" | undefined;
    for (const [field, planner] of fields(payload)) {
      if (field !== 20) continue;
      result = "completed";
      for (const [key, value] of fields(planner)) {
        if (key === 7) return undefined;
        // Only an explicit reply field proves a blank answer. Missing text can be a tool result.
        if (key === 1)
          result = value.every((byte) => byte === 32 || (byte >= 9 && byte <= 13))
            ? "blank"
            : "answer";
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

// An error step keeps its text in field 24.3.2.
function errorStepText(payload: Uint8Array): string | undefined {
  try {
    let bytes = payload;
    for (const wanted of [24, 3, 2]) {
      const found = fields(bytes).find(([field]) => field === wanted);
      if (found === undefined) return undefined;
      bytes = found[1];
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

const RETRIED_REQUEST = /^API error \(attempt (\d+)\): (.+)$/su;

/**
 * agy (1.6.3) retries a failed model request with growing pauses, for minutes, and sends its
 * client nothing. Each failed attempt is one error step in the conversation file; while it
 * waits to try again, that step is the last one.
 */
export function makeAntigravityRetryWatcher(input: {
  readonly dataDirectories: ReadonlyArray<string>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { fileSystem: fs, path } = input;
  return Effect.fnUntraced(function* (sessionId: string) {
    if (!/^[a-z0-9_-]{1,128}$/iu.test(sessionId)) return Effect.undefined;
    const logs = yield* Effect.forEach(input.dataDirectories, (directory) =>
      Effect.gen(function* () {
        const file = path.join(yield* fs.realPath(directory), "conversations", `${sessionId}.db`);
        const [last] = (yield* fs.exists(file))
          ? yield* query<{ idx: number | null }>(file, "SELECT max(idx) AS idx FROM steps")
          : [];
        return [{ file, seen: last?.idx ?? -1 }];
      }).pipe(Effect.orElseSucceed(() => [])),
    );
    return Effect.gen(function* () {
      for (const log of logs.flat()) {
        // Only one of the folders holds this conversation.
        const found = yield* Effect.orElseSucceed(fs.realPath(log.file), () => undefined);
        if (found !== log.file) continue;
        const [step] = yield* query<{ idx: number; payload: unknown }>(
          log.file,
          `SELECT idx, step_payload AS payload FROM steps
            WHERE idx = (SELECT max(idx) FROM steps)
              AND idx > ? AND step_type = ? AND length(step_payload) <= ?`,
          [log.seen, ERROR_STEP, MAX_ERROR_BYTES],
        );
        if (!(step?.payload instanceof Uint8Array)) continue;
        log.seen = step.idx;
        const [, attempt, detail] =
          RETRIED_REQUEST.exec(errorStepText(step.payload)?.trim() ?? "") ?? [];
        if (detail !== undefined) return { attempt: Math.max(1, Number(attempt)), detail };
      }
      return undefined;
    });
  });
}

const finishedReply = Effect.fnUntraced(function* (file: string, start: number) {
  const columns = yield* query<{ name: string }>(
    file,
    "SELECT name FROM pragma_table_info('steps')",
  );
  if (!columns.some((column) => column.name === "status")) return undefined;
  const formatted = columns.some((column) => column.name === "step_format");
  const [last] = yield* query<{ payload: unknown; format: number | null }>(
    file,
    `SELECT ${formatted ? "step_format" : "NULL"} AS format,
            CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload
       FROM steps
      WHERE idx = (SELECT max(idx) FROM steps)
        AND step_type = ? AND status = ?
        AND EXISTS (SELECT 1 FROM steps WHERE idx > ? AND step_type = ?)`,
    [MAX_PLANNER_BYTES, PLANNER_RESPONSE_STEP, DONE_STATUS, start, USER_INPUT_STEP],
  );
  if (!last) return undefined;
  if (!formatted) return "completed" as const;
  if (last.format !== 0 || !(last.payload instanceof Uint8Array)) return undefined;
  const reply = finalPlanner(last.payload);
  if (reply !== "blank") return reply && ("completed" as const);
  // A wake can set the same prompt to work again after its answer and leave nothing to add.
  const earlier = yield* query<{ payload: unknown }>(
    file,
    `SELECT step_payload AS payload FROM steps
      WHERE idx > (SELECT min(idx) FROM steps WHERE idx > ? AND step_type = ?)
        AND step_type = ? AND status = ? AND step_format = 0 AND length(step_payload) <= ?`,
    [start, USER_INPUT_STEP, PLANNER_RESPONSE_STEP, DONE_STATUS, MAX_PLANNER_BYTES],
  );
  return earlier.some(
    ({ payload }) => payload instanceof Uint8Array && finalPlanner(payload) === "answer",
  )
    ? ("completed" as const)
    : ("blank" as const);
});

/** Each steer owns its terminal step, but can continue work begun earlier in the turn. */
export function makeAntigravityNativeTurnWatcher(input: {
  readonly dataDirectories: ReadonlyArray<string>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const starts = new Map<
    string,
    { readonly start: number; readonly identity: string | undefined }
  >();
  const { fileSystem: fs, path } = input;
  return Effect.fnUntraced(function* (sessionId: string) {
    if (!/^[a-z0-9_-]{1,128}$/iu.test(sessionId)) return () => Effect.undefined;

    const identity = Effect.fnUntraced(function* (file: string) {
      if ((yield* fs.realPath(file)) !== file) return undefined;
      const entry = yield* fs.stat(file);
      if (entry.type !== "File" || Option.isNone(entry.ino)) return undefined;
      return `${entry.dev}:${entry.ino.value}`;
    });

    const cursors = yield* Effect.forEach(input.dataDirectories, (directory) =>
      Effect.gen(function* () {
        const file = path.join(yield* fs.realPath(directory), "conversations", `${sessionId}.db`);
        if (!(yield* fs.exists(file))) return { file, start: -1, identity: undefined };
        const before = yield* identity(file);
        if (before === undefined) return undefined;
        const [row] = yield* query<{ idx: number | null }>(
          file,
          "SELECT max(idx) AS idx FROM steps",
        );
        return row === undefined ? undefined : { file, start: row.idx ?? -1, identity: before };
      }).pipe(Effect.orElseSucceed(() => undefined)),
    );

    for (const cursor of cursors) {
      if (cursor === undefined) continue;
      const first = starts.get(cursor.file);
      const sameLog =
        first !== undefined &&
        first.start <= cursor.start &&
        (first.identity === undefined || first.identity === cursor.identity);
      starts.set(cursor.file, {
        start: sameLog ? first.start : cursor.start,
        identity: cursor.identity,
      });
    }

    return Effect.fnUntraced(function* (retired: boolean) {
      for (const cursor of cursors) {
        if (cursor === undefined) continue;
        const after = yield* identity(cursor.file).pipe(Effect.orElseSucceed(() => undefined));
        if (after === undefined || (cursor.identity !== undefined && cursor.identity !== after))
          continue;
        if (retired) {
          const reply = yield* finishedReply(cursor.file, cursor.start);
          if (reply !== undefined) return reply;
        }
        const [row] = yield* query<{ payload: unknown; reachedModel: number }>(
          cursor.file,
          `SELECT substr(last.step_payload, 1, ?) AS payload,
                EXISTS (
                  SELECT 1 FROM steps WHERE idx > (
                    SELECT min(idx) FROM steps WHERE idx > ? AND step_type = ?
                  ) AND idx < last.idx AND step_type = ?
                ) AS reachedModel
           FROM (SELECT * FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1) AS last
           JOIN (SELECT max(idx) AS idx FROM steps WHERE idx > ? AND step_type = ?) AS prompt
             ON prompt.idx < last.idx
           WHERE last.step_type = ?`,
          [
            MAX_ERROR_BYTES,
            starts.get(cursor.file)?.start ?? cursor.start,
            USER_INPUT_STEP,
            PLANNER_RESPONSE_STEP,
            cursor.start,
            cursor.start,
            USER_INPUT_STEP,
            ERROR_STEP,
          ],
        );
        if (row?.payload instanceof Uint8Array)
          return {
            message: new TextDecoder().decode(row.payload),
            reachedModel: row.reachedModel === 1,
          };
      }
      return undefined;
    });
  });
}
