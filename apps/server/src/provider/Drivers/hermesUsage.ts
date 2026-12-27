import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { tokenCount, totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { registryDatabaseUsage } from "./registryDatabaseUsage.ts";

const encodeSessionIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const tokenCounters = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
] as const;
const counters = [...tokenCounters, "estimated_cost_usd", "actual_cost_usd"] as const;
type Counts = Record<(typeof counters)[number], number | null>;
type UsageRow = Counts & {
  readonly session_id: string;
  readonly model: string | null;
  readonly at: number | null;
  readonly cost_status: string | null;
  readonly id: number | null;
};
type Sessions = Map<string, { version: string; records: UsageRecord[] }>;

const amount = (n: number | null) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

function record(row: UsageRow, session: UsageRow): UsageRecord[] {
  const timestampMs = Math.trunc((amount(row.at) || amount(session.at)) * 1000);
  const outputTokens = tokenCount(row.output_tokens);
  const totals = {
    uncachedInputTokens: tokenCount(row.input_tokens),
    cachedInputTokens: tokenCount(row.cache_read_tokens),
    cacheCreationTokens: tokenCount(row.cache_write_tokens),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(row.reasoning_tokens)),
  };
  if (!timestampMs || timestampMs > 8.64e15 || totalTokens(totals) === 0) return [];
  const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : "hermes";
  // Both columns default to zero on model rows, including calls of unknown cost.
  const reportedCostUsd =
    amount(row.actual_cost_usd) ||
    amount(row.estimated_cost_usd) ||
    (row.cost_status === "included" ||
    row.cost_status === "actual" ||
    row.cost_status === "estimated"
      ? 0
      : null);
  return [
    {
      provider: "hermes",
      model,
      timestampMs,
      sessionId: session.session_id,
      totals,
      reportedCostUsd,
      speed: "standard",
      dedupeKey: JSON.stringify(["hermes", session.session_id, model, row.id]),
    },
  ];
}

