/**
 * BotService - Settings > Bots on the server.
 *
 * A bot is a normal SSHCode chat (its home chat) plus a folder, `<userdata>/bots/<id>/`, with
 * its memory and the chats it watches. Bots are defined in server settings; this service
 * makes and removes their chats and folders, keeps their memory and watches, and wakes a bot
 * with one batched note when watched chats finish, fail or ask, or another chat messages it.
 *
 * While Bots are off, or on with no bots, it does nothing: no event subscription, no timers,
 * no tools and no instructions reach any agent.
 *
 * @module BotService
 */
import {
  BOT_MEMORY_ENTRY_MAX,
  BOT_MESSAGE_MAX,
  BOT_NAME_MAX,
  BOT_PERSONALITY_MAX,
  BOT_SEND_NOTE_MAX,
  BOT_WATCH_EVENTS,
  BOT_WATCH_MAX,
  type Bot,
  type BotMemoryEntry,
  type BotOperation,
  type BotOperationResult,
  BotsError,
  type BotsState,
  type BotsView,
  type BotWatch,
  type BotWatchEvent,
  botColor,
  botsSettings,
  CommandId,
  DEFAULT_BOT_PERMISSIONS,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  isBotThread,
  registerBotInstructions,
  registerBotThreadCheck,
  registerKnownBotThreadCheck,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  type BotWakeItem,
  botSendText,
  botWakeSummary,
  botWakeText,
  clipText,
} from "@t3tools/shared/bots";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { registerEagerCardsCheck } from "../mcp/toolkits/cards/tools.ts";
import { runReplyPreview } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { NeedsYouTracker, type StoppedRun } from "../overview/NeedsYouTracker.ts";
import { makePostedOnce } from "../postedOnce.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import { SCHEDULE_MESSAGE_PREFIX } from "../scheduledTasks/scheduleMessageId.ts";
import * as ServerSettings from "../serverSettings.ts";
import { botInstructions } from "./botInstructions.ts";
import {
  EMPTY_WATCH_FILE,
  formatMemory,
  formatWatches,
  MEMORY_FILE,
  MEMORY_MAX_ENTRIES,
  parseMemory,
  parseWatches,
  WATCHES_FILE,
} from "./botFiles.ts";
import {
  MANAGE_CHAT_TOOLS,
  registerBotRoutineGate,
  registerBotTools,
  registerBotToolGuard,
  setBotThreads,
  showCardAvailable,
} from "./botsRuntime.ts";

/** Updates wait this long for others to join them before they wake the bot. */
export const BOT_BATCH_WINDOW_MS = 60_000;
/** Least time between two batched wakes of one bot. Questions and failures skip both. */
export const BOT_MIN_WAKE_GAP_MS = 120_000;
/** Maximum held updates kept per bot (paused or waiting on a window); newest survive. */
export const BOT_HELD_MAX = 50;
/** Default events for a watch. */
const DEFAULT_WATCH_EVENTS: ReadonlyArray<BotWatchEvent> = ["finished", "failed", "question"];
/** Ids written into a wake note's message, so the bot's reply can be told apart from the user's turns. */
const WAKE_MESSAGE_PREFIX = "message:bot:";
const wakeCommandId = (botId: string, noteId: string) =>
  CommandId.make(`server:bot:${botId}:${noteId}`);
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/u;
/** Handled run and request ids per chat, so a repeated event can't wake twice. */
const SEEN_PER_THREAD = 32;

export interface BotWatchView extends BotWatch {
  readonly title: string;
}

