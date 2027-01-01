import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ORCHESTRATION_V2_WS_METHODS,
  WorkflowId,
  EnvironmentAuthorizationError,
  EnvironmentId,
  SideChatId,
  ThreadId,
  type SideChatState,
  type RelayClientInstallProgressEvent,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClient, RpcClientError, RpcSerialization } from "effect/rpc";

import { ConnectionTimings, MOBILE_CONNECTION_TIMINGS } from "../connection/timings.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcSession from "../rpc/session.ts";
import { makeWsRpcProtocolClient, type WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  EnvironmentRpcLabel,
  EnvironmentRpcRequestObserver,
  request,
  requestGuarded,
  runGitActionGuarded,
  RpcPermissionGuard,
  runStream,
  subscribe,
  subscribeDynamic,
  subscribeDynamicWithSession,
} from "./client.ts";
import { sendConnectedCommand } from "./pendingSend.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INSTALL_CHECKING: RelayClientInstallProgressEvent = {
  type: "progress",
  stage: "checking",
};
const INSTALL_DOWNLOADING: RelayClientInstallProgressEvent = {
  type: "progress",
  stage: "downloading",
};

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

const socketLost = new RpcClientError.RpcClientError({
  reason: new RpcClientError.RpcClientDefect({ message: "socket closed", cause: undefined }),
});

const makeHarness = Effect.fn("TestEnvironmentRpc.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE);
  const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const retryCount = yield* Ref.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: activeSession,
    openingSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return {
    activeSession,
    openingSession,
    retryCount,
    supervisor,
  };
});

const lifecycleMigrationEvent = (sequence: number): ServerLifecycleStreamEvent => ({
  version: 1,
  sequence,
  type: "legacyThreadMigration",
  payload: {
    status: "running",
    totalThreadCount: sequence,
  },
});

const makeSocketBackedProtocolClient = Effect.fn(
  "TestEnvironmentRpc.makeSocketBackedProtocolClient",
)(function* () {
  const inbound = yield* Queue.unbounded<string>();
  const outbound = yield* Queue.unbounded<string>();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const writeChunk = (chunk: string | Uint8Array | Socket.CloseEvent) =>
    chunk instanceof Socket.CloseEvent
      ? Effect.void
      : Queue.offer(outbound, typeof chunk === "string" ? chunk : decoder.decode(chunk)).pipe(
          Effect.asVoid,
        );
  const socket = Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Queue.take(inbound).pipe(Effect.map((frame) => [encoder.encode(frame)] as const)),
    }),
    writer: Effect.succeed({
      write: writeChunk,
      writeAll: (chunks) => Effect.forEach(chunks, writeChunk, { discard: true }),
    }),
  });
  const protocolLayer = Layer.effect(
    RpcClient.Protocol,
    RpcClient.makeProtocolSocket({
      pingTimeout: Duration.infinity,
      retryTransientErrors: false,
      retryPolicy: Schedule.recurs(0),
    }),
  ).pipe(
    Layer.provide(Layer.mergeAll(Layer.succeed(Socket.Socket, socket), RpcSerialization.layerJson)),
  );
  const protocolContext = yield* Layer.build(protocolLayer);
  const rawClient = yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocolContext));
  const client = rawClient as unknown as WsRpcProtocolClient;
  const takeSentMessage = () =>
    Queue.take(outbound).pipe(Effect.map((raw) => JSON.parse(raw) as Record<string, unknown>));
  const pushServerMessage = (message: Record<string, unknown>) =>
    Queue.offer(inbound, JSON.stringify(message)).pipe(Effect.asVoid);
  return {
    client,
    takeSentMessage,
    pushServerMessage,
  };
});

