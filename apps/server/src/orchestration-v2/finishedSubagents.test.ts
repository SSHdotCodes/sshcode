import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  OrchestrationV2SubagentJson,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readFinishedChatIds, readFinishedSubagents } from "./finishedSubagents.ts";

const encodeSubagent = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2SubagentJson));
const lead = ThreadId.make("lead");
const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);

it.effect("reads every finished subagent of a lead, also the ones on the other computer", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const chat = (id: string, deletedAt: string | null = null) => sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json)
      VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default',
        '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', ${deletedAt}, '{}')`;
    const record = (
      id: string,
      child: string | null,
      minute: number,
      extra: Partial<Parameters<typeof encodeSubagent>[0]> = {},
    ) => {
      const subagent = {
        id: NodeId.make(id),
        threadId: lead,
        runId: null,
        parentNodeId: NodeId.make("node"),
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: child === null ? null : ThreadId.make(child),
        nativeTaskRef: null,
        prompt: "p".repeat(20_000),
        title: id,
        model: null,
        status: "completed" as const,
        result: "r".repeat(20_000),
        startedAt: at(minute),
        completedAt: at(minute + 1),
        updatedAt: at(minute + 1),
        ...extra,
      };
      return sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, provider_instance_id, child_thread_id,
          origin, status, started_at, completed_at, updated_at, payload_json)
        VALUES (${id}, ${subagent.threadId}, 'node', 'codex', 'codex', ${child}, 'app_owned',
          ${subagent.status}, ${DateTime.formatIso(at(minute))}, NULL,
          ${DateTime.formatIso(at(minute + 1))}, ${encodeSubagent(subagent)})`;
    };
    const remote = { remote: { environmentId: EnvironmentId.make("tower") } };

    yield* chat("here");
    yield* chat("deleted", "2026-12-25T01:00:00.000Z");
    yield* chat("busy");
    yield* record("first", "here", 1);
    yield* record("on tower", "there", 2, remote);
    yield* record("woken again", "here", 3, { result: "second answer" });
    yield* record("gone", "deleted", 4);
    yield* record("also gone", "deleted", 7);
    yield* chat("archived");
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = '2026-12-25T01:00:00.000Z' WHERE thread_id = 'archived'`;
    yield* record("still readable", "archived", 10);
    yield* record("cleaned up", "no longer kept", 5);
    yield* record("works", "busy", 6, { status: "running", result: null });
    yield* record("works on tower", "busy there", 7, { ...remote, status: "running" });
    yield* record("no chat", null, 8);
    yield* record("a team", "team there", 9, {
      ...remote,
      workflow: {
        name: "team",
        phases: [],
        agents: [{ index: 0, label: "x", state: "completed" }],
      },
    } as never);
    yield* record("another lead's", "elsewhere", 10, {
      ...remote,
      threadId: ThreadId.make("other"),
    });

    // Saved after the clock was set back, so the newer one says it started earlier.
    yield* chat("clock");
    yield* record("before", "clock", 12);
    yield* record("after", "clock", 11);

    const found = yield* readFinishedSubagents(sql, lead);
    assert.deepEqual(
      found.map((subagent) => [subagent.title, subagent.childThreadId]),
      [
        ["on tower", "there"],
        ["woken again", "here"],
        ["a team", "team there"],
        ["still readable", "archived"],
        ["after", "clock"],
      ],
    );
    assert.equal(found[1]?.result, "second answer");
    assert.equal(found[2]?.workflow?.name, "team");
    // A thousand of these are read at once.
    assert.isTrue(
      found.every(({ prompt, result }) => prompt.length <= 400 && (result?.length ?? 0) <= 400),
    );
    const ids = yield* readFinishedChatIds(sql, lead);
    assert.sameMembers([...ids.remoteFinishedIds], ["there", "team there"]);
    assert.sameMembers([...ids.deletedFinishedIds], ["deleted", "no longer kept"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
