/** Settings counts chats. Usage also counts the work given to subagents. No titles or prompts. */
import type { AutoModelReport as Report } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ModelRoutingHook from "./ModelRoutingHook.ts";

const MAX_KINDS = 2;

export class AutoModelReport extends Context.Service<
  AutoModelReport,
  {
    /** Chats the user started on Auto since this moment. Null when they cannot be read. */
    readonly since: (since: string, forPicks?: boolean) => Effect.Effect<Report | null>;
  }
>()("t3/modelRouting/AutoModelReport") {}

interface Counts {
  readonly model: string | null;
  readonly work: string | null;
  readonly picks: number;
  readonly kept: number;
  readonly total: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const router = Option.getOrUndefined(
    yield* Effect.serviceOption(ModelRoutingHook.ModelRoutingHook),
  );

  const since = Effect.fn("AutoModelReport.since")(
    function* (since: string, forPicks = false) {
      const start = Option.match(DateTime.make(since), {
        onNone: () => null,
        onSome: DateTime.formatIso,
      });
      const exclusions =
        forPicks && router?.enabled && router.usageExclusions
          ? yield* router.usageExclusions
          : undefined;
      // A move to Auto's own stronger suggestion still counts as kept. Older child
      // chats copied the lead's pick. Only the subagent row records its own choice.
      const jobs = exclusions
        ? sql`
            UNION ALL
            SELECT json_extract(payload_json, '$.autoModel.modelSelection.model'),
                   json_extract(payload_json, '$.autoModel.work'), 0, 0
            FROM orchestration_v2_projection_subagents AS task
            WHERE started_at >= ${start}
              AND json_extract(payload_json, '$.autoModel.picked') = 1
              AND json_extract(payload_json, '$.remote.neverRan') IS NOT 1
              AND json_extract(payload_json, '$.remote.originalTaskId') IS NULL
              -- Local follow-ups copy the original choice too. Its first task
              -- can predate this window. Look it up by the indexed child id.
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_subagents AS earlier
                WHERE earlier.child_thread_id = task.child_thread_id
                  AND (earlier.started_at, earlier.rowid) < (task.started_at, task.rowid)
              )
          `
        : sql``;
      const counts = yield* sql<Counts>`
        SELECT model, work, SUM(chat) AS picks, SUM(kept) AS kept, COUNT(*) AS total
        FROM (
          SELECT
            ${exclusions ? sql`json_extract(payload_json, '$.autoModel.modelSelection.model')` : sql`NULL`} AS model,
            json_extract(payload_json, '$.autoModel.work') AS work,
            1 AS chat,
            json_extract(payload_json, '$.modelSelection.model') IN (
              json_extract(payload_json, '$.autoModel.modelSelection.model'),
              COALESCE(json_extract(payload_json, '$.autoModel.outgrown.model'), '')
            ) AS kept
          FROM orchestration_v2_projection_threads
          WHERE created_at >= ${start}
            AND json_extract(payload_json, '$.autoModel.picked') = 1
            AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
          ${jobs}
        )
        GROUP BY model, work
      `.pipe(sql.withTransaction, NodeSqliteClient.readOnly);

      const changed = new Map<string, number>();
      for (const { work, picks, kept } of counts) {
        if (work && picks > kept) changed.set(work, (changed.get(work) ?? 0) + picks - kept);
      }
      return {
        picks: counts.reduce((sum, row) => sum + row.picks, 0),
        kept: counts.reduce((sum, row) => sum + row.kept, 0),
        mostChanged: [...changed]
          .sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
          .slice(0, MAX_KINDS)
          .map(([work]) => work),
        ...(exclusions
          ? {
              modelPicks: {
                ...exclusions,
                byWork: counts.flatMap(({ model, work, total }) =>
                  model && work ? [{ model, work, count: total }] : [],
                ),
              },
            }
          : {}),
      };
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read how Auto is doing", { cause }).pipe(Effect.as(null)),
    ),
  );
  return AutoModelReport.of({ since });
});

export const layer = Layer.effect(AutoModelReport, make);