describe("edits on an older computer", () => {
  const threadId = ThreadId.make("chat");
  const workflowId = WorkflowId.make("drawing");
  const archivedAt = DateTime.makeUnsafe(2000);
  const bot = { id: "bot", name: "Today", personality: "Brief", threadId };
  const writes = ({
    checkedEdits = false,
    empty = false,
    restored = false,
    offline = false,
  } = {}) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const sent: unknown[] = [];
      const write = (value: unknown) =>
        Effect.sync(() => {
          sent.push(value);
        });
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: () =>
          Effect.succeed({
            archivedAt: restored ? null : archivedAt,
            settledAt: DateTime.makeUnsafe(3000),
            deletedAt: null,
          }),
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: write,
        [WS_METHODS.serverGetSettings]: () =>
          offline ? Effect.fail(socketLost) : Effect.succeed({ bots: { list: [bot] } }),
        [WS_METHODS.botsMutate]: write,
        [WS_METHODS.workflowsSubscribe]: () =>
          offline
            ? Stream.fail(socketLost)
            : empty
              ? Stream.empty
              : Stream.make({ workflows: [{ id: workflowId, updatedAt: "today" }] }),
        [WS_METHODS.workflowsMutate]: write,
        [WS_METHODS.workflowsStart]: write,
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        harness.activeSession,
        Option.some({
          ...session(client),
          initialConfig: Effect.succeed({
            environment: { capabilities: checkedEdits ? { checkedEdits } : {} },
          } as never),
        }),
      );
      const run = <A, E>(
        effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
      ) =>
        effect.pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
      return { sent, run };
    });
  const archive = (expectedArchivedAt: DateTime.Utc, type: "thread.delete" | "thread.unarchive") =>
    requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      type,
      commandId: CommandId.make("command"),
      threadId,
      expectedArchivedAt,
    });
  const remove = (expectedUpdatedAt: string) =>
    requestGuarded(WS_METHODS.workflowsMutate, {
      type: "delete",
      id: workflowId,
      expectedUpdatedAt,
    });

  it.effect("does not undo a later settlement on an older computer", () =>
    Effect.gen(function* () {
      const { run, sent } = yield* writes({ checkedEdits: true, restored: true });
      const undo = (at: number, id = "undo") =>
        requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "thread.unsettle",
          threadId,
          commandId: CommandId.make(id),
          reason: "user",
          expectedSettledAt: DateTime.makeUnsafe(at),
        });
      expect((yield* run(Effect.flip(undo(1000)))).message).toContain("changed");
      expect(sent).toHaveLength(0);
      yield* run(undo(3000));
      expect(sent).toHaveLength(1);
    }),
  );

  it.effect(
    "refuses a fresh settle Undo when another window already unsettled on an older computer, while allowing a replay",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const sent: string[] = [];
        let settledAt: DateTime.Utc | null = null;
        yield* SubscriptionRef.set(
          harness.activeSession,
          Option.some({
            ...session({
              [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: () =>
                Effect.succeed({ archivedAt: null, settledAt, deletedAt: null }),
              [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: { commandId: string }) =>
                Effect.sync(() => {
                  sent.push(command.commandId);
                  settledAt = null;
                  return { sequence: sent.length };
                }),
            } as unknown as WsRpcProtocolClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: { checkedEdits: true } },
            } as never),
          }),
        );
        const run = <A, E>(
          effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) =>
          effect.pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          );
        const undo = (id: string) =>
          requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: "thread.unsettle",
            threadId,
            commandId: CommandId.make(id),
            reason: "user",
            expectedSettledAt: DateTime.makeUnsafe(3000),
          });
        // Chat was already unsettled elsewhere -> refuse fresh Undo so pin/snooze are not restored.
        expect((yield* run(Effect.flip(undo("undo-fresh")))).message).toContain("changed");
        expect(sent).toEqual([]);
        // Now settle at 3000, send Undo once, and simulate a replay after the server already applied it.
        settledAt = DateTime.makeUnsafe(3000);
        yield* run(undo("undo-replay"));
        expect(settledAt).toBeNull();
        yield* run(undo("undo-replay"));
        expect(sent).toEqual(["undo-replay", "undo-replay"]);
      }),
  );

  it.effect("a later archive cannot be deleted or restored by an earlier menu", () =>
    Effect.gen(function* () {
      const { run, sent } = yield* writes();
      for (const type of ["thread.delete", "thread.unarchive"] as const) {
        const failure = yield* run(Effect.flip(archive(DateTime.makeUnsafe(1000), type)));
        expect(failure.message).toContain("archive");
      }
      expect(sent).toEqual([]);
      yield* run(archive(archivedAt, "thread.delete"));
      expect(sent).toHaveLength(1);
    }),
  );

  it.effect(
    "checks a bot's home and the words being edited, including a retry after a lost reply",
    () =>
      Effect.gen(function* () {
        const { run, sent } = yield* writes();
        for (const input of [
          { type: "delete", botId: bot.id, expectedName: "Yesterday" },
          { type: "delete", botId: bot.id, expectedThreadId: ThreadId.make("old") },
          { type: "update", botId: bot.id, name: "New", expectedName: "Yesterday" },
          { type: "update", botId: bot.id, personality: "New", expectedPersonality: "Old" },
        ] as const) {
          const failure = yield* run(Effect.flip(requestGuarded(WS_METHODS.botsMutate, input)));
          expect(failure.message).toContain("bot changed");
        }
        expect(sent).toEqual([]);
        yield* run(
          requestGuarded(WS_METHODS.botsMutate, {
            type: "update",
            botId: bot.id,
            name: bot.name,
            expectedName: "Yesterday",
          }),
        );
        expect(sent).toHaveLength(1);
        yield* run(
          requestGuarded(WS_METHODS.botsMutate, {
            type: "update",
            botId: bot.id,
            name: `  ${bot.name} `,
            personality: ` ${bot.personality}\n`,
            expectedName: "Yesterday",
            expectedPersonality: "Old",
          }),
        );
        expect(sent).toHaveLength(2);
      }),
  );

  it.effect(
    "returns the workflow conflict before a stale save, delete or start reaches the server",
    () =>
      Effect.gen(function* () {
        const { run, sent } = yield* writes();
        const expectedUpdatedAt = "yesterday";
        const workflow = {
          version: 1,
          id: workflowId,
          name: "Mine",
          description: "",
          nodes: [],
          edges: [],
          rootNodeId: null,
          createdAt: "then",
          updatedAt: "now",
        } as const;
        for (const action of [
          remove(expectedUpdatedAt),
          requestGuarded(WS_METHODS.workflowsMutate, { type: "save", workflow, expectedUpdatedAt }),
          requestGuarded(WS_METHODS.workflowsStart, { workflowId, expectedUpdatedAt, task: "Go" }),
        ]) {
          expect(yield* run(Effect.flip(Effect.asVoid(action)))).toMatchObject({ changed: true });
        }
        expect(sent).toEqual([]);
        yield* run(remove("today"));
        yield* run(requestGuarded(WS_METHODS.workflowsMutate, { type: "save", workflow }));
        expect(sent).toHaveLength(2);
      }),
  );

  it.effect(
    "never writes after a failed check, and lets newer computers make their own check",
    () =>
      Effect.gen(function* () {
        const old = yield* writes({ empty: true });
        yield* old.run(Effect.flip(remove("today")));
        expect(old.sent).toEqual([]);
        const current = yield* writes({ checkedEdits: true, empty: true });
        yield* current.run(remove("yesterday"));
        expect(current.sent).toHaveLength(1);
      }),
  );

  it.effect.each(["thread.delete", "thread.unarchive"] as const)(
    "replays %s with the same ID when the first answer was lost",
    (type) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const sent: string[] = [];
        const connection = (applied: boolean): RpcSession.RpcSession => ({
          ...session({
            [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: () =>
              Effect.succeed({
                archivedAt: applied && type === "thread.unarchive" ? null : archivedAt,
                deletedAt: applied && type === "thread.delete" ? DateTime.makeUnsafe(3000) : null,
              }),
            [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: { commandId: string }) => {
              sent.push(command.commandId);
              return applied
                ? Effect.succeed({ sequence: 1 })
                : SubscriptionRef.set(harness.activeSession, Option.some(connection(true))).pipe(
                    Effect.andThen(Effect.fail(socketLost)),
                  );
            },
          } as unknown as WsRpcProtocolClient),
          initialConfig: Effect.succeed({ environment: { capabilities: {} } } as never),
        });
        yield* SubscriptionRef.set(harness.activeSession, Option.some(connection(false)));
        const reply = yield* sendConnectedCommand(archive(archivedAt, type)).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
        expect(reply.sequence).toBe(1);
        expect(sent).toEqual(["command", "command"]);
      }),
  );

  it.effect.each(["drop", "timeout"] as const)(
    "includes the archive check in the send and recovers after a %s",
    (problem) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const events: string[] = [];
        const initialConfig = Effect.succeed({ environment: { capabilities: {} } } as never);
        const replacement = {
          ...session({
            [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: () =>
              Effect.sync(() => {
                events.push("recheck");
                return { archivedAt, deletedAt: null };
              }),
            [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () =>
              Effect.sync(() => {
                events.push("sent");
                return { sequence: 1 };
              }),
          } as unknown as WsRpcProtocolClient),
          initialConfig,
        };
        const first = {
          ...session({
            [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: () =>
              Effect.gen(function* () {
                events.push("check");
                yield* SubscriptionRef.set(harness.activeSession, Option.some(replacement));
                return yield* problem === "timeout" ? Effect.never : Effect.fail(socketLost);
              }),
          } as unknown as WsRpcProtocolClient),
          initialConfig,
        };
        yield* SubscriptionRef.set(harness.activeSession, Option.some(first));
        const fiber = yield* sendConnectedCommand(archive(archivedAt, "thread.delete")).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provideService(EnvironmentRpcRequestObserver, {
            observe: () =>
              Effect.sync(() => {
                events.push("start");
                return Effect.sync(() => {
                  events.push("finish");
                });
              }),
          }),
          Effect.forkChild,
        );
        yield* TestClock.adjust("11 seconds");
        expect(fiber.pollUnsafe()).toBeDefined();
        expect((yield* Fiber.join(fiber)).sequence).toBe(1);
        expect(events).toEqual(["start", "check", "finish", "start", "recheck", "sent", "finish"]);
      }),
  );

  it.effect("keeps transport errors when checking a bot or workflow before a write", () =>
    Effect.gen(function* () {
      const { run, sent } = yield* writes({ offline: true });
      const edit = requestGuarded(WS_METHODS.botsMutate, {
        type: "delete",
        botId: bot.id,
        expectedName: bot.name,
      });
      expect(yield* run(Effect.flip(edit))).toBe(socketLost);
      expect(yield* run(Effect.flip(remove("today")))).toBe(socketLost);
      expect(sent).toEqual([]);
    }),
  );

  it.effect("does not delete a chat that is back out of the archive", () =>
    Effect.gen(function* () {
      const { run, sent } = yield* writes({ restored: true });
      yield* run(Effect.flip(archive(archivedAt, "thread.delete")));
      expect(sent).toEqual([]);
    }),
  );
});

