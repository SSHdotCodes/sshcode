/**
 * Side chats: the harness's own side conversation over a thread (Claude Code
 * `/btw`, Codex `/side`, or a seeded side session where the harness's protocol
 * has none, as with Antigravity). Their lifetime belongs to the server, not a
 * socket or sheet. Snapshots live in a separate file, outside the thread
 * transcript and shared settings schema, so Nightly never consumes them.
 */
import {
  SideChatError,
  SideChatId,
  sideChatKindForDriver,
  type SideChatActivity,
  type SideChatMessage,
  type SideChatOpenInput,
  type SideChatRefInput,
  type SideChatSendInput,
  SideChatState,
  type SideChatSubscribeInput,
  type SideChatStreamValue,
  type ThreadId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { handoffMessage } from "@t3tools/provider-core/server/handoffBudget";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { loadStateFile } from "../persistence/stateFile.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { exceededDispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";

/** Streaming answers publish at most this often; a finished answer publishes at once. */
const PUBLISH_INTERVAL = Duration.millis(80);
/**
 * A side question must settle even if a harness control request never responds, but an answer
 * that is still streaming may take as long as it needs: only this long without progress fails it.
 */
const ANSWER_STALL_TIMEOUT_MS = 2 * 60 * 1000;
/** Claude and Grok send the whole answer at once, and others may think before each part of it. */
const THINKING_TIMEOUT_MS = 10 * 60 * 1000;
const STALL_CHECK_INTERVAL = Duration.seconds(5);
/** A side chat nobody has used for this long is closed. */
const IDLE_CLOSE_AFTER_MS = 30 * 60 * 1000;
const MAX_OPEN_SIDE_CHATS = 16;
/** Keep recovered exchanges after releasing the harness, bounded in time and count. */
const HISTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SAVED_SIDE_CHATS = 128;
const SavedSideChat = Schema.Struct({ state: SideChatState, lastUsedAt: Schema.Number });
const sideChatsJson = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), chats: Schema.Array(SavedSideChat) }),
);

// Each chat on its own: a word one of them has from a newer version must not cost the others.
const decodeSideChats = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), chats: Schema.Array(Schema.Unknown) }),
  ),
);
const decodeSavedSideChat = Schema.decodeUnknownOption(SavedSideChat);
const encodeSideChats = Schema.encodeEffect(sideChatsJson);

export interface SideChatServiceShape {
  readonly open: (input: SideChatOpenInput) => Effect.Effect<SideChatState, SideChatError>;
  readonly send: (input: SideChatSendInput) => Effect.Effect<void, SideChatError>;
  readonly close: (input: SideChatRefInput) => Effect.Effect<void, SideChatError>;
  readonly removeDeleted: (parent?: ThreadId) => Effect.Effect<void, never, SqlClient.SqlClient>;
  readonly subscribe: (
    input: SideChatSubscribeInput,
  ) => Stream.Stream<SideChatState | null, SideChatError>;
}

export class SideChatService extends Context.Service<SideChatService, SideChatServiceShape>()(
  "t3/sideChat/SideChatService",
) {}

interface SideChatEntry {
  scope: Scope.Closeable;
  providerInstanceId: ProviderInstanceId;
  nativeThreadId: string;
  liveRuntime: ProviderAdapter.ProviderAdapterV2SideChatInput["liveRuntime"];
  /** Latest state; published to subscribers at most every PUBLISH_INTERVAL while streaming. */
  state: SideChatState;
  chat: ProviderAdapter.ProviderAdapterV2SideChat | null;
  running: Fiber.Fiber<void> | null;
  publishScheduled: boolean;
  generation: number;
  lastUsedAt: number;
}

const RESTARTED = "SSHCode restarted before this answer was done. Ask again.";

function stopUnfinished(message: SideChatMessage): SideChatMessage {
  if (message.status === "complete") return message;
  return {
    ...message,
    status: "failed",
    activities: message.activities.map((activity) =>
      activity.status === "running" ? { ...activity, status: "failed" } : activity,
    ),
  };
}

