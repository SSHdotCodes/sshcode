import { expect, it } from "@effect/vitest";
import { type MonitorInfo, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { MonitorService } from "../monitors/MonitorService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ApiKeyStore } from "../secrets/ApiKeyStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { readRestartReview } from "./RestartReview.ts";
import { WORKSPACE_PREPARATION_INPUT } from "./workspacePreparation.ts";

const at = (minute: number) => `2026-12-28T06:${String(minute).padStart(2, "0")}:00.000Z`;

const server = (
  monitors: ReadonlyArray<MonitorInfo> = [],
  /** Command lines of jobs, and the tickets of running commands that end with the server. */
  keys: {
    readonly lines?: Readonly<Record<string, string>>;
    readonly ending?: ReadonlyArray<{ readonly thread: ThreadId; readonly ticket: string }>;
  } = {},
) =>
  Layer.mergeAll(
    SqlitePersistence.layerMemory,
    Layer.mock(ProviderSessionManagerV2)({}),
    Layer.mock(MonitorService)({
      hasOpenWork: () => false,
      ownsCwd: () => false,
      canDeliver: () => true,
      listAll: Effect.succeed(monitors),
      commandOf: (monitorId) => keys.lines?.[monitorId],
    }),
    Layer.mock(ApiKeyStore)({
      projectCommands: { endWithServer: () => [...(keys.ending ?? [])] } as never,
    }),
  );

const insertThread = Effect.fnUntraced(function* (id: string, title: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json)
    VALUES (${id}, 'project', ${title}, 'claudeAgent', 'full-access', 'default',
      ${at(0)}, ${at(0)}, '{}')
  `;
});

const insertCommand = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly status?: string;
  readonly minute?: number;
  readonly nativeId?: string;
  readonly payload?: object;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${input.id}, 'thread:a', 'run:a', 1, 'command_execution', ${input.status ?? "running"},
      ${at(0)}, ${JSON.stringify({
        startedAt: at(input.minute ?? 0),
        input: "TOKEN=secret ./train.sh",
        nativeItemRef: { nativeId: input.nativeId ?? input.id },
        ...input.payload,
      })})
  `;
});

const insertRoster = Effect.fnUntraced(function* (tasks: ReadonlyArray<object>) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
    VALUES ('native:a', 'thread:a', 'claudeAgent', 'idle', ${at(0)},
      ${JSON.stringify({ pendingBackgroundTasks: tasks })})
  `;
});

const reviewAt = (minute: number) =>
  TestClock.setTime(Date.parse(at(minute))).pipe(Effect.andThen(readRestartReview));

it.effect("names running commands by their chat, longest first, never by their command line", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "Train  the\nmodel");
    yield* insertCommand({ id: "item:short", minute: 9 });
    yield* insertCommand({ id: "item:long", minute: 1 });
    yield* insertCommand({ id: "item:done", status: "completed" });
    yield* insertCommand({ id: "item:prep", payload: { input: WORKSPACE_PREPARATION_INPUT } });
    const review = yield* reviewAt(10);
    expect(review).toEqual({
      cut: [
        { id: "item:long", name: "Command · Train the model", ranSeconds: 540 },
        { id: "item:short", name: "Command · Train the model", ranSeconds: 60 },
      ],
      kept: [],
    });
  }).pipe(Effect.provide(server())),
);

it.effect("keeps a command's id and age when the agent moves it to the background", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "Train the model");
    yield* insertCommand({ id: "item:moved", minute: 2 });
    const before = yield* reviewAt(5);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items
      SET status = 'completed', payload_json = json_set(payload_json, '$.output',
        'Command running in background with ID: b1x2. Output is being written to: /tmp/b1x2.output')
      WHERE turn_item_id = 'item:moved'
    `;
    yield* insertRoster([
      { taskId: "b1x2", kind: "command", runId: "run:a", description: "./train.sh --all" },
      { taskId: "agent-1", kind: "subagent", runId: "run:a", description: "Look around" },
    ]);
    const after = yield* reviewAt(5);
    expect(after).toEqual(before);
    expect(after.cut).toEqual([
      { id: "item:moved", name: "Command · Train the model", ranSeconds: 180 },
    ]);
  }).pipe(Effect.provide(server())),
);

it.effect("counts a command once, and still lists one whose start it cannot find", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "Train the model");
    yield* insertCommand({ id: "item:codex", nativeId: "call-1", minute: 4 });
    yield* insertRoster([
      { taskId: "call-1", kind: "command", runId: "run:a", description: "x" },
      { taskId: "gone", kind: "command", description: "y" },
    ]);
    expect((yield* reviewAt(5)).cut).toEqual([
      { id: "item:codex", name: "Command · Train the model", ranSeconds: 60 },
      { id: "native:a:gone", name: "Command · Train the model", ranSeconds: 0 },
    ]);
  }).pipe(Effect.provide(server())),
);

