import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2RpcSchemas,
  type OrchestrationV2ShellSnapshot,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Rpc, RpcGroup } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../../../packages/client-runtime/src/connection/model.ts";
import * as EnvironmentSupervisor from "../../../packages/client-runtime/src/connection/supervisor.ts";
import * as Persistence from "../../../packages/client-runtime/src/platform/persistence.ts";
import type { WsRpcProtocolClient } from "../../../packages/client-runtime/src/rpc/protocol.ts";
import type { RpcSession } from "../../../packages/client-runtime/src/rpc/session.ts";
import {
  type EnvironmentShellState,
  makeEnvironmentShellState,
} from "../../../packages/client-runtime/src/state/shell.ts";
import * as ShellSnapshotLoader from "../../../packages/client-runtime/src/state/shellSnapshotHttp.ts";
import * as ThreadSnapshotLoader from "../../../packages/client-runtime/src/state/threadSnapshotHttp.ts";
import {
  type EnvironmentThreadState,
  makeEnvironmentThreadState,
} from "../../../packages/client-runtime/src/state/threads.ts";
import * as EventLogCompaction from "../src/orchestration-v2/EventLogCompaction.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import { subscribeOrchestrationV2Shell, subscribeOrchestrationV2Thread } from "../src/ws.ts";
import { threadCreated } from "./TransferBudgetV2Fixture.integration.ts";

const provider = ProviderDriverKind.make("codex");

interface HeldRead {
  readonly read: Deferred.Deferred<void>;
  readonly send: Deferred.Deferred<void>;
}

// Real events, SQL projections and stream code; only imports, commands and project lookups are left out.
const makeServer = Effect.fn("deviceSync.makeServer")(function* () {
  const heldRead = yield* Ref.make(Option.none<HeldRead>());
  const persistence = EventSink.layer.pipe(
    Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const management = Layer.unwrap(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      return Layer.mock(ThreadManagementService.ThreadManagementService)({
        ensureLegacyTranscript: () => Effect.void,
        getThreadSnapshot: (id) => projections.getThreadSnapshot(id).pipe(Effect.orDie),
        getThreadSnapshotWindow: (id, options) =>
          projections.getThreadSnapshotWindow(id, options).pipe(Effect.orDie),
        getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
        getShellSnapshot: (options) => projections.getShellSnapshot(options).pipe(Effect.orDie),
        readShellSnapshot: (options) =>
          projections.readShellSnapshot(options).pipe(
            Effect.orDie,
            Effect.map((decode) =>
              decode.pipe(
                Effect.orDie,
                Effect.tap(() =>
                  Ref.getAndSet(heldRead, Option.none()).pipe(
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.void,
                        onSome: (held) =>
                          Deferred.succeed(held.read, undefined).pipe(
                            Effect.andThen(Deferred.await(held.send)),
                          ),
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        streamStoredEventsFrom: (input) =>
          sink.stream({ ...input, bounded: true }).pipe(Stream.orDie),
      });
    }),
  );
  const enrichment = Layer.unwrap(
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<never>();
      return Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        subscribeChanges: PubSub.subscribe(changes),
      });
    }),
  );
  const services = yield* Layer.build(
    management.pipe(
      Layer.provideMerge(ProjectStore.layer),
      Layer.provideMerge(EventLogCompaction.layerCursorMemory()),
      Layer.provideMerge(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provideMerge(enrichment),
      Layer.provideMerge(persistence),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const sink = yield* EventSink.EventSinkV2.pipe(Effect.provideContext(services));
  const connect = RpcTest.makeClient(group).pipe(
    Effect.provide(layerHandlers.pipe(Layer.provide(Layer.succeedContext(services)))),
  );
  return {
    connect,
    write: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => sink.write({ events }),
    /** The next chat list is read at once but sent only when the returned `send` completes. */
    holdNextList: Effect.gen(function* () {
      const held = { read: yield* Deferred.make<void>(), send: yield* Deferred.make<void>() };
      yield* Ref.set(heldRead, Option.some(held));
      return held;
    }),
  };
});
type Server = Effect.Success<ReturnType<typeof makeServer>>;

const group = RpcGroup.make(
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    payload: OrchestrationV2RpcSchemas.subscribeThread.input,
    success: OrchestrationV2RpcSchemas.subscribeThread.output,
    error: OrchestrationV2GetThreadProjectionError,
    stream: true,
  }),
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
    payload: OrchestrationV2RpcSchemas.subscribeShell.input,
    success: OrchestrationV2RpcSchemas.subscribeShell.output,
    error: OrchestrationV2GetShellSnapshotError,
    stream: true,
  }),
);
const layerHandlers = group.toLayer({
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
    Stream.unwrap(subscribeOrchestrationV2Thread(input)),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
    Stream.unwrap(subscribeOrchestrationV2Shell(input)),
});