export class BotService extends Context.Service<
  BotService,
  {
    readonly subscribe: () => Stream.Stream<BotsState, BotsError>;
    readonly mutate: (operation: BotOperation) => Effect.Effect<BotOperationResult, BotsError>;
    /** `bot_memory` from a bot's own chat. */
    readonly memory: (
      botThreadId: ThreadId,
      input: {
        readonly add?: string | undefined;
        readonly expectedText?: string | undefined;
        readonly replace?: { readonly id: string; readonly text: string } | undefined;
        readonly remove?: string | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<BotMemoryEntry>, BotsError>;
    /** `watch_chats` from a bot's own chat. */
    readonly watch: (
      botThreadId: ThreadId,
      input: {
        readonly threadIds: ReadonlyArray<string>;
        readonly events?: ReadonlyArray<BotWatchEvent> | undefined;
        readonly until?: string | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<BotWatchView>, BotsError>;
    readonly unwatch: (
      botThreadId: ThreadId,
      threadIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<BotWatchView>, BotsError>;
    /** `message_bot` from any other chat. */
    readonly messageBot: (
      fromThreadId: ThreadId,
      input: {
        readonly text: string;
        readonly bot?: string | undefined;
        readonly urgent?: boolean | undefined;
      },
    ) => Effect.Effect<
      { readonly bot: string; readonly delivery: "now" | "soon" | "held" },
      BotsError
    >;
  }
>()("t3/bots/BotService") {}

interface BotRuntime {
  bot: Bot;
  memory: ReadonlyArray<BotMemoryEntry>;
  watches: ReadonlyArray<BotWatch>;
  held: ReadonlyArray<BotWakeItem>;
  /**
   * The id `held` goes out under, saved with it: a server that stopped right after the delivery
   * sends the same note again under the same id, and the chat takes it once.
   */
  noteId: string;
  /** Its watches file could not be read yet; until it is, nothing may be written over it. */
  watchesUnread: boolean;
  timer: Fiber.Fiber<void> | null;
  lastWakeAt: number | null;
  /** Last urgent message_bot wake per source chat, breaking instant chat↔bot ping-pong loops. */
  urgentFrom: Map<string, number>;
}

const fail = (reason: BotsError["reason"], message: string) => new BotsError({ reason, message });

function isPermanentDeliveryError(error: unknown): boolean {
  const tag =
    typeof error === "object" && error !== null && "_tag" in error
      ? (error as { readonly _tag?: unknown })._tag
      : undefined;
  return (
    tag === "ThreadManagementThreadNotFoundError" ||
    tag === "ThreadManagementThreadArchivedError" ||
    tag === "ThreadManagementProviderInstanceDisabledError" ||
    tag === "OrchestratorThreadNotFoundError"
  );
}

function sameItem(left: BotWakeItem, right: BotWakeItem): boolean {
  return left.kind === "event"
    ? right.kind === "event" && left.threadId === right.threadId && left.event === right.event
    : left.kind === "routine" && right.kind === "routine" && left.text === right.text;
}

/**
 * A repeated event for the same chat counts up instead of adding a line, and a routine missed
 * again and again is one line: hours of them must not push out what chats reported.
 */
function addItem(held: ReadonlyArray<BotWakeItem>, item: BotWakeItem): ReadonlyArray<BotWakeItem> {
  const index = held.findIndex((existing) => sameItem(existing, item));
  const next =
    index < 0
      ? [...held, item]
      : held.map((entry, at) =>
          at === index && entry.kind === "event" && item.kind === "event"
            ? { ...item, count: (entry.count ?? 1) + 1 }
            : entry,
        );
  return next.length > BOT_HELD_MAX ? next.slice(-BOT_HELD_MAX) : next;
}

const firstLine = (text: string) => clipText(text.split("\n", 1)[0] ?? "", 160);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const scheduledTasks = yield* Effect.serviceOption(ScheduledTasks.ScheduledTaskService);
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);

  let view: BotsView = botsSettings(undefined);
  const runtimes = new Map<string, BotRuntime>();
  const byThread = new Map<string, string>();
  const knownThreads = new Set<string>();
  const state = yield* SubscriptionRef.make<BotsState>({ bots: [] });
  let watcher: Fiber.Fiber<void> | null = null;
  const seen = new Map<string, Array<string>>();

  const uuid = crypto.randomUUIDv4().pipe(Effect.orDie);
  const botDir = (id: string) => path.join(config.stateDir, "bots", id);
  const runtimeForThread = (threadId: string | undefined) => {
    const id = threadId === undefined ? undefined : byThread.get(threadId);
    return id === undefined ? undefined : runtimes.get(id);
  };
  // A chat read or the wait for the lock can outlive the bot. Even a bot
  // turned off and back on has a new copy of its files in memory.
  const requireCurrent = (runtime: BotRuntime) =>
    runtimes.get(runtime.bot.id) === runtime
      ? Effect.void
      : Effect.fail(fail("unavailable", "That bot is no longer available."));

  // Every lookup reads the live view, so turning Bots off takes effect at once.
  registerBotThreadCheck((threadId) => view.active && byThread.has(threadId));
  registerKnownBotThreadCheck((threadId) => knownThreads.has(threadId));
  // A bot answers in cards, so its chat lists show_card up front at every Token use level.
  registerEagerCardsCheck(isBotThread);
  registerBotInstructions((threadId, options) => {
    const runtime = runtimeForThread(threadId);
    if (runtime === undefined) return null;
    return botInstructions({
      name: runtime.bot.name,
      personality: runtime.bot.personality,
      permissions: runtime.bot.permissions,
      memory: options?.memory === false ? [] : runtime.memory,
      cards: showCardAvailable(),
    });
  });

  const nowMs = Clock.currentTimeMillis;
  // The day as the owner's clock shows it; a UTC day reads a day ahead every evening.
  const today = DateTime.now.pipe(
    Effect.map((now) => DateTime.formatIsoDate(DateTime.setZone(now, DateTime.zoneMakeLocal()))),
  );

  const watchAlive = (watch: BotWatch, now: number) =>
    watch.until === undefined || !(Date.parse(watch.until) <= now);

  const publish = Effect.gen(function* () {
    const now = yield* nowMs;
    yield* SubscriptionRef.set(state, {
      bots: view.active
        ? view.list.flatMap((bot) => {
            const runtime = runtimes.get(bot.id);
            if (runtime === undefined) return [];
            return [
              {
                botId: bot.id,
                memory: runtime.memory,
                watching: runtime.watches.filter((watch) => watchAlive(watch, now)),
                waiting: bot.paused ? runtime.held.length : 0,
              },
            ];
          })
        : [],
    });
  });

  // In one step, so a full disk or a crash leaves the old notes and not an empty file.
  const writeFile = (id: string, name: string, text: string) =>
    writeFileStringAtomically({ filePath: path.join(botDir(id), name), contents: text }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(() => fail("write", "The bot's files could not be saved. Try again.")),
    );
  /** Null for a file that isn't there. One that can't be read is an error, never an empty file. */
  const readFile = (id: string, name: string) =>
    fileSystem.readFileString(path.join(botDir(id), name)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null as string | null),
      ),
      Effect.retry({ times: 3, schedule: Schedule.spaced("100 millis") }),
    );

  const readWatches = Effect.fnUntraced(function* (botId: string) {
    const text = yield* readFile(botId, WATCHES_FILE);
    const file = text === null ? EMPTY_WATCH_FILE : parseWatches(text);
    // A crash can leave an accepted note on disk. Check before a new update
    // joins it and gives the whole batch a fresh command id.
    if (
      file.noteId !== undefined &&
      file.held.length > 0 &&
      (yield* threads.hasReceipt(wakeCommandId(botId, file.noteId), { acceptedOnly: true }))
    )
      return { ...file, held: [] };
    return file;
  });

  /** Reads a watches file the start could not, and adds what came in since. Under the lock. */
  const readUnreadWatches = (runtime: BotRuntime) =>
    Effect.gen(function* () {
      if (!runtime.watchesUnread) return;
      const file = yield* readWatches(runtime.bot.id).pipe(
        Effect.mapError(() =>
          fail("unavailable", "The bot's watched chats could not be read. Try again."),
        ),
      );
      const now = yield* nowMs;
      runtime.watchesUnread = false;
      runtime.watches = file.watches.filter((watch) => watchAlive(watch, now));
      if (runtime.held.length === 0 && file.noteId !== undefined) runtime.noteId = file.noteId;
      runtime.held = runtime.held.reduce(addItem, file.held.slice(-BOT_HELD_MAX));
    });
  const saveWatches = (runtime: BotRuntime, watches?: ReadonlyArray<BotWatch>) =>
    readUnreadWatches(runtime).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          writeFile(
            runtime.bot.id,
            WATCHES_FILE,
            formatWatches({
              watches: watches ?? runtime.watches,
              held: runtime.held,
              noteId: runtime.noteId,
            }),
          ),
        ),
      ),
    );
  const loadRuntime = (bot: Bot) =>
    Effect.gen(function* () {
      const readOrNull = (name: string) =>
        readFile(bot.id, name).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("a bot's file could not be read", { botId: bot.id, name, cause }),
          ),
          Effect.orElseSucceed(() => null),
        );
      const memoryText = yield* readOrNull(MEMORY_FILE);
      let watchesUnread = false;
      const file = yield* readWatches(bot.id).pipe(
        Effect.catch((cause) => {
          watchesUnread = true;
          return Effect.logWarning("a bot's file could not be read", {
            botId: bot.id,
            name: WATCHES_FILE,
            cause,
          }).pipe(Effect.as(EMPTY_WATCH_FILE));
        }),
      );
      const now = yield* nowMs;
      return {
        bot,
        memory: memoryText === null ? [] : parseMemory(memoryText),
        watches: file.watches.filter((watch) => watchAlive(watch, now)),
        held: file.held.slice(-BOT_HELD_MAX),
        noteId: file.noteId ?? (yield* uuid),
        watchesUnread,
        timer: null,
        lastWakeAt: null,
        urgentFrom: new Map(),
      } satisfies BotRuntime;
    });

  const stopTimer = (runtime: BotRuntime) =>
    Effect.suspend(() => {
      const timer = runtime.timer;
      runtime.timer = null;
      return timer === null ? Effect.void : Fiber.interrupt(timer);
    });

  /** Posts everything held as one note. Called under the lock. Returns true when delivered. */
  const deliver = (runtime: BotRuntime): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      yield* stopTimer(runtime);
      if (runtime.held.length === 0 || !view.active || runtime.bot.paused) return false;
      const items = runtime.held;
      const id = runtime.noteId;
      const outcome = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: wakeCommandId(runtime.bot.id, id),
          threadId: runtime.bot.threadId,
          messageId: MessageId.make(`${WAKE_MESSAGE_PREFIX}${runtime.bot.id}:${id}`),
          text: botWakeText(items),
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: botWakeSummary(items),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as("delivered" as const),
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            const permanent = isPermanentDeliveryError(error);
            return Effect.logWarning(
              permanent
                ? "bot update delivery stopped; bot chat or model is unavailable"
                : "bot update delivery failed; kept for the next try",
              {
                botId: runtime.bot.id,
                cause: error,
              },
            ).pipe(Effect.as(permanent ? ("permanent" as const) : ("transient" as const)));
          }),
        );
      if (outcome !== "delivered") {
        // The chat answers a refused command's id with the same refusal from then on.
        runtime.noteId = yield* uuid;
        if (outcome === "transient") yield* schedule(runtime, BOT_MIN_WAKE_GAP_MS);
        return false;
      }
      runtime.held = [];
      runtime.lastWakeAt = yield* nowMs;
      yield* saveWatches(runtime).pipe(Effect.ignore);
      return true;
    });

  /** Arms the bot's one timer; later updates join it without moving it. */
  const schedule = (runtime: BotRuntime, delayMs: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (runtime.timer !== null) return Effect.void;
      return Effect.sleep(delayMs).pipe(
        Effect.andThen(
          lock.withPermits(1)(
            Effect.suspend(() => {
              runtime.timer = null;
              return runtimes.get(runtime.bot.id) === runtime
                ? deliver(runtime).pipe(Effect.asVoid)
                : Effect.void;
            }),
          ),
        ),
        Effect.forkIn(scope),
        Effect.tap((fiber) => Effect.sync(() => (runtime.timer = fiber))),
        Effect.asVoid,
      );
    });

  const holdUpdate = (runtime: BotRuntime, item: BotWakeItem) =>
    Effect.gen(function* () {
      // A paused bot has no delivery until Resume. Confirm a message or routine only
      // once it survives a restart. Watched events have no sender to retry them.
      const confirmHold = runtime.bot.paused && item.kind !== "event";
      if (confirmHold) yield* readUnreadWatches(runtime);
      const held = addItem(runtime.held, item);
      const noteId = yield* uuid;
      if (confirmHold) yield* saveWatches({ ...runtime, held, noteId });
      runtime.held = held;
      runtime.noteId = noteId;
      if (!confirmHold) yield* saveWatches(runtime).pipe(Effect.ignore);
      if (runtime.bot.paused) yield* publish;
    }).pipe(Effect.uninterruptible);

  /** Holds one update and wakes the bot now, after the batch window, or on resume. Under the lock. */
  const enqueue = (runtime: BotRuntime, item: BotWakeItem, urgent: boolean) =>
    Effect.gen(function* () {
      yield* holdUpdate(runtime, item);
      if (runtime.bot.paused) return "held" as const;
      if (urgent) {
        const delivered = yield* deliver(runtime);
        return delivered ? ("now" as const) : ("held" as const);
      }
      const now = yield* nowMs;
      yield* schedule(
        runtime,
        runtime.lastWakeAt === null
          ? BOT_BATCH_WINDOW_MS
          : Math.max(BOT_BATCH_WINDOW_MS, runtime.lastWakeAt + BOT_MIN_WAKE_GAP_MS - now),
      );
      return "soon" as const;
    });

  /** Tries an unread watches file until it can be read; the bot watches nothing before that. */
  const keepReading = (runtime: BotRuntime) =>
    Effect.sleep("5 seconds").pipe(
      Effect.andThen(
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (runtimes.get(runtime.bot.id) !== runtime) return;
            // A save may have read it meanwhile, with updates the last server held.
            yield* readUnreadWatches(runtime);
            if (runtime.held.length > 0 && !runtime.bot.paused)
              yield* schedule(runtime, BOT_BATCH_WINDOW_MS);
            yield* publish;
          }),
        ),
      ),
      Effect.retry(Schedule.spaced("30 seconds")),
      Effect.ignore,
      Effect.forkIn(scope),
    );

  const remember = (key: string, id: string) => {
    const ids = seen.get(key) ?? [];
    if (ids.includes(id)) return false;
    ids.push(id);
    if (ids.length > SEEN_PER_THREAD) ids.shift();
    seen.set(key, ids);
    return true;
  };

  /** A queued turn may already own the preview by the time the previous one is announced. */
  const replyFor = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell, runId: RunId) {
    const previewRun = shell.activeRunId ?? shell.latestRunId;
    if (!previewRun || previewRun === runId) return shell.replyPreview;
    const { turnItems } = yield* threads.getThreadRecords(shell.id, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["assistant_message"],
    });
    return runReplyPreview(turnItems, runId);
  });

  /** What a watched chat's event means, once per run, request or message. */
  const watchEventOf = (
    event: OrchestrationV2DomainEvent,
  ): { readonly event: BotWatchEvent; readonly key: string } | null => {
    switch (event.type) {
      case "run.updated": {
        const status = event.payload.status;
        if (status === "completed") return { event: "finished", key: `run:${event.payload.id}` };
        // The app tries again by itself.
        if (event.payload.automaticProviderRetry?.status === "scheduled") return null;
        if (status === "failed" || status === "interrupted")
          return { event: "failed", key: `run:${event.payload.id}` };
        return null;
      }
      case "runtime-request.updated":
        return event.payload.status === "pending"
          ? { event: "question", key: `request:${event.payload.id}` }
          : null;
      case "message.updated":
        return event.payload.role === "user" && !event.payload.streaming
          ? { event: "message", key: `message:${event.payload.id}` }
          : null;
      default:
        return null;
    }
  };

  const watchersOf = (threadId: string, event: BotWatchEvent, now: number) =>
    [...runtimes.values()].filter((runtime) =>
      runtime.watches.some(
        (watch) =>
          watch.threadId === threadId && watchAlive(watch, now) && watch.events.includes(event),
      ),
    );
  const tell = (recipients: ReadonlyArray<BotRuntime>, item: BotWakeItem, urgent: boolean) =>
    lock.withPermits(1)(
      Effect.forEach(
        recipients,
        (runtime) =>
          runtimes.get(runtime.bot.id) === runtime ? enqueue(runtime, item, urgent) : Effect.void,
        { discard: true },
      ),
    );
  const logWatchFailure = Effect.catchCause((cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning("bot watch update failed", { cause: Cause.squash(cause) }),
  );

  const onEvent = (event: OrchestrationV2DomainEvent) =>
    Effect.gen(function* () {
      const threadId: string = event.threadId;
      const home = runtimeForThread(threadId);
      if (home !== undefined) return;
      if (event.type === "thread.deleted") {
        seen.delete(threadId);
        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            let changed = false;
            for (const runtime of runtimes.values()) {
              const kept = runtime.watches.filter((watch) => watch.threadId !== threadId);
              if (kept.length === runtime.watches.length) continue;
              runtime.watches = kept;
              changed = true;
              yield* saveWatches(runtime).pipe(Effect.ignore);
            }
            if (changed) yield* publish;
          }),
        );
        return;
      }
      const meaning = watchEventOf(event);
      if (meaning === null) return;
      const watchers = watchersOf(threadId, meaning.event, yield* nowMs);
      if (watchers.length === 0) return;
      const recipients =
        meaning.event === "message" && event.type === "message.updated"
          ? watchers.filter((runtime) => event.payload.senderThreadId !== runtime.bot.threadId)
          : watchers;
      if (recipients.length === 0) return;
      const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
      if (shell === null) return;
      // A failed try whose retry has begun: the retry speaks for the chat, and carries the same mark.
      if (
        meaning.event === "failed" &&
        event.type === "run.updated" &&
        event.payload.automaticProviderRetry?.status === "started" &&
        shell.latestRunId !== event.payload.id
      )
        return;
      if (!remember(threadId, meaning.key)) return;
      const reply =
        meaning.event === "finished" && event.type === "run.updated"
          ? yield* replyFor(shell, event.payload.id).pipe(Effect.orElseSucceed(() => null))
          : null;
      const item: BotWakeItem = {
        kind: "event",
        threadId,
        title: shell.title,
        event: meaning.event,
        ...(reply ? { detail: firstLine(reply) } : {}),
      };
      yield* tell(recipients, item, meaning.event === "question" || meaning.event === "failed");
    }).pipe(logWatchFailure);

  /** A restart cut a watched chat's turn and nothing continues it: no event will ever say so. */
  const onStoppedRun = ({ threadId, runId }: StoppedRun) =>
    Effect.gen(function* () {
      const watchers = watchersOf(threadId, "failed", yield* nowMs);
      if (watchers.length === 0) return;
      const shell = yield* threads.getThreadShell(threadId);
      if (shell?.latestRunId !== runId) return;
      if (!remember(threadId, `run:${runId}`)) return;
      // Not at once: a restart stops many chats in the same moment, which makes one note.
      yield* tell(
        watchers,
        {
          kind: "event",
          threadId,
          title: shell.title,
          event: "failed",
          detail: "Stopped by a restart.",
        },
        false,
      );
    }).pipe(logWatchFailure);
  const stoppedRuns = yield* Queue.unbounded<StoppedRun>();
  const tracker = yield* NeedsYouTracker;
  yield* Effect.acquireRelease(
    Effect.sync(() => tracker.onStoppedRun((entry) => void Queue.offerUnsafe(stoppedRuns, entry))),
    (stop) => Effect.sync(stop),
  );
  yield* Queue.take(stoppedRuns).pipe(
    Effect.flatMap(onStoppedRun),
    Effect.forever,
    Effect.forkIn(scope),
  );

  const startWatcher = Effect.suspend(() => {
    if (watcher !== null) return Effect.void;
    return Stream.runForEach(threads.streamDomainEvents, onEvent).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("bot event stream failed; restarting", {
              cause: Cause.squash(cause),
            }),
      ),
      Effect.andThen(Effect.sleep("5 seconds")),
      Effect.forever,
      Effect.forkIn(scope),
      Effect.tap((fiber) => Effect.sync(() => (watcher = fiber))),
      Effect.asVoid,
    );
  });
  const stopWatcher = Effect.suspend(() => {
    const fiber = watcher;
    watcher = null;
    return fiber === null ? Effect.void : Fiber.interrupt(fiber);
  });

  /** Follows settings: loads new bots, drops removed ones, and does nothing while off. */
  const applyView = (next: BotsView) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const live = next.active ? next.list.filter((bot) => SAFE_ID.test(bot.id)) : [];
        const ids = new Set(live.map((bot) => bot.id));
        const removed = [...runtimes].filter(([id]) => !ids.has(id));
        for (const [, runtime] of removed) yield* stopTimer(runtime);
        const loaded = new Map<string, BotRuntime>();
        for (const bot of live) {
          if (!runtimes.has(bot.id)) loaded.set(bot.id, yield* loadRuntime(bot));
        }
        // One step with no yield: a turn that starts meanwhile sees the old bots
        // or the new ones, never a chat missing its bot (or its bot block) or a
        // bot block with another save's permissions. MCP tool lists read the
        // permissions too; McpHttpServer announces the change on its own.
        setBotThreads({
          active: next.active,
          threads: new Map(live.map((bot) => [bot.threadId, { permissions: bot.permissions }])),
        });
        view = next;
        knownThreads.clear();
        for (const bot of next.list) knownThreads.add(bot.threadId);
        for (const [id] of removed) runtimes.delete(id);
        byThread.clear();
        const kept: Array<{ readonly runtime: BotRuntime; readonly resumed: boolean }> = [];
        for (const bot of live) {
          byThread.set(bot.threadId, bot.id);
          const existing = runtimes.get(bot.id);
          if (existing !== undefined) {
            kept.push({ runtime: existing, resumed: existing.bot.paused === true && !bot.paused });
            existing.bot = bot;
          } else {
            runtimes.set(bot.id, loaded.get(bot.id)!);
          }
        }
        for (const { runtime, resumed } of kept) {
          if (runtime.bot.paused) yield* stopTimer(runtime);
          else if (resumed) yield* deliver(runtime);
        }
        for (const runtime of loaded.values()) {
          // Updates the last server held wait out a fresh window.
          if (runtime.held.length > 0 && !runtime.bot.paused)
            yield* schedule(runtime, BOT_BATCH_WINDOW_MS);
          if (runtime.watchesUnread) yield* keepReading(runtime);
        }
        if (next.active) yield* startWatcher;
        else yield* stopWatcher;
        yield* publish;
      }),
    );

  const requireOn = Effect.suspend(() =>
    view.enabled
      ? Effect.void
      : Effect.fail(fail("off", "Bots are off. Turn them on in Settings > Bots.")),
  );
  const requireBot = (botId: string) =>
    Effect.suspend(() => {
      const runtime = runtimes.get(botId);
      return runtime === undefined
        ? Effect.fail(fail("notFound", "That bot no longer exists."))
        : Effect.succeed(runtime);
    });
  const requireBotThread = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const runtime = view.active ? runtimeForThread(threadId) : undefined;
      return runtime === undefined
        ? Effect.fail(fail("invalid", "Only a bot's own chat can use this."))
        : Effect.succeed(runtime);
    });

  const writeList = (update: (list: ReadonlyArray<Bot>) => ReadonlyArray<Bot>) =>
    settings
      .modifySettings((current) => Effect.succeed({ bots: { list: update(current.bots.list) } }))
      .pipe(
        Effect.mapError(() => fail("write", "The bot settings could not be saved. Try again.")),
        Effect.flatMap((saved) => applyView(botsSettings(saved))),
      );

  const writeListChecked = (
    update: (current: {
      readonly enabled: boolean;
      readonly list: ReadonlyArray<Bot>;
    }) => Effect.Effect<ReadonlyArray<Bot>, BotsError>,
  ) =>
    settings
      .modifySettings((current) =>
        update(current.bots).pipe(Effect.map((list) => ({ bots: { list } }))),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "BotsError"
            ? error
            : fail("write", "The bot settings could not be saved. Try again."),
        ),
        Effect.flatMap((saved) => applyView(botsSettings(saved))),
      );

  const cleanName = (name: string, list: ReadonlyArray<Bot>, selfId?: string) =>
    Effect.gen(function* () {
      const clean = name.replace(/\s+/gu, " ").trim().slice(0, BOT_NAME_MAX);
      if (clean.length === 0) return yield* fail("invalid", "Give the bot a name.");
      if (list.some((bot) => bot.id !== selfId && bot.name.toLowerCase() === clean.toLowerCase()))
        return yield* fail("invalid", `Another bot is already called ${clean}.`);
      return clean;
    });
  const cleanPersonality = (text: string | undefined) => {
    const clean = text?.trim().slice(0, BOT_PERSONALITY_MAX);
    return clean ? { personality: clean } : {};
  };
  const dispatchFailure = () =>
    fail("unavailable", "The bot's chat could not be changed. Try again.");

  const makeOnce = makePostedOnce<BotsError, BotOperationResult>();
  const create = makeOnce("create", (operation: Extract<BotOperation, { type: "create" }>) =>
    Effect.gen(function* () {
      yield* requireOn;
      const name = yield* cleanName(operation.name, view.list);
      const id = `bot-${(yield* uuid).slice(0, 12)}`;
      const threadId = ThreadId.make(`thread:bot:${id}`);
      const folder = botDir(id);
      const { projectId } = yield* folders.ensureScratchProject.pipe(
        Effect.mapError(() =>
          fail(
            "unavailable",
            "Bots need SSHCode's data folder to be outside a Git checkout on this machine.",
          ),
        ),
      );
      yield* fileSystem
        .makeDirectory(folder, { recursive: true })
        .pipe(
          Effect.mapError(() =>
            fail(
              "write",
              "No folder could be made for the bot. Check that the disk is not full, then try again.",
            ),
          ),
        );
      const bot: Bot = {
        id,
        name,
        color: botColor(operation.color),
        target: operation.target,
        ...cleanPersonality(operation.personality),
        permissions: { ...DEFAULT_BOT_PERMISSIONS, ...operation.permissions },
        threadId,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      yield* writeFile(id, MEMORY_FILE, formatMemory([]));
      yield* writeFile(id, WATCHES_FILE, formatWatches(EMPTY_WATCH_FILE));
      yield* threads
        .dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "server",
          commandId: CommandId.make(`server:bot-create:${id}`),
          threadId,
          projectId,
          title: name,
          modelSelection: operation.target,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: folder,
        })
        .pipe(
          Effect.tapError(() => fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore)),
          Effect.mapError((error) =>
            fail(
              "unavailable",
              error._tag === "ThreadManagementProviderInstanceDisabledError"
                ? "That model is turned off. Pick another one."
                : "SSHCode could not start the bot's chat.",
            ),
          ),
        );
      yield* writeListChecked((current) =>
        Effect.gen(function* () {
          if (!current.enabled)
            return yield* fail("off", "Bots are off. Turn them on in Settings > Bots.");
          yield* cleanName(name, current.list);
          return [...current.list, bot];
        }),
      ).pipe(
        Effect.tapError(() =>
          threads
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`server:bot-create-rollback:${id}`),
              threadId,
            })
            .pipe(
              Effect.catchCause(() => Effect.void),
              Effect.andThen(fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore)),
            ),
        ),
      );
      return { bot } satisfies BotOperationResult;
    }),
  );

  const remove = ({
    botId,
    expectedName,
    expectedThreadId,
  }: Extract<BotOperation, { type: "delete" }>) =>
    Effect.gen(function* () {
      const runtime = runtimes.get(botId);
      const bot = runtime?.bot ?? view.list.find((candidate) => candidate.id === botId);
      if (bot === undefined) return yield* fail("notFound", "That bot no longer exists.");
      const id = yield* uuid;
      if (expectedName !== undefined || expectedThreadId !== undefined) {
        // The settings stream can be behind a rename. Check before deleting the home chat.
        const latest = yield* settings.getSettings.pipe(
          Effect.mapError(() => fail("unavailable", "Couldn't check the bot. Try again.")),
        );
        const saved = latest.bots.list.find((candidate) => candidate.id === botId);
        if (
          saved?.threadId !== bot.threadId ||
          (expectedName !== undefined && saved.name !== expectedName) ||
          (expectedThreadId !== undefined && saved.threadId !== expectedThreadId)
        )
          return yield* fail("invalid", "This bot changed. Check it and try again.");
      }
      yield* threads
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`server:bot-delete:${botId}:${id}`),
          threadId: bot.threadId,
        })
        .pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              // A retry can find the chat already gone. Otherwise keep its bot and files.
              const chat = yield* threads
                .getThreadShell(bot.threadId)
                .pipe(Effect.mapError(dispatchFailure));
              if (chat !== null && chat.deletedAt === null) return yield* dispatchFailure();
            }),
          ),
        );
      if (runtime !== undefined) yield* stopTimer(runtime);
      // Its routines go with it; a schedule can't wake a chat that no longer exists.
      if (Option.isSome(scheduledTasks)) {
        const tasks = yield* scheduledTasks.value
          .list()
          .pipe(Effect.orElseSucceed(() => ({ tasks: [] })));
        yield* Effect.forEach(
          tasks.tasks.filter((task) => task.threadId === bot.threadId),
          (task) => scheduledTasks.value.delete({ id: task.id }).pipe(Effect.ignore),
          { discard: true },
        );
      }
      yield* writeList((list) => list.filter((candidate) => candidate.id !== botId));
      // Last: an update that arrives before the bot is gone would write its folder again.
      if (SAFE_ID.test(botId))
        yield* fileSystem.remove(botDir(botId), { recursive: true }).pipe(Effect.ignore);
      return {} satisfies BotOperationResult;
    });

  const update = (operation: Extract<BotOperation, { type: "update" }>) =>
    Effect.gen(function* () {
      const runtime = yield* requireBot(operation.botId);
      const current = runtime.bot;
      const name =
        operation.name === undefined
          ? current.name
          : yield* cleanName(operation.name, view.list, current.id);
      const mergeBot = (base: Bot, resolvedName: string): Bot => {
        const { personality: _personality, ...rest } = base;
        return {
          ...rest,
          name: resolvedName,
          color: operation.color === undefined ? base.color : botColor(operation.color),
          target: operation.target ?? base.target,
          ...(operation.personality === undefined
            ? base.personality === undefined
              ? {}
              : { personality: base.personality }
            : cleanPersonality(operation.personality)),
          permissions: { ...base.permissions, ...operation.permissions },
        };
      };
      const id = yield* uuid;
      let savedBot = mergeBot(current, name);
      yield* writeListChecked((latest) =>
        Effect.gen(function* () {
          const existing = latest.list.find((bot) => bot.id === current.id);
          if (existing === undefined) return yield* fail("notFound", "That bot no longer exists.");
          const checkedName =
            operation.name === undefined
              ? existing.name
              : yield* cleanName(operation.name, latest.list, existing.id);
          savedBot = mergeBot(existing, checkedName);
          // Compare only the fields being replaced. A retry may already have
          // saved those words before the chat rename or its answer failed.
          if (
            (operation.expectedName !== undefined &&
              existing.name !== operation.expectedName &&
              existing.name !== savedBot.name) ||
            (operation.expectedPersonality !== undefined &&
              (existing.personality ?? "") !== operation.expectedPersonality &&
              existing.personality !== savedBot.personality)
          )
            return yield* fail(
              "invalid",
              "This bot changed. Copy your edits and reopen it to see the latest version.",
            );
          return latest.list.map((bot) => (bot.id === current.id ? savedBot : bot));
        }),
      );
      // Also for an unchanged name: the try before may have saved it and failed here.
      if (operation.name !== undefined)
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`server:bot-rename:${current.id}:${id}`),
            threadId: current.threadId,
            title: savedBot.name,
          })
          .pipe(Effect.mapError(dispatchFailure));
      if (operation.target !== undefined)
        yield* threads
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make(`server:bot-model:${current.id}:${id}`),
            threadId: current.threadId,
            modelSelection: operation.target,
          })
          .pipe(Effect.mapError(dispatchFailure));
      return { bot: savedBot } satisfies BotOperationResult;
    });

  const setPaused = (botId: string, paused: boolean) =>
    Effect.gen(function* () {
      let savedBot = (yield* requireBot(botId)).bot;
      yield* writeListChecked((latest) =>
        Effect.gen(function* () {
          const existing = latest.list.find((bot) => bot.id === botId);
          if (existing === undefined) return yield* fail("notFound", "That bot no longer exists.");
          const { paused: _paused, ...rest } = existing;
          const next: Bot = paused ? { ...rest, paused: true } : rest;
          savedBot = next;
          return latest.list.map((bot) => (bot.id === botId ? next : bot));
        }),
      );
      return { bot: savedBot } satisfies BotOperationResult;
    });

  const editMemory = (runtime: BotRuntime, input: Parameters<BotService["Service"]["memory"]>[1]) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        yield* requireCurrent(runtime);
        // The file is the truth: the user may have edited it by hand, or it could not be read
        // when the server started.
        const saved = yield* readFile(runtime.bot.id, MEMORY_FILE).pipe(
          Effect.mapError(() =>
            fail("unavailable", "The bot's notes could not be read. Try again."),
          ),
        );
        const before = saved === null ? runtime.memory : parseMemory(saved);
        let memory = [...before];
        const clean = (text: string) => clipText(text, BOT_MEMORY_ENTRY_MAX);
        const changed = (entry: BotMemoryEntry) =>
          input.expectedText !== undefined && entry.text !== input.expectedText;
        const conflict = () =>
          fail("invalid", "This note changed. Read the latest note before trying again.");
        if (input.remove !== undefined) {
          if (memory.some((entry) => entry.id === input.remove && changed(entry)))
            return yield* conflict();
          memory = memory.filter((entry) => entry.id !== input.remove);
        }
        if (input.replace !== undefined) {
          const text = clean(input.replace.text);
          if (!text) return yield* fail("invalid", "Give the note text or use remove.");
          const current = memory.find((entry) => entry.id === input.replace!.id);
          if (!current) return yield* fail("notFound", `No memory entry ${input.replace.id}.`);
          if (changed(current) && current.text !== text) return yield* conflict();
          memory = memory.map((entry) =>
            entry.id === input.replace!.id ? { ...entry, text } : entry,
          );
        }
        if (input.add !== undefined) {
          const text = clean(input.add);
          if (!text) return yield* fail("invalid", "Give the note text.");
          memory.push({ id: `m${(yield* uuid).slice(0, 6)}`, at: yield* today, text });
        }
        const next = memory.slice(-MEMORY_MAX_ENTRIES);
        // A read or replay must not reformat a file the user can edit by hand.
        if (!Equal.equals(before, memory)) {
          yield* writeFile(runtime.bot.id, MEMORY_FILE, formatMemory(next));
        }
        if (!Equal.equals(runtime.memory, next)) {
          runtime.memory = next;
          yield* publish;
        }
        return runtime.memory;
      }),
    );

  const watchViews = (runtime: BotRuntime) =>
    Effect.gen(function* () {
      const now = yield* nowMs;
      const alive = runtime.watches.filter((watch) => watchAlive(watch, now));
      return yield* Effect.forEach(alive, (watch) =>
        threads.getThreadShell(ThreadId.make(watch.threadId)).pipe(
          Effect.map((shell) => ({ ...watch, title: shell?.title ?? "A deleted chat" })),
          Effect.orElseSucceed(() => ({ ...watch, title: "A chat" })),
        ),
      );
    });

  /** Start or stop watching only once the new list is on disk. Called under the lock. */
  const changeWatches = (runtime: BotRuntime, watches: ReadonlyArray<BotWatch>) =>
    Effect.gen(function* () {
      yield* saveWatches(runtime, watches);
      runtime.watches = watches;
      yield* publish;
    }).pipe(Effect.uninterruptible);

  const watch: BotService["Service"]["watch"] = (botThreadId, input) =>
    Effect.gen(function* () {
      const runtime = yield* requireBotThread(botThreadId);
      const events = (input.events?.length ? input.events : DEFAULT_WATCH_EVENTS).filter((event) =>
        BOT_WATCH_EVENTS.includes(event),
      );
      if (events.length === 0)
        return yield* fail(
          "invalid",
          `events must include at least one of ${BOT_WATCH_EVENTS.join(", ")}.`,
        );
      const now = yield* nowMs;
      if (input.until !== undefined) {
        const untilMs = Date.parse(input.until);
        if (Number.isNaN(untilMs)) return yield* fail("invalid", "until must be an ISO time.");
        if (untilMs <= now) return yield* fail("invalid", "until must be in the future.");
      }
      const targets: string[] = [];
      for (const threadId of new Set(input.threadIds)) {
        if (threadId === runtime.bot.threadId)
          return yield* fail("invalid", "A bot doesn't watch its own chat.");
        const shell = yield* threads
          .getThreadShell(ThreadId.make(threadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null)
          return yield* fail("notFound", `No chat ${threadId}.`);
        targets.push(threadId);
      }
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* requireCurrent(runtime);
          yield* readUnreadWatches(runtime);
          const checkNow = yield* nowMs;
          const kept = runtime.watches.filter(
            (existing) => watchAlive(existing, checkNow) && !targets.includes(existing.threadId),
          );
          const added = targets.map((threadId) => ({
            threadId: ThreadId.make(threadId),
            events,
            ...(input.until === undefined ? {} : { until: input.until }),
          }));
          if (kept.length + added.length > BOT_WATCH_MAX)
            return yield* fail(
              "invalid",
              `A bot watches at most ${BOT_WATCH_MAX} chats; unwatch some first.`,
            );
          yield* changeWatches(runtime, [...kept, ...added]);
        }),
      );
      return yield* watchViews(runtime);
    });

  const unwatchFor = (runtime: BotRuntime, threadIds: ReadonlyArray<string>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        yield* requireCurrent(runtime);
        yield* readUnreadWatches(runtime);
        const now = yield* nowMs;
        const watches = runtime.watches.filter(
          (watch) => watchAlive(watch, now) && !threadIds.includes(watch.threadId),
        );
        yield* changeWatches(runtime, watches);
      }),
    );

  const messageBot: BotService["Service"]["messageBot"] = (fromThreadId, input) =>
    Effect.gen(function* () {
      if (!view.active) return yield* fail("off", "There is no bot to message.");
      if (byThread.has(fromThreadId))
        return yield* fail("invalid", "This is a bot's own chat; reply to the user instead.");
      const wanted = input.bot?.trim().toLowerCase();
      const bot =
        wanted === undefined || wanted.length === 0
          ? view.list[0]
          : view.list.find((candidate) => candidate.name.toLowerCase() === wanted);
      if (bot === undefined)
        return yield* fail(
          "notFound",
          `No bot named ${input.bot}. Bots: ${view.list.map((candidate) => candidate.name).join(", ")}.`,
        );
      const runtime = yield* requireBot(bot.id);
      const text = clipText(input.text, BOT_MESSAGE_MAX);
      if (text.length === 0) return yield* fail("invalid", "Write something for the bot.");
      const shell = yield* threads
        .getThreadShell(fromThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const delivery = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* requireCurrent(runtime);
          const now = yield* nowMs;
          const lastUrgent = runtime.urgentFrom.get(fromThreadId);
          // One urgent wake per source chat per min-wake gap prevents instant chat↔bot loops.
          const urgentNow =
            input.urgent === true &&
            (lastUrgent === undefined || now - lastUrgent >= BOT_MIN_WAKE_GAP_MS);
          const result = yield* enqueue(
            runtime,
            { kind: "message", threadId: fromThreadId, title: shell?.title ?? "A chat", text },
            urgentNow,
          );
          if (urgentNow && result === "now") {
            if (runtime.urgentFrom.size >= 64) {
              const oldest = runtime.urgentFrom.keys().next().value;
              if (oldest !== undefined) runtime.urgentFrom.delete(oldest);
            }
            runtime.urgentFrom.set(fromThreadId, now);
          }
          return result;
        }),
      );
      return { bot: bot.name, delivery };
    });

  /** "Send to <bot>…": the user's own message, so it starts a turn now. */
  const send = (operation: Extract<BotOperation, { type: "send" }>) =>
    Effect.gen(function* () {
      const runtime = yield* requireBot(operation.botId);
      if (operation.threadId === runtime.bot.threadId)
        return yield* fail("invalid", "A bot can't be sent its own chat.");
      const shell = yield* threads
        .getThreadShell(operation.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null)
        return yield* fail("notFound", "That chat no longer exists.");
      // Sent again after a lost answer it is the same command, which the chat answers from its receipt.
      const id = operation.clientRequestId ?? (yield* uuid);
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:bot-send:${runtime.bot.id}:${id}`),
          threadId: runtime.bot.threadId,
          messageId: MessageId.make(`message:bot-send:${runtime.bot.id}:${id}`),
          text: botSendText({
            threadId: operation.threadId,
            title: shell.title,
            note:
              operation.note === undefined
                ? undefined
                : clipText(operation.note, BOT_SEND_NOTE_MAX),
          }),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.mapError(dispatchFailure));
      return {} satisfies BotOperationResult;
    });

  // A paused bot holds its routines like any other update; while Bots are off, saved bots'
  // routines do not run at all (no tokens, no file writes).
  registerBotRoutineGate((threadId, prompt) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (!view.active) return knownThreads.has(threadId);
        const runtime = runtimeForThread(threadId);
        if (runtime === undefined || !runtime.bot.paused) return false;
        yield* enqueue(
          runtime,
          { kind: "routine", text: clipText(prompt, BOT_MESSAGE_MAX) },
          false,
        );
        return true;
      }),
    ),
  );

  // Chats and web pages are information. A turn an update note started can't stop or settle
  // chats on its own: the bot asks, and the user's answer starts a turn that can. Answering
  // other chats' questions during a bot-initiated turn also requires the answerQuestions toggle.
  registerBotToolGuard((scope, toolName, payload) =>
    Effect.gen(function* () {
      const runtime = runtimeForThread(scope.thread?.threadId);
      if (runtime === undefined) return undefined;
      if (MANAGE_CHAT_TOOLS.has(toolName) && !runtime.bot.permissions.manageChats)
        return "Managing chats is off for this bot in Settings > Bots.";
      const action =
        typeof payload === "object" && payload !== null
          ? (payload as { readonly action?: unknown }).action
          : undefined;
      const settles =
        (toolName === "t3_thread_update" && action === "settle") ||
        (toolName === "t3_thread_organize" && (action === "settle" || action === "archive"));
      const answersQuestion =
        toolName === "t3_pending_request_respond" && !runtime.bot.permissions.answerQuestions;
      const destructiveWakeTool =
        toolName === "t3_thread_interrupt" ||
        toolName === "task_cancel" ||
        toolName === "t3_workflow_stop" ||
        settles;
      if (!destructiveWakeTool && !answersQuestion) return undefined;
      const records = yield* threads
        .getThreadRecords(runtime.bot.threadId, ["runs", "messages"], { activeRunsOnly: true })
        .pipe(
          Effect.retry({ times: 3, schedule: Schedule.spaced("200 millis") }),
          Effect.tapError((cause) =>
            Effect.logWarning("a bot's turn could not be checked", { toolName, cause }),
          ),
          Effect.orElseSucceed(() => null),
        );
      if (records === null)
        return "SSHCode could not check whether the user started this turn, so nothing was done. Try again.";
      const run = records.runs.find(
        (candidate) =>
          candidate.status === "running" ||
          candidate.status === "waiting" ||
          candidate.status === "starting" ||
          candidate.status === "preparing",
      );
      if (run === undefined) return undefined;
      if (
        answersQuestion &&
        (run.userMessageId.startsWith(WAKE_MESSAGE_PREFIX) ||
          run.userMessageId.startsWith(SCHEDULE_MESSAGE_PREFIX))
      ) {
        return "Answering other chats' questions is off for this bot in Settings > Bots. Ask the user first.";
      }
      return destructiveWakeTool && run.userMessageId.startsWith(WAKE_MESSAGE_PREFIX)
        ? "This turn started from an update note, not from the user. Ask the user first; do it in the turn their answer starts."
        : undefined;
    }),
  );

  // Follow settings for the life of the server.
  const changes = yield* settings.subscribeChanges;
  yield* settings.getSettings.pipe(
    Effect.flatMap((current) => applyView(botsSettings(current))),
    Effect.catchCause((cause) =>
      Effect.logWarning("bots could not read settings", { cause: Cause.squash(cause) }),
    ),
  );
  yield* changes.pipe(
    Stream.map((next) => next.bots),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    Stream.runForEach((bots) => applyView(botsSettings({ bots }))),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      registerBotThreadCheck(() => false);
      registerKnownBotThreadCheck(() => false);
      registerEagerCardsCheck(() => false);
      registerBotInstructions(() => null);
      registerBotRoutineGate(null);
      registerBotToolGuard(null);
      registerBotTools(null);
      setBotThreads({ active: false, threads: new Map() });
    }),
  );

  const unwatch: BotService["Service"]["unwatch"] = (botThreadId, threadIds) =>
    requireBotThread(botThreadId).pipe(
      Effect.tap((runtime) => unwatchFor(runtime, threadIds)),
      Effect.flatMap(watchViews),
    );
  const memory: BotService["Service"]["memory"] = (botThreadId, input) =>
    requireBotThread(botThreadId).pipe(Effect.flatMap((runtime) => editMemory(runtime, input)));
  registerBotTools({ memory, watch, unwatch, messageBot });

  return BotService.of({
    subscribe: () => SubscriptionRef.changes(state),
    mutate: (operation) => {
      switch (operation.type) {
        // A phone that goes to sleep drops its line, which interrupts the call. These change the
        // settings, a chat and a folder: half of it would leave a chat without its bot, or a
        // bot without its chat.
        case "create":
          return create(operation).pipe(Effect.uninterruptible);
        case "update":
          return requireOn.pipe(Effect.andThen(update(operation)), Effect.uninterruptible);
        case "pause":
          return requireOn.pipe(Effect.andThen(setPaused(operation.botId, operation.paused)));
        case "delete":
          return remove(operation).pipe(Effect.uninterruptible);
        case "memory":
          return requireOn.pipe(
            Effect.andThen(requireBot(operation.botId)),
            Effect.flatMap((runtime) => editMemory(runtime, operation)),
            Effect.as({} satisfies BotOperationResult),
          );
        case "unwatch":
          return requireOn.pipe(
            Effect.andThen(requireBot(operation.botId)),
            Effect.flatMap((runtime) => unwatchFor(runtime, operation.threadIds)),
            Effect.as({} satisfies BotOperationResult),
          );
        case "send":
          return requireOn.pipe(Effect.andThen(send(operation)));
      }
    },
    memory,
    watch,
    unwatch,
    messageBot,
  });
});

export const layer = Layer.effect(BotService, make);
