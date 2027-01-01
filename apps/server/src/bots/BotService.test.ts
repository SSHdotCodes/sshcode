import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type Bot,
  BotOperation,
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ServerSettings as ServerSettingsSchema,
  type ServerSettings,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  botInstructionsFor,
  isBotThread,
  isKnownBotThread,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { parseBotWake } from "@t3tools/shared/bots";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { claudeInstructionSettingsKey } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import { resolveAgentAwarenessRelayActiveThreadIds } from "../relay/AgentAwarenessRelay.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as BotService from "./BotService.ts";
import { formatWatches } from "./botFiles.ts";
import {
  botAllowsSubagents,
  botToolVisible,
  guardBotToolCall,
  holdBotRoutine,
} from "./botsRuntime.ts";

type Command = Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0];

const decodeSettings = Schema.decodeUnknownSync(ServerSettingsSchema);
const decodeBotOperation = Schema.decodeUnknownSync(BotOperation);
const target = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
const scratch = ProjectId.make("scratch");

const savedBot = (overrides: Partial<Bot> = {}): Bot =>
  ({
    id: "bot-fixed",
    name: "Pip",
    color: "teal",
    target,
    permissions: {
      manageChats: true,
      answerQuestions: false,
      startSubagents: true,
      messageFirst: true,
    },
    threadId: ThreadId.make("thread:bot:bot-fixed"),
    createdAt: "2026-11-26T12:00:00.000Z",
    ...overrides,
  }) as Bot;

let eventCount = 0;
const event = (input: { type: string; threadId: string; payload: object }) =>
  ({ id: `event-${++eventCount}`, ...input }) as unknown as OrchestrationV2DomainEvent;

interface Harness {
  readonly bots: BotService.BotService["Service"];
  readonly commands: Queue.Queue<Command>;
  readonly events: Queue.Queue<OrchestrationV2DomainEvent>;
  readonly shells: Map<string, Partial<OrchestrationV2ThreadShell>>;
  readonly activeRuns: Map<string, ReadonlyArray<{ status: string; userMessageId: string }>>;
  /** What each run wrote, as stored. */
  readonly replies: Map<string, string>;
  readonly settings: SubscriptionRef.SubscriptionRef<ServerSettings>;
  readonly subscriptions: () => number;
  /** Every shell read, so a test can wait until an event was handled. */
  readonly shellReads: Queue.Queue<string>;
  readonly stateDir: string;
}

/** BotService against mocked chats, settings that stream their changes, and a temp state dir. */
const withBots = <A, E>(
  initial: { readonly enabled: boolean; readonly list?: ReadonlyArray<Bot> },
  body: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  before?: (
    stateDir: string,
  ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>,
  options?: {
    /** Runs while a command is on its way, before it lands. */
    readonly duringDispatch?: (command: Command) => Effect.Effect<void>;
    readonly duringShellRead?: Effect.Effect<void>;
    /** The server's file access, for reads and writes that fail. */
    readonly fileSystem?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
    readonly failDispatch?: (command: Command) => unknown;
    readonly acceptedCommandId?: string;
    readonly failRecords?: () => unknown;
    readonly failModifySettings?: () => unknown;
    /** Runs right before a change is saved. */
    readonly duringSave?: Effect.Effect<void>;
  },
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (before) yield* before(config.stateDir).pipe(Effect.orDie);
    const fs = yield* FileSystem.FileSystem;
    const commands = yield* Queue.unbounded<Command>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const shellReads = yield* Queue.unbounded<string>();
    const shells = new Map<string, Partial<OrchestrationV2ThreadShell>>();
    const activeRuns = new Map<string, ReadonlyArray<{ status: string; userMessageId: string }>>();
    const replies = new Map<string, string>();
    let subscriptions = 0;
    const settings = yield* SubscriptionRef.make(
      decodeSettings({ bots: { enabled: initial.enabled, list: initial.list ?? [] } }),
    );
    const layer = BotService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            hasReceipt: (id) => Effect.succeed(id === options?.acceptedCommandId),
            dispatch: (command) => {
              const failure = options?.failDispatch?.(command);
              if (failure !== undefined)
                return Queue.offer(commands, command).pipe(
                  Effect.andThen(Effect.fail(failure as never)),
                );
              return (options?.duringDispatch?.(command) ?? Effect.void).pipe(
                Effect.andThen(Queue.offer(commands, command)),
                Effect.as({ sequence: 0, storedEvents: [] }),
              );
            },
            getThreadShell: (threadId) =>
              Queue.offer(shellReads, threadId).pipe(
                Effect.andThen(options?.duringShellRead ?? Effect.void),
                Effect.as(
                  (shells.has(threadId)
                    ? { id: threadId, deletedAt: null, ...shells.get(threadId) }
                    : null) as OrchestrationV2ThreadShell | null,
                ),
              ),
            getThreadRecords: (threadId, _keys, filter) =>
              Effect.suspend(() => {
                const failure = options?.failRecords?.();
                if (failure !== undefined) return Effect.fail(failure as never);
                return Effect.succeed({
                  thread: {},
                  runs: activeRuns.get(threadId) ?? [],
                  messages: [],
                  turnItems: (filter?.turnItemRunIds ?? []).flatMap((runId) =>
                    runId !== null && replies.has(runId)
                      ? [{ type: "assistant_message", runId, ordinal: 1, text: replies.get(runId) }]
                      : [],
                  ),
                } as never);
              }),
            streamDomainEvents: Stream.suspend(() => {
              subscriptions++;
              return Stream.fromQueue(events);
            }),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            ensureScratchProject: Effect.succeed({ projectId: scratch }),
            namedProjectsRoot: "",
          }),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: SubscriptionRef.get(settings),
            modifySettings: (update) => {
              const failure = options?.failModifySettings?.();
              if (failure !== undefined) return Effect.fail(failure as never);
              return (options?.duringSave ?? Effect.void).pipe(
                Effect.andThen(SubscriptionRef.get(settings)),
                Effect.flatMap((current) =>
                  update(current).pipe(
                    Effect.map((patch) => applyServerSettingsPatch(current, patch)),
                  ),
                ),
                Effect.tap((next) => SubscriptionRef.set(settings, next)),
              );
            },
            subscribeChanges: Effect.succeed(
              SubscriptionRef.changes(settings).pipe(Stream.drop(1)),
            ),
          }),
          Layer.succeed(FileSystem.FileSystem, options?.fileSystem?.(fs) ?? fs),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      return yield* body({
        bots,
        commands,
        events,
        shells,
        activeRuns,
        replies,
        settings,
        subscriptions: () => subscriptions,
        shellReads,
        stateDir: config.stateDir,
      });
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-bots-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const ioError = (file: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "open",
    pathOrDescriptor: file,
  });

const wakeText = (command: Command) => (command.type === "message.dispatch" ? command.text : "");