it.effect("a native id used in one chat cannot hide another chat's command", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "First");
    yield* insertThread("thread:b", "Second");
    yield* insertCommand({ id: "item:a", nativeId: "call-1" });
    yield* insertRoster([{ taskId: "call-1", kind: "command", runId: "run:b" }]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET thread_id = 'thread:b'`;
    const before = yield* reviewAt(5);
    expect(before.cut.map(({ name }) => name)).toEqual(["Command · First", "Command · Second"]);
    // The provider reuses its short id in the next run, after the listed command ended.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.pendingBackgroundTasks[0].runId', 'run:c')`;
    const after = yield* reviewAt(6);
    expect(after.cut[1]?.id).not.toBe(before.cut[1]?.id);
  }).pipe(Effect.provide(server())),
);

const monitor = (monitorId: string, extra: Partial<MonitorInfo>): MonitorInfo => ({
  monitorId,
  threadId: ThreadId.make("thread:a"),
  description: `Watch ${monitorId}`,
  startedAt: Date.parse(at(0)),
  timeoutMs: null,
  persistent: false,
  ...extra,
});

it.effect("durable jobs go on, watchers stop, and restartable ones are nobody's concern", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "Train the model");
    expect(yield* reviewAt(3)).toEqual({
      cut: [
        { id: "plain", name: "Watch plain · Train the model", ranSeconds: 180 },
        { id: "tail", name: "Watch tail · Train the model", ranSeconds: 120, persistent: true },
      ],
      kept: [
        { id: "job", name: "Watch job · Train the model", ranSeconds: 180 },
        { id: "adopted", name: "Command · Train the model", ranSeconds: 180 },
      ],
    });
  }).pipe(
    Effect.provide(
      server([
        monitor("job", { durable: true }),
        monitor("adopted", { durable: true, adoptedFrom: ["item"], description: "./train.sh" }),
        monitor("plain", {}),
        monitor("tail", { persistent: true, startedAt: Date.parse(at(1)) }),
        monitor("again", { restartable: true }),
        monitor("ending", { state: "stopping" }),
      ]),
    ),
  ),
);

it.effect("a job losing full access is no longer promised across an update", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* insertThread("thread:a", "Training");
    expect((yield* reviewAt(3)).kept).toHaveLength(2);
    yield* sql`UPDATE orchestration_v2_projection_threads SET runtime_mode = 'approval-required' WHERE thread_id = 'thread:a'`;
    const review = yield* reviewAt(4);
    expect(review.kept).toEqual([]);
    expect(review.cut).toEqual([
      { id: "adopted", name: "Command · Training", ranSeconds: 240 },
      { id: "job", name: "Watch job · Training", ranSeconds: 240 },
    ]);
  }).pipe(
    Effect.provide(
      server([
        monitor("adopted", { durable: true, persistent: true, adoptedFrom: ["item"] }),
        monitor("job", { durable: true, persistent: true }),
      ]),
    ),
  ),
);

const TICKET = `41000:${"ab".repeat(32)}`;
const withTicket = (ticket: string) =>
  `sshcode secret project --ticket '${ticket}' -- python3 run.py`;

it.effect("a job that gets its key through the provider's address stops with the server", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "Train the model");
    yield* insertThread("thread:b", "Evals");
    const { cut, kept } = yield* reviewAt(3);
    // Its requests go through this server. The one beside it holds its key and goes on.
    // Without a time limit it still ends some day, so an update may wait for it.
    expect(cut.map(({ id, persistent }) => [id, persistent])).toEqual([
      ["address", undefined],
      ["forever", undefined],
    ]);
    expect(kept.map(({ id }) => id)).toEqual(["itself", "plain", "elsewhere"]);
  }).pipe(
    Effect.provide(
      server(
        [
          monitor("address", { durable: true }),
          monitor("forever", { durable: true, persistent: true }),
          monitor("itself", { durable: true }),
          monitor("plain", { durable: true }),
          monitor("elsewhere", { durable: true, threadId: ThreadId.make("thread:b") }),
        ],
        {
          lines: {
            address: withTicket(TICKET),
            forever: withTicket(TICKET.replace("ab", "cd")),
            itself: withTicket(TICKET.replace("ab", "ef")),
            plain: "python3 run.py",
            elsewhere: withTicket(TICKET),
          },
          ending: [
            { thread: ThreadId.make("thread:a"), ticket: TICKET },
            { thread: ThreadId.make("thread:a"), ticket: TICKET.replace("ab", "cd") },
          ],
        },
      ),
    ),
  ),
);

it.effect("a ticket in no command line counts every job of its chat as one that stops", () =>
  Effect.gen(function* () {
    yield* insertThread("thread:a", "Train the model");
    yield* insertThread("thread:b", "Evals");
    const { cut, kept } = yield* reviewAt(3);
    expect(cut.map(({ id }) => id)).toEqual(["wrapped", "beside"]);
    expect(kept.map(({ id }) => id)).toEqual(["elsewhere"]);
  }).pipe(
    Effect.provide(
      server(
        [
          monitor("wrapped", { durable: true }),
          monitor("beside", { durable: true }),
          monitor("elsewhere", { durable: true, threadId: ThreadId.make("thread:b") }),
        ],
        {
          lines: { wrapped: "./nightly.sh", beside: "python3 run.py", elsewhere: "./nightly.sh" },
          ending: [{ thread: ThreadId.make("thread:a"), ticket: TICKET }],
        },
      ),
    ),
  ),
);