const readHermesUsage = Effect.fn("readHermesUsage")(function* (
  database: string,
  previous?: { readonly cursor: Sessions },
) {
  const read = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const realTables = yield* sql<{ name: string; sql: string | null }>`
          SELECT name, sql FROM sqlite_master
          WHERE type = 'table'
            AND name IN ('sessions', 'session_model_usage')
        `.pipe(
          Effect.map(
            (rows) =>
              new Set(
                rows
                  .filter(
                    (row) =>
                      typeof row.sql !== "string" ||
                      !/^\s*create\s+(?:temp(?:orary)?\s+)?virtual\s+table\b/i.test(row.sql),
                  )
                  .map((row) => row.name),
              ),
          ),
        );
        const fields = (table: string) =>
          realTables.has(table)
            ? sql<{ name: string }>`SELECT name FROM pragma_table_info(${table})`.pipe(
                Effect.map((rows) => new Set(rows.map((row) => row.name))),
              )
            : Effect.succeed(new Set<string>());
        const sessions = yield* fields("sessions");
        const models = yield* fields("session_model_usage");
        const columns = (available: Set<string>) =>
          [...counters, "cost_status"]
            .map((name) => (available.has(name) ? name : `NULL AS ${name}`))
            .join(", ");
        // Hermes upserts a running total per route and task. Row ids alone miss
        // updates to an older session. Its change journal excludes token counters.
        const versions = new Map<string, string>();
        if (models.size) {
          const sumColumns = counters
            .map((name) =>
              models.has(name) ? `SUM(COALESCE(${name}, 0)) AS ${name}` : `0 AS ${name}`,
            )
            .join(", ");
          const rows = yield* sql.unsafe<
            Counts & {
              readonly session_id: string;
              readonly count: number;
              readonly latest: number;
            }
          >(
            `SELECT session_id, COUNT(*) AS count, MAX(last_seen) AS latest, ${sumColumns}
             FROM session_model_usage GROUP BY session_id`,
          );
          for (const row of rows) {
            versions.set(
              row.session_id,
              [row.count, row.latest, ...counters.map((key) => row[key])].join(":"),
            );
          }
        }
        const cursor: Sessions = new Map();
        const changed: UsageRow[] = [];
        if (sessions.size) {
          const rows =
            yield* sql.unsafe<UsageRow>(`SELECT id AS session_id, NULL AS id, model, started_at AS at,
        ${columns(sessions)} FROM sessions`);
          for (const session of rows) {
            if (typeof session.session_id !== "string" || !session.session_id) continue;
            const version = [
              versions.get(session.session_id),
              session.at,
              ...counters.map((key) => session[key]),
              session.cost_status,
              session.model,
            ].join("|");
            const prior = previous?.cursor.get(session.session_id);
            if (prior && prior.version === version) cursor.set(session.session_id, prior);
            else {
              cursor.set(session.session_id, { version, records: [] });
              changed.push(session);
            }
          }
        }
        for (let index = 0; index < changed.length; index += 256) {
          const page = changed.slice(index, index + 256);
          const emittedCostBySession = new Map<string, number>();
          if (models.size) {
            const totals = new Map(page.map((session) => [session.session_id, session]));
            const rows = yield* sql.unsafe<UsageRow>(
              `SELECT rowid AS id, session_id, model, last_seen AS at,
          ${columns(models)} FROM session_model_usage
          WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
              [encodeSessionIds([...totals.keys()])],
            );
            for (const row of rows) {
              const session = totals.get(row.session_id)!;
              const emitted = record(row, session);
              if (emitted.length === 0) continue;
              cursor.get(row.session_id)!.records.push(...emitted);
              // As in Hermes Insights, keep only the remainder of a session's
              // aggregate. Older and absolute updates have no per-model entry.
              for (const key of tokenCounters)
                session[key] = Math.max(0, amount(session[key]) - amount(row[key]));
              const rowCost = emitted[0]?.reportedCostUsd;
              if (rowCost !== null && rowCost !== undefined && rowCost > 0) {
                emittedCostBySession.set(
                  row.session_id,
                  (emittedCostBySession.get(row.session_id) ?? 0) + rowCost,
                );
              }
            }
          }
          for (const session of page) {
            const sessionCost =
              amount(session.actual_cost_usd) || amount(session.estimated_cost_usd);
            const remainingCost = Math.max(
              0,
              sessionCost - (emittedCostBySession.get(session.session_id) ?? 0),
            );
            cursor.get(session.session_id)!.records.push(
              ...record(
                {
                  ...session,
                  actual_cost_usd: remainingCost,
                  estimated_cost_usd: 0,
                },
                session,
              ),
            );
          }
        }
        return { cursor, records: Array.from(cursor.values()).flatMap((entry) => entry.records) };
      }),
    );
  });
  return yield* read.pipe(
    NodeSqliteClient.readOnly,
    Effect.withTracerEnabled(false),
    Effect.provide(
      NodeSqliteClient.layer({ filename: database, readonly: true, readerWorker: true }),
    ),
  );
});

export const makeHermesUsageReader = (options?: {
  readonly currentUid?: () => bigint | undefined;
}) =>
  registryDatabaseUsage<Sessions>({
    name: "Hermes",
    provider: "hermes",
    ...(options?.currentUid === undefined ? {} : { currentUid: options.currentUid }),
    database: Effect.fnUntraced(function* (environment) {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const explicit = environment.HERMES_HOME?.trim();
      const rawDir = explicit
        ? expandHomePath(explicit, home)
        : path.join(expandHomePath(environment.HOME?.trim() || home, home), ".hermes");
      if (!path.isAbsolute(rawDir) || rawDir.includes("\0")) return null;
      const dir = path.normalize(rawDir);
      return { dir, database: path.join(dir, "state.db") };
    }),
    read: readHermesUsage,
  });
