import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, WrappedYear } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WrappedService from "./WrappedService.ts";

const NEW_YORK = "America/New_York";
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeWrappedYear = Schema.encodeEffect(WrappedYear);
/** Planted in every place a person's words, names or folders are stored. */
const PRIVATE = "PRIVATE";

const provider = (driver: string, config?: unknown) => ({
  driver: ProviderDriverKind.make(driver),
  displayName: PRIVATE,
  ...(config === undefined ? {} : { config }),
});

const services = WrappedService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: provider("claudeAgent"),
          [ProviderInstanceId.make("claudeAgent_work")]: provider("claudeAgent"),
          [ProviderInstanceId.make("acpRegistry_kimi")]: provider("acpRegistry", {
            agentId: "kimi",
          }),
        },
      }),
    ),
  ),
);

let next = 0;
const id = (kind: string) => `${kind}:${PRIVATE}:${++next}`;

const chat = Effect.fnUntraced(function* (payload: object = {}, threadId = id("thread")) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${threadId}, ${PRIVATE}, ${PRIVATE}, 'claudeAgent', 'full-access', 'default',
      '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z',
      ${json({
        title: PRIVATE,
        worktreePath: `/${PRIVATE}`,
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        lineage: { parentThreadId: null, relationshipToParent: null },
        ...payload,
      })})
  `;
  return threadId;
});

const message = Effect.fnUntraced(function* (
  threadId: string,
  at: string,
  payload: object = {},
  {
    messageId = id("message"),
    runId = id("run"),
  }: { messageId?: string; runId?: string | null } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (${messageId}, ${threadId}, ${runId}, 'user', 0, ${at}, ${at},
      ${json({ createdBy: "user", creationSource: "web", text: PRIVATE, ...payload })})
  `;
});

const turn = Effect.fnUntraced(function* (
  threadId: string,
  from: string,
  until: string | null,
  {
    instanceId = "claudeAgent",
    driver = "claudeAgent",
    model = "claude-opus-5-5",
    input = 0,
    output = 0,
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const [turnId, runId, attemptId, providerThreadId] = [
    id("turn"),
    id("run"),
    id("attempt"),
    id("provider-thread"),
  ];
  const usage = { usageStatus: "complete", inputTokens: input, outputTokens: output };
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
    ) VALUES (${runId}, ${threadId}, ${next}, ${instanceId}, 'completed', ${from},
      ${json({ modelSelection: { instanceId, model } })}, ${instanceId})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_run_attempts (
      attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id,
      status, payload_json
    ) VALUES (${attemptId}, ${threadId}, ${runId}, 1, 'node', ${instanceId}, ${providerThreadId},
      'completed', '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
      provider_instance_id
    ) VALUES (${providerThreadId}, ${threadId}, ${instanceId}, 'idle', ${from}, '{}', ${driver},
      ${instanceId})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
      started_at, completed_at, payload_json
    ) VALUES (${turnId}, ${threadId}, ${providerThreadId}, 'node', ${attemptId}, 1,
      ${until === null ? "running" : "completed"}, ${from}, ${until},
      ${json({ turnTokenUsage: usage })})
  `;
  return turnId;
});

const item = Effect.fnUntraced(function* (turnId: string, startedAt: string, updatedAt: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, provider_turn_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (${id("item")}, 'thread', ${turnId}, ${next}, 'command_execution', 'completed',
      ${updatedAt}, ${json({ startedAt, command: PRIVATE })})
  `;
});

const question = Effect.fnUntraced(function* (
  turnId: string,
  from: string,
  until: string,
  type = "live",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runtime_requests (
      runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at,
      resolved_at, payload_json
    ) VALUES (${id("request")}, 'thread', 'node', ${turnId}, 'user_input', 'resolved', ${from},
      ${until}, ${json({ responseCapability: { type }, answers: { q: PRIVATE } })})
  `;
});

const subagent = Effect.fnUntraced(function* (
  at: string,
  childThreadId: string | null,
  payload: object = {},
  instanceId = "claudeAgent",
  driver = "claudeAgent",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
      started_at, updated_at, payload_json, driver, provider_instance_id
    ) VALUES (${id("subagent")}, 'thread', 'node', ${instanceId}, ${childThreadId}, 'app_owned',
      'completed', ${at}, ${at},
      ${json({ prompt: PRIVATE, title: PRIVATE, model: "claude-opus-5-5", ...payload })},
      ${driver}, ${instanceId})
  `;
});

