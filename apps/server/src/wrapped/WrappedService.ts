import {
  WrappedReadError,
  type WrappedModel,
  type WrappedReadInput,
  type WrappedYear,
} from "@t3tools/contracts";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { dayName, dayOfName, peakOf, zoneYear } from "@t3tools/shared/wrappedSpans";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveMcpProviderInstance } from "../mcp/EagerAgentToolCatalog.ts";
import { localAcpCommandAgentId } from "../provider/AgentTokenCost.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Nothing recorded for this long, with no tool running, is an agent that slept or waited. */
const QUIET_MINUTES = 15;
/**
 * Only turns of an hour and more that recorded less than this per hour are searched for quiet
 * stretches. Those hold most of the quiet time and are few; searching every turn would read
 * hundreds of thousands of rows.
 */
const SPARSE_ITEMS_PER_HOUR = 45;

export class WrappedService extends Context.Service<
  WrappedService,
  {
    /** This computer's year, from the chats still stored here. Changes nothing. */
    readonly read: (input: WrappedReadInput) => Effect.Effect<WrappedYear, WrappedReadError>;
  }
>()("t3/wrapped/WrappedService") {}

interface MessageRow {
  readonly day: string;
  readonly hour: number;
  readonly messages: number;
  readonly phone: number;
  /** Of the whole year, the same in every row. */
  readonly chats: number;
}

interface PauseRow {
  readonly turnId: string;
  readonly start: string;
  readonly stop: string;
}

interface TurnRow {
  readonly day: string;
  readonly driver: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly turns: number;
  readonly tokens: number;
  readonly outputTokens: number;
  readonly hours: number;
  /** The longest one of the row's turns. */
  readonly longest: number;
  readonly longestAt: string;
}

interface SubagentRow {
  readonly day: string;
  readonly driver: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly subagents: number;
}

/** Rows as one parameter, for `json_each(?)`. */
const asRows = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))));

