import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make(`import:${providerInstanceId}:terminal-session`);
const at = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(at);

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(stores)),
);

/** The importer on a real store, and a session file to which a terminal adds. */
const makeHarness = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const session = {
    mtimeMs: DateTime.toEpochMillis(now),
    reads: 0,
    texts: ["Fix it", "Fixed"],
    active: false,
    afterRead: () => {},
  };
  const madeProjects: Array<{ id: ProjectId; commandId: string; removed: boolean }> = [];
  const readSession = Effect.sync(() => {
    session.reads++;
    const read = {
      cwd: "/workspace",
      outcome: {
        _tag: "Importable" as const,
        source: {
          provider: "codex" as const,
          providerInstanceId,
          providerSessionId: "terminal-session",
          filePath: "/fixture/terminal.jsonl",
          size: 100 + session.texts.length,
          mtimeMs: session.mtimeMs,
          device: 1,
          inode: 2,
          birthtimeMs: 3,
        },
        thread: {
          source: "codex" as const,
          providerInstanceId,
          providerSessionId: "terminal-session",
          title: "Terminal session",
          model: null,
          createdAt: at,
          updatedAt: at,
          messages: session.texts.map((text, index) => ({
            role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
            text,
            createdAt: at,
          })),
        },
      },
    };
    session.afterRead();
    return read;
  });
  const importer = yield* AgentSessionImporter.AgentSessionImporter.pipe(
    Effect.provide(
      AgentSessionImporter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: (id, fields) =>
                projections
                  .getThreadRecords(id, fields)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
                    ),
                  ),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(Option.some({ id, workspaceRoot: "/workspace" } as never)),
              // As the real one: a command id used before answers with the project it made.
              bootstrap: ({ commandId, projectId: id }) =>
                Effect.sync(() => {
                  const known = madeProjects.find(
                    (made) => !made.removed || made.commandId === commandId,
                  );
                  if (known) return { project: known as never, created: false };
                  const made = { id, commandId, removed: false };
                  madeProjects.push(made);
                  return { project: made as never, created: true };
                }),
            }),
            Layer.mock(AgentSessionScanner.AgentSessionScanner)({
              selectNative: (sessionKey) =>
                Effect.sync(() => ({
                  session: {
                    sessionKey,
                    provider: "codex",
                    providerInstanceId,
                    nativeId: "terminal-session",
                    title: "Terminal session",
                    cwd: "/workspace",
                    host: "host",
                    lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(session.mtimeMs)),
                    importedThreadId: null,
                    mayBeActive: session.active,
                  },
                  file: {
                    directory: "/fixture",
                    provider: "codex",
                    providerInstanceId,
                    filePath: "/fixture/terminal.jsonl",
                    mtimeMs: session.mtimeMs,
                    size: 100,
                  },
                  head: {
                    nativeId: "terminal-session",
                    cwd: "/workspace",
                    title: "Terminal session",
                    firstPrompt: "Fix it",
                  },
                })),
              readNative: () => readSession,
              recentThreads: (_root, completed = []) =>
                Stream.fromEffect(
                  Effect.map(readSession, ({ outcome }) =>
                    completed.some(({ mtimeMs }) => mtimeMs === outcome.source.mtimeMs)
                      ? { _tag: "AlreadyImported" as const, source: outcome.source }
                      : outcome,
                  ),
                ),
            }),
          ),
        ),
      ),
    ),
  );
  return {
    session,
    madeProjects,
    open: importer.openNative({ sessionKey: "terminal" }),
    importRecent: (projectId: ProjectId) => importer.importRecentAgentThreads({ projectId }),
    openActive: importer.openNative({ sessionKey: "terminal", confirmActive: true }),
    goOnInTerminal: (...texts: string[]) => {
      session.texts.push(...texts);
      session.mtimeMs += 60_000;
    },
    shown: Effect.gen(function* () {
      const { messages, turnItems } = yield* projections.getThreadRecords(threadId, [
        "messages",
        "turnItems",
      ]);
      expect(
        turnItems
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .map((item) => ("text" in item ? item.text : item.type)),
      ).toEqual(messages.map((message) => message.text));
      return messages.map((message) => message.text);
    }),
  };
});

