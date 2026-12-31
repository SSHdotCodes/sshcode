/**
 * Clients that keep losing their connection while a scenario runs. They follow a chat
 * through the real subscription and the reducer the apps use, resume after the last thing
 * they saw, and must end with the same chat as one that opens it afresh.
 */
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { type OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import { subscribeOrchestrationV2Thread } from "../../ws.ts";
import * as EventLogCompaction from "../EventLogCompaction.ts";
import {
  answerRequests,
  bootServer,
  createProject,
  type CrashPoint,
  describePrompts,
  type FaultServer,
  makeFaultFolder,
  reconnectClients,
} from "./FaultHarness.ts";
import { type FaultScenario, gatesOf, type SweepProblem } from "./FaultSweep.ts";

export interface Client {
  readonly threadId: ThreadId;
  view: OrchestrationV2ThreadProjection | null;
  cursor: number | undefined;
}

/** Follows the chat for this many updates, or until the client has caught up. */
const connect = Effect.fnUntraced(function* (
  server: FaultServer,
  client: Client,
  updates: number | "until caught up",
  legacy = false,
) {
  const items = yield* subscribeOrchestrationV2Thread({
    threadId: client.threadId,
    ...(legacy ? {} : { requestCompletionMarker: true }),
    ...(client.cursor === undefined ? {} : { afterSequence: client.cursor }),
  });
  let left = updates === "until caught up" ? Infinity : updates;
  yield* items.pipe(
    Stream.takeUntil((item) =>
      item.kind === "synchronized" ? updates === "until caught up" : --left <= 0,
    ),
    Stream.runForEach((item) =>
      Effect.sync(() => {
        if (item.kind === "snapshot") {
          client.view = item.projection;
          client.cursor = item.snapshotSequence;
        } else if (item.kind === "event" && item.sequence > (client.cursor ?? 0)) {
          client.view = applyOrchestrationV2ProjectionEvent(client.view, item.event);
          client.cursor = item.sequence;
        }
      }),
    ),
  );
});

const layerStream = (server: FaultServer) =>
  Layer.mergeAll(OrchestrationEventStore.layer, EventLogCompaction.layerCursorMemory()).pipe(
    Layer.provideMerge(Layer.succeedContext(server.context)),
  );

const lists = [
  "runs",
  "attempts",
  "nodes",
  "subagents",
  "providerTurns",
  "runtimeRequests",
  "messages",
  "plans",
  "turnItems",
] as const;

/**
 * The same text for equal rows, whatever the order of their fields. The server keeps a run's
 * `delegatedCompletion` when an older copy of the run is saved, and notes for later forks how
 * long the chat was when a run was undone; no app reads either.
 */
const textOf = (row: unknown) =>
  JSON.stringify(row, (key, value: unknown) =>
    key === "delegatedCompletion" || key === "rolledBackAfterOrdinal"
      ? undefined
      : typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
        : value,
  );

export const differences = (
  seen: OrchestrationV2ThreadProjection,
  now: OrchestrationV2ThreadProjection,
) =>
  lists.flatMap((list) => {
    const byId = (rows: ReadonlyArray<{ readonly id: string }>) =>
      new Map(rows.map((row) => [row.id, textOf(row)]));
    const [old, current] = [byId(seen[list]), byId(now[list])];
    return [...new Set([...old.keys(), ...current.keys()])]
      .filter((id) => old.get(id) !== current.get(id))
      .map(
        (id) =>
          `${now.thread.id}: a returning client has another ${list} ${id}:\n       ${old.get(id)}\n       ${current.get(id)}`,
      );
  });

/**
 * Opens every chat as it appears, and keeps dropping after this many updates and returning.
 * `commits` gets an item whenever the server has saved something.
 */
export const watchChats = (
  server: FaultServer,
  clients: Map<string, Client>,
  commits: Queue.Queue<void>,
  updates: number,
  away: () => Duration.Input = () => "1 second",
  legacy = false,
) =>
  Effect.gen(function* () {
    const following = new Set<string>();
    while (true) {
      const threads = yield* server.sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
      `;
      for (const { thread_id: id } of threads) {
        if (following.has(id)) continue;
        following.add(id);
        const client = clients.get(id) ?? {
          threadId: ThreadId.make(id),
          view: null,
          cursor: undefined,
        };
        clients.set(id, client);
        yield* connect(server, client, updates, legacy).pipe(
          Effect.ignore,
          // Away for a moment, so it misses what happens meanwhile.
          Effect.andThen(Effect.suspend(() => Effect.sleep(away()))),
          Effect.forever,
          Effect.forkScoped({ startImmediately: true }),
        );
      }
      yield* Queue.takeAll(commits);
    }
  }).pipe(Effect.scoped, Effect.provide(layerStream(server)), Effect.ignoreCause);

/** What the clients show once they caught up that one opening the chat afresh does not. */
export const compareClients = Effect.fnUntraced(
  function* (server: FaultServer, clients: Map<string, Client>) {
    const found: Array<string> = [];
    for (const client of clients.values()) {
      const fresh: Client = { threadId: client.threadId, view: null, cursor: undefined };
      yield* connect(server, client, "until caught up");
      yield* connect(server, fresh, "until caught up");
      if (client.view === null || fresh.view === null) found.push(`${client.threadId}: no view`);
      else found.push(...differences(client.view, fresh.view));
    }
    return found;
  },
  (effect, server) => Effect.provide(effect, layerStream(server)),
);

/**
 * Kills the server at the picked commits while clients that drop after a few updates watch
 * every chat. They come back to the restarted server with what they last saw.
 */
export const sweepClients = Effect.fn("sweepClients")(function* (
  scenario: FaultScenario,
  options: { readonly pick?: (index: number) => boolean } = {},
) {
  const folder = yield* makeFaultFolder;
  const problems: Array<SweepProblem> = [];
  let crashed = 1;
  let total = 0;
  /** At `Infinity` nothing is killed, and the commits are counted. */
  const run = Effect.fnUntraced(function* (index: number) {
    const updates = index === Infinity ? 2 : 1 + (index % 4);
    const clients = new Map<string, Client>();
    const commits = yield* Queue.unbounded<void>();
    const reached = yield* Deferred.make<void>();
    let count = 0;
    const onCommit = () => {
      if (count++ === index) Deferred.doneUnsafe(reached, Exit.void);
      Queue.offerUnsafe(commits, undefined);
    };
    const watch = (server: FaultServer) => watchChats(server, clients, commits, updates);
    const check = Effect.fnUntraced(function* (server: FaultServer) {
      const found = yield* compareClients(server, clients);
      if (found.length > 0)
        problems.push({
          scenario: scenario.name,
          point: index === Infinity ? -1 : index,
          committed: `clients dropped after ${updates} updates`,
          problems: found,
          prompts: describePrompts(server.world.state),
        });
    });
    const base = { folder, jobs: scenario.jobs, settings: scenario.settings, onCommit };
    const crash: CrashPoint | undefined = yield* Effect.gen(function* () {
      const server = yield* bootServer(base);
      const watching = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(watching, exit));
      yield* watch(server).pipe(Effect.forkIn(watching, { startImmediately: true }));
      const ended = yield* createProject(server).pipe(
        Effect.andThen(scenario.drive(server)),
        Effect.andThen(server.settle()),
        Effect.as(true),
        Effect.raceFirst(Effect.as(Deferred.await(reached), false)),
      );
      yield* Scope.close(watching, Exit.void);
      if (!ended) return yield* server.kill;
      if (index === Infinity) total = count;
      yield* check(server);
      return undefined;
    }).pipe(Effect.scoped, Effect.orDie);
    if (crash === undefined) return;
    yield* Effect.gen(function* () {
      const server = yield* bootServer({ ...base, from: crash, openGates: gatesOf(scenario) });
      const watching = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(watching, exit));
      yield* watch(server).pipe(Effect.forkIn(watching, { startImmediately: true }));
      yield* createProject(server);
      yield* reconnectClients(server);
      if (scenario.afterRestart !== undefined) yield* scenario.afterRestart(server);
      do yield* server.settle(5);
      while ((yield* answerRequests(server)) > 0);
      yield* server.settle();
      yield* Scope.close(watching, Exit.void);
      yield* check(server);
    }).pipe(Effect.scoped, Effect.orDie);
  });
  yield* run(Infinity);
  // The first two commits create the project and the chat.
  for (let index = 2; index < total; index++) {
    if (options.pick?.(index) === false) continue;
    crashed += 1;
    yield* run(index);
  }
  return { commits: total, crashed, found: problems };
});