describe("commit review on an older computer", () => {
  const commit = (
    paths: string[],
    reviewedPaths: string[],
    merging = false,
    filePaths?: string[],
  ) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const sent: unknown[] = [];
      const client = {
        [WS_METHODS.vcsRefreshStatus]: () =>
          Effect.succeed({
            workingTree: { files: paths.map((path) => ({ path, insertions: 0, deletions: 1 })) },
            ...(merging ? { unfinishedWork: { kind: "merge" } } : {}),
          }),
        [WS_METHODS.gitRunStackedAction]: (input: unknown) => {
          sent.push(input);
          return Stream.empty;
        },
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        harness.activeSession,
        Option.some({
          ...session(client),
          initialConfig: Effect.succeed({ environment: { capabilities: {} } } as never),
        }),
      );
      const result = yield* runGitActionGuarded({
        actionId: "once",
        action: "commit",
        cwd: "/folder",
        reviewedPaths,
        ...(filePaths ? { filePaths } : {}),
      }).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.result,
      );
      return { result, sent };
    });

  it.effect("refuses an extra path before starting Git", () =>
    Effect.gen(function* () {
      const { result, sent } = yield* commit(["one", "two"], ["one"]);
      expect(result._tag).toBe("Failure");
      expect(sent).toHaveLength(0);
    }),
  );

  it.effect("keeps a staged deletion out of a selection and keeps a merge whole", () =>
    Effect.gen(function* () {
      const paths = ["one", "two/"];
      const regular = yield* commit(paths, paths);
      // An old Git server stages a selected path from disk even after git rm --cached.
      expect(regular.sent).toHaveLength(1);
      expect(regular.sent[0]).not.toHaveProperty("filePaths");
      const selected = yield* commit([...paths, "unchecked"], paths, false, paths);
      expect(selected.sent).toMatchObject([{ filePaths: paths }]);
      const merge = yield* commit(paths, paths, true);
      expect(merge.sent).toHaveLength(1);
      expect(merge.sent[0]).not.toHaveProperty("filePaths");
      const empty = yield* commit([], [], true);
      expect(empty.sent).toHaveLength(0);
    }),
  );
});