it.effect("a session continued in the terminal shows its new messages when opened again", () =>
  Effect.gen(function* () {
    const { session, open, goOnInTerminal, shown } = yield* makeHarness;
    expect(yield* open).toEqual({ threadId, reused: false });
    expect(yield* open).toEqual({ threadId, reused: true });
    expect(yield* shown).toEqual(["Fix it", "Fixed"]);
    expect(session.reads).toBe(1);

    goOnInTerminal("Go on", "Went on");
    expect(yield* open).toEqual({ threadId, reused: true });
    expect(yield* shown).toEqual(["Fix it", "Fixed", "Go on", "Went on"]);
    goOnInTerminal("Once more", "Done");
    yield* open;
    yield* open;
    expect(yield* shown).toEqual(["Fix it", "Fixed", "Go on", "Went on", "Once more", "Done"]);
    expect(session.reads).toBe(3);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("a session its terminal is writing to opens, and gets the rest the next time", () =>
  Effect.gen(function* () {
    const { session, open, openActive, goOnInTerminal, shown } = yield* makeHarness;
    session.active = true;
    session.afterRead = () => {
      session.afterRead = () => {};
      goOnInTerminal("Go on", "Went on");
    };
    expect((yield* Effect.flip(open)).reason).toBe("active");
    expect(yield* openActive).toEqual({ threadId, reused: false });
    expect(yield* shown).toEqual(["Fix it", "Fixed"]);
    expect(yield* openActive).toEqual({ threadId, reused: true });
    expect(yield* shown).toEqual(["Fix it", "Fixed", "Go on", "Went on"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("a chat that went on here keeps its own messages when its session is opened again", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const { open, goOnInTerminal, shown } = yield* makeHarness;
    yield* open;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make("run"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RunId.make("run"),
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("prompt"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    goOnInTerminal("Go on", "Went on");
    expect(yield* open).toEqual({ threadId, reused: true });
    expect(yield* shown).toEqual(["Fix it", "Fixed"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("a session whose chat or project was deleted opens again in a new chat", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const { open, goOnInTerminal, madeProjects } = yield* makeHarness;
    const deleteChat = (id: ThreadId) =>
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(id, []);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`deleted:${id}`),
              type: "thread.deleted",
              threadId: id,
              occurredAt: now,
              payload: { ...thread, deletedAt: now },
            },
          ],
        });
      });
    const texts = (id: ThreadId) =>
      Effect.map(projections.getThreadRecords(id, ["messages"]), ({ thread, messages }) => {
        expect(thread.deletedAt).toBeNull();
        return messages.map((message) => message.text);
      });

    yield* open;
    yield* deleteChat(threadId);
    const second = yield* open;
    expect(second.reused).toBe(false);
    expect(madeProjects).toHaveLength(1);
    expect(yield* texts(second.threadId)).toEqual(["Fix it", "Fixed"]);
    // From then on it is an imported chat like any other.
    goOnInTerminal("Go on", "Went on");
    expect(yield* open).toEqual({ threadId: second.threadId, reused: true });
    expect(yield* texts(second.threadId)).toEqual(["Fix it", "Fixed", "Go on", "Went on"]);
    // Removing the project deletes its chats. The next one needs a project that is there.
    yield* deleteChat(second.threadId);
    madeProjects[0]!.removed = true;
    const third = yield* open;
    const { thread } = yield* projections.getThreadRecords(third.threadId, []);
    expect(madeProjects.find((project) => project.id === thread.projectId)?.removed).toBe(false);
    expect(new Set([threadId, second.threadId, third.threadId]).size).toBe(3);
    expect(yield* texts(third.threadId)).toEqual(["Fix it", "Fixed", "Go on", "Went on"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("sessions of a removed project come back when the project is added again", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const { importRecent, goOnInTerminal } = yield* makeHarness;
    const chats = (project: ProjectId) =>
      Effect.map(projections.getShellSnapshot(), ({ threads }) =>
        threads.filter(({ projectId }) => projectId === project).map(({ id }) => id),
      );
    const remove = (id: ThreadId) =>
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(id, []);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`deleted:${id}`),
              type: "thread.deleted",
              threadId: id,
              occurredAt: now,
              payload: { ...thread, deletedAt: now },
            },
          ],
        });
      });
    const first = ProjectId.make("first");
    const again = ProjectId.make("again");
    const one = { importedCount: 1, skippedCount: 0 };
    expect(yield* importRecent(first)).toEqual(one);
    expect(yield* chats(first)).toEqual([threadId]);
    yield* remove(threadId);
    // A chat deleted by itself stays deleted.
    yield* importRecent(first);
    expect(yield* chats(first)).toEqual([]);

    expect(yield* importRecent(again)).toEqual(one);
    const [chat] = yield* chats(again);
    expect(chat).toBeDefined();
    expect(yield* importRecent(again)).toEqual(one);
    goOnInTerminal("Go on", "Went on");
    expect(yield* importRecent(again)).toEqual(one);
    expect(yield* chats(again)).toEqual([chat]);
    const { messages } = yield* projections.getThreadRecords(chat!, ["messages"]);
    expect(messages.map(({ text }) => text)).toEqual(["Fix it", "Fixed", "Go on", "Went on"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);
