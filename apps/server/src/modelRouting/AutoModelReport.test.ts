import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, AutoModelReport as Report } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ModelRoutingHook from "./ModelRoutingHook.ts";
import * as AutoModelReport from "./AutoModelReport.ts";

const pick = (model: string, over: Record<string, unknown> = {}) => ({
  picked: true,
  modelSelection: { instanceId: "claudeAgent", model },
  ...over,
});

it.effect("counts the month's picks, how many were kept and which work changed most", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const report = yield* AutoModelReport.AutoModelReport;
    let id = 0;
    const chat = (model: string, autoModel: unknown, over: Record<string, unknown> = {}) => {
      const createdAt = (over["createdAt"] as string | undefined) ?? "2026-12-10T10:00:00.000Z";
      const payload = JSON.stringify({
        modelSelection: { instanceId: "claudeAgent", model },
        lineage: { relationshipToParent: over["relationship"] ?? null },
        ...(autoModel === undefined ? {} : { autoModel }),
      });
      return sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: `thread-${++id}`,
        project_id: "project",
        title: "Chat",
        default_provider: "claudeAgent",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: createdAt,
        updated_at: createdAt,
        payload_json: payload,
      })}`;
    };
    const since = () => report.since("2026-12-01T00:00:00-05:00");
    assert.deepEqual(yield* since(), { picks: 0, kept: 0, mostChanged: [] });
    assert.deepEqual(yield* report.since("2026-12-01T00:00:00-05:00", true), yield* since());

    yield* chat("opus", pick("opus", { work: "design work" }));
    yield* chat("sol", pick("opus", { work: "design work" }));
    yield* chat("sol", pick("opus", { work: "coding" }));
    yield* chat("sol", pick("opus", { work: "coding" }));
    yield* chat("sol", pick("opus", { work: "writing" }));
    // The stronger model Auto offered later is Auto's answer too.
    const outgrown = { instanceId: "claudeAgent", model: "opus" };
    yield* chat("opus", pick("haiku", { work: "quick questions", outgrown }));
    // An older record without the kind of work still counts.
    yield* chat("sol", pick("opus"));
    // Not Auto's picks of this month.
    yield* chat("opus", undefined);
    yield* chat("opus", pick("opus", { picked: false }));
    yield* chat("sol", pick("opus"), { relationship: "subagent" });
    yield* chat("sol", pick("opus"), { createdAt: "2026-12-01T04:59:59.000Z" });

    assert.deepEqual(yield* since(), {
      picks: 7,
      kept: 2,
      mostChanged: ["coding", "design work"],
    });
  }).pipe(Effect.provide(AutoModelReport.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

const legacy = Schema.Struct({
  picks: Schema.Int,
  kept: Schema.Int,
  mostChanged: Schema.Array(Schema.String),
});
const decodeLegacy = Schema.decodeUnknownSync(legacy);
const decodeReport = Schema.decodeUnknownSync(Report);
const exclusions = {
  leaveOut: ["retired"],
  leaveOutRoutes: [{ instanceId: ProviderInstanceId.make("small"), model: "big" }],
};
const router = Layer.mock(ModelRoutingHook.ModelRoutingHook)({
  enabled: true,
  usageExclusions: Effect.succeed(exclusions),
});

it.effect(
  "adds the original choices for each kind of work once, without changing Settings or sending chat content",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const report = yield* AutoModelReport.AutoModelReport;
      const since = "2026-12-01T00:00:00-05:00";
      const start = "2026-12-01T05:00:00.000Z";
      const old = "2026-12-01T04:59:59.000Z";
      let id = 0;
      const chat = (model: string, work: string, relationship?: string) =>
        sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: `chat-${++id}`,
          project_id: "project",
          title: "private title",
          default_provider: "claudeAgent",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: start,
          updated_at: start,
          payload_json: JSON.stringify({
            modelSelection: { model: "different" },
            lineage: { relationshipToParent: relationship },
            autoModel: pick(model, { work }),
          }),
        })}`;
      const job = (
        autoModel: unknown,
        startedAt = start,
        extra = {},
        childThreadId: string | null = null,
      ) =>
        sql`INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
          subagent_id: `job-${++id}`,
          child_thread_id: childThreadId,
          thread_id: "chat-1",
          parent_node_id: "node",
          provider: "claudeAgent",
          origin: "app_owned",
          status: "completed",
          started_at: startedAt,
          updated_at: start,
          payload_json: JSON.stringify({
            title: "private title",
            prompt: "private prompt",
            model: "different",
            autoModel,
            ...extra,
          }),
        })}`;
      yield* chat("one", "coding");
      yield* chat("two", "coding");
      yield* chat("two", "writing");
      yield* chat("one", "coding", "subagent");
      const coding = pick("one", { work: "coding" });
      yield* job(coding);
      yield* job(coding, start, {}, "child");
      yield* job(coding, old, {}, "earlier-child");
      // A follow-up task carries the original pick, even across the window boundary.
      yield* job(coding, start, {}, "child");
      yield* job(coding, start, {}, "earlier-child");
      yield* job(coding, start, { remote: { originalTaskId: "earlier" } }, "away-child");
      yield* job(coding, start, { remote: { neverRan: true } });
      yield* job(pick("one"));
      yield* job(pick("one", { work: "coding", picked: false }));
      yield* job(undefined);
      const totals = { picks: 3, kept: 0, mostChanged: ["coding", "writing"] };
      assert.deepEqual(yield* report.since(since), totals);
      assert.deepEqual(decodeReport(totals), totals);
      const result = yield* report.since(since, true);
      assert.deepEqual(result, {
        ...totals,
        modelPicks: {
          ...exclusions,
          byWork: [
            { model: "one", work: "coding", count: 3 },
            { model: "two", work: "coding", count: 1 },
            { model: "two", work: "writing", count: 1 },
          ],
        },
      });
      assert.deepEqual(decodeReport(result), result);
      assert.deepEqual(decodeLegacy(result), totals);
    }).pipe(
      Effect.provide(
        AutoModelReport.layer.pipe(Layer.provideMerge(Sqlite.layerMemory), Layer.provide(router)),
      ),
    ),
);