describe("environment RPC", () => {
  it.effect(
    "says which of two computers named alike was disconnected at the time of the request",
    () =>
      Effect.gen(function* () {
        const { supervisor } = yield* makeHarness();
        const command = request(WS_METHODS.cloudGetRelayClientStatus, {});
        for (const action of [command, sendConnectedCommand(command)]) {
          const failure = yield* action.pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(EnvironmentRpcLabel, (id) =>
              Effect.succeed(id === TARGET.environmentId ? "Studio 2" : "Studio"),
            ),
            Effect.flip,
          );
          expect(failure).toMatchObject({
            environmentId: TARGET.environmentId,
            message: "Studio 2 was not connected.",
          });
        }
      }),
  );

  it.effect("keeps desktop acknowledgment waits unchanged", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const started = yield* Deferred.make<void>();
      const active = session({
        [WS_METHODS.sideChatOpen]: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      } as unknown as WsRpcProtocolClient);
      yield* SubscriptionRef.set(harness.activeSession, Option.some(active));
      const fiber = yield* requestGuarded(WS_METHODS.sideChatOpen, {
        threadId: ThreadId.make("thread"),
        prompt: "question",
        messageId: "stable-id",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("60 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(yield* Ref.get(harness.retryCount)).toBe(0);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("releases an unacknowledged mobile send and probes the connection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Ref.make(false);
      const active = session({
        [WS_METHODS.sideChatOpen]: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Ref.set(interrupted, true)),
          ),
      } as unknown as WsRpcProtocolClient);
      yield* SubscriptionRef.set(harness.activeSession, Option.some(active));
      const fiber = yield* requestGuarded(WS_METHODS.sideChatOpen, {
        threadId: ThreadId.make("thread"),
        prompt: "question",
        messageId: "stable-id",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("30 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result._tag === "Failure" && result.failure._tag).toBe(
        "EnvironmentRpcUnavailableError",
      );
      expect(yield* Ref.get(interrupted)).toBe(true);
      expect(yield* Ref.get(harness.retryCount)).toBe(1);
    }),
  );

  it.effect(
    "recovers a side answer by thread on a new socket without re-sending the question",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("side-thread");
        const running: SideChatState = {
          sideChatId: SideChatId.make("side-chat"),
          threadId,
          kind: "btw",
          status: "running",
          error: null,
          messages: [
            { id: "question", role: "user", text: "question", status: "complete", activities: [] },
            {
              id: "answer",
              role: "assistant",
              text: "partial",
              status: "streaming",
              activities: [],
            },
          ],
        };
        const complete: SideChatState = {
          ...running,
          status: "idle",
          messages: [
            running.messages[0]!,
            { ...running.messages[1]!, text: "complete answer", status: "complete" },
          ],
        };
        const observed = yield* Deferred.make<void>();
        const inputs: Array<unknown> = [];
        const client = (value: SideChatState) =>
          ({
            [WS_METHODS.sideChatSubscribe]: (input: unknown) => {
              inputs.push(input);
              return Stream.succeed(value).pipe(Stream.concat(Stream.never));
            },
          }) as unknown as WsRpcProtocolClient;
        const { activeSession, supervisor } = yield* makeHarness();
        const received = yield* subscribe(WS_METHODS.sideChatSubscribe, { threadId }).pipe(
          Stream.tap(() => Deferred.succeed(observed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* SubscriptionRef.set(activeSession, Option.some(session(client(running))));
        yield* Deferred.await(observed);
        yield* SubscriptionRef.set(activeSession, Option.none());
        yield* SubscriptionRef.set(activeSession, Option.some(session(client(complete))));
        expect(yield* Fiber.join(received)).toEqual([running, complete]);
        expect(inputs).toEqual([{ threadId }, { threadId }]);
      }),
  );

  it.effect("reuses the session config stream instead of opening a duplicate subscription", () =>
    Effect.gen(function* () {
      const event: ServerConfigStreamEvent = {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: DEFAULT_SERVER_SETTINGS },
      };
      let duplicateSubscriptions = 0;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => {
          duplicateSubscriptions += 1;
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          subscribeServerConfig: () => Stream.succeed(event),
        }),
      );

      const received = yield* subscribe(WS_METHODS.subscribeServerConfig, {}).pipe(
        Stream.runHead,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );

      expect(received).toEqual(Option.some(event));
      expect(duplicateSubscriptions).toBe(0);
    }),
  );

  it.effect("observes unary requests until they complete", () =>
    Effect.gen(function* () {
      const observations: string[] = [];
      const client = {
        [WS_METHODS.cloudGetRelayClientStatus]: () =>
          Effect.succeed({ status: "available", version: "2026.6.0" }),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));

      const result = yield* request(WS_METHODS.cloudGetRelayClientStatus, {}).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(
          EnvironmentRpcRequestObserver,
          EnvironmentRpcRequestObserver.of({
            observe: ({ environmentId, method }) =>
              Effect.sync(() => {
                observations.push(`start:${environmentId}:${method}`);
                return Effect.sync(() => {
                  observations.push(`finish:${environmentId}:${method}`);
                });
              }),
          }),
        ),
      );

      expect(result).toEqual({ status: "available", version: "2026.6.0" });
      expect(observations).toEqual([
        `start:${TARGET.environmentId}:${WS_METHODS.cloudGetRelayClientStatus}`,
        `finish:${TARGET.environmentId}:${WS_METHODS.cloudGetRelayClientStatus}`,
      ]);
    }),
  );

  it.effect("binds finite streaming commands to one active session", () =>
    Effect.gen(function* () {
      const firstEvents = yield* Queue.unbounded<RelayClientInstallProgressEvent>();
      const secondEvents = yield* Queue.unbounded<RelayClientInstallProgressEvent>();
      const firstClient = {
        [WS_METHODS.cloudInstallRelayClient]: () => Stream.fromQueue(firstEvents),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.cloudInstallRelayClient]: () => Stream.fromQueue(secondEvents),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const resultFiber = yield* runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      yield* Queue.offer(firstEvents, INSTALL_CHECKING);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* Queue.offer(secondEvents, INSTALL_DOWNLOADING);
      yield* Queue.offer(firstEvents, INSTALL_DOWNLOADING);

      expect(yield* Fiber.join(resultFiber)).toEqual([INSTALL_CHECKING, INSTALL_DOWNLOADING]);
    }),
  );

  it.effect("switches durable subscriptions when the supervisor replaces the session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("first");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();
      const awaitSubscriptions = Effect.fn("TestEnvironmentRpc.awaitSubscriptions")(function* (
        count: number,
      ) {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (subscriptions.length >= count) {
            return;
          }
          yield* Effect.yieldNow;
        }
        return yield* Effect.die(new Error(`Expected ${count} durable subscriptions.`));
      });

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      yield* awaitSubscriptions(1);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* awaitSubscriptions(2);
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps the producer session on an old value buffered across a session switch", () =>
    Effect.gen(function* () {
      const firstSubscribed = yield* Deferred.make<void>();
      const secondSubscribed = yield* Deferred.make<void>();
      const firstValueBlocked = yield* Deferred.make<void>();
      const releaseFirstValue = yield* Deferred.make<void>();
      const firstValue = { source: "first", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const bufferedFirstValue = {
        source: "first",
        index: 2,
      } as unknown as ServerLifecycleStreamEvent;
      const secondValue = { source: "second", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const firstClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromIterable([firstValue, bufferedFirstValue])),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(secondSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(secondValue)),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const firstSession = session(firstClient);
      const secondSession = session(secondClient);
      const { activeSession, supervisor } = yield* makeHarness();

      const resultFiber = yield* subscribeDynamicWithSession(
        WS_METHODS.subscribeServerLifecycle,
        () => Effect.succeed({}),
      ).pipe(
        Stream.mapEffect(([producerSession, value]) =>
          value === firstValue
            ? Deferred.succeed(firstValueBlocked, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstValue)),
                Effect.as([producerSession, value] as const),
              )
            : Effect.succeed([producerSession, value] as const),
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      yield* SubscriptionRef.set(activeSession, Option.some(firstSession));
      yield* Deferred.await(firstSubscribed);
      yield* Deferred.await(firstValueBlocked);
      yield* SubscriptionRef.set(activeSession, Option.some(secondSession));
      yield* Deferred.await(secondSubscribed);
      yield* Deferred.succeed(releaseFirstValue, undefined);

      const result = yield* Fiber.join(resultFiber);
      expect(result).toEqual([
        [firstSession, firstValue],
        [firstSession, bufferedFirstValue],
        [secondSession, secondValue],
      ]);
    }),
  );

  it.effect("keeps durable subscriptions alive across a transport failure and new session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("first");
          return Stream.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      for (let attempt = 0; attempt < 100 && subscriptions.length < 1; attempt += 1) {
        yield* Effect.yieldNow;
      }
      yield* SubscriptionRef.set(activeSession, Option.none());
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));

      for (let attempt = 0; attempt < 100 && subscriptions.length < 2; attempt += 1) {
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("starts a subscription again after its stream was cut off from the other side", () =>
    Effect.gen(function* () {
      let subscriptions = 0;
      const events = [INSTALL_CHECKING, INSTALL_DOWNLOADING];
      const observed = yield* Queue.unbounded<unknown>();
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () =>
          Stream.suspend(() => {
            subscriptions += 1;
            const event = Stream.succeed(events[subscriptions - 1]);
            // What a stream ended by a server that is closing its feed fails with.
            return subscriptions === 1
              ? event.pipe(Stream.concat(Stream.failCause(Cause.interrupt(5))))
              : event.pipe(Stream.concat(Stream.never));
          }),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const fiber = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runForEach((event) => Queue.offer(observed, event)),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild({ startImmediately: true }),
      );
      expect(yield* Queue.take(observed)).toEqual(INSTALL_CHECKING);
      yield* TestClock.adjust("249 millis");
      expect(subscriptions).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.take(observed)).toEqual(INSTALL_DOWNLOADING);
      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust("1 minute");
      expect(subscriptions).toBe(2);
    }),
  );

  it.effect("surfaces domain subscription failures without reconnecting", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () => Stream.fail(domainError),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const error = yield* subscribe(WS_METHODS.subscribeTerminalEvents, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );

      expect(error).toBe(domainError);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps handled domain failures dormant until a replacement session arrives", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const subscriptions: string[] = [];
      const observedFailures: Error[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("first");
          return Stream.fail(domainError);
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: (cause) =>
            Effect.sync(() => {
              observedFailures.push(Cause.squash(cause) as Error);
            }),
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      for (let attempt = 0; attempt < 100 && observedFailures.length < 1; attempt += 1) {
        yield* Effect.yieldNow;
      }

      expect(subscriptions).toEqual(["first"]);
      expect(observedFailures).toEqual([domainError]);

      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      for (let attempt = 0; attempt < 100 && subscriptions.length < 2; attempt += 1) {
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("retries handled domain failures within the same session when configured", () =>
    Effect.gen(function* () {
      const domainError = new Error("thread not found yet");
      const subscriptionCount = yield* Ref.make(0);
      const expectedFailureCount = yield* Ref.make(0);
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () =>
          Stream.unwrap(
            Ref.getAndUpdate(subscriptionCount, (count) => count + 1).pipe(
              Effect.map((count) => (count === 0 ? Stream.fail(domainError) : Stream.never)),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: () => Ref.update(expectedFailureCount, (count) => count + 1),
          retryExpectedFailureAfter: "100 millis",
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(expectedFailureCount)) >= 1) {
          break;
        }
        yield* Effect.yieldNow;
      }

      expect(yield* Ref.get(subscriptionCount)).toBe(1);
      expect(yield* Ref.get(expectedFailureCount)).toBe(1);

      yield* TestClock.adjust("100 millis");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(subscriptionCount)) >= 2) {
          break;
        }
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(yield* Ref.get(subscriptionCount)).toBe(2);
      expect(yield* Ref.get(expectedFailureCount)).toBe(1);
    }),
  );

  it.effect("doubles the retry delay for repeated failures and resets it after a value", () =>
    Effect.gen(function* () {
      const domainError = new Error("thread not hydrated yet");
      const subscriptions = yield* Queue.unbounded<number>();
      const failures = yield* Queue.unbounded<void>();
      let attempts = 0;
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              attempts += 1;
              return attempts;
            }).pipe(
              Effect.tap((attempt) => Queue.offer(subscriptions, attempt)),
              Effect.map((attempt) => {
                if (attempt <= 2) return Stream.fail(domainError);
                if (attempt === 3)
                  return Stream.concat(Stream.make("event"), Stream.fail(domainError));
                return Stream.never;
              }),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: () => Queue.offer(failures, undefined),
          retryExpectedFailureAfter: "100 millis",
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      expect(yield* Queue.take(subscriptions)).toBe(1);
      yield* Queue.take(failures);
      yield* TestClock.adjust("100 millis");
      expect(yield* Queue.take(subscriptions)).toBe(2);
      yield* Queue.take(failures);
      // The second retry waits 200ms, so 100ms is not enough.
      yield* TestClock.adjust("100 millis");
      expect(Option.isNone(yield* Queue.poll(subscriptions))).toBe(true);
      yield* TestClock.adjust("100 millis");
      expect(yield* Queue.take(subscriptions)).toBe(3);
      // Attempt 3 delivered a value before failing, so the delay is back to 100ms.
      yield* Queue.take(failures);
      yield* TestClock.adjust("100 millis");
      expect(yield* Queue.take(subscriptions)).toBe(4);
      yield* Fiber.interrupt(subscriptionFiber);
    }),
  );

  it.effect("waits for the next session after an authorization failure", () =>
    Effect.gen(function* () {
      const subscriptions = yield* Queue.unbounded<void>();
      const failed = yield* Deferred.make<void>();
      let attempts = 0;
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () =>
          Stream.unwrap(
            Queue.offer(subscriptions, undefined).pipe(
              Effect.map(() => {
                attempts += 1;
                return attempts === 1
                  ? Stream.fail(
                      new EnvironmentAuthorizationError({
                        message: "Missing scope",
                        requiredScope: "orchestration:read",
                      }),
                    )
                  : Stream.never;
              }),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalEvents,
        {},
        {
          onExpectedFailure: () => Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
          retryExpectedFailureAfter: "100 millis",
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      yield* Queue.take(subscriptions);
      yield* Deferred.await(failed);
      yield* TestClock.adjust("1 minute");
      expect(Option.isNone(yield* Queue.poll(subscriptions))).toBe(true);

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      yield* Queue.take(subscriptions);
      yield* Fiber.interrupt(subscriptionFiber);
      expect(attempts).toBe(2);
    }),
  );

  it.effect.each(["input", "stream"] as const)(
    "does not classify %s subscription defects as expected failures",
    (where) =>
      Effect.gen(function* () {
        const defect = new Error("subscription invariant failed");
        let expectedFailureCount = 0;
        let inputs = 0;
        let streams = 0;
        const observedDefects: unknown[] = [];
        const client = {
          [WS_METHODS.subscribeTerminalEvents]: () => {
            streams += 1;
            return where === "stream" ? Stream.die(defect) : Stream.never;
          },
        } as unknown as WsRpcProtocolClient;
        const { activeSession, supervisor } = yield* makeHarness();

        yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
        const exit = yield* subscribeDynamicWithSession(
          WS_METHODS.subscribeTerminalEvents,
          () =>
            Effect.sync(() => {
              inputs += 1;
            }).pipe(Effect.andThen(where === "input" ? Effect.die(defect) : Effect.succeed({}))),
          {
            onDefect: (cause) =>
              Effect.sync(() => {
                observedDefects.push(Cause.squash(cause));
              }),
            onExpectedFailure: () =>
              Effect.sync(() => {
                expectedFailureCount += 1;
              }),
            retryExpectedFailureAfter: "250 millis",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(true);
          expect(Cause.squash(exit.cause)).toBe(defect);
        }
        expect(inputs).toBe(1);
        expect(streams).toBe(where === "input" ? 0 : 1);
        expect(expectedFailureCount).toBe(0);
        expect(observedDefects).toEqual([defect]);
      }),
  );

  it.effect("reports an initializer defect once after an expected failure retries", () =>
    Effect.gen(function* () {
      const defect = new Error("Synthetic retry initializer defect");
      const expectedFailure = yield* Deferred.make<void>();
      const observations: string[] = [];
      const observedDefects: unknown[] = [];
      let inputs = 0;
      const client = {
        [WS_METHODS.subscribeTerminalEvents]: () => {
          observations.push("stream");
          return Stream.fail(new Error("subscription not ready"));
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const fiber = yield* subscribeDynamicWithSession(
        WS_METHODS.subscribeTerminalEvents,
        () =>
          Effect.sync(() => {
            inputs += 1;
            observations.push(`input ${inputs}`);
            return inputs;
          }).pipe(
            Effect.flatMap((attempt) => (attempt === 1 ? Effect.succeed({}) : Effect.die(defect))),
          ),
        {
          onDefect: (cause) =>
            Effect.sync(() => {
              observations.push("defect");
              observedDefects.push(Cause.squash(cause));
            }),
          onExpectedFailure: () =>
            Effect.sync(() => {
              observations.push("expected failure");
            }).pipe(Effect.andThen(Deferred.succeed(expectedFailure, undefined)), Effect.asVoid),
          retryExpectedFailureAfter: "250 millis",
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(expectedFailure);
      yield* TestClock.adjust("250 millis");
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(Cause.squash(exit.cause)).toBe(defect);
      }
      expect(observations).toEqual(["input 1", "stream", "expected failure", "input 2", "defect"]);
      expect(observedDefects).toEqual([defect]);
    }),
  );

  it.live(
    "does not deadlock the RPC socket reader when an opening subscription receives >16 items in one chunk before publication",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const { client, takeSentMessage, pushServerMessage } =
          yield* makeSocketBackedProtocolClient();
        const opening = session(client);
        const received = yield* Queue.unbounded<number>();

        yield* SubscriptionRef.set(openingSession, Option.some(opening));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        const subRequest = yield* takeSentMessage();
        expect(subRequest._tag).toBe("Request");
        expect(subRequest.tag).toBe(WS_METHODS.subscribeServerLifecycle);
        const subRequestId = subRequest.id;

        // Start a second RPC on the same socket representing initial config validation
        // that must complete before `supervisor.session` publishes `opening`.
        const probeFiber = yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.forkChild);
        const probeRequest = yield* takeSentMessage();
        expect(probeRequest._tag).toBe("Request");
        expect(probeRequest.tag).toBe(WS_METHODS.serverProbe);

        // Deliver 43 items (> Effect RpcClient's default streamBufferSize of 16)
        // on the held opening subscription BEFORE the probe/config response arrives.
        const prePublishValues = Array.from({ length: 43 }, (_, index) =>
          lifecycleMigrationEvent(index + 1),
        );
        yield* pushServerMessage({
          _tag: "Chunk",
          requestId: subRequestId,
          values: prePublishValues,
        });
        yield* pushServerMessage({
          _tag: "Exit",
          requestId: probeRequest.id,
          exit: { _tag: "Success", value: {} },
        });

        // The socket reader must stay unblocked so the probe/config completes while
        // the opening subscription's items remain held until publication.
        const probeCompleted = yield* Fiber.join(probeFiber).pipe(
          Effect.as(true),
          Effect.timeoutOption("500 millis"),
        );
        expect(Option.isSome(probeCompleted)).toBe(true);
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

        // Publish `opening` (as the supervisor does after validating initialConfig).
        yield* SubscriptionRef.set(activeSession, Option.some(opening));
        yield* SubscriptionRef.set(openingSession, Option.none());

        // Deliver one more live event after publication to confirm direct streaming resumes.
        yield* pushServerMessage({
          _tag: "Chunk",
          requestId: subRequestId,
          values: [lifecycleMigrationEvent(44)],
        });

        const delivered: number[] = [];
        for (let i = 0; i < 44; i++) {
          delivered.push(yield* Queue.take(received));
        }
        expect(delivered).toEqual(Array.from({ length: 44 }, (_, index) => index + 1));

        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.scoped),
  );

  it.live(
    "does not deadlock the RPC socket reader when multiple pre-publish chunks exceed the RPC stream buffer",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const { client, takeSentMessage, pushServerMessage } =
          yield* makeSocketBackedProtocolClient();
        const opening = session(client);
        const received = yield* Queue.unbounded<number>();

        yield* SubscriptionRef.set(openingSession, Option.some(opening));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        const subRequest = yield* takeSentMessage();
        const subRequestId = subRequest.id;

        const probeFiber = yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.forkChild);
        const probeRequest = yield* takeSentMessage();

        // Deliver 4 chunks of 10 items (40 > 16) before the probe response.
        for (let batch = 0; batch < 4; batch++) {
          yield* pushServerMessage({
            _tag: "Chunk",
            requestId: subRequestId,
            values: Array.from({ length: 10 }, (_, index) =>
              lifecycleMigrationEvent(batch * 10 + index + 1),
            ),
          });
        }
        yield* pushServerMessage({
          _tag: "Exit",
          requestId: probeRequest.id,
          exit: { _tag: "Success", value: {} },
        });

        const probeCompleted = yield* Fiber.join(probeFiber).pipe(
          Effect.as(true),
          Effect.timeoutOption("500 millis"),
        );
        expect(Option.isSome(probeCompleted)).toBe(true);
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

        yield* SubscriptionRef.set(activeSession, Option.some(opening));
        yield* SubscriptionRef.set(openingSession, Option.none());

        const delivered: number[] = [];
        for (let i = 0; i < 40; i++) {
          delivered.push(yield* Queue.take(received));
        }
        expect(delivered).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));

        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "discards buffered opening-session items when the opening session is cleared without being published",
    () =>
      Effect.gen(function* () {
        const { openingSession, supervisor } = yield* makeHarness();
        const { client, takeSentMessage, pushServerMessage } =
          yield* makeSocketBackedProtocolClient();
        const opening = session(client);
        const delivered: number[] = [];
        const expectedFailures: unknown[] = [];

        yield* SubscriptionRef.set(openingSession, Option.some(opening));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          {
            includeOpeningSession: true,
            holdUntilPublished: true,
            onExpectedFailure: (cause) =>
              Effect.sync(() => {
                expectedFailures.push(Cause.squash(cause));
              }),
          },
        ).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              delivered.push(event.sequence);
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        const subRequest = yield* takeSentMessage();
        yield* pushServerMessage({
          _tag: "Chunk",
          requestId: subRequest.id,
          values: Array.from({ length: 25 }, (_, index) => lifecycleMigrationEvent(index + 1)),
        });
        yield* Effect.yieldNow;

        // Clear openingSession without publishing it (validation failed).
        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* Effect.yieldNow;

        expect(delivered).toEqual([]);
        expect(expectedFailures).toEqual([]);

        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers pre-publish buffered items and then propagates pre-publish stream completion once published",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const received = yield* Queue.unbounded<number>();
        const opening = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.fromIterable([lifecycleMigrationEvent(1), lifecycleMigrationEvent(2)]),
        } as unknown as WsRpcProtocolClient);

        yield* SubscriptionRef.set(openingSession, Option.some(opening));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

        yield* SubscriptionRef.set(activeSession, Option.some(opening));
        yield* SubscriptionRef.set(openingSession, Option.none());

        const delivered = [yield* Queue.take(received), yield* Queue.take(received)];
        expect(delivered).toEqual([1, 2]);
        yield* Fiber.interrupt(subFiber);
      }),
  );

  it.effect(
    "holds a pre-publish stream failure until publication and delivers buffered items first",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const received = yield* Queue.unbounded<number>();
        const observedFailure = yield* Deferred.make<unknown>();
        const expectedError = new Error("opening stream failed");
        const opening = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.concat(Stream.make(lifecycleMigrationEvent(1)), Stream.fail(expectedError)),
        } as unknown as WsRpcProtocolClient);

        yield* SubscriptionRef.set(openingSession, Option.some(opening));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          {
            includeOpeningSession: true,
            holdUntilPublished: true,
            onExpectedFailure: (cause) =>
              Deferred.succeed(observedFailure, Cause.squash(cause)).pipe(Effect.asVoid),
          },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);
        expect(yield* Deferred.isDone(observedFailure)).toBe(false);

        yield* SubscriptionRef.set(activeSession, Option.some(opening));
        yield* SubscriptionRef.set(openingSession, Option.none());

        expect(yield* Queue.take(received)).toBe(1);
        expect(yield* Deferred.await(observedFailure)).toBe(expectedError);
        yield* Fiber.interrupt(subFiber);
      }),
  );

  it.effect(
    "prewarms openingSession alongside an active session and hands off buffered items on adoption without resubscribing",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const received = yield* Queue.unbounded<number>();
        const s1Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s2Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s2Subscribed = yield* Deferred.make<void>();
        let s2Subscribes = 0;

        const session1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(s1Queue),
        } as unknown as WsRpcProtocolClient);
        const session2 = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.unwrap(
              Effect.sync(() => {
                s2Subscribes += 1;
              }).pipe(
                Effect.andThen(Deferred.succeed(s2Subscribed, undefined)),
                Effect.as(Stream.fromQueue(s2Queue)),
              ),
            ),
        } as unknown as WsRpcProtocolClient);

        yield* SubscriptionRef.set(activeSession, Option.some(session1));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(1));
        expect(yield* Queue.take(received)).toBe(1);

        // Speculative replacement opens while session1 is still active.
        yield* SubscriptionRef.set(openingSession, Option.some(session2));
        yield* Deferred.await(s2Subscribed);
        expect(s2Subscribes).toBe(1);

        // session2 buffers while session1 still delivers undisturbed.
        yield* Queue.offer(s2Queue, lifecycleMigrationEvent(20));
        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(2));
        expect(yield* Queue.take(received)).toBe(2);
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

        // Adopt session2: buffered item 20 delivers immediately with no second subscribe call.
        yield* SubscriptionRef.set(activeSession, Option.some(session2));
        yield* SubscriptionRef.set(openingSession, Option.none());
        expect(yield* Queue.take(received)).toBe(20);
        yield* Queue.offer(s2Queue, lifecycleMigrationEvent(21));
        expect(yield* Queue.take(received)).toBe(21);
        expect(s2Subscribes).toBe(1);

        yield* Fiber.interrupt(subFiber);
      }),
  );

  it.effect(
    "discards a prewarmed openingSession stream without leaking items if the active session stays live",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const received = yield* Queue.unbounded<number>();
        const s1Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s2Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s2Subscribed = yield* Deferred.make<void>();
        const s2Closed = yield* Deferred.make<void>();

        const session1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(s1Queue),
        } as unknown as WsRpcProtocolClient);
        const session2 = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.unwrap(
              Deferred.succeed(s2Subscribed, undefined).pipe(
                Effect.as(
                  Stream.fromQueue(s2Queue).pipe(
                    Stream.ensuring(Deferred.succeed(s2Closed, undefined).pipe(Effect.asVoid)),
                  ),
                ),
              ),
            ),
        } as unknown as WsRpcProtocolClient);

        yield* SubscriptionRef.set(activeSession, Option.some(session1));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(1));
        expect(yield* Queue.take(received)).toBe(1);

        yield* SubscriptionRef.set(openingSession, Option.some(session2));
        yield* Deferred.await(s2Subscribed);
        yield* Queue.offer(s2Queue, lifecycleMigrationEvent(99));
        yield* Effect.yieldNow;

        // session1 answered its probe; speculative openingSession is cleared.
        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* Deferred.await(s2Closed);

        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(2));
        expect(yield* Queue.take(received)).toBe(2);
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

        yield* Fiber.interrupt(subFiber);
      }),
  );

  it.effect(
    "never claims a prewarmed stream from session B when a different session C becomes active (C2)",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const received = yield* Queue.unbounded<number>();
        const s1Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s2Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s3Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const s2Subscribed = yield* Deferred.make<void>();
        const s2Closed = yield* Deferred.make<void>();
        const s3Subscribed = yield* Deferred.make<void>();

        const session1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(s1Queue),
        } as unknown as WsRpcProtocolClient);
        const session2 = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.unwrap(
              Deferred.succeed(s2Subscribed, undefined).pipe(
                Effect.as(
                  Stream.fromQueue(s2Queue).pipe(
                    Stream.ensuring(Deferred.succeed(s2Closed, undefined).pipe(Effect.asVoid)),
                  ),
                ),
              ),
            ),
        } as unknown as WsRpcProtocolClient);
        const session3 = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.unwrap(
              Deferred.succeed(s3Subscribed, undefined).pipe(Effect.as(Stream.fromQueue(s3Queue))),
            ),
        } as unknown as WsRpcProtocolClient);

        yield* SubscriptionRef.set(activeSession, Option.some(session1));

        const subFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(1));
        expect(yield* Queue.take(received)).toBe(1);

        // session2 prewarms and buffers item 20.
        yield* SubscriptionRef.set(openingSession, Option.some(session2));
        yield* Deferred.await(s2Subscribed);
        yield* Queue.offer(s2Queue, lifecycleMigrationEvent(20));
        yield* Effect.yieldNow;

        // A different session3 becomes active instead of session2.
        yield* SubscriptionRef.set(activeSession, Option.some(session3));
        yield* Deferred.await(s3Subscribed);
        yield* Queue.offer(s3Queue, lifecycleMigrationEvent(30));
        expect(yield* Queue.take(received)).toBe(30);

        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* Deferred.await(s2Closed);
        expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

        yield* Fiber.interrupt(subFiber);
      }),
  );

  it.effect(
    "interrupts a stuck prewarm makeInput when openingSession changes so a later speculative session still prewarms",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const s1Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const spec1Interrupted = yield* Deferred.make<void>();
        const spec2Subscribed = yield* Deferred.make<void>();
        const received = yield* Queue.unbounded<number>();

        const session1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(s1Queue),
        } as unknown as WsRpcProtocolClient);
        const spec1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.never,
        } as unknown as WsRpcProtocolClient);
        const spec2 = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.fromEffect(Deferred.succeed(spec2Subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
        } as unknown as WsRpcProtocolClient);

        yield* SubscriptionRef.set(activeSession, Option.some(session1));

        const subFiber = yield* subscribeDynamic(
          WS_METHODS.subscribeServerLifecycle,
          (candidate) =>
            candidate === spec1
              ? Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    Deferred.succeed(spec1Interrupted, undefined).pipe(Effect.asVoid),
                  ),
                )
              : Effect.succeed({}),
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(1));
        expect(yield* Queue.take(received)).toBe(1);

        // Speculative session 1 blocks inside makeInput (e.g. hanging initialConfig).
        yield* SubscriptionRef.set(openingSession, Option.some(spec1));
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        // Withdrawing spec1 must interrupt its stuck starter; spec2 must then prewarm normally.
        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* Deferred.await(spec1Interrupted);

        yield* SubscriptionRef.set(openingSession, Option.some(spec2));
        yield* Deferred.await(spec2Subscribed);

        yield* Fiber.interrupt(subFiber);
      }),
  );
  it.effect(
    "a claimed prewarm starter is interrupted when the claiming inner stream is switched away",
    () =>
      Effect.gen(function* () {
        const { activeSession, openingSession, supervisor } = yield* makeHarness();
        const s1Queue = yield* Queue.unbounded<ReturnType<typeof lifecycleMigrationEvent>>();
        const spec1Started = yield* Deferred.make<void>();
        const spec1Interrupted = yield* Deferred.make<void>();
        const spec2Subscribed = yield* Deferred.make<void>();
        const received = yield* Queue.unbounded<number>();
        const session1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(s1Queue),
        } as unknown as WsRpcProtocolClient);
        const spec1 = session({
          [WS_METHODS.subscribeServerLifecycle]: () => Stream.never,
        } as unknown as WsRpcProtocolClient);
        const spec2 = session({
          [WS_METHODS.subscribeServerLifecycle]: () =>
            Stream.fromEffect(Deferred.succeed(spec2Subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
        } as unknown as WsRpcProtocolClient);
        yield* SubscriptionRef.set(activeSession, Option.some(session1));
        const subFiber = yield* subscribeDynamic(
          WS_METHODS.subscribeServerLifecycle,
          (candidate) =>
            candidate === spec1
              ? Deferred.succeed(spec1Started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(spec1Interrupted, undefined).pipe(Effect.asVoid),
                  ),
                )
              : Effect.succeed({}),
          { includeOpeningSession: true, holdUntilPublished: true },
        ).pipe(
          Stream.runForEach((event) => Queue.offer(received, event.sequence).pipe(Effect.asVoid)),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* Queue.offer(s1Queue, lifecycleMigrationEvent(1));
        expect(yield* Queue.take(received)).toBe(1);
        // spec1 prewarms and blocks in makeInput (initialConfig not settled).
        yield* SubscriptionRef.set(openingSession, Option.some(spec1));
        yield* Deferred.await(spec1Started);
        // Live session drops: readSession falls back to openingSession=spec1 and claims the starter.
        yield* SubscriptionRef.set(activeSession, Option.none());
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        // spec1's route fails; the next route's session spec2 becomes the opening session.
        yield* SubscriptionRef.set(openingSession, Option.some(spec2));
        yield* Deferred.await(spec2Subscribed);
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        const leakedWhileLive = !(yield* Deferred.isDone(spec1Interrupted));
        yield* Fiber.interrupt(subFiber);
        const interruptedAtTeardown = yield* Deferred.isDone(spec1Interrupted);
        expect({ leakedWhileLive, interruptedAtTeardown }).toEqual({
          leakedWhileLive: false,
          interruptedAtTeardown: true,
        });
      }),
  );
});