const target = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("device-sync"),
  label: "Device sync",
  httpBaseUrl: "http://device-sync.invalid",
  wsBaseUrl: "ws://device-sync.invalid",
});
const prepared: PreparedConnection = {
  environmentId: target.environmentId,
  label: target.label,
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: target.wsBaseUrl,
  httpAuthorization: null,
  target,
};

/** What one device keeps on disk; hand it to the next `openDevice` to restart the app. */
const makeDisk = () => ({
  shell: undefined as OrchestrationV2ShellSnapshot | undefined,
  threads: new Map<string, OrchestrationV2ThreadDetailSnapshot>(),
});

/** One device running the real chat list and open-chat state against the server. */
const openDevice = Effect.fn("deviceSync.openDevice")(function* (
  server: Server,
  threadIds: ReadonlyArray<ThreadId>,
  options: { readonly disk?: ReturnType<typeof makeDisk>; readonly repeatsOldFrames?: true } = {},
) {
  const disk = options.disk ?? makeDisk();
  const app = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void));
  const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
  const socket = yield* Ref.make(Option.none<Scope.Closeable>());
  const received = { shell: 0, thread: 0 };
  const wire = <A extends { readonly kind: string }, E, R>(
    scope: keyof typeof received,
    frames: Stream.Stream<A, E, R>,
  ) =>
    frames.pipe(
      Stream.mapAccum(
        () => undefined as A | undefined,
        (previous, frame) => {
          if (frame.kind === "snapshot") received[scope] += 1;
          const old =
            options.repeatsOldFrames && previous?.kind !== "snapshot" ? previous : undefined;
          return [frame, old === undefined ? [frame] : [frame, old]] as const;
        },
      ),
    );

  const sleep = Effect.gen(function* () {
    yield* SubscriptionRef.set(session, Option.none());
    const open = yield* Ref.getAndSet(socket, Option.none());
    if (Option.isSome(open)) yield* Scope.close(open.value, Exit.void);
  });
  const wake = Effect.gen(function* () {
    const scope = yield* Scope.fork(app);
    const rpc = yield* server.connect.pipe(Scope.provide(scope));
    const client = {
      [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (
        input: Parameters<(typeof rpc)[typeof ORCHESTRATION_V2_WS_METHODS.subscribeShell]>[0],
      ) => wire("shell", rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell](input)),
      [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
        input: Parameters<(typeof rpc)[typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread]>[0],
      ) => wire("thread", rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread](input)),
    } as unknown as WsRpcProtocolClient;
    yield* Ref.set(socket, Option.some(scope));
    yield* SubscriptionRef.set(
      session,
      Option.some({
        client,
        initialConfig: Effect.succeed({
          shellResumeCompletionMarker: true,
          threadResumeCompletionMarker: true,
        } as never),
        subscribeServerConfig: (input) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      } satisfies RpcSession),
    );
  });

  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session,
    prepared: yield* SubscriptionRef.make(Option.some(prepared)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.sync(() => Option.fromUndefinedOr(disk.shell)),
    saveShell: (_id, snapshot) =>
      Effect.sync(() => {
        disk.shell = snapshot;
      }),
    loadThread: (_id, threadId) =>
      Effect.sync(() => Option.fromUndefinedOr(disk.threads.get(threadId))),
    saveThread: (_id, snapshot) =>
      Effect.sync(() => {
        disk.threads.set(snapshot.projection.thread.id, snapshot);
      }),
    removeThread: (_id, threadId) =>
      Effect.sync(() => {
        disk.threads.delete(threadId);
      }),
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.provideService(Persistence.EnvironmentCacheStore, cache),
      Effect.provideService(
        ShellSnapshotLoader.ShellSnapshotLoader,
        ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: () => Effect.succeedNone,
        }),
      ),
      Effect.provideService(
        ThreadSnapshotLoader.ThreadSnapshotLoader,
        ThreadSnapshotLoader.ThreadSnapshotLoader.of({
          load: () => Effect.succeed({ _tag: "unavailable" as const }),
        }),
      ),
      Scope.provide(app),
    );
  yield* wake;
  const list = yield* run(makeEnvironmentShellState());
  const chats = new Map<ThreadId, SubscriptionRef.SubscriptionRef<EnvironmentThreadState>>();
  for (const id of threadIds) chats.set(id, yield* run(makeEnvironmentThreadState(id)));

  // Every title the list and the open chat ever showed, to catch a change taken back for a moment.
  const shown: Array<{ readonly place: string; readonly title: string }> = [];
  yield* SubscriptionRef.changes(list).pipe(
    Stream.runForEach((state) =>
      Effect.sync(() => {
        for (const row of rows(state)) shown.push({ place: `list ${row.id}`, title: row.title });
      }),
    ),
    Effect.forkIn(app),
  );
  for (const [id, chat] of chats)
    yield* SubscriptionRef.changes(chat).pipe(
      Stream.runForEach((state) =>
        Effect.sync(() => {
          if (Option.isSome(state.data))
            shown.push({ place: `chat ${id}`, title: state.data.value.thread.title });
        }),
      ),
      Effect.forkIn(app),
    );
  return {
    disk,
    shown,
    /** Whole copies received so far, as opposed to single changes. */
    copies: received,
    sleep,
    wake,
    quit: Scope.close(app, Exit.void),
    /** Waits until the list and every open chat satisfy the test. */
    until: (
      matches: (
        list: EnvironmentShellState,
        chats: ReadonlyArray<EnvironmentThreadState>,
      ) => boolean,
    ) =>
      Stream.mergeAll(
        [list, ...chats.values()].map((ref) =>
          SubscriptionRef.changes(ref as SubscriptionRef.SubscriptionRef<unknown>),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapEffect(() =>
          Effect.all([
            SubscriptionRef.get(list),
            Effect.forEach([...chats.values()], (chat) => SubscriptionRef.get(chat)),
          ]),
        ),
        Stream.filter(([shell, open]) => matches(shell, open)),
        Stream.runHead,
      ),
    view: Effect.gen(function* () {
      const open = yield* Effect.forEach([...chats.values()], (chat) => SubscriptionRef.get(chat));
      return {
        rows: rows(yield* SubscriptionRef.get(list)).toSorted((a, b) => a.id.localeCompare(b.id)),
        chats: open.map((state) => {
          const projection = Option.getOrThrow(state.data);
          return {
            thread: projection.thread,
            runs: projection.runs,
            messages: projection.messages.toSorted((a, b) => a.id.localeCompare(b.id)),
          };
        }),
      };
    }),
  };
});
const rows = (state: EnvironmentShellState) =>
  Option.match(state.snapshot, { onNone: () => [], onSome: (snapshot) => snapshot.threads });

