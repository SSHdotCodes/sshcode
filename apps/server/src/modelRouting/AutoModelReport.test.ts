import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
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