/** One turn's pauses can overlap (two questions at once), and time must not be taken off twice. */
export function joinPauses(rows: readonly PauseRow[]): PauseRow[] {
  const valid: Array<{
    readonly row: PauseRow;
    readonly startMs: number;
    readonly stopMs: number;
  }> = [];
  for (const row of rows) {
    if (typeof row.start !== "string" || typeof row.stop !== "string") continue;
    const startMs = Date.parse(row.start);
    const stopMs = Date.parse(row.stop);
    if (Number.isFinite(startMs) && Number.isFinite(stopMs) && startMs < stopMs)
      valid.push({ row, startMs, stopMs });
  }
  valid.sort((a, b) => a.row.turnId.localeCompare(b.row.turnId) || a.startMs - b.startMs);
  const joined: Array<{ row: PauseRow; stopMs: number }> = [];
  for (const entry of valid) {
    const last = joined.at(-1);
    if (last?.row.turnId === entry.row.turnId && entry.startMs <= last.stopMs) {
      if (entry.stopMs > last.stopMs)
        joined[joined.length - 1] = {
          row: { ...last.row, stop: entry.row.stop },
          stopMs: entry.stopMs,
        };
    } else {
      joined.push({ row: entry.row, stopMs: entry.stopMs });
    }
  }
  return joined.map(({ row }) => row);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;

  const compute = Effect.fn("WrappedService.compute")(
    function* ({ year, timeZone }: WrappedReadInput) {
      const zone = zoneYear(timeZone, year);
      if (zone === null) return yield* new WrappedReadError({ reason: "Unknown time zone." });
      const { providerInstances } = yield* settings.getSettings;
      const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
      const from = iso(zone[0]!.from);
      const until = iso(zone.at(-1)!.until);
      // A year has two or three stretches with the same clock. SQLite adds their minutes itself.
      const zones = asRows(
        zone.map((stretch) => [
          iso(stretch.from),
          iso(stretch.until),
          `${stretch.minutes < 0 ? "-" : "+"}${Math.abs(stretch.minutes)} minutes`,
        ]),
      );

      // What the person typed or said in SSHCode. A moved chat brings its messages along without the
      // runs they started, and so do chats imported from another app: they count where they were sent.
      const messages = sql<MessageRow>`
      WITH zone AS MATERIALIZED (
        SELECT value ->> 0 AS start, value ->> 1 AS stop, value ->> 2 AS shift
        FROM json_each(${zones})
      ), said AS MATERIALIZED (
        SELECT message.thread_id, message.created_at,
          CASE WHEN json_valid(message.payload_json)
            THEN json_extract(message.payload_json, '$.creationSource') END AS source
        FROM orchestration_v2_projection_messages AS message
        WHERE message.role = 'user'
          AND CASE WHEN json_valid(message.payload_json)
            THEN json_extract(message.payload_json, '$.createdBy') = 'user' ELSE 0 END
          AND message.created_at >= ${from} AND message.created_at < ${until}
          AND julianday(message.created_at) IS NOT NULL
          -- The plus keeps SQLite on the index of the person's own messages, a few percent of all.
          AND +message.run_id IS NOT NULL
          AND message.message_id NOT LIKE 'guest-message-%'
          AND CASE WHEN json_valid(message.payload_json) THEN
            json_extract(message.payload_json, '$.creationSource') IN ('web', 'mobile')
            AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
            AND json_extract(message.payload_json, '$.linkedPeer') IS NULL
          ELSE 0 END
      )
      SELECT date(said.created_at, zone.shift) AS "day",
        CAST(strftime('%H', said.created_at, zone.shift) AS INTEGER) AS "hour",
        COUNT(*) AS "messages",
        SUM(said.source = 'mobile') AS "phone",
        (
          SELECT COUNT(*) FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id IN (SELECT thread_id FROM said)
            AND CASE WHEN json_valid(thread.payload_json) THEN
              json_extract(thread.payload_json, '$.lineage.relationshipToParent')
                IS NOT 'subagent'
              -- The rest of a chat that came from the person's other computer: counted there. One
              -- from somebody else's computer (link:) is new here. A fork carries its parent's mark.
              AND NOT (
                COALESCE(json_extract(thread.payload_json, '$.movedFrom.threadId'), 'link:')
                  NOT LIKE 'link:%'
                AND thread.thread_id = COALESCE(
                  json_extract(thread.payload_json, '$.movedFrom.destinationThreadId'),
                  CASE WHEN json_extract(thread.payload_json, '$.lineage.parentThreadId') IS NULL
                    THEN thread.thread_id END,
                  ''
                )
              )
            ELSE 1 END
        ) AS "chats"
      FROM said JOIN zone ON said.created_at >= zone.start AND said.created_at < zone.stop
      GROUP BY 1, 2
    `;

      // When a turn stood still: a question or approval it could not go on without, and stretches
      // without a trace of work and no tool running.
      const pauses = sql<PauseRow>`
      WITH long AS MATERIALIZED (
        SELECT provider_turn_id AS id, started_at AS start, completed_at AS stop,
          24 * (julianday(completed_at) - julianday(started_at)) AS hours
        FROM orchestration_v2_projection_provider_turns
        WHERE started_at >= ${from} AND started_at < ${until}
          AND julianday(completed_at) - julianday(started_at) >= 1 / 24.0
      ), sparse AS MATERIALIZED (
        SELECT id, start, stop FROM long
        -- Counted in the index alone.
        WHERE (
          SELECT COUNT(*) FROM orchestration_v2_projection_turn_items
          WHERE provider_turn_id = long.id
        ) < long.hours * ${SPARSE_ITEMS_PER_HOUR}
      ), mark AS (
        SELECT sparse.id, item.updated_at AS at, item.turn_item_id AS item
        FROM sparse CROSS JOIN orchestration_v2_projection_turn_items AS item
          ON item.provider_turn_id = sparse.id
          AND julianday(item.updated_at) > julianday(sparse.start)
          AND julianday(item.updated_at) < julianday(sparse.stop)
        UNION ALL SELECT id, start, NULL FROM sparse
        UNION ALL SELECT id, stop, NULL FROM sparse
      ), quiet AS MATERIALIZED (
        SELECT * FROM (
          SELECT id, at, item,
            LAG(at) OVER (PARTITION BY id ORDER BY julianday(at)) AS since
          FROM mark
        ) WHERE julianday(at) - julianday(since) >= ${QUIET_MINUTES} / 1440.0
      )
      SELECT quiet.id AS "turnId", quiet.since AS "start", quiet.at AS "stop"
      FROM quiet LEFT JOIN orchestration_v2_projection_turn_items AS item
        ON item.turn_item_id = quiet.item
      WHERE item.turn_item_id IS NULL OR COALESCE(
        julianday(
          CASE WHEN json_valid(item.payload_json)
            THEN json_extract(item.payload_json, '$.startedAt') END
        ) > julianday(quiet.since) + 1 / 1440.0,
        1
      )
      UNION ALL
      SELECT turn.provider_turn_id,
        CASE WHEN julianday(request.created_at) >= julianday(turn.started_at)
          THEN request.created_at ELSE turn.started_at END,
        CASE WHEN request.resolved_at IS NOT NULL
          AND julianday(request.resolved_at) <= julianday(turn.completed_at)
          THEN request.resolved_at ELSE turn.completed_at END
      FROM orchestration_v2_projection_runtime_requests AS request
      JOIN orchestration_v2_projection_provider_turns AS turn
        ON turn.provider_turn_id = request.provider_turn_id
      WHERE turn.started_at >= ${from} AND turn.started_at < ${until}
        AND julianday(turn.started_at) IS NOT NULL
        AND julianday(turn.completed_at) >= julianday(turn.started_at)
        AND julianday(request.created_at) IS NOT NULL
        AND (request.resolved_at IS NULL OR julianday(request.resolved_at) IS NOT NULL)
        AND CASE WHEN json_valid(request.payload_json)
          THEN json_extract(request.payload_json, '$.responseCapability.type') <> 'message'
          ELSE 0 END
    `;

      const turns = (paused: string) => sql<TurnRow>`
      WITH zone AS MATERIALIZED (
        SELECT value ->> 0 AS start, value ->> 1 AS stop, value ->> 2 AS shift
        FROM json_each(${zones})
      ), pause AS MATERIALIZED (
        SELECT value ->> 0 AS id, TOTAL(julianday(value ->> 2) - julianday(value ->> 1)) AS days
        FROM json_each(${paused}) GROUP BY 1
      ), turn AS MATERIALIZED (
        SELECT date(turn.started_at, zone.shift) AS day, turn.started_at,
          ran.driver, COALESCE(ran.provider_instance_id, ran.provider) AS instance_id,
          COALESCE(
            CASE WHEN json_valid(run.payload_json)
              AND json_type(run.payload_json, '$.modelSelection.model') = 'text'
              THEN json_extract(run.payload_json, '$.modelSelection.model') END,
            CASE WHEN json_valid(thread.payload_json)
              AND json_type(thread.payload_json, '$.modelSelection.model') = 'text'
              THEN json_extract(thread.payload_json, '$.modelSelection.model') END
          ) AS model,
          CASE WHEN json_valid(turn.payload_json)
            AND json_type(turn.payload_json, '$.turnTokenUsage.inputTokens') IN ('integer', 'real')
            AND json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') > 0
            AND json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') < 9e999
            THEN CAST(json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') AS REAL)
            ELSE 0.0 END AS input,
          CASE WHEN json_valid(turn.payload_json)
            AND json_type(turn.payload_json, '$.turnTokenUsage.outputTokens') IN ('integer', 'real')
            AND json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') > 0
            AND json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') < 9e999
            THEN CAST(json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') AS REAL)
            ELSE 0.0 END AS output,
          COALESCE(
            MAX(0.0, 24 * (julianday(turn.completed_at) - julianday(turn.started_at)
              -- Asked with IN first, which SQLite looks up instead of reading every pause per turn.
              - CASE WHEN turn.provider_turn_id IN (SELECT id FROM pause)
                  THEN (SELECT days FROM pause WHERE pause.id = turn.provider_turn_id)
                  ELSE 0.0 END)),
            0.0
          ) AS hours
        FROM orchestration_v2_projection_provider_turns AS turn
        JOIN zone ON turn.started_at >= zone.start AND turn.started_at < zone.stop
        LEFT JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = turn.thread_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
          ON attempt.attempt_id = turn.run_attempt_id
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
        LEFT JOIN orchestration_v2_projection_provider_threads AS ran
          ON ran.provider_thread_id = turn.provider_thread_id
        WHERE turn.completed_at IS NOT NULL
          AND julianday(turn.started_at) IS NOT NULL
      )
      -- With one MAX(), SQLite takes the plain column started_at from the row that has it.
      SELECT day AS "day", driver AS "driver", instance_id AS "instanceId", model AS "model",
        COUNT(*) AS "turns", TOTAL(input + output) AS "tokens", TOTAL(output) AS "outputTokens",
        TOTAL(hours) AS "hours", MAX(hours) AS "longest", started_at AS "longestAt"
      FROM turn GROUP BY day, driver, instance_id, model
    `;

      // Begins and ends by the second, as text the client can lay over another computer's.
      const spans = (paused: string) => sql<{
        readonly from: number | null;
        readonly steps: string;
      }>`
      WITH pause AS MATERIALIZED (
        SELECT value ->> 1 AS start, value ->> 2 AS stop FROM json_each(${paused})
      ), turn AS MATERIALIZED (
        SELECT started_at AS start, completed_at AS stop
        FROM orchestration_v2_projection_provider_turns
        WHERE started_at >= ${from} AND started_at < ${until}
          AND julianday(started_at) IS NOT NULL
          AND julianday(completed_at) >= julianday(started_at)
      ), change AS (
        SELECT unixepoch(start) AS at, 1 AS agents FROM turn
        UNION ALL SELECT unixepoch(stop), -1 FROM turn
        UNION ALL SELECT unixepoch(start), -1 FROM pause
        UNION ALL SELECT unixepoch(stop), 1 FROM pause
      ), step AS (
        SELECT at, SUM(agents) AS agents FROM change WHERE at IS NOT NULL GROUP BY at HAVING SUM(agents) <> 0
      )
      SELECT MIN(at) AS "from", GROUP_CONCAT(text, '' ORDER BY at) AS "steps"
      FROM (
        SELECT at, (at - LAG(at, 1, at) OVER (ORDER BY at))
          || printf('%.*c', ABS(agents), CASE WHEN agents > 0 THEN 'U' ELSE 'D' END) AS text
        FROM step
      )
    `;

      // Another task for the same subagent is not another subagent: its first one counts.
      const subagents = sql<SubagentRow>`
      WITH zone AS MATERIALIZED (
        SELECT value ->> 0 AS start, value ->> 1 AS stop, value ->> 2 AS shift
        FROM json_each(${zones})
      ), subagent AS MATERIALIZED (
        SELECT MIN(started_at) AS started_at, driver,
          COALESCE(provider_instance_id, provider) AS instance_id,
          CASE WHEN json_valid(payload_json) THEN COALESCE(
            CASE WHEN json_type(payload_json, '$.modelSelection.model') = 'text'
              THEN json_extract(payload_json, '$.modelSelection.model') END,
            CASE WHEN json_type(payload_json, '$.model') = 'text'
              THEN json_extract(payload_json, '$.model') END
          ) END AS model
        FROM orchestration_v2_projection_subagents
        WHERE started_at IS NOT NULL
          AND julianday(started_at) IS NOT NULL
          AND CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.remote.originalTaskId') IS NULL
            ELSE 1 END
        GROUP BY COALESCE(child_thread_id, provider_thread_id, subagent_id)
      )
      SELECT date(subagent.started_at, zone.shift) AS "day", subagent.driver AS "driver",
        subagent.instance_id AS "instanceId", subagent.model AS "model", COUNT(*) AS "subagents"
      FROM subagent
      JOIN zone ON subagent.started_at >= zone.start AND subagent.started_at < zone.stop
      GROUP BY 1, 2, 3, 4
    `;

      const [messageRows, subagentRows, turnRows, spanRows] = yield* Effect.gen(function* () {
        const paused = asRows(
          joinPauses(yield* pauses).map(({ turnId, start, stop }) => [turnId, start, stop]),
        );
        return yield* NodeSqliteClient.readTogether([
          messages,
          subagents,
          turns(paused),
          spans(paused),
        ]);
        // Behind every other read and never on the last free reader, so no chat waits for this.
      }).pipe(sql.withTransaction, NodeSqliteClient.backgroundRead);

      /** The program behind an account: `claudeAgent_work` is Claude Code. */
      const providerOf = (driver: string | null, instanceId: string | null) => {
        const instance = resolveMcpProviderInstance(providerInstances, instanceId ?? undefined);
        const program = instance?.driver ?? driver ?? "unknown";
        const agent =
          harnessMascotAgentId(program, instance?.config) ??
          (program === "acpRegistry" ? localAcpCommandAgentId(instance?.config) : null);
        return agent === null ? program : `${program}:${agent}`;
      };
      const days = new Map<
        string,
        { -readonly [Key in keyof WrappedYear["days"][number]]: WrappedYear["days"][number][Key] }
      >();
      const day = (date: string) => {
        const known = days.get(date) ?? {
          date,
          prompts: 0,
          turns: 0,
          subagents: 0,
          tokens: 0,
          peak: 0,
        };
        days.set(date, known);
        return known;
      };
      const models = new Map<
        string,
        { -readonly [Key in keyof WrappedModel]: WrappedModel[Key] }
      >();
      const modelOf = (row: Pick<TurnRow, "driver" | "instanceId" | "model">) => {
        const provider = providerOf(row.driver, row.instanceId);
        const model = row.model ?? "unknown";
        const key = `${provider}\0${model}`;
        const known = models.get(key) ?? { model, provider, turns: 0, subagents: 0, tokens: 0 };
        models.set(key, known);
        return known;
      };

      const hours = Array.from({ length: 24 }, () => 0);
      let fromPhone = 0;
      for (const row of messageRows) {
        day(row.day).prompts += row.messages;
        hours[row.hour]! += row.messages;
        fromPhone += row.phone;
      }
      for (const row of subagentRows) {
        day(row.day).subagents += row.subagents;
        modelOf(row).subagents += row.subagents;
      }
      const addAmount = (total: number, value: number) => {
        if (!Number.isFinite(value) || value <= 0) return total;
        const sum = total + value;
        return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
      };
      let outputTokens = 0;
      let agentHours = 0;
      let longest: WrappedYear["longest"] = null;
      for (const row of turnRows) {
        const date = day(row.day);
        const model = modelOf(row);
        date.turns += row.turns;
        date.tokens = addAmount(date.tokens, row.tokens);
        model.turns += row.turns;
        model.tokens = addAmount(model.tokens, row.tokens);
        outputTokens = addAmount(outputTokens, row.outputTokens);
        agentHours = addAmount(agentHours, row.hours);
        if (Number.isFinite(row.longest) && row.longest > (longest?.hours ?? 0))
          longest = { hours: row.longest, at: row.longestAt, model: model.model };
      }
      const span = spanRows[0];
      const steps = span?.from == null ? undefined : { from: span.from, steps: span.steps };
      const { peak, days: peaks } = peakOf(steps === undefined ? [] : [steps], zone);
      const lastDay = dayOfName(`${year}-12-31`);
      for (const [number, agents] of peaks)
        if (number <= lastDay) day(dayName(number)).peak = agents;

      const sorted = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
      return {
        year,
        timeZone,
        firstDay: sorted[0]?.date ?? null,
        days: sorted,
        hours,
        fromPhone,
        chats: messageRows[0]?.chats ?? 0,
        models: [...models.values()].sort((a, b) => b.turns - a.turns || b.subagents - a.subagents),
        outputTokens,
        agentHours,
        peak: peak && { agents: peak.agents, at: iso(peak.at) },
        longest,
        ...(steps === undefined ? {} : { spans: steps }),
      } satisfies WrappedYear;
    },
    Effect.mapError((cause) =>
      cause._tag === "WrappedReadError"
        ? cause
        : new WrappedReadError({ reason: "Couldn't read this computer's year.", cause }),
    ),
  );

  // Every window and device that opens it at once shares one read. Distinct uncached reads run one
  // at a time so many concurrent keys cannot stampede SQLite. The key is "2026 Europe/Paris".
  const computeGate = yield* Semaphore.make(1);
  const cache = yield* Cache.makeWith(
    (key: string) =>
      computeGate.withPermits(1)(
        compute({ year: Number(key.slice(0, 4)), timeZone: key.slice(5) }),
      ),
    {
      capacity: 4,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  return WrappedService.of({
    read: ({ year, timeZone }) => {
      if (!Number.isInteger(year) || year < 2000 || year > 9998)
        return Effect.fail(new WrappedReadError({ reason: "Year out of range." }));
      const zone = DateTime.zoneMakeNamed(timeZone);
      if (zone._tag === "None")
        return Effect.fail(new WrappedReadError({ reason: "Unknown time zone." }));
      const canonical = zone.value.id;
      return Cache.get(cache, `${year} ${canonical}`).pipe(
        Effect.map((result) => (result.timeZone === timeZone ? result : { ...result, timeZone })),
      );
    },
  });
});

export const layer = Layer.effect(WrappedService, make);
