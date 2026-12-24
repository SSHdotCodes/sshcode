/**
 * How Auto's picks have gone, for one line in Settings. Read from the record each chat keeps, so
 * nothing extra is stored. Counts only: no titles, no ids.
 */
import type { AutoModelReport as Report } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

const MAX_KINDS = 2;

export class AutoModelReport extends Context.Service<
  AutoModelReport,
  {
    /** Chats the user started on Auto since this moment. Null when they cannot be read. */
    readonly since: (since: string) => Effect.Effect<Report | null>;
  }
>()("t3/modelRouting/AutoModelReport") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return AutoModelReport.of({
    since: Effect.fn("AutoModelReport.since")((since: string) =>
      // A chat that moved to the stronger model Auto itself offered still follows Auto. Older
      // subagent chats copied their lead's record, so they would count its pick twice.
      sql<{ readonly work: string | null; readonly picks: number; readonly kept: number }>`
        SELECT
          json_extract(payload_json, '$.autoModel.work') AS work,
          COUNT(*) AS picks,
          SUM(json_extract(payload_json, '$.modelSelection.model') IN (
            json_extract(payload_json, '$.autoModel.modelSelection.model'),
            COALESCE(json_extract(payload_json, '$.autoModel.outgrown.model'), '')
          )) AS kept
        FROM orchestration_v2_projection_threads
        WHERE created_at >= ${Option.match(DateTime.make(since), { onNone: () => null, onSome: DateTime.formatIso })}
          AND json_extract(payload_json, '$.autoModel.picked') = 1
          AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
        GROUP BY work
      `.pipe(
        Effect.map((rows) => ({
          picks: rows.reduce((sum, row) => sum + row.picks, 0),
          kept: rows.reduce((sum, row) => sum + row.kept, 0),
          mostChanged: rows
            .flatMap(({ work, picks, kept }) =>
              work !== null && picks > kept ? [{ work, changed: picks - kept }] : [],
            )
            .toSorted((a, b) => b.changed - a.changed || a.work.localeCompare(b.work))
            .slice(0, MAX_KINDS)
            .map(({ work }) => work),
        })),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read how Auto is doing", { cause }).pipe(Effect.as(null)),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(AutoModelReport, make);