/** Writes the changes a user and an agent make to one chat. Titles count up: "Title 1", "Title 2". */
const makeChat = (server: Server, name: string) => {
  const created = threadCreated(provider, ThreadId.make(name));
  if (created.type !== "thread.created") throw new Error("Expected a created chat");
  let thread: OrchestrationV2AppThread = created.payload;
  let step = 0;
  let titles = 0;
  let replies = 0;
  const at = () => DateTime.add(created.occurredAt, { seconds: ++step });
  const change = (
    type: "thread.metadata-updated" | "thread.pinned" | "thread.unpinned",
    patch: (now: DateTime.Utc) => Partial<OrchestrationV2AppThread>,
  ) =>
    Effect.suspend(() => {
      const now = at();
      thread = { ...thread, ...patch(now), updatedAt: now };
      return server.write([
        {
          id: EventId.make(`${name}:${step}`),
          type,
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
      ]);
    });
  const answer = (pieces: number) => {
    const index = ++replies;
    const now = at();
    const runId = RunId.make(`${name}:run:${index}`);
    const nodeId = NodeId.make(`${name}:node:${index}`);
    const messageId = MessageId.make(`${name}:answer:${index}`);
    const run = {
      id: runId,
      threadId: thread.id,
      ordinal: index,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`${name}:ask:${index}`),
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: "running" as const,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const common = { threadId: thread.id, runId, nodeId, driver: provider, occurredAt: now };
    const id = (part: string) => EventId.make(`${runId}:${part}`);
    const events: OrchestrationV2DomainEvent[] = [
      { ...common, id: id("start"), type: "run.created", payload: run },
      ...Array.from({ length: pieces }, (_, piece): OrchestrationV2DomainEvent => ({
        ...common,
        id: id(String(piece)),
        type: "message.updated",
        payload: {
          id: messageId,
          threadId: thread.id,
          runId,
          nodeId,
          role: "assistant",
          text: "word ".repeat(piece + 1),
          attachments: [],
          streaming: piece + 1 < pieces,
          createdAt: now,
          updatedAt: now,
          createdBy: "agent",
          creationSource: "web",
        },
      })),
      {
        ...common,
        id: id("end"),
        type: "run.updated",
        payload: { ...run, status: "completed", completedAt: now },
      },
    ];
    return events;
  };
  return {
    id: thread.id,
    create: server.write([created]),
    rename: Effect.suspend(() =>
      change("thread.metadata-updated", () => ({ title: `Title ${++titles}` })),
    ),
    pin: Effect.suspend(() => change("thread.pinned", (now) => ({ pinnedAt: now }))),
    unpin: Effect.suspend(() => change("thread.unpinned", () => ({ pinnedAt: null }))),
    /** One answer that streams in several pieces, each its own change. */
    reply: (pieces: number) =>
      Effect.suspend(() =>
        Effect.forEach(answer(pieces), (event) => server.write([event]), { discard: true }),
      ),
    /** Many finished answers in one go. */
    replies: (count: number) =>
      Effect.suspend(() => server.write(Array.from({ length: count }, () => answer(3)).flat())),
    get title() {
      return thread.title;
    },
  };
};
type Chat = ReturnType<typeof makeChat>;

const showsLatest = (chats: ReadonlyArray<Chat>) => {
  const wanted = new Map<string, string>(chats.map((chat) => [chat.id, chat.title]));
  return (list: EnvironmentShellState, open: ReadonlyArray<EnvironmentThreadState>) =>
    chats.every((chat) =>
      rows(list).some((row) => row.id === chat.id && row.title === chat.title),
    ) &&
    open.every(
      ({ data }) =>
        Option.isSome(data) && wanted.get(data.value.thread.id) === data.value.thread.title,
    );
};
/** A device must never go back to a title it has already replaced. */
const assertNeverUndone = (device: Effect.Success<ReturnType<typeof openDevice>>) => {
  const newest = new Map<string, number>();
  for (const { place, title } of device.shown) {
    const number = title.startsWith("Title ") ? Number(title.slice(6)) : 0;
    assert.isAtLeast(number, newest.get(place) ?? 0, `${place} went back to "${title}"`);
    newest.set(place, number);
  }
};

it.live("devices that watched, slept, restarted or just started all agree", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const first = makeChat(server, "first");
    const second = makeChat(server, "second");
    const chats = [first, second];
    const ids = chats.map((chat) => chat.id);
    yield* first.create;
    yield* second.create;
    yield* first.rename;
    yield* second.rename;

    const window = yield* openDevice(server, ids);
    const phone = yield* openDevice(server, ids);
    const closedApp = yield* openDevice(server, ids);
    for (const device of [window, phone, closedApp]) yield* device.until(showsLatest(chats));
    yield* closedApp.quit;

    const flapping = Effect.gen(function* () {
      for (let nap = 0; nap < 5; nap++) {
        yield* phone.sleep;
        yield* first.rename;
        yield* second.reply(3);
        yield* phone.wake;
        yield* second.rename;
      }
    });
    yield* Effect.all(
      [
        flapping,
        first.reply(40),
        Effect.repeat(first.pin.pipe(Effect.andThen(first.unpin)), { times: 5 }),
      ],
      { concurrency: "unbounded" },
    );
    yield* phone.sleep;
    // Too many changes to replay, so the open chat comes back as a new copy.
    yield* second.replies(600);
    const before = phone.copies.thread;
    yield* phone.wake;
    yield* second.pin;
    yield* first.rename;
    yield* second.rename;

    const restarted = yield* openDevice(server, ids, { disk: closedApp.disk });
    const fresh = yield* openDevice(server, ids);
    const devices = { window, phone, restarted, fresh };
    for (const device of Object.values(devices)) yield* device.until(showsLatest(chats));
    assert.isAbove(phone.copies.thread, before);
    const expected = yield* fresh.view;
    assert.isNotNull(expected.rows.find((row) => row.id === second.id)?.pinnedAt);
    for (const [name, device] of Object.entries(devices)) {
      assert.deepEqual(yield* device.view, expected, name);
      assertNeverUndone(device);
    }
  }).pipe(Effect.scoped),
);