const read = (timeZone = NEW_YORK, year = 2026) =>
  Effect.flatMap(WrappedService.WrappedService, (service) => service.read({ year, timeZone }));

describe("WrappedService", () => {
  it.effect("counts what the person wrote, on their own days and hours", () =>
    Effect.gen(function* () {
      const threadId = yield* chat();
      yield* message(threadId, "2026-07-02T03:30:00.000Z"); // July 1, 11:30 PM in summer
      yield* message(threadId, "2026-12-02T03:30:00.000Z", { creationSource: "mobile" }); // 10:30 PM
      yield* message(threadId, "2027-01-01T04:30:00.000Z"); // still December 31, 2026
      yield* message(threadId, "2026-01-01T04:30:00.000Z"); // still 2025
      // None of these did the person write here.
      yield* message(threadId, "2026-07-03T12:00:00.000Z", { createdBy: "agent" });
      yield* message(threadId, "2026-07-03T12:00:00.000Z", { createdBy: "system" });
      yield* message(threadId, "2026-07-03T12:00:00.000Z", { scheduledTaskId: "task" });
      yield* message(threadId, "2026-07-03T12:00:00.000Z", { creationSource: "server" });
      yield* message(threadId, "2026-07-03T12:00:00.000Z", { creationSource: "workflows" });
      yield* message(threadId, "2026-07-03T12:00:00.000Z", { linkedPeer: { linkId: "link" } });
      yield* message(threadId, "2026-07-03T12:00:00.000Z", {}, { messageId: "guest-message-1" });

      const year = yield* read();
      assert.deepEqual(
        year.days.map(({ date, prompts }) => [date, prompts]),
        [
          ["2026-07-01", 1],
          ["2026-12-01", 1],
          ["2026-12-31", 1],
        ],
      );
      assert.equal(year.firstDay, "2026-07-01");
      assert.equal(year.fromPhone, 1);
      assert.equal(year.chats, 1);
      assert.deepEqual([year.hours[22], year.hours[23]], [1, 2]);
      assert.lengthOf(year.hours, 24);
      const utc = yield* read("UTC");
      assert.deepEqual(
        utc.days.map(({ date }) => date),
        ["2026-01-01", "2026-07-02", "2026-12-02"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("leaves a moved chat's history to the computer it came from", () =>
    Effect.gen(function* () {
      const at = "2026-07-02T12:00:00.000Z";
      const movedFrom = (threadId: string, destinationThreadId: string) => ({
        movedFrom: { environmentId: "mac", threadId, destinationThreadId, label: PRIVATE },
      });
      // Left for the other computer: everything in it happened here.
      yield* message(yield* chat({ movedTo: { environmentId: "tower", threadId: "there" } }), at);
      // Came from the other computer: only what was sent after it arrived.
      const arrived = yield* chat(movedFrom("there", "arrived"), "arrived");
      yield* message(arrived, at, {}, { runId: null });
      yield* message(arrived, at);
      // A chat a friend sent over a link is new here, and so is a fork of a chat that arrived.
      yield* message(yield* chat(movedFrom("link:friend", "from-friend"), "from-friend"), at);
      yield* message(yield* chat({ ...movedFrom("there", "arrived"), lineage: fork }), at);
      // A subagent's chat holds a message of the person, but the person did not start that chat.
      const child = { lineage: { parentThreadId: "t", relationshipToParent: "subagent" } };
      yield* message(yield* chat(child), at);

      const year = yield* read();
      assert.equal(year.days[0]?.prompts, 5);
      assert.equal(year.chats, 3);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts turns that began and ended, by program and model", () =>
    Effect.gen(function* () {
      const threadId = yield* chat();
      yield* turn(threadId, "2026-07-02T12:00:00.000Z", "2026-07-02T13:00:00.000Z", {
        input: 900,
        output: 100,
      });
      yield* turn(threadId, "2026-07-02T12:30:00.000Z", "2026-07-02T12:45:00.000Z", {
        instanceId: "claudeAgent_work",
        input: 90,
        output: 10,
      });
      yield* turn(threadId, "2026-07-02T14:00:00.000Z", "2026-07-02T14:15:00.000Z", {
        instanceId: "acpRegistry_kimi",
        driver: "acpRegistry",
        model: "kimi-code/k3.1-pro",
      });
      // An account that was removed since still has its driver on record.
      yield* turn(threadId, "2026-07-02T15:00:00.000Z", "2026-07-02T15:15:00.000Z", {
        instanceId: "codex_old",
        driver: "codex",
        model: "gpt-6.1-sol",
      });
      yield* turn(threadId, "2026-07-02T16:00:00.000Z", null);

      const year = yield* read();
      assert.deepEqual(
        year.models.map(({ provider, model, turns, tokens }) => [provider, model, turns, tokens]),
        [
          ["claudeAgent", "claude-opus-5-5", 2, 1100],
          ["acpRegistry:kimi", "kimi-code/k3.1-pro", 1, 0],
          ["codex", "gpt-6.1-sol", 1, 0],
        ],
      );
      assert.deepInclude(year.days[0]!, { turns: 4, tokens: 1100, peak: 2 });
      assert.equal(year.outputTokens, 110);
      assert.approximately(year.agentHours, 1.75, 1e-6);
      assert.deepEqual(year.peak, { agents: 2, at: "2026-07-02T12:30:00.000Z" });
      assert.deepInclude(year.longest!, {
        at: "2026-07-02T12:00:00.000Z",
        model: "claude-opus-5-5",
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not call it work when an agent waits for an answer or sleeps", () =>
    Effect.gen(function* () {
      const threadId = yield* chat();
      const asked = yield* turn(threadId, "2026-07-02T12:00:00.000Z", "2026-07-02T12:50:00.000Z");
      yield* question(asked, "2026-07-02T12:10:00.000Z", "2026-07-02T12:30:00.000Z");
      // A second question in the same wait takes nothing off twice.
      yield* question(asked, "2026-07-02T12:20:00.000Z", "2026-07-02T12:40:00.000Z");
      // The agent went on working while this one was open.
      yield* question(asked, "2026-07-02T12:40:00.000Z", "2026-07-02T12:50:00.000Z", "message");
      const slept = yield* turn(threadId, "2026-07-03T12:00:00.000Z", "2026-07-03T18:00:00.000Z");
      yield* item(slept, "2026-07-03T12:00:00.000Z", "2026-07-03T12:10:00.000Z");
      // One command ran for two hours: work. Then nothing at all until the turn was stopped.
      yield* item(slept, "2026-07-03T12:10:00.000Z", "2026-07-03T14:10:00.000Z");

      const year = yield* read();
      assert.approximately(year.agentHours, 20 / 60 + 130 / 60, 1e-6);
      assert.approximately(year.longest!.hours, 130 / 60, 1e-6);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts a subagent once, however many tasks it got", () =>
    Effect.gen(function* () {
      yield* subagent("2026-07-02T12:00:00.000Z", "child-1");
      yield* subagent("2026-07-05T12:00:00.000Z", "child-1");
      yield* subagent("2026-07-02T12:00:00.000Z", "remote", {
        remote: { environmentId: "tower" },
        modelSelection: { instanceId: "claudeAgent", model: "claude-fable-5-2" },
      });
      yield* subagent("2026-07-04T12:00:00.000Z", null, {
        remote: { environmentId: "tower", originalTaskId: "first" },
      });
      yield* subagent("2026-07-02T12:00:00.000Z", null, {}, "claudeAgent_work");

      const year = yield* read();
      assert.deepEqual(
        year.days.map(({ date, subagents }) => [date, subagents]),
        [["2026-07-02", 3]],
      );
      assert.deepEqual(
        year.models.map(({ model, subagents }) => [model, subagents]),
        [
          ["claude-opus-5-5", 2],
          ["claude-fable-5-2", 1],
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("tells nothing but numbers, days and model ids", () =>
    Effect.gen(function* () {
      const threadId = yield* chat();
      yield* message(threadId, "2026-07-02T12:00:00.000Z");
      const turnId = yield* turn(threadId, "2026-07-02T12:00:00.000Z", "2026-07-02T15:00:00.000Z");
      yield* question(turnId, "2026-07-02T12:10:00.000Z", "2026-07-02T12:30:00.000Z");
      yield* item(turnId, "2026-07-02T12:00:00.000Z", "2026-07-02T12:10:00.000Z");
      yield* subagent("2026-07-02T12:00:00.000Z", id("child"));
      const year = yield* read();
      assert.equal(year.days[0]?.subagents, 1);
      const sent = json(yield* encodeWrappedYear(year));
      assert.notInclude(sent, PRIVATE);
    }).pipe(Effect.provide(services)),
  );

  it.effect("answers for a computer without chats, and keeps an answer for a minute", () =>
    Effect.gen(function* () {
      const empty = yield* read();
      assert.deepInclude(empty, {
        firstDay: null,
        days: [],
        models: [],
        chats: 0,
        agentHours: 0,
        peak: null,
        longest: null,
      });
      yield* message(yield* chat(), "2026-07-02T12:00:00.000Z");
      yield* TestClock.adjust("50 seconds");
      assert.strictEqual(yield* read(), empty);
      yield* TestClock.adjust("20 seconds");
      assert.equal((yield* read()).chats, 1);
      assert.equal((yield* Effect.flip(read("Mars/Olympus"))).reason, "Unknown time zone.");
    }).pipe(Effect.provide(services)),
  );

  it.effect("survives broken JSON and non-string models in any queried table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goodThread = yield* chat();
      yield* message(goodThread, "2026-07-02T12:00:00.000Z");
      const goodTurn = yield* turn(
        goodThread,
        "2026-07-02T12:00:00.000Z",
        "2026-07-02T14:00:00.000Z",
        { input: 200, output: 50 },
      );
      yield* item(goodTurn, "2026-07-02T12:00:00.000Z", "2026-07-02T12:10:00.000Z");
      yield* question(goodTurn, "2026-07-02T12:10:00.000Z", "2026-07-02T12:20:00.000Z");
      yield* subagent("2026-07-02T12:00:00.000Z", "child-good");

      // Broken JSON in every queried table, plus a non-string model value.
      const brokenThread = id("thread-broken");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (${brokenThread}, ${PRIVATE}, ${PRIVATE}, 'claudeAgent', 'full-access', 'default',
          '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '{')
      `;
      yield* message(brokenThread, "2026-07-02T12:05:00.000Z");
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (${id("msg-broken")}, ${goodThread}, ${id("run")}, 'user', 0,
          '2026-07-02T12:06:00.000Z', '2026-07-02T12:06:00.000Z', '{')
      `;
      const [brokenTurnId, brokenRunId, brokenAttemptId, brokenProviderThreadId] = [
        id("turn-broken"),
        id("run-broken"),
        id("attempt-broken"),
        id("pt-broken"),
      ];
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
        ) VALUES (${brokenRunId}, ${brokenThread}, ${++next}, 'claudeAgent', 'completed',
          '2026-07-02T13:00:00.000Z', '{', 'claudeAgent')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id,
          status, payload_json
        ) VALUES (${brokenAttemptId}, ${brokenThread}, ${brokenRunId}, 1, 'node', 'claudeAgent',
          ${brokenProviderThreadId}, 'completed', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
          provider_instance_id
        ) VALUES (${brokenProviderThreadId}, ${brokenThread}, 'claudeAgent', 'idle',
          '2026-07-02T13:00:00.000Z', '{}', 'claudeAgent', 'claudeAgent')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
          started_at, completed_at, payload_json
        ) VALUES (${brokenTurnId}, ${brokenThread}, ${brokenProviderThreadId}, 'node',
          ${brokenAttemptId}, 1, 'completed', '2026-07-02T13:00:00.000Z',
          '2026-07-02T15:00:00.000Z', '{')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, provider_turn_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (${id("item-broken")}, ${brokenThread}, ${brokenTurnId}, ${++next},
          'command_execution', 'completed', '2026-07-02T13:30:00.000Z', '{')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at,
          resolved_at, payload_json
        ) VALUES (${id("req-broken")}, ${brokenThread}, 'node', ${brokenTurnId}, 'user_input',
          'resolved', '2026-07-02T13:05:00.000Z', '2026-07-02T13:15:00.000Z', '{')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
          started_at, updated_at, payload_json, driver, provider_instance_id
        ) VALUES (${id("sub-broken")}, ${goodThread}, 'node', 'claudeAgent', 'child-broken',
          'app_owned', 'completed', '2026-07-02T12:00:00.000Z', '2026-07-02T12:00:00.000Z', '{',
          'claudeAgent', 'claudeAgent')
      `;
      yield* subagent("2026-07-02T12:00:00.000Z", "child-num-model", { model: 123 });

      const year = yield* read();
      assert.equal(year.days[0]?.prompts, 2);
      assert.equal(year.days[0]?.turns, 2);
      assert.equal(year.days[0]?.subagents, 3);
      assert.equal(year.days[0]?.tokens, 250);
      assert.equal(year.outputTokens, 50);
      assert.equal(year.chats, 2);
      // Encodes cleanly against the wire contract (no non-string model ids or nulls).
      yield* encodeWrappedYear(year);
    }).pipe(Effect.provide(services)),
  );

  it.effect("clamps negative, non-finite, and huge token counts without overflowing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* chat();
      // Day 1: negative tokens must not subtract from valid ones or break schema encoding.
      yield* turn(threadId, "2026-07-02T12:00:00.000Z", "2026-07-02T12:10:00.000Z", {
        input: 200,
        output: 50,
      });
      yield* turn(threadId, "2026-07-02T12:20:00.000Z", "2026-07-02T12:30:00.000Z", {
        input: -500,
        output: -100,
      });
      // Day 2: sums above Number.MAX_SAFE_INTEGER and INT64_MAX must not throw.
      yield* turn(threadId, "2026-07-03T12:00:00.000Z", "2026-07-03T12:10:00.000Z", {
        input: 5_000_000_000_000_000,
        output: 0,
      });
      yield* turn(threadId, "2026-07-03T12:20:00.000Z", "2026-07-03T12:30:00.000Z", {
        input: 5_000_000_000_000_000,
        output: 0,
      });
      const huge1 = yield* turn(threadId, "2026-07-04T12:00:00.000Z", "2026-07-04T12:10:00.000Z");
      const huge2 = yield* turn(threadId, "2026-07-04T12:20:00.000Z", "2026-07-04T12:30:00.000Z");
      const bogus = yield* turn(threadId, "2026-07-05T12:00:00.000Z", "2026-07-05T12:10:00.000Z");
      yield* sql`
        UPDATE orchestration_v2_projection_provider_turns
        SET payload_json = '{"turnTokenUsage":{"inputTokens":5000000000000000000,"outputTokens":0}}'
        WHERE provider_turn_id IN (${huge1}, ${huge2})
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_provider_turns
        SET payload_json = '{"turnTokenUsage":{"inputTokens":1e309,"outputTokens":"bad"}}'
        WHERE provider_turn_id = ${bogus}
      `;

      const year = yield* read();
      assert.deepEqual(
        year.days.map(({ date, tokens }) => [date, tokens]),
        [
          ["2026-07-02", 250],
          ["2026-07-03", 10_000_000_000_000_000],
          ["2026-07-04", 1e19],
          ["2026-07-05", 0],
        ],
      );
      assert.equal(year.outputTokens, 50);
      yield* encodeWrappedYear(year);
    }).pipe(Effect.provide(services)),
  );

  it.effect("handles out-of-order and invalid timestamps without corrupting spans or hours", () =>
    Effect.gen(function* () {
      const threadId = yield* chat();
      // Two valid overlapping turns (1 hour + 1 hour = 2 hours, peak 2 at 12:30).
      const first = yield* turn(threadId, "2026-07-02T12:00:00.000Z", "2026-07-02T13:00:00.000Z");
      yield* turn(threadId, "2026-07-02T12:30:00.000Z", "2026-07-02T13:30:00.000Z");
      // Reversed request times must not subtract time or crash joinPauses.
      yield* question(first, "2026-07-02T12:40:00.000Z", "2026-07-02T12:20:00.000Z");
      // Reversed turn times must not yield negative hours or corrupt spans.
      yield* turn(threadId, "2026-07-02T15:00:00.000Z", "2026-07-02T14:00:00.000Z");
      // Malformed completed_at ('not-a-date' > '2026-...') must not leave a dangling +1 in spans.
      yield* turn(threadId, "2026-07-02T11:00:00.000Z", "not-a-date");
      yield* turn(threadId, "2026-07-02T12:15:00.000Z", "not-a-date");
      // Malformed timestamps that fall inside the string range must not emit null days.
      yield* message(threadId, "2026-bad");
      yield* turn(threadId, "2026-bad", "2026-07-02T12:00:00.000Z");
      yield* subagent("2026-bad", "child-bad-time");

      const year = yield* read();
      assert.deepEqual(year.peak, { agents: 2, at: "2026-07-02T12:30:00.000Z" });
      assert.approximately(year.agentHours, 2, 1e-6);
      assert.deepEqual(
        year.days.map(({ date, peak }) => [date, peak]),
        [["2026-07-02", 2]],
      );
      yield* encodeWrappedYear(year);
    }).pipe(Effect.provide(services)),
  );

  it.effect("canonicalizes timezone cache keys and serializes distinct uncached reads", () =>
    Effect.gen(function* () {
      let active = 0;
      let maxActive = 0;
      const baseSettings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      const tracked = WrappedService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            Layer.succeed(ServerSettings.ServerSettingsService, {
              ...baseSettings,
              getSettings: Effect.gen(function* () {
                active++;
                maxActive = Math.max(maxActive, active);
                yield* Effect.yieldNow;
                const value = yield* baseSettings.getSettings;
                active--;
                return value;
              }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        // Case variants and aliases share one cached read instead of re-scanning SQLite.
        const ny = yield* read("America/New_York");
        const utc = yield* read("UTC");
        yield* message(yield* chat(), "2026-07-02T12:00:00.000Z");
        const lower = yield* read("america/new_york");
        const gmt = yield* read("GMT");
        assert.equal(lower.chats, ny.chats);
        assert.equal(lower.timeZone, "america/new_york");
        assert.equal(gmt.chats, utc.chats);
        assert.equal(gmt.timeZone, "GMT");

        // Out-of-range years fail cleanly without touching the cache.
        assert.equal((yield* Effect.flip(read("UTC", 1999)))._tag, "WrappedReadError");

        // Many concurrent distinct reads run at most one uncached computation at a time.
        maxActive = 0;
        yield* Effect.all(
          [
            read("Europe/Paris", 2022),
            read("Asia/Tokyo", 2023),
            read("Asia/Kolkata", 2024),
            read("America/Chicago", 2025),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(maxActive, 1);
      }).pipe(Effect.provide(tracked));
    }),
  );
});

const fork = { parentThreadId: "arrived", relationshipToParent: "fork" };