const failed = (reason: SideChatError["reason"], detail?: string) =>
  new SideChatError({ reason, ...(detail === undefined ? {} : { detail }) });

const errorText = (cause: unknown): string => {
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "The side chat failed.";
};

/** Room for a few long answers; the newest go first. */
const EARLIER_EXCHANGES_MAX_CHARS = 24_000;

/**
 * The question for a harness that was just opened: after a failure, an account change, a restart
 * or an idle close it knows none of the exchanges the sheet still shows. The last two messages are
 * this question and its answer to come.
 */
const withEarlierExchanges = (messages: ReadonlyArray<SideChatMessage>, prompt: string) => {
  const earlier: string[] = [];
  let room = EARLIER_EXCHANGES_MAX_CHARS;
  for (let index = messages.length - 3; index > 0; index--) {
    const question = messages[index - 1]!;
    const answer = messages[index]!;
    if (question.role !== "user" || answer.role !== "assistant" || answer.status !== "complete")
      continue;
    const exchange = `Earlier side question: ${question.text}\n\nYour answer: ${answer.text}`;
    room -= exchange.length;
    if (room < 0) break;
    earlier.unshift(exchange);
  }
  return earlier.length === 0 ? prompt : [...earlier, `Side question: ${prompt}`].join("\n\n");
};