it.live("changes that arrive again after newer ones do not take the newer ones back", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const chat = makeChat(server, "repeated");
    yield* chat.create;
    const window = yield* openDevice(server, [chat.id]);
    const repeating = yield* openDevice(server, [chat.id], { repeatsOldFrames: true });
    for (let change = 0; change < 5; change++) {
      yield* chat.rename;
      for (const device of [window, repeating]) yield* device.until(showsLatest([chat]));
    }
    yield* chat.pin;
    const pinned = (list: EnvironmentShellState) => rows(list).some((row) => row.pinnedAt != null);
    for (const device of [window, repeating]) yield* device.until(pinned);
    assert.deepEqual(yield* repeating.view, yield* window.view);
    assertNeverUndone(repeating);
  }).pipe(Effect.scoped),
);

it.live(
  "a chat list read before a rename and sent after it does not bring the old title back",
  () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const chat = makeChat(server, "raced");
      yield* chat.create;
      yield* chat.rename;
      const held = yield* server.holdNextList;
      const phone = yield* openDevice(server, [chat.id]);
      yield* Deferred.await(held.read);
      const window = yield* openDevice(server, [chat.id]);
      yield* window.until(showsLatest([chat]));
      yield* chat.rename;
      yield* chat.pin;
      yield* window.until(showsLatest([chat]));
      yield* Deferred.succeed(held.send, undefined);
      yield* phone.until(showsLatest([chat]));
      yield* chat.rename;
      for (const device of [window, phone]) yield* device.until(showsLatest([chat]));
      assert.deepEqual(yield* phone.view, yield* window.view);
      for (const device of [window, phone]) assertNeverUndone(device);
    }).pipe(Effect.scoped),
);