describe("BotService", () => {
  it.effect("does nothing while Bots are off: no stream, no tools, no instructions", () =>
    withBots({ enabled: false, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        expect(harness.subscriptions()).toBe(0);
        expect(isBotThread("thread:bot:bot-fixed")).toBe(false);
        expect(isKnownBotThread("thread:bot:bot-fixed")).toBe(true);
        expect(botInstructionsFor("thread:bot:bot-fixed")).toBeNull();
        // Turning Bots off must keep saved bot chats out of phone alerts and relay live activities.
        const botShell = {
          id: ThreadId.make("thread:bot:bot-fixed"),
          projectId: scratch,
          title: "Pip",
          archivedAt: null,
          deletedAt: null,
          status: "running",
          activityRunStatus: "running",
          activeRunId: "run-1",
          latestRunId: "run-1",
          latestRunCompletedAt: null,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: "thread:bot:bot-fixed",
          },
        } as unknown as OrchestrationV2ThreadShell;
        expect(
          resolveAgentAwarenessRelayActiveThreadIds({
            environmentId: EnvironmentId.make("env-1"),
            startedAt: 0,
            projects: [{ id: scratch, title: "Scratch" }],
            threads: [botShell],
          }),
        ).toEqual([]);
        const chat = { thread: { threadId: "thread-1" } } as never;
        expect(botToolVisible("message_bot", chat)).toBe(false);
        const created = yield* harness.bots
          .mutate({ type: "create", name: "Kit", color: "blue", target })
          .pipe(Effect.flip);
        expect(created.reason).toBe("off");
        expect(yield* Queue.size(harness.commands)).toBe(0);
        // A saved bot's routine must not run while Bots are off, and must not write watches.json.
        expect(yield* holdBotRoutine("thread:bot:bot-fixed", "Morning check")!).toBe(true);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(
          yield* fs.exists(path.join(harness.stateDir, "bots", "bot-fixed", "watches.json")),
        ).toBe(false);
        // Deleting a saved bot still works while Bots are off.
        yield* harness.bots.mutate({ type: "delete", botId: "bot-fixed" });
        expect(yield* Queue.take(harness.commands)).toMatchObject({
          type: "thread.delete",
          threadId: "thread:bot:bot-fixed",
        });
        expect((yield* SubscriptionRef.get(harness.settings)).bots.list).toHaveLength(0);
      }),
    ),
  );

  it.effect("makes a bot's folder and home chat, and deleting removes both", () =>
    withBots({ enabled: true }, (harness) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { bot } = yield* harness.bots.mutate({
          type: "create",
          name: "  Juno ",
          color: "chartreuse",
          target,
          personality: "Dry humor",
        });
        expect(bot).toMatchObject({ name: "Juno", color: "blue", personality: "Dry humor" });
        const folder = path.join(harness.stateDir, "bots", bot!.id);
        expect(yield* Queue.take(harness.commands)).toMatchObject({
          type: "thread.create",
          threadId: bot!.threadId,
          projectId: scratch,
          title: "Juno",
          runtimeMode: "full-access",
          worktreePath: folder,
        });
        expect(yield* fs.exists(path.join(folder, "memory.md"))).toBe(true);
        expect((yield* SubscriptionRef.get(harness.settings)).bots.list).toHaveLength(1);
        expect(isBotThread(bot!.threadId)).toBe(true);
        expect(botInstructionsFor(bot!.threadId)).toContain("## You are Juno");
        expect(botInstructionsFor(bot!.threadId)).toContain("Dry humor");
        expect(harness.subscriptions()).toBe(1);

        const duplicate = yield* harness.bots
          .mutate({ type: "create", name: "juno", color: "blue", target })
          .pipe(Effect.flip);
        expect(duplicate.message).toBe("Another bot is already called juno.");

        yield* harness.bots.mutate({ type: "delete", botId: bot!.id });
        expect(yield* Queue.take(harness.commands)).toMatchObject({
          type: "thread.delete",
          threadId: bot!.threadId,
        });
        expect(yield* fs.exists(folder)).toBe(false);
        expect((yield* SubscriptionRef.get(harness.settings)).bots.list).toHaveLength(0);
        expect(isBotThread(bot!.threadId)).toBe(false);
      }),
    ),
  );

  it.effect("batches updates: a 60 s window, 2 min between wakes, urgent ones at once", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const from = ThreadId.make("chat-a");
        harness.shells.set(from, { title: "Phone build" });
        expect(yield* harness.bots.messageBot(from, { text: "Build is green." })).toEqual({
          bot: "Pip",
          delivery: "soon",
        });
        yield* harness.bots.messageBot(from, { text: "Tests too." });
        yield* TestClock.adjust("59 seconds");
        expect(yield* Queue.size(harness.commands)).toBe(0);
        yield* TestClock.adjust("1 second");
        const first = yield* Queue.take(harness.commands);
        expect(first).toMatchObject({
          type: "message.dispatch",
          threadId: "thread:bot:bot-fixed",
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
          notification: {
            source: { kind: "monitor" },
            summary: "Updates: From Phone build · From Phone build",
          },
        });
        expect(parseBotWake(wakeText(first))).toHaveLength(2);

        // The next batch waits out the 2 min gap since that wake, not just the window.
        yield* harness.bots.messageBot(from, { text: "One more." });
        yield* TestClock.adjust("119 seconds");
        expect(yield* Queue.size(harness.commands)).toBe(0);
        // Urgent skips the wait and takes what is held with it.
        expect(
          yield* harness.bots.messageBot(from, { text: "Server is down", urgent: true }),
        ).toEqual({
          bot: "Pip",
          delivery: "now",
        });
        const urgent = yield* Queue.take(harness.commands);
        expect(
          parseBotWake(wakeText(urgent))?.map((item) => item.kind === "message" && item.text),
        ).toEqual(["One more.", "Server is down"]);
        yield* TestClock.adjust("10 minutes");
        expect(yield* Queue.size(harness.commands)).toBe(0);
      }),
    ),
  );

  it.effect("watched chats: finishes wait for the batch, failures and questions wake now", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        for (const [id, title] of [
          ["chat-build", "Phone build"],
          ["chat-tests", "Server tests"],
        ] as const)
          harness.shells.set(id, {
            title,
            replyPreview: id === "chat-build" ? "All 12 checks passed." : null,
          });
        const watching = yield* harness.bots.watch(bot.threadId, {
          threadIds: ["chat-build", "chat-tests"],
        });
        expect(watching.map((watch) => watch.title)).toEqual(["Phone build", "Server tests"]);
        const run = (threadId: string, id: string, status: string) =>
          Queue.offer(
            harness.events,
            event({ type: "run.updated", threadId, payload: { id, status, userMessageId: "m" } }),
          );
        yield* run("chat-build", "run-1", "completed");
        // The same run reported again is not a second update.
        yield* run("chat-build", "run-1", "completed");
        yield* run("chat-tests", "run-2", "running");
        yield* run("chat-tests", "run-2", "failed");
        const note = yield* Queue.take(harness.commands);
        expect(parseBotWake(wakeText(note))).toEqual([
          {
            kind: "event",
            threadId: "chat-build",
            title: "Phone build",
            event: "finished",
            detail: "All 12 checks passed.",
          },
          { kind: "event", threadId: "chat-tests", title: "Server tests", event: "failed" },
        ]);
        expect(note).toMatchObject({
          notification: { summary: "Updates: Phone build finished · Server tests failed" },
        });

        yield* Queue.offer(
          harness.events,
          event({
            type: "runtime-request.updated",
            threadId: "chat-tests",
            payload: { id: "request-1", status: "pending" },
          }),
        );
        expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual([
          { kind: "event", threadId: "chat-tests", title: "Server tests", event: "question" },
        ]);

        const left = yield* harness.bots.unwatch(bot.threadId, ["chat-tests"]);
        expect(left.map((watch) => watch.threadId)).toEqual(["chat-build"]);
      }),
    ),
  );

  it.effect("reports the watched turn's reply even after the next turn starts", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const threadId = "chat-build";
        harness.shells.set(threadId, {
          title: "Build",
          latestRunId: RunId.make("next"),
          replyPreview: "Starting another build.",
        });
        harness.replies.set("first", "Tests passed.");
        yield* harness.bots.watch(savedBot().threadId, { threadIds: [threadId] });
        yield* Queue.offer(
          harness.events,
          event({ type: "run.updated", threadId, payload: { id: "first", status: "completed" } }),
        );
        yield* Queue.offer(
          harness.events,
          event({
            type: "runtime-request.updated",
            threadId,
            payload: { id: "ask", status: "pending" },
          }),
        );
        expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual([
          { kind: "event", threadId, title: "Build", event: "finished", detail: "Tests passed." },
          { kind: "event", threadId, title: "Build", event: "question" },
        ]);
      }),
    ),
  );

  it.effect("a watched chat's failed try is no failure while its automatic retry goes on", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        harness.shells.set("chat-retry", { title: "Retry", latestRunId: RunId.make("run-4") });
        yield* harness.bots.watch(savedBot().threadId, { threadIds: ["chat-retry"] });
        const run = (id: string, status: string, retry: string) =>
          Queue.offer(
            harness.events,
            event({
              type: "run.updated",
              threadId: "chat-retry",
              payload: { id, status, automaticProviderRetry: { attempt: 1, status: retry } },
            }),
          );
        yield* run("run-1", "failed", "scheduled");
        yield* run("run-1", "failed", "started");
        yield* run("run-2", "completed", "started");
        // A retry carries the same mark from its start, and its own failure counts.
        yield* run("run-4", "failed", "started");
        expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual(
          ["finished", "failed"].map((event) => ({
            kind: "event",
            threadId: "chat-retry",
            title: "Retry",
            event,
          })),
        );
      }),
    ),
  );

  it.effect("watched chats that a restart stopped for good are told of in one note", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const tracker = yield* NeedsYouTracker;
        for (const id of ["chat-build", "chat-tests", "chat-other", "continued"])
          harness.shells.set(id, {
            title: id,
            latestRunId: RunId.make(id === "continued" ? "new-run" : `${id}-run`),
          });
        yield* harness.bots.watch(savedBot().threadId, {
          threadIds: ["chat-build", "chat-tests", "continued"],
        });
        yield* Queue.clear(harness.shellReads);
        for (const id of ["chat-build", "continued", "chat-other", "chat-tests", "chat-tests"])
          tracker.recordStoppedRun({
            threadId: ThreadId.make(id),
            runId: RunId.make(`${id}-run`),
            reason: "setting",
            at: yield* DateTime.now,
          });
        for (let reads = 0; reads < 4; reads++) yield* Queue.take(harness.shellReads);
        yield* TestClock.adjust("1 minute");
        expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual(
          ["chat-build", "chat-tests"].map((threadId) => ({
            kind: "event",
            threadId,
            title: threadId,
            event: "failed",
            detail: "Stopped by a restart.",
          })),
        );
        yield* TestClock.adjust("10 minutes");
        expect(yield* Queue.size(harness.commands)).toBe(0);
      }),
    ),
  );

  it.effect("a paused bot holds updates and routines, then gets them as one note", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        harness.shells.set("chat-a", { title: "Docs chat" });
        yield* harness.bots.mutate({ type: "pause", botId: bot.id, paused: true });
        expect(
          yield* harness.bots.messageBot(ThreadId.make("chat-a"), { text: "Ready", urgent: true }),
        ).toEqual({ bot: "Pip", delivery: "held" });
        expect(yield* holdBotRoutine(bot.threadId, "Tell me what happened overnight")!).toBe(true);
        expect(yield* holdBotRoutine("chat-a", "Not a bot")!).toBe(false);
        const state = yield* harness.bots.subscribe().pipe(Stream.runHead);
        expect(state._tag === "Some" && state.value.bots[0]?.waiting).toBe(2);
        yield* TestClock.adjust("1 hour");
        expect(yield* Queue.size(harness.commands)).toBe(0);

        yield* harness.bots.mutate({ type: "pause", botId: bot.id, paused: false });
        const note = yield* Queue.take(harness.commands);
        expect(parseBotWake(wakeText(note))).toEqual([
          { kind: "message", threadId: "chat-a", title: "Docs chat", text: "Ready" },
          { kind: "routine", text: "Tell me what happened overnight" },
        ]);
      }),
    ),
  );

  it.effect("keeps watches and held updates across a restart", () =>
    withBots(
      { enabled: true, list: [savedBot()] },
      (harness) =>
        Effect.gen(function* () {
          const state = yield* harness.bots.subscribe().pipe(Stream.runHead);
          expect(state._tag === "Some" && state.value.bots[0]?.watching[0]?.threadId).toBe(
            "chat-a",
          );
          yield* TestClock.adjust("60 seconds");
          expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual([
            { kind: "event", threadId: "chat-a", title: "Release", event: "finished" },
          ]);
        }),
      (stateDir) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const folder = path.join(stateDir, "bots", "bot-fixed");
          yield* fs.makeDirectory(folder, { recursive: true });
          yield* fs.writeFileString(
            path.join(folder, "watches.json"),
            formatWatches({
              watches: [{ threadId: ThreadId.make("chat-a"), events: ["finished"] }],
              held: [{ kind: "event", threadId: "chat-a", title: "Release", event: "finished" }],
            }),
          );
        }),
    ),
  );

  it.effect("a server killed right after a bot's note was sent sends it once", () => {
    const watchesFile = (stateDir: string) => `${stateDir}/bots/bot-fixed/watches.json`;
    const bots = { enabled: true, list: [savedBot()] };
    return Effect.gen(function* () {
      let killed = false;
      const before = yield* withBots(
        bots,
        (harness) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* harness.bots.messageBot(ThreadId.make("chat-a"), { text: "Ready" });
            yield* TestClock.adjust("60 seconds");
            const note = yield* Queue.take(harness.commands);
            return { note, left: yield* fs.readFileString(watchesFile(harness.stateDir)) };
          }),
        (stateDir) =>
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) =>
              fs.makeDirectory(`${stateDir}/bots/bot-fixed`, { recursive: true }),
            ),
          ),
        {
          duringDispatch: () => Effect.sync(() => void (killed = true)),
          fileSystem: (fs) => ({
            ...fs,
            writeFileString: (file, text, options) =>
              killed ? Effect.fail(ioError(file)) : fs.writeFileString(file, text, options),
          }),
        },
      );
      expect(before.left).toContain("Ready");
      const again = yield* withBots(
        bots,
        (harness) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("60 seconds");
            return yield* Queue.take(harness.commands);
          }),
        (stateDir) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.makeDirectory(`${stateDir}/bots/bot-fixed`, { recursive: true });
            yield* fs.writeFileString(watchesFile(stateDir), before.left);
          }),
      );
      // The same command: the chat answers it from its receipt.
      expect(again).toEqual(before.note);
    });
  });

  it.effect(
    "a new update after restart cannot resend an already accepted note under a new id",
    () =>
      withBots(
        { enabled: true, list: [savedBot()] },
        (harness) =>
          Effect.gen(function* () {
            // The next urgent update arrives before the recovered batch's timer.
            yield* harness.bots.messageBot(ThreadId.make("chat"), { text: "Next", urgent: true });
            const note = yield* Queue.take(harness.commands);
            expect(parseBotWake(wakeText(note))).toEqual([
              { kind: "message", threadId: "chat", title: "A chat", text: "Next" },
            ]);
          }),
        (stateDir) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const dir = `${stateDir}/bots/bot-fixed`;
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              `${dir}/watches.json`,
              formatWatches({
                watches: [],
                noteId: "before",
                held: [{ kind: "message", threadId: "chat", title: "A chat", text: "First" }],
              }),
            );
          }),
        { acceptedCommandId: "server:bot:bot-fixed:before" },
      ),
  );

  it.effect("a watches file that can't be read at the start is read later, not replaced", () => {
    let reads = 0;
    const file = (stateDir: string) => `${stateDir}/bots/bot-fixed/watches.json`;
    return Effect.gen(function* () {
      const failedReads = yield* Queue.unbounded<void>();
      // Each failed read is tried again 100 ms later.
      yield* Queue.take(failedReads).pipe(
        Effect.andThen(TestClock.adjust("100 millis")),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* withBots(
        { enabled: true, list: [savedBot()] },
        (harness) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            harness.shells.set("chat-a", { title: "Release", latestRunId: RunId.make("run-1") });
            // Saves the file while its first content is still unknown.
            yield* harness.bots.messageBot(ThreadId.make("chat-b"), { text: "Ready" });
            expect(yield* fs.readFileString(file(harness.stateDir))).toContain("chat-a");
            yield* TestClock.adjust("30 seconds");
            yield* harness.bots.subscribe().pipe(
              Stream.filter((state) => state.bots[0]?.watching.length === 1),
              Stream.runHead,
            );
            yield* Queue.offer(
              harness.events,
              event({
                type: "run.updated",
                threadId: "chat-a",
                payload: { id: "run-1", status: "failed" },
              }),
            );
            expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual([
              { kind: "routine", text: "Look at the mail" },
              { kind: "message", threadId: "chat-b", title: "A chat", text: "Ready" },
              { kind: "event", threadId: "chat-a", title: "Release", event: "failed" },
            ]);
          }),
        (stateDir) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.makeDirectory(`${stateDir}/bots/bot-fixed`, { recursive: true });
            yield* fs.writeFileString(
              file(stateDir),
              formatWatches({
                watches: [{ threadId: ThreadId.make("chat-a"), events: ["failed"] }],
                held: [{ kind: "routine", text: "Look at the mail" }],
              }),
            );
          }),
        {
          fileSystem: (fs) => ({
            ...fs,
            // The first read and its three repeats at the start, then those of the first save.
            readFileString: (filePath, encoding) =>
              Effect.suspend(() =>
                filePath.endsWith("watches.json") && ++reads <= 8
                  ? Queue.offer(failedReads, undefined).pipe(
                      Effect.andThen(Effect.fail(ioError(filePath))),
                    )
                  : fs.readFileString(filePath, encoding),
              ),
          }),
        },
      );
    });
  });

  it.effect("an update note can't make the bot settle or stop chats on its own", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        const scope = { thread: { threadId: bot.threadId } } as never;
        const guard = (tool: string, payload: unknown) => guardBotToolCall(scope, tool, payload)!;
        harness.activeRuns.set(bot.threadId, [
          { status: "running", userMessageId: "message:bot:bot-fixed:9" },
        ]);
        expect(
          yield* guard("t3_thread_update", { action: "settle", threadId: "chat-a" }),
        ).toContain("Ask the user first");
        expect(yield* guard("t3_thread_interrupt", { threadId: "chat-a" })).toContain(
          "Ask the user first",
        );
        expect(yield* guard("t3_thread_update", { action: "rename", title: "x" })).toBeUndefined();
        // The user's own turn may.
        harness.activeRuns.set(bot.threadId, [
          { status: "running", userMessageId: "message:typed" },
        ]);
        expect(yield* guard("t3_thread_update", { action: "settle" })).toBeUndefined();
        // Other chats are never guarded.
        expect(
          guardBotToolCall({ thread: { threadId: "chat-a" } } as never, "t3_thread_interrupt", {}),
        ).toBeNull();
      }),
    ),
  );

  it.effect("an old delete confirmation keeps a renamed bot and its chat", () =>
    withBots({ enabled: true, list: [savedBot()] }, ({ bots, settings, commands }) =>
      Effect.gen(function* () {
        const bot = savedBot();
        const remove = (expectedName: string) =>
          bots.mutate(
            decodeBotOperation({
              type: "delete",
              botId: bot.id,
              expectedName,
              expectedThreadId: bot.threadId,
            }),
          );
        yield* bots.mutate({ type: "update", botId: bot.id, name: "Maple" });
        expect((yield* Queue.take(commands)).type).toBe("thread.metadata.update");
        const error = yield* remove(bot.name).pipe(Effect.flip);
        expect(error.message).toContain("changed");
        expect(yield* Queue.size(commands)).toBe(0);
        expect((yield* SubscriptionRef.get(settings)).bots.list[0]?.name).toBe("Maple");
        yield* remove("Maple");
        expect((yield* Queue.take(commands)).type).toBe("thread.delete");
      }),
    ),
  );

  it.effect("bot edits can merge different fields and retry, but cannot replace newer words", () =>
    withBots({ enabled: true, list: [savedBot()] }, ({ bots, settings }) =>
      Effect.gen(function* () {
        const edit = (change: object) =>
          bots.mutate(decodeBotOperation({ type: "update", botId: savedBot().id, ...change }));
        const rename = { name: "Birch", expectedName: "Pip" };
        const describe = { personality: "Formal", expectedPersonality: "" };
        yield* edit(rename);
        yield* edit(describe);
        yield* edit({ ...rename, ...describe });
        for (const change of [
          {
            name: "Maple",
            expectedName: "Pip",
            personality: "Brief",
            expectedPersonality: "Formal",
          },
          { name: "Rowan", expectedName: "Birch", personality: "Kind", expectedPersonality: "" },
        ]) {
          const error = yield* edit(change).pipe(Effect.flip);
          expect(error.message).toContain("changed");
          expect((yield* SubscriptionRef.get(settings)).bots.list[0]).toMatchObject({
            name: "Birch",
            personality: "Formal",
          });
        }
        yield* edit({ personality: "", expectedPersonality: "Formal" });
        expect((yield* SubscriptionRef.get(settings)).bots.list[0]?.personality).toBeUndefined();
      }),
    ),
  );

  it.effect("a memory note keeps a Claude chat's process; a personality edit replaces it", () =>
    withBots({ enabled: true, list: [savedBot({ personality: "Dry humor." })] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        // The key a live Claude process for the bot's chat stores and compares.
        const key = () =>
          claudeInstructionSettingsKey({
            threadId: bot.threadId,
            subagentsEnabled: () => true,
            isSubagent: false,
            hasT3Mcp: true,
          });
        const before = key();
        expect(before).toContain("You are Pip");
        yield* harness.bots.memory(bot.threadId, { add: "Prefers updates before 9 AM." });
        expect(botInstructionsFor(bot.threadId)).toContain("Prefers updates before 9 AM.");
        expect(botInstructionsFor(bot.threadId, { memory: false })).not.toContain("9 AM");
        expect(key()).toBe(before);

        yield* harness.bots.mutate({ type: "update", botId: bot.id, personality: "Formal." });
        expect(key()).not.toBe(before);
        expect(key()).toContain("Formal.");
      }),
    ),
  );

  it.effect("a settings change never hides another bot's chat while new bots load", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-swap-" });
      const alpha = savedBot({
        id: "bot-alpha",
        name: "Alpha",
        threadId: ThreadId.make("thread:bot:bot-alpha"),
      });
      const beta = savedBot({
        id: "bot-beta",
        name: "Beta",
        threadId: ThreadId.make("thread:bot:bot-beta"),
      });
      const gamma = savedBot({
        id: "bot-gamma",
        name: "Gamma",
        threadId: ThreadId.make("thread:bot:bot-gamma"),
      });
      const settings = yield* SubscriptionRef.make(
        decodeSettings({ bots: { enabled: true, list: [alpha, beta] } }),
      );
      const readingGamma = yield* Deferred.make<void>();
      const releaseGamma = yield* Deferred.make<void>();
      const gatedFs = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (filePath, encoding) =>
          filePath.includes("bot-gamma")
            ? Deferred.succeed(readingGamma, undefined).pipe(
                Effect.andThen(Deferred.await(releaseGamma)),
                Effect.andThen(fs.readFileString(filePath, encoding)),
              )
            : fs.readFileString(filePath, encoding),
      });
      const built = yield* Layer.build(
        BotService.layer.pipe(
          Layer.provide(
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir,
            } as ServerConfig.ServerConfig["Service"]),
          ),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, gatedFs)),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          Layer.provide(
            Layer.mock(ServerSettingsService.ServerSettingsService)({
              getSettings: SubscriptionRef.get(settings),
              subscribeChanges: Effect.succeed(
                SubscriptionRef.changes(settings).pipe(Stream.drop(1)),
              ),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              streamDomainEvents: Stream.empty,
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "",
              ensureScratchProject: Effect.succeed({ projectId: scratch, workspaceRoot: stateDir }),
            }),
          ),
        ),
      );
      const betaBlock = botInstructionsFor(beta.threadId);
      expect(betaBlock).toContain("You are Beta");

      const update = yield* SubscriptionRef.set(
        settings,
        decodeSettings({ bots: { enabled: true, list: [gamma, alpha, beta] } }),
      ).pipe(Effect.forkScoped);
      // Gamma's files are still being read: Beta is untouched meanwhile.
      yield* Deferred.await(readingGamma);
      expect(isBotThread(beta.threadId)).toBe(true);
      expect(botInstructionsFor(beta.threadId)).toBe(betaBlock);
      expect(isBotThread(gamma.threadId)).toBe(false);

      // The service publishes its state when applyView is done.
      const applied = yield* Context.get(built, BotService.BotService)
        .subscribe()
        .pipe(
          Stream.filter((state) => state.bots.some((entry) => entry.botId === gamma.id)),
          Stream.runHead,
          Effect.forkScoped,
        );
      yield* Deferred.succeed(releaseGamma, undefined);
      yield* Fiber.join(update);
      yield* Fiber.join(applied);
      expect(isBotThread(gamma.threadId)).toBe(true);
      expect(botInstructionsFor(beta.threadId)).toBe(betaBlock);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("a save that removes a bot while another loads switches its rules in one step", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-remove-" });
      const alpha = savedBot({
        id: "bot-alpha",
        name: "Alpha",
        threadId: ThreadId.make("thread:bot:bot-alpha"),
        permissions: {
          manageChats: true,
          answerQuestions: false,
          startSubagents: false,
          messageFirst: true,
        },
      });
      const gamma = savedBot({
        id: "bot-gamma",
        name: "Gamma",
        threadId: ThreadId.make("thread:bot:bot-gamma"),
      });
      const settings = yield* SubscriptionRef.make(
        decodeSettings({ bots: { enabled: true, list: [alpha] } }),
      );
      const readingGamma = yield* Deferred.make<void>();
      const releaseGamma = yield* Deferred.make<void>();
      const gatedFs = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (filePath, encoding) =>
          filePath.includes("bot-gamma")
            ? Deferred.succeed(readingGamma, undefined).pipe(
                Effect.andThen(Deferred.await(releaseGamma)),
                Effect.andThen(fs.readFileString(filePath, encoding)),
              )
            : fs.readFileString(filePath, encoding),
      });
      const built = yield* Layer.build(
        BotService.layer.pipe(
          Layer.provide(
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir,
            } as ServerConfig.ServerConfig["Service"]),
          ),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, gatedFs)),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          Layer.provide(
            Layer.mock(ServerSettingsService.ServerSettingsService)({
              getSettings: SubscriptionRef.get(settings),
              subscribeChanges: Effect.succeed(
                SubscriptionRef.changes(settings).pipe(Stream.drop(1)),
              ),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              streamDomainEvents: Stream.empty,
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "",
              ensureScratchProject: Effect.succeed({ projectId: scratch, workspaceRoot: stateDir }),
            }),
          ),
        ),
      );
      // Alpha's chat as its Claude process would see it: bot block and subagent switch.
      const alphaKey = () =>
        claudeInstructionSettingsKey({
          threadId: alpha.threadId,
          subagentsEnabled: (threadId) =>
            threadId === undefined ? true : botAllowsSubagents(threadId),
          isSubagent: false,
          hasT3Mcp: true,
        });
      const before = alphaKey();
      expect(botAllowsSubagents(alpha.threadId)).toBe(false);

      const applied = yield* Context.get(built, BotService.BotService)
        .subscribe()
        .pipe(
          Stream.filter((state) => state.bots.some((entry) => entry.botId === gamma.id)),
          Stream.runHead,
          Effect.forkScoped,
        );
      const update = yield* SubscriptionRef.set(
        settings,
        decodeSettings({ bots: { enabled: true, list: [gamma] } }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(readingGamma);
      // Gamma is loading: Alpha is still wholly the old bot.
      expect(alphaKey()).toBe(before);
      expect(botAllowsSubagents(alpha.threadId)).toBe(false);

      yield* Deferred.succeed(releaseGamma, undefined);
      yield* Fiber.join(update);
      yield* Fiber.join(applied);
      expect(isBotThread(alpha.threadId)).toBe(false);
      expect(botAllowsSubagents(alpha.threadId)).toBe(true);
      expect(alphaKey()).not.toBe(before);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reading notes and retrying finished edits leave a hand-edited file untouched", () =>
    withBots({ enabled: true, list: [savedBot()] }, ({ bots, stateDir }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = savedBot();
        const file = path.join(stateDir, "bots", bot.id, "memory.md");
        const text = "Keep tray labels.";
        const contents = `# Memory\n\n<!-- Packing -->\n- [m1] 2026-12-01: ${text}\n`;
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, contents);
        for (const input of [{}, { remove: "gone" }, { replace: { id: "m1", text } }]) {
          expect(yield* bots.memory(bot.threadId, input)).toEqual([
            { id: "m1", at: "2026-12-01", text },
          ]);
          expect(yield* fs.readFileString(file)).toBe(contents);
        }
        expect(botInstructionsFor(bot.threadId)).toContain(text);
      }),
    ),
  );

  it.effect("blank note text never removes a bot's saved note", () =>
    withBots({ enabled: true, list: [savedBot()] }, ({ bots }) =>
      Effect.gen(function* () {
        const { threadId } = savedBot();
        const notes = yield* bots.memory(threadId, { add: "Keep tray labels." });
        const id = notes[0]!.id;
        const blank = " \n\t ";
        for (const change of [{ replace: { id, text: blank } }, { add: blank }]) {
          const error = yield* bots.memory(threadId, change).pipe(Effect.flip);
          expect(error.reason).toBe("invalid");
          expect(yield* bots.memory(threadId, {})).toEqual(notes);
        }
      }),
    ),
  );

  it.effect("keeps a newer memory note on a late replacement or removal and accepts a retry", () =>
    withBots({ enabled: true, list: [savedBot()] }, ({ bots }) =>
      Effect.gen(function* () {
        const bot = savedBot();
        const [note] = yield* bots.memory(bot.threadId, { add: "Blue" });
        const id = note!.id;
        const edit = (change: object) =>
          bots.mutate(
            decodeBotOperation({
              type: "memory",
              botId: bot.id,
              expectedText: "Blue",
              ...change,
            }),
          );
        yield* edit({ replace: { id, text: "Yellow" } });
        yield* edit({ replace: { id, text: "Yellow" } });
        for (const change of [{ replace: { id, text: "Green" } }, { remove: id }]) {
          const error = yield* edit(change).pipe(Effect.flip);
          expect(error.message).toContain("changed");
        }
        expect((yield* bots.memory(bot.threadId, {}))[0]?.text).toBe("Yellow");
      }),
    ),
  );

  it.effect("memory: add, edit and remove dated notes; turns see the newest", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        const added = yield* harness.bots.memory(bot.threadId, {
          add: "Prefers updates before 9 AM.",
        });
        expect(added).toEqual([
          // The test clock starts at the epoch; the day is the local one, so west of UTC it is the 31st.
          {
            id: expect.any(String),
            at: expect.stringMatching(/^(1969-12-31|1970-01-01)$/),
            text: "Prefers updates before 9 AM.",
          },
        ]);
        const id = added[0]!.id;
        yield* harness.bots.memory(bot.threadId, { add: "x".repeat(400) });
        const edited = yield* harness.bots.memory(bot.threadId, {
          replace: { id, text: "Prefers updates before 8 AM." },
        });
        expect(edited[0]!.text).toBe("Prefers updates before 8 AM.");
        expect(edited[1]!.text).toHaveLength(300);
        expect(botInstructionsFor(bot.threadId)).toContain(
          `- ${edited[0]!.at}: Prefers updates before 8 AM.`,
        );
        yield* harness.bots.mutate({ type: "memory", botId: bot.id, remove: id });
        expect(botInstructionsFor(bot.threadId)).not.toContain("8 AM");
        const fromOtherChat = yield* harness.bots
          .memory(ThreadId.make("chat-a"), { add: "nope" })
          .pipe(Effect.flip);
        expect(fromOtherChat.reason).toBe("invalid");
      }),
    ),
  );

  it.effect(
    "two bots watching a chat: sender bot never wakes on its own message, and expired/deleted watches prune",
    () =>
      withBots(
        {
          enabled: true,
          list: [
            savedBot({ id: "bot-a", name: "Pip", threadId: ThreadId.make("thread:bot:bot-a") }),
            savedBot({ id: "bot-b", name: "Juno", threadId: ThreadId.make("thread:bot:bot-b") }),
          ],
        },
        (harness) =>
          Effect.gen(function* () {
            harness.shells.set("chat-shared", { title: "Shared work" });
            yield* harness.bots.watch(ThreadId.make("thread:bot:bot-a"), {
              threadIds: ["chat-shared"],
              events: ["message", "question"],
            });
            yield* harness.bots.watch(ThreadId.make("thread:bot:bot-b"), {
              threadIds: ["chat-shared"],
              events: ["message", "question"],
            });
            // Bot A sends a message to chat-shared, then a question flushes both bots deterministically:
            // Bot A must only receive the question (never its own message), while Bot B gets both.
            yield* Queue.offer(
              harness.events,
              event({
                type: "message.updated",
                threadId: "chat-shared",
                payload: {
                  id: "msg-from-a",
                  role: "user",
                  streaming: false,
                  senderThreadId: "thread:bot:bot-a",
                },
              }),
            );
            yield* Queue.offer(
              harness.events,
              event({
                type: "runtime-request.updated",
                threadId: "chat-shared",
                payload: { id: "req-flush", status: "pending" },
              }),
            );
            const firstWake = yield* Queue.take(harness.commands);
            const secondWake = yield* Queue.take(harness.commands);
            const byBot = new Map(
              [firstWake, secondWake].map((cmd) => [
                cmd.type === "message.dispatch" ? cmd.threadId : "",
                parseBotWake(wakeText(cmd))?.map((item) => item.kind === "event" && item.event),
              ]),
            );
            expect(byBot.get(ThreadId.make("thread:bot:bot-a"))).toEqual(["question"]);
            expect(byBot.get(ThreadId.make("thread:bot:bot-b"))).toEqual(["message", "question"]);
            expect(yield* Queue.size(harness.commands)).toBe(0);

            // Past until is rejected; an expired watch is pruned so it doesn't count against BOT_WATCH_MAX.
            const past = yield* harness.bots
              .watch(ThreadId.make("thread:bot:bot-a"), {
                threadIds: ["chat-shared"],
                until: DateTime.formatIso(DateTime.makeUnsafe(0)),
              })
              .pipe(Effect.flip);
            expect(past.reason).toBe("invalid");

            yield* harness.bots.unwatch(ThreadId.make("thread:bot:bot-a"), ["chat-shared"]);
            const futureUntil = DateTime.formatIso(DateTime.makeUnsafe(120_000));
            for (let i = 0; i < 20; i++) {
              harness.shells.set(`chat-exp-${i}`, { title: `Exp ${i}` });
            }
            yield* harness.bots.watch(ThreadId.make("thread:bot:bot-a"), {
              threadIds: Array.from({ length: 20 }, (_, i) => `chat-exp-${i}`),
              until: futureUntil,
            });
            // Advance past expiry and add a new watch: expired entries are pruned instead of hitting max.
            yield* TestClock.adjust("120 seconds");
            harness.shells.set("chat-fresh", { title: "Fresh" });
            const afterPrune = yield* harness.bots.watch(ThreadId.make("thread:bot:bot-a"), {
              threadIds: ["chat-fresh"],
            });
            expect(afterPrune.map((w) => w.threadId)).toEqual(["chat-fresh"]);

            // Deleting a watched chat prunes it from watches.
            yield* Queue.offer(
              harness.events,
              event({ type: "thread.deleted", threadId: "chat-fresh", payload: {} }),
            );
            const cleared = yield* harness.bots.subscribe().pipe(
              Stream.filter((s) => s.bots.find((b) => b.botId === "bot-a")?.watching.length === 0),
              Stream.runHead,
            );
            expect(cleared._tag).toBe("Some");
            const remaining = yield* harness.bots.unwatch(ThreadId.make("thread:bot:bot-a"), []);
            expect(remaining).toEqual([]);
          }),
      ),
  );

  it.effect(
    "stops retrying on permanent delivery errors, caps held items, and throttles urgent ping-pong loops",
    () =>
      withBots(
        { enabled: true, list: [savedBot()] },
        (harness) =>
          Effect.gen(function* () {
            harness.shells.set("chat-loop", { title: "Loop chat" });
            const res = yield* harness.bots.messageBot(ThreadId.make("chat-loop"), {
              text: "Urgent ping",
              urgent: true,
            });
            // Permanent failure must not claim "now" and must not retry forever every 2 min.
            expect(res).toEqual({ bot: "Pip", delivery: "held" });
            expect(yield* Queue.size(harness.commands)).toBe(1);
            yield* Queue.take(harness.commands);
            yield* TestClock.adjust("10 minutes");
            expect(yield* Queue.size(harness.commands)).toBe(0);
          }),
        undefined,
        {
          failDispatch: (command) =>
            command.type === "message.dispatch"
              ? { _tag: "ThreadManagementThreadNotFoundError" }
              : undefined,
        },
      ),
  );

  it.effect(
    "throttles rapid urgent message_bot calls from one chat and caps paused held queue",
    () =>
      withBots({ enabled: true, list: [savedBot()] }, (harness) =>
        Effect.gen(function* () {
          harness.shells.set("chat-a", { title: "Chat A" });
          harness.shells.set("chat-b", { title: "Chat B" });
          // First urgent call from Chat A wakes immediately; a second within 2m batches as "soon".
          expect(
            yield* harness.bots.messageBot(ThreadId.make("chat-a"), {
              text: "First",
              urgent: true,
            }),
          ).toEqual({ bot: "Pip", delivery: "now" });
          expect(yield* Queue.size(harness.commands)).toBe(1);
          yield* Queue.take(harness.commands);

          expect(
            yield* harness.bots.messageBot(ThreadId.make("chat-a"), {
              text: "Second",
              urgent: true,
            }),
          ).toEqual({ bot: "Pip", delivery: "soon" });
          expect(yield* Queue.size(harness.commands)).toBe(0);

          // A different chat can still send an urgent wake immediately.
          expect(
            yield* harness.bots.messageBot(ThreadId.make("chat-b"), {
              text: "Other",
              urgent: true,
            }),
          ).toEqual({ bot: "Pip", delivery: "now" });
          const combined = yield* Queue.take(harness.commands);
          expect(parseBotWake(wakeText(combined))).toHaveLength(2);

          // Paused bot caps held items at BOT_HELD_MAX.
          yield* harness.bots.mutate({ type: "pause", botId: "bot-fixed", paused: true });
          for (let i = 0; i < BotService.BOT_HELD_MAX + 15; i++) {
            yield* harness.bots.messageBot(ThreadId.make("chat-a"), { text: `msg-${i}` });
          }
          const state = yield* harness.bots.subscribe().pipe(Stream.runHead);
          expect(state._tag === "Some" && state.value.bots[0]?.waiting).toBe(
            BotService.BOT_HELD_MAX,
          );
        }),
      ),
  );

  it.effect("enforces answerQuestions and manageChats permissions on wake/routine turns", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        const scope = { thread: { threadId: bot.threadId } } as never;
        const guard = (tool: string, payload: unknown) => guardBotToolCall(scope, tool, payload)!;
        // Default bot has answerQuestions: false: wake & routine turns cannot answer other chats' questions.
        harness.activeRuns.set(bot.threadId, [
          { status: "running", userMessageId: "message:bot:bot-fixed:9" },
        ]);
        expect(yield* guard("t3_pending_request_respond", { threadId: "chat-a" })).toContain(
          "Answering other chats' questions is off",
        );
        expect(yield* guard("t3_workflow_stop", {})).toContain("Ask the user first");
        expect(yield* guard("t3_thread_organize", { action: "archive" })).toContain(
          "Ask the user first",
        );
        harness.activeRuns.set(bot.threadId, [
          { status: "running", userMessageId: "scheduled-task-message:task-1:at" },
        ]);
        expect(yield* guard("t3_pending_request_respond", { threadId: "chat-a" })).toContain(
          "Answering other chats' questions is off",
        );
        // User-started turn may answer when asked.
        harness.activeRuns.set(bot.threadId, [
          { status: "running", userMessageId: "message:user-typed" },
        ]);
        expect(yield* guard("t3_pending_request_respond", { threadId: "chat-a" })).toBeUndefined();

        // Turning manageChats off blocks t3_workflow_stop, t3_thread_organize, and t3_queue too.
        yield* harness.bots.mutate({
          type: "update",
          botId: bot.id,
          permissions: { manageChats: false, answerQuestions: true },
        });
        expect(yield* guard("t3_workflow_stop", {})).toContain("Managing chats is off");
        expect(yield* guard("t3_thread_organize", { action: "pin" })).toContain(
          "Managing chats is off",
        );
        expect(yield* guard("t3_queue", { action: "cancel" })).toContain("Managing chats is off");
        // answerQuestions: true allows answering on a wake turn.
        harness.activeRuns.set(bot.threadId, [
          { status: "running", userMessageId: "message:bot:bot-fixed:10" },
        ]);
        expect(yield* guard("t3_pending_request_respond", { threadId: "chat-a" })).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "a tool call waits for records that fail once and is refused when they stay unread",
    () => {
      let failures = 2;
      return withBots(
        { enabled: true, list: [savedBot()] },
        (harness) =>
          Effect.gen(function* () {
            const bot = savedBot();
            const scope = { thread: { threadId: bot.threadId } } as never;
            const guard = Effect.fnUntraced(function* (tool: string) {
              const call = yield* Effect.forkChild(guardBotToolCall(scope, tool, {})!);
              yield* TestClock.adjust("1 second");
              return yield* Fiber.join(call);
            });
            harness.activeRuns.set(bot.threadId, [
              { status: "running", userMessageId: "message:typed" },
            ]);
            expect(yield* guard("t3_thread_interrupt")).toBeUndefined();
            failures = Number.POSITIVE_INFINITY;
            for (const tool of ["t3_thread_interrupt", "t3_pending_request_respond"])
              expect(yield* guard(tool)).toContain("could not check");
            expect(yield* guard("t3_thread_list")).toBeUndefined();
          }),
        undefined,
        { failRecords: () => (failures-- > 0 ? new Error("database is locked") : undefined) },
      );
    },
  );

  it.effect("cleans up home thread and folder when saving a new bot fails", () =>
    withBots(
      { enabled: true },
      (harness) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const created = yield* harness.bots
            .mutate({ type: "create", name: "Rollback", color: "blue", target })
            .pipe(Effect.flip);
          expect(created.reason).toBe("write");
          const first = yield* Queue.take(harness.commands);
          const second = yield* Queue.take(harness.commands);
          expect(first.type).toBe("thread.create");
          expect(second).toMatchObject({
            type: "thread.delete",
            threadId: first.type === "thread.create" ? first.threadId : undefined,
          });
          const botsDir = path.join(harness.stateDir, "bots");
          const entries = (yield* fs.exists(botsDir)) ? yield* fs.readDirectory(botsDir) : [];
          expect(entries).toEqual([]);
        }),
      undefined,
      {
        failModifySettings: () => new Error("disk full"),
      },
    ),
  );

  it.live("a memory file changed by hand or unreadable at the start is never written over", () => {
    let reads = 0;
    const file = (stateDir: string, path: Path.Path) =>
      path.join(stateDir, "bots", "bot-fixed", "memory.md");
    return withBots(
      { enabled: true, list: [savedBot()] },
      (harness) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const bot = savedBot();
          const memoryFile = file(harness.stateDir, path);
          const texts = (memory: ReadonlyArray<{ readonly text: string }>) =>
            memory.map((entry) => entry.text);
          expect(texts(yield* harness.bots.memory(bot.threadId, { add: "Likes tea." }))).toEqual([
            "Lives in Oslo.",
            "Likes tea.",
          ]);
          yield* fs.writeFileString(
            memoryFile,
            (yield* fs.readFileString(memoryFile)).replace("Oslo", "Bergen"),
          );
          expect(texts(yield* harness.bots.memory(bot.threadId, { add: "Has a cat." }))).toEqual([
            "Lives in Bergen.",
            "Likes tea.",
            "Has a cat.",
          ]);
        }),
      (stateDir) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.dirname(file(stateDir, path)), { recursive: true });
          yield* fs.writeFileString(
            file(stateDir, path),
            "# Memory\n\n- [m1] 2026-12-01: Lives in Oslo.\n",
          );
        }),
      {
        fileSystem: (fs) => ({
          ...fs,
          // Too many open files while the server starts: the first read and its three repeats.
          readFileString: (filePath, encoding) =>
            Effect.suspend(() =>
              filePath.endsWith("memory.md") && ++reads <= 4
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "readFile",
                      pathOrDescriptor: filePath,
                    }),
                  )
                : fs.readFileString(filePath, encoding),
            ),
        }),
      },
    );
  });

  it.effect("a paused bot accepts only messages and routines it could save", () => {
    let full = false;
    const bot = savedBot();
    return withBots(
      { enabled: true, list: [bot] },
      ({ bots, commands }) =>
        Effect.gen(function* () {
          yield* bots.mutate({ type: "pause", botId: bot.id, paused: true });
          yield* holdBotRoutine(bot.threadId, "First")!;
          full = true;
          expect((yield* holdBotRoutine(bot.threadId, "Second")!.pipe(Effect.result))._tag).toBe(
            "Failure",
          );
          const send = () => bots.messageBot(ThreadId.make("chat"), { text: "Ready" });
          expect((yield* send().pipe(Effect.flip)).reason).toBe("write");
          full = false;
          yield* send();
          yield* bots.mutate({ type: "pause", botId: bot.id, paused: false });
          expect(parseBotWake(wakeText(yield* Queue.take(commands)))).toEqual([
            { kind: "routine", text: "First" },
            { kind: "message", threadId: "chat", title: "A chat", text: "Ready" },
          ]);
        }),
      undefined,
      {
        fileSystem: (fs) => ({
          ...fs,
          writeFileString: (file, text, options) =>
            full ? Effect.fail(ioError(file)) : fs.writeFileString(file, text, options),
        }),
      },
    );
  });

  it.effect("failed watch changes cannot slip into a later save", () => {
    let full = false;
    return withBots(
      { enabled: true, list: [savedBot()] },
      ({ bots, shells }) =>
        Effect.gen(function* () {
          const { threadId } = savedBot();
          for (const id of ["first", "second", "third"]) shells.set(id, { title: id });
          const watch = (id: string) => bots.watch(threadId, { threadIds: [id] });
          yield* watch("first");
          full = true;
          expect((yield* bots.unwatch(threadId, ["first"]).pipe(Effect.flip)).reason).toBe("write");
          expect((yield* watch("second").pipe(Effect.flip)).reason).toBe("write");
          full = false;
          expect((yield* watch("third")).map((w) => w.threadId)).toEqual(["first", "third"]);
        }),
      undefined,
      {
        fileSystem: (fs) => ({
          ...fs,
          writeFileString: (file, text, options) =>
            full ? Effect.fail(ioError(file)) : fs.writeFileString(file, text, options),
        }),
      },
    );
  });

  it.effect("a full disk keeps a bot's notes, and the note tried again is there once", () => {
    let full = false;
    return withBots(
      { enabled: true, list: [savedBot()] },
      (harness) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const bot = savedBot();
          yield* harness.bots.memory(bot.threadId, { add: "Likes tea." });
          full = true;
          const failed = yield* harness.bots
            .memory(bot.threadId, { add: "Has a cat." })
            .pipe(Effect.flip);
          expect(failed.reason).toBe("write");
          expect(
            yield* fs.readFileString(path.join(harness.stateDir, "bots", bot.id, "memory.md")),
          ).toContain("Likes tea.");
          full = false;
          const again = yield* harness.bots.memory(bot.threadId, { add: "Has a cat." });
          expect(again.map((entry) => entry.text)).toEqual(["Likes tea.", "Has a cat."]);
        }),
      undefined,
      {
        fileSystem: (fs) => ({
          ...fs,
          // What a full disk does: the file is emptied first, then the text finds no room.
          writeFileString: (filePath, text, writeOptions) =>
            full
              ? fs.writeFileString(filePath, "", writeOptions).pipe(
                  Effect.andThen(
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFile",
                        pathOrDescriptor: filePath,
                      }),
                    ),
                  ),
                )
              : fs.writeFileString(filePath, text, writeOptions),
        }),
      },
    );
  });

  it.effect("a routine missed all night is one line and pushes no chat's report out", () =>
    withBots({ enabled: true, list: [savedBot()] }, (harness) =>
      Effect.gen(function* () {
        const bot = savedBot();
        harness.shells.set("chat-a", { title: "Docs chat" });
        yield* harness.bots.mutate({ type: "pause", botId: bot.id, paused: true });
        yield* harness.bots.messageBot(ThreadId.make("chat-a"), { text: "Server is down" });
        for (let i = 0; i < BotService.BOT_HELD_MAX + 5; i++)
          yield* holdBotRoutine(bot.threadId, "Check the mail")!;
        yield* holdBotRoutine(bot.threadId, "Check the build")!;
        yield* harness.bots.mutate({ type: "pause", botId: bot.id, paused: false });
        expect(parseBotWake(wakeText(yield* Queue.take(harness.commands)))).toEqual([
          { kind: "message", threadId: "chat-a", title: "Docs chat", text: "Server is down" },
          { kind: "routine", text: "Check the mail" },
          { kind: "routine", text: "Check the build" },
        ]);
      }),
    ),
  );

  it.effect("a phone that drops its line while a bot is made or deleted leaves no half bot", () => {
    let reached = Deferred.makeUnsafe<void>();
    let release = Deferred.makeUnsafe<void>();
    return withBots(
      { enabled: true },
      (harness) =>
        Effect.gen(function* () {
          const list = SubscriptionRef.get(harness.settings).pipe(
            Effect.map((settings) => settings.bots.list),
          );
          const dropped = (operation: Parameters<typeof harness.bots.mutate>[0]) =>
            Effect.gen(function* () {
              reached = Deferred.makeUnsafe<void>();
              release = Deferred.makeUnsafe<void>();
              const call = yield* harness.bots.mutate(operation).pipe(Effect.forkChild);
              yield* Deferred.await(reached);
              const drop = yield* Fiber.interrupt(call).pipe(Effect.forkChild);
              yield* Effect.yieldNow;
              yield* Deferred.succeed(release, undefined);
              yield* Fiber.join(drop);
            });
          yield* dropped({ type: "create", name: "Milo", color: "blue", target });
          expect((yield* Queue.take(harness.commands)).type).toBe("thread.create");
          const made = yield* list;
          expect(made.map((bot) => bot.name)).toEqual(["Milo"]);
          yield* dropped({ type: "delete", botId: made[0]!.id });
          expect((yield* Queue.take(harness.commands)).type).toBe("thread.delete");
          expect(yield* list).toEqual([]);
        }),
      undefined,
      {
        duringDispatch: () =>
          Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Effect.suspend(() => Deferred.await(release))),
          ),
      },
    );
  });

  it.effect("a failed chat deletion keeps the bot and its notes until a successful retry", () => {
    let locked = true;
    const bot = savedBot();
    return withBots(
      { enabled: true, list: [bot] },
      ({ bots, shells, stateDir, settings }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const folder = `${stateDir}/bots/${bot.id}`;
          shells.set(bot.threadId, { title: bot.name });
          yield* bots.memory(bot.threadId, { add: "Keep this" });
          const remove = bots.mutate({ type: "delete", botId: bot.id });
          const result = yield* Effect.result(remove);
          expect((yield* SubscriptionRef.get(settings)).bots.list).toHaveLength(1);
          expect(yield* fs.readFileString(`${folder}/memory.md`)).toContain("Keep this");
          expect(result._tag).toBe("Failure");
          locked = false;
          yield* remove;
          expect((yield* SubscriptionRef.get(settings)).bots.list).toHaveLength(0);
          expect(yield* fs.exists(folder)).toBe(false);
        }),
      undefined,
      { failDispatch: () => (locked ? new Error("database is locked") : undefined) },
    );
  });

  it.effect("an update that arrives while a bot is deleted does not bring its folder back", () => {
    let arrives: Effect.Effect<void> = Effect.void;
    return withBots(
      { enabled: true, list: [savedBot()] },
      (harness) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          harness.shells.set("chat-a", { title: "Docs chat" });
          yield* harness.bots.memory(savedBot().threadId, { add: "Likes tea." });
          arrives = harness.bots
            .messageBot(ThreadId.make("chat-a"), { text: "Done" })
            .pipe(Effect.ignore);
          yield* harness.bots.mutate({ type: "delete", botId: "bot-fixed" });
          expect(yield* fs.exists(path.join(harness.stateDir, "bots", "bot-fixed"))).toBe(false);
        }),
      undefined,
      { duringSave: Effect.suspend(() => arrives) },
    );
  });

  it.effect(
    "a watch and a message still reading a chat when the bot goes away cannot recreate its folder",
    () => {
      const release = Deferred.makeUnsafe<void>();
      const bot = savedBot();
      return withBots(
        { enabled: true, list: [bot] },
        ({ bots, shells, stateDir, shellReads }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            shells.set("chat", { title: "Build" });
            yield* bots.memory(bot.threadId, { add: "Note" });
            const watch = yield* bots
              .watch(bot.threadId, { threadIds: ["chat"] })
              .pipe(Effect.result, Effect.forkChild);
            const message = yield* bots
              .messageBot(ThreadId.make("chat"), { text: "Ready" })
              .pipe(Effect.result, Effect.forkChild);
            yield* Queue.take(shellReads);
            yield* Queue.take(shellReads);
            yield* bots.mutate({ type: "delete", botId: bot.id });
            yield* Deferred.succeed(release, undefined);
            const results = [yield* Fiber.join(watch), yield* Fiber.join(message)];
            expect(yield* fs.exists(`${stateDir}/bots/${bot.id}`)).toBe(false);
            expect(results.map((r) => r._tag)).toEqual(["Failure", "Failure"]);
          }),
        undefined,
        { duringShellRead: Deferred.await(release) },
      );
    },
  );

  it.effect("renaming again after the chat's own name could not be changed changes it", () => {
    let failing = true;
    return withBots(
      { enabled: true, list: [savedBot()] },
      (harness) =>
        Effect.gen(function* () {
          const rename = harness.bots.mutate({ type: "update", botId: "bot-fixed", name: "Juno" });
          expect((yield* rename.pipe(Effect.flip)).reason).toBe("unavailable");
          yield* Queue.take(harness.commands);
          failing = false;
          yield* rename;
          expect(yield* Queue.size(harness.commands)).toBe(1);
          expect(yield* Queue.take(harness.commands)).toMatchObject({
            type: "thread.metadata.update",
            title: "Juno",
          });
        }),
      undefined,
      { failDispatch: () => (failing ? new Error("database is locked") : undefined) },
    );
  });

  it.effect("answers a create sent again after a lost answer with the bot it made", () =>
    withBots({ enabled: true }, (harness) =>
      Effect.gen(function* () {
        const create = (name: string, clientRequestId: string) =>
          harness.bots.mutate({ type: "create", name, color: "blue", target, clientRequestId });
        const first = yield* create("Milo", "one");
        expect(first.bot?.name).toBe("Milo");
        expect(yield* create("Milo", "one")).toEqual(first);
        expect(yield* Queue.size(harness.commands)).toBe(1);
        // Pressed anew it is a second bot, which needs a name of its own.
        expect((yield* create("Milo", "two").pipe(Effect.flip)).reason).toBe("invalid");
        expect((yield* create("Juno", "two")).bot?.name).toBe("Juno");
      }),
    ),
  );

  it.effect("gives a chat sent again after a lost answer the ids of the first try", () =>
    withBots({ enabled: true }, (harness) =>
      Effect.gen(function* () {
        const { bot } = yield* harness.bots.mutate({
          type: "create",
          name: "Milo",
          color: "blue",
          target,
        });
        yield* Queue.take(harness.commands);
        harness.shells.set(ThreadId.make("chat-ok"), { title: "Live" });
        const send = (clientRequestId?: string) =>
          harness.bots
            .mutate({
              type: "send",
              botId: bot!.id,
              threadId: ThreadId.make("chat-ok"),
              ...(clientRequestId === undefined ? {} : { clientRequestId }),
            })
            .pipe(
              Effect.andThen(Queue.take(harness.commands)),
              Effect.map((command) =>
                command.type === "message.dispatch" ? [command.commandId, command.messageId] : [],
              ),
            );
        const first = yield* send("one");
        expect(first).toHaveLength(2);
        expect(yield* send("one")).toEqual(first);
        expect(yield* send("two")).not.toEqual(first);
        expect(yield* send()).not.toEqual(yield* send());
      }),
    ),
  );

  it.effect("rejects invalid watch events and sending a deleted or self chat to a bot", () =>
    withBots({ enabled: true }, (harness) =>
      Effect.gen(function* () {
        const created = yield* harness.bots.mutate({
          type: "create",
          name: "Milo",
          color: "blue",
          target,
        });
        const bot = created.bot!;
        yield* Queue.take(harness.commands);
        harness.shells.set(ThreadId.make("chat-ok"), {
          id: ThreadId.make("chat-ok"),
          title: "Live",
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell);
        harness.shells.set(ThreadId.make("chat-deleted"), {
          id: ThreadId.make("chat-deleted"),
          title: "Gone",
          deletedAt: DateTime.makeUnsafe(1_000),
        } as unknown as OrchestrationV2ThreadShell);

        const badEvents = yield* harness.bots
          .watch(bot.threadId, {
            threadIds: ["chat-ok"],
            events: ["unknown" as never],
          })
          .pipe(Effect.flip);
        expect(badEvents.reason).toBe("invalid");

        const sendDeleted = yield* harness.bots
          .mutate({
            type: "send",
            botId: bot.id,
            threadId: ThreadId.make("chat-deleted"),
          })
          .pipe(Effect.flip);
        expect(sendDeleted.reason).toBe("notFound");

        const sendSelf = yield* harness.bots
          .mutate({
            type: "send",
            botId: bot.id,
            threadId: bot.threadId,
          })
          .pipe(Effect.flip);
        expect(sendSelf.reason).toBe("invalid");
      }),
    ),
  );
});