/** Send an append only when every other part of the previous snapshot is unchanged. */
export function sideChatTextPatches<E, R>(stream: Stream.Stream<SideChatState | null, E, R>) {
  return Stream.suspend(() => {
    let previous: SideChatState | null = null;
    return stream.pipe(
      Stream.map((state): SideChatStreamValue => {
        const prior = previous;
        previous = state;
        if (
          state === null ||
          prior === null ||
          state.sideChatId !== prior.sideChatId ||
          state.threadId !== prior.threadId ||
          state.kind !== prior.kind ||
          state.status !== prior.status ||
          state.error !== prior.error ||
          state.messages.length !== prior.messages.length
        )
          return state;
        const lastIndex = state.messages.length - 1;
        const before = prior.messages[lastIndex];
        const after = state.messages[lastIndex];
        if (
          before === undefined ||
          after === undefined ||
          after.role !== "assistant" ||
          before.id !== after.id ||
          before.role !== after.role ||
          before.status !== after.status ||
          before.activities !== after.activities ||
          !after.text.startsWith(before.text) ||
          after.text.length === before.text.length ||
          state.messages
            .slice(0, lastIndex)
            .some((message, index) => message !== prior.messages[index])
        )
          return state;
        return {
          kind: "text-append",
          sideChatId: state.sideChatId,
          messageId: after.id,
          previousLength: before.text.length,
          text: after.text.slice(before.text.length),
        };
      }),
    );
  });
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const resolveSelection = Option.isSome(registry)
    ? registry.value.resolveTurnModelSelection
    : Effect.succeed;
  const runtimePolicies = yield* RuntimePolicy.RuntimePolicyV2;
  const crypto = yield* Crypto.Crypto;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = path.join(config.stateDir, "side-chats.json");
  const serviceScope = yield* Effect.scope;
  const entries = new Map<SideChatId, SideChatEntry>();
  const admission = yield* Semaphore.make(1);
  const saveLock = yield* Semaphore.make(1);
  const publishLock = yield* Semaphore.make(1);
  const saved = new Map<ThreadId, typeof SavedSideChat.Type>();
  const initial = yield* loadStateFile({
    filePath,
    decode: decodeSideChats,
    empty: { version: 1 as const, chats: [] },
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not restore side chats.", { cause }).pipe(Effect.as(null)),
    ),
  );
  const now = yield* Clock.currentTimeMillis;
  const restored = (initial?.chats ?? []).flatMap((chat) =>
    Option.toArray(decodeSavedSideChat(chat)),
  );
  for (const chat of restored.slice(-MAX_SAVED_SIDE_CHATS)) {
    if (now - chat.lastUsedAt >= HISTORY_TTL_MS) continue;
    // Older snapshots could have a complete reply while the chat still said running.
    const last = chat.state.messages.at(-1);
    const interrupted =
      (chat.state.status === "starting" || chat.state.status === "running") &&
      !(last?.role === "assistant" && last.status === "complete");
    saved.set(chat.state.threadId, {
      ...chat,
      state: {
        ...chat.state,
        status: "closed",
        messages: chat.state.messages.map(stopUnfinished),
        error: interrupted ? RESTARTED : chat.state.error,
      },
    });
  }
  const snapshots = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, SideChatState>>(
    new Map([...saved].map(([id, chat]) => [id, chat.state])),
  );

  // A failed deletion must reach disk on a later cleanup even if no more messages arrive.
  let retrySave = false;
  // Nobody knows what a file that could not be read holds, so it stays until the next start.
  const save =
    initial === null
      ? Effect.void
      : saveLock
          .withPermit(
            Effect.gen(function* () {
              const contents = yield* encodeSideChats({
                version: 1,
                chats: [...saved.values()],
              });
              retrySave = true;
              yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              );
              retrySave = false;
            }),
          )
          .pipe(
            Effect.catch((cause) => Effect.logWarning("Could not save side chats.", { cause })),
            Effect.uninterruptible,
          );

  const newId = crypto.randomUUIDv4().pipe(Effect.orDie);

  const publishNow = (entry: SideChatEntry, persist = false) =>
    publishLock.withPermit(
      Effect.gen(function* () {
        const state = entry.state;
        if (state.status !== "closed" && entries.get(state.sideChatId) !== entry) return;
        saved.delete(state.threadId);
        saved.set(state.threadId, { state, lastUsedAt: entry.lastUsedAt });
        while (saved.size > MAX_SAVED_SIDE_CHATS) {
          const oldest = [...saved].find(([, chat]) => !entries.has(chat.state.sideChatId));
          if (oldest === undefined) break;
          saved.delete(oldest[0]);
        }
        if (persist) yield* save;
        // Each emission is a whole snapshot; clients replace it instead of appending deltas.
        yield* SubscriptionRef.set(
          snapshots,
          new Map([...saved].map(([id, chat]) => [id, chat.state])),
        );
      }),
    );

  /** Applies a change; streaming changes are batched, settled ones go out immediately. */
  const update = (
    entry: SideChatEntry,
    change: (state: SideChatState) => SideChatState,
    options: { readonly immediate?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      entry.state = change(entry.state);
      if (options.immediate === true) return yield* publishNow(entry, true);
      if (entry.publishScheduled) return;
      entry.publishScheduled = true;
      yield* Effect.sleep(PUBLISH_INTERVAL).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            entry.publishScheduled = false;
            return publishNow(entry);
          }),
        ),
        Effect.forkIn(entry.scope),
      );
    });

  const updateLastAssistant = (
    entry: SideChatEntry,
    change: (message: SideChatMessage) => SideChatMessage,
    settled?: { readonly status: "idle" | "failed"; readonly error: string | null },
  ) =>
    update(
      entry,
      (state) => {
        const index = state.messages.findLastIndex((message) => message.role === "assistant");
        if (index < 0) return state;
        const messages = [...state.messages];
        messages[index] = change(messages[index]!);
        return { ...state, ...settled, messages };
      },
      { immediate: settled !== undefined },
    );

  const upsertActivity = (activities: ReadonlyArray<SideChatActivity>, next: SideChatActivity) => {
    const index = activities.findIndex((activity) => activity.id === next.id);
    if (index < 0) return [...activities, next];
    const updated = [...activities];
    updated[index] = next;
    return updated;
  };

  const closeEntry = (
    sideChatId: SideChatId,
    entry: SideChatEntry,
    reason: "close" | "shutdown" | "delete" = "close",
  ) =>
    Effect.gen(function* () {
      if (entries.get(sideChatId) !== entry) return;
      entries.delete(sideChatId);
      const answering = entry.state.status === "starting" || entry.state.status === "running";
      const error = reason === "shutdown" && answering ? RESTARTED : entry.state.error;
      if (entry.running !== null) yield* Fiber.interrupt(entry.running);
      yield* Scope.close(entry.scope, Exit.void);
      if (reason === "delete") return;
      yield* update(
        entry,
        (state) => ({
          ...state,
          status: "closed",
          error,
          messages: state.messages.map(stopUnfinished),
        }),
        { immediate: true },
      );
    });

  /** Runs one message: the user's line, then the harness's answer as it streams. */
  const ask = (
    entry: SideChatEntry,
    prompt: string,
    generation: number,
    openChat: Effect.Effect<
      ProviderAdapter.ProviderAdapterV2SideChat,
      ProviderAdapter.ProviderAdapterV2Error
    >,
  ) =>
    Effect.gen(function* () {
      let lastProgressAt = yield* Clock.currentTimeMillis;
      let timeoutMs = ANSWER_STALL_TIMEOUT_MS;
      const progressed = (nextTimeoutMs: number) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            lastProgressAt = now;
            timeoutMs = nextTimeoutMs;
          }),
        );
      const answer = Effect.gen(function* () {
        const question =
          entry.chat === null ? withEarlierExchanges(entry.state.messages, prompt) : prompt;
        const chat = entry.chat ?? (yield* openChat);
        entry.chat = chat;
        yield* update(entry, (state) => ({ ...state, status: "running" }), { immediate: true });
        yield* progressed(THINKING_TIMEOUT_MS);
        const answerId = entry.state.messages.at(-1)?.id;
        return yield* chat.ask({
          prompt: question,
          onUpdate: (event) =>
            Effect.suspend(() => {
              // A provider notification can arrive after the next question has started.
              const current = entry.state.messages.at(-1);
              if (
                entries.get(entry.state.sideChatId) !== entry ||
                current?.status !== "streaming" ||
                current.id !== answerId
              )
                return Effect.void;
              return updateLastAssistant(entry, (message) =>
                event.type === "text"
                  ? { ...message, text: event.text }
                  : { ...message, activities: upsertActivity(message.activities, event.activity) },
              ).pipe(
                Effect.andThen(
                  progressed(event.type === "text" ? ANSWER_STALL_TIMEOUT_MS : THINKING_TIMEOUT_MS),
                ),
              );
            }),
        });
      });
      const stalled = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(STALL_CHECK_INTERVAL);
          if ((yield* Clock.currentTimeMillis) - lastProgressAt >= timeoutMs) {
            return yield* Effect.fail(
              failed(
                "failed",
                `The side answer timed out with no progress for ${timeoutMs / 60_000} minutes. Try again.`,
              ),
            );
          }
        }
      });
      const response = yield* Effect.raceFirst(answer, stalled);
      entry.lastUsedAt = yield* Clock.currentTimeMillis;
      entry.running = null;
      yield* updateLastAssistant(
        entry,
        (message) => ({ ...message, text: response || message.text, status: "complete" }),
        { status: "idle", error: null },
      );
    }).pipe(
      Effect.catchCause((cause) => {
        // Closing takes the entry out first. Any other interrupt came from the agent's own session.
        const interrupted = Cause.hasInterrupts(cause);
        if (interrupted && entries.get(entry.state.sideChatId) !== entry) return Effect.void;
        entry.running = null;
        // Retry opens a fresh side harness. Never interrupt the main thread's runtime.
        entry.chat = null;
        const message = interrupted
          ? "The agent stopped before this answer was done. Ask again."
          : errorText(Cause.squash(cause));
        return updateLastAssistant(entry, stopUnfinished, { status: "failed", error: message });
      }),
      Effect.ensuring(
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            if (entry.generation === generation) {
              entry.running = null;
              entry.lastUsedAt = now;
            }
          }),
        ),
      ),
    );

  const appendExchange = (entry: SideChatEntry, prompt: string, messageId?: string) =>
    Effect.gen(function* () {
      const userId = messageId ?? (yield* newId);
      const assistantId = yield* newId;
      const askedAt = yield* Clock.currentTimeMillis;
      yield* update(
        entry,
        (state) => ({
          ...state,
          error: null,
          status: "starting",
          askedAt,
          messages: [
            ...state.messages,
            { id: userId, role: "user", text: prompt, status: "complete", activities: [] },
            { id: assistantId, role: "assistant", text: "", status: "streaming", activities: [] },
          ],
        }),
        { immediate: true },
      );
    });

  const resolveThread = Effect.fn("SideChatService.resolveThread")(function* (
    input: SideChatOpenInput,
  ) {
    const records = yield* threads
      .getThreadRecords(input.threadId, ["providerThreads"])
      .pipe(Effect.mapError((cause) => failed("failed", errorText(cause))));
    const thread = records.thread;
    if (thread.deletedAt != null) return yield* failed("not-found");
    let providerThread =
      records.providerThreads.find((candidate) => candidate.id === thread.activeProviderThreadId) ??
      records.providerThreads.at(-1);
    if (providerThread === undefined || providerThread.nativeThreadRef?.nativeId == null) {
      return yield* failed("no-provider-session");
    }
    // A hand-picked compatible account can be staged before the next main turn
    // rebinds its native row. Side questions already belong to that account.
    if (providerThread.providerInstanceId !== thread.modelSelection.instanceId) {
      if (adapters.getMetadata === undefined) return yield* failed("no-provider-session");
      const source = yield* adapters
        .getMetadata(providerThread.providerInstanceId)
        .pipe(Effect.mapError(() => failed("no-provider-session")));
      const target = yield* adapters
        .getMetadata(thread.modelSelection.instanceId)
        .pipe(Effect.mapError(() => failed("no-provider-session")));
      if (
        source.driver !== target.driver ||
        source.continuationKey.length === 0 ||
        source.continuationKey !== target.continuationKey
      )
        return yield* failed("no-provider-session");
      providerThread = {
        ...providerThread,
        providerInstanceId: thread.modelSelection.instanceId,
        providerSessionId: null,
      };
    }
    const adapter = yield* adapters
      .get(providerThread.providerInstanceId)
      .pipe(Effect.mapError(() => failed("unsupported-provider")));
    const kind = sideChatKindForDriver(adapter.driver);
    if (kind === null || adapter.openSideChat === undefined) {
      return yield* failed("unsupported-provider");
    }
    const modelSelection = yield* resolveSelection(thread.modelSelection);
    if (modelSelection === null)
      return yield* failed("failed", "Choose an effort in the model picker first.");
    const runtimePolicy = yield* runtimePolicies
      .resolve({ thread, modelSelection })
      .pipe(Effect.mapError((cause) => failed("failed", errorText(cause))));
    const boundProviderThread = providerThread;
    const liveRuntimeFor = (row: typeof boundProviderThread) =>
      row.providerSessionId === null
        ? Effect.succeed(undefined)
        : providerSessions.get(row.providerSessionId).pipe(
            Effect.map((runtime) =>
              Option.isSome(runtime) && runtime.value.instanceId === adapter.instanceId
                ? runtime.value
                : undefined,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    const liveRuntime = yield* liveRuntimeFor(providerThread);
    // Re-read per question. Admission reopens the side harness when its owner
    // changes; a switch racing this read must not reach the old adapter.
    const current = Effect.gen(function* () {
      // Claude takes permissions at process start. Follow changes from before
      // this read so a change while the fork opens cannot be missed.
      const afterSequence =
        adapter.driver === "claudeAgent"
          ? yield* threads.getThreadEventSequence(input.threadId)
          : undefined;
      const latest = yield* threads.getThreadRecords(input.threadId, ["providerThreads"]);
      if (latest.thread.modelSelection.instanceId !== adapter.instanceId) {
        return yield* failed("no-provider-session");
      }
      const stored =
        latest.providerThreads.find((candidate) => candidate.id === boundProviderThread.id) ??
        boundProviderThread;
      const row =
        stored.providerInstanceId === adapter.instanceId
          ? stored
          : {
              ...stored,
              providerInstanceId: adapter.instanceId,
              providerSessionId: null,
            };
      const selection = yield* resolveSelection(latest.thread.modelSelection);
      if (selection === null)
        return yield* failed("failed", "Choose an effort in the model picker first.");
      const policy = yield* runtimePolicies.resolve({
        thread: latest.thread,
        modelSelection: selection,
      });
      const runtime = yield* liveRuntimeFor(row);
      const permissionsTightened =
        afterSequence === undefined || policy.runtimeMode === "approval-required"
          ? undefined
          : threads
              .streamStoredEventsFrom({
                threadId: input.threadId,
                afterSequence,
                eventType: "thread.runtime-mode-updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.runtime-mode-updated" &&
                    exceededDispatchModeLimit(event.payload, policy) === "runtime",
                ),
                Stream.runHead,
                Effect.asVoid,
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: adapter.driver,
                      detail: "Could not follow this chat’s permissions. Ask again.",
                      cause,
                    }),
                ),
              );
      return {
        providerThread: row,
        modelSelection: selection,
        runtimePolicy: policy,
        ...(permissionsTightened === undefined ? {} : { permissionsTightened }),
        ...(runtime === undefined ? {} : { liveRuntime: runtime }),
      } satisfies ProviderAdapter.ProviderAdapterV2SideChatCurrent;
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: adapter.driver,
            detail: "The side chat could not take over the settings of this chat. Try again.",
            cause,
          }),
      ),
    );
    // Read only by harnesses that seed a side session with it, once per question.
    const transcript = Effect.suspend(() =>
      threads.getThreadRecords(input.threadId, ["turnItems"]),
    ).pipe(
      Effect.map(({ turnItems }) =>
        turnItems.flatMap((item) => {
          const message = handoffMessage(item);
          return message === null ? [] : [message];
        }),
      ),
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: adapter.driver,
            detail: "This chat could not be read for the side chat. Try again.",
            cause,
          }),
      ),
    );
    return {
      kind,
      openSideChat: adapter.openSideChat,
      input: {
        threadId: input.threadId,
        isSubagent: thread.lineage.relationshipToParent === "subagent",
        providerThread,
        modelSelection,
        runtimePolicy,
        ...(liveRuntime === undefined ? {} : { liveRuntime }),
        current,
        transcript,
      } satisfies ProviderAdapter.ProviderAdapterV2SideChatInput,
    };
  });

  const openChat = (
    entry: SideChatEntry,
    { kind, openSideChat, input }: Effect.Success<ReturnType<typeof resolveThread>>,
  ) =>
    // A side conversation of its own uses the chat's tools, also once the chat itself is idle.
    (kind === "side" && providerSessions.holdThread
      ? providerSessions.holdThread({
          threadId: input.threadId,
          providerSessionId: input.providerThread.providerSessionId,
        })
      : Effect.void
    ).pipe(Effect.andThen(openSideChat(input)), Scope.provide(entry.scope));

  const chatForEntry = Effect.fnUntraced(function* (
    entry: SideChatEntry,
    resolved: Effect.Success<ReturnType<typeof resolveThread>>,
  ) {
    const providerInstanceId = resolved.input.providerThread.providerInstanceId;
    const nativeThreadId = resolved.input.providerThread.nativeThreadRef!.nativeId!;
    if (
      entry.providerInstanceId !== providerInstanceId ||
      entry.nativeThreadId !== nativeThreadId ||
      // Codex reads its tools once at fork. A replacement can reuse both saved IDs.
      (resolved.kind === "side" && entry.liveRuntime !== resolved.input.liveRuntime)
    ) {
      // Keep the sheet and its history; release the old account's process before
      // opening the new adapter, including Claude's fallback fork/environment.
      yield* Scope.close(entry.scope, Exit.void);
      entry.scope = yield* Scope.fork(serviceScope);
      entry.providerInstanceId = providerInstanceId;
      entry.nativeThreadId = nativeThreadId;
      entry.liveRuntime = resolved.input.liveRuntime;
      entry.chat = null;
      entry.publishScheduled = false;
    }
    return entry.chat === null ? openChat(entry, resolved) : Effect.succeed(entry.chat);
  });

  // Admission is atomic even when the RPC loses its socket between saving the
  // question and forking the answer. The provider fiber is interruptible only
  // by its server-owned session scope (explicit close, TTL, or shutdown).
  const sendToEntry = Effect.fnUntraced(function* (
    entry: SideChatEntry,
    input: { readonly prompt: string; readonly messageId?: string | undefined },
    openChat: Effect.Effect<
      ProviderAdapter.ProviderAdapterV2SideChat,
      ProviderAdapter.ProviderAdapterV2Error
    >,
  ) {
    if (
      input.messageId !== undefined &&
      entry.state.messages.some((message) => message.id === input.messageId)
    )
      return;
    if (entry.running !== null) return yield* failed("busy");
    entry.lastUsedAt = yield* Clock.currentTimeMillis;
    yield* appendExchange(entry, input.prompt, input.messageId);
    entry.running = yield* ask(entry, input.prompt, ++entry.generation, openChat).pipe(
      Effect.forkIn(entry.scope, { startImmediately: false, uninterruptible: false }),
    );
  });

  const open: SideChatServiceShape["open"] = Effect.fn("SideChatService.open")(function* (input) {
    return yield* admission
      .withPermit(
        Effect.gen(function* () {
          const previous = saved.get(input.threadId)?.state;
          if (
            input.messageId !== undefined &&
            previous?.messages.some((message) => message.id === input.messageId)
          )
            return previous;
          const existing = previous === undefined ? undefined : entries.get(previous.sideChatId);
          if (existing !== undefined && existing.running !== null) return yield* failed("busy");
          const resolved = yield* resolveThread(input);
          if (existing !== undefined && existing.chat !== null) {
            yield* sendToEntry(existing, input, yield* chatForEntry(existing, resolved));
            return existing.state;
          }
          if (existing !== undefined) yield* closeEntry(existing.state.sideChatId, existing);
          while (entries.size >= MAX_OPEN_SIDE_CHATS) {
            const oldest = [...entries].find(([, entry]) => entry.running === null);
            if (oldest === undefined) return yield* failed("busy");
            yield* closeEntry(oldest[0], oldest[1]);
          }
          const sideChatId = SideChatId.make(yield* newId);
          const initial: SideChatState = {
            sideChatId,
            threadId: input.threadId,
            kind: resolved.kind,
            status: "starting",
            messages: previous?.messages ?? [],
            error: null,
          };
          const entry: SideChatEntry = {
            scope: yield* Scope.fork(serviceScope),
            providerInstanceId: resolved.input.providerThread.providerInstanceId,
            nativeThreadId: resolved.input.providerThread.nativeThreadRef!.nativeId!,
            liveRuntime: resolved.input.liveRuntime,
            state: initial,
            chat: null,
            running: null,
            publishScheduled: false,
            generation: 0,
            lastUsedAt: yield* Clock.currentTimeMillis,
          };
          entries.set(sideChatId, entry);
          yield* sendToEntry(entry, input, openChat(entry, resolved));
          return entry.state;
        }),
      )
      .pipe(Effect.uninterruptible);
  });

  const send: SideChatServiceShape["send"] = Effect.fn("SideChatService.send")(function* (input) {
    yield* admission
      .withPermit(
        Effect.gen(function* () {
          const entry = entries.get(input.sideChatId);
          if (entry === undefined) return yield* failed("not-found");
          if (entry.chat === null) {
            if (
              input.messageId !== undefined &&
              entry.state.messages.some((message) => message.id === input.messageId)
            )
              return;
            return yield* failed("busy");
          }
          if (
            input.messageId !== undefined &&
            entry.state.messages.some((message) => message.id === input.messageId)
          )
            return;
          if (entry.running !== null) return yield* failed("busy");
          const resolved = yield* resolveThread({
            threadId: entry.state.threadId,
            prompt: input.prompt,
          });
          yield* sendToEntry(entry, input, yield* chatForEntry(entry, resolved));
        }),
      )
      .pipe(Effect.uninterruptible);
  });

  const close: SideChatServiceShape["close"] = Effect.fn("SideChatService.close")(
    function* (input) {
      yield* admission
        .withPermit(
          Effect.gen(function* () {
            const entry = entries.get(input.sideChatId);
            if (entry !== undefined) yield* closeEntry(input.sideChatId, entry);
          }),
        )
        .pipe(Effect.uninterruptible);
    },
  );

  // Cleanup after restart also covers a crash between committing a deletion and
  // receiving its event. A missing row alone is no evidence of a deletion.
  const deletedParents = Effect.gen(function* () {
    if (!saved.size) return [];
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ threadId: ThreadId }>`
      SELECT thread_id AS threadId FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in([...saved.keys()])} AND deleted_at IS NOT NULL
    `;
    return rows.map((row) => row.threadId);
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not check deleted side chats.", { cause }).pipe(Effect.as([])),
    ),
  );

  const removeDeleted: SideChatServiceShape["removeDeleted"] = Effect.fn(
    "SideChatService.removeDeleted",
  )(function* (parent) {
    const ids = parent === undefined ? yield* deletedParents : [parent];
    if (!ids.length && !retrySave) return;
    yield* admission
      .withPermit(
        Effect.gen(function* () {
          let changed = false;
          for (const id of ids) {
            const chat = saved.get(id);
            if (!chat) continue;
            const entry = entries.get(chat.state.sideChatId);
            if (entry) yield* closeEntry(chat.state.sideChatId, entry, "delete");
            saved.delete(id);
            changed = true;
          }
          if (!changed && !retrySave) return;
          yield* publishLock.withPermit(
            Effect.gen(function* () {
              yield* save;
              yield* SubscriptionRef.set(
                snapshots,
                new Map([...saved].map(([id, chat]) => [id, chat.state])),
              );
            }),
          );
        }),
      )
      .pipe(Effect.uninterruptible);
  });

  const subscribe: SideChatServiceShape["subscribe"] = (input) =>
    Stream.suspend(() => {
      if ("threadId" in input) {
        return SubscriptionRef.changes(snapshots).pipe(
          Stream.map((states) => states.get(input.threadId) ?? null),
          Stream.changes,
        );
      }
      const archived = [...saved.values()].find(
        (chat) => chat.state.sideChatId === input.sideChatId,
      );
      if (archived === undefined) return Stream.fail(failed("not-found"));
      return SubscriptionRef.changes(snapshots).pipe(
        Stream.map((states) => {
          const state = states.get(archived.state.threadId);
          return state?.sideChatId === input.sideChatId
            ? state
            : { ...archived.state, status: "closed" as const };
        }),
        Stream.changes,
        Stream.takeUntil((state) => state.status === "closed"),
      );
    });

  // Release idle harnesses without throwing their answers away. Reading a sheet
  // does not keep a process alive forever, and active answers are never evicted.
  yield* admission
    .withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const [sideChatId, entry] of entries) {
          if (entry.running === null && now - entry.lastUsedAt >= IDLE_CLOSE_AFTER_MS) {
            yield* closeEntry(sideChatId, entry);
          }
        }
        let expired = false;
        for (const [threadId, chat] of saved) {
          if (!entries.has(chat.state.sideChatId) && now - chat.lastUsedAt >= HISTORY_TTL_MS) {
            saved.delete(threadId);
            expired = true;
          }
        }
        if (expired) {
          yield* SubscriptionRef.set(
            snapshots,
            new Map([...saved].map(([id, chat]) => [id, chat.state])),
          );
          yield* save;
        }
      }),
    )
    .pipe(Effect.repeat(Schedule.spaced("5 minutes")), Effect.forkIn(serviceScope));

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...entries],
      ([sideChatId, entry]) => closeEntry(sideChatId, entry, "shutdown"),
      {
        discard: true,
      },
    ),
  );

  return SideChatService.of({ open, send, close, subscribe, removeDeleted });
});

export const layer = Layer.effect(SideChatService, make);
