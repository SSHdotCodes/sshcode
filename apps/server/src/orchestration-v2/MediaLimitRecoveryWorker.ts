import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isSlashCommand } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  ANTIGRAVITY_MEDIA_LIMIT_CODE,
  antigravityMediaLimitReply,
} from "../provider/acp/AntigravityProtocol.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { CLAUDE_CONTEXT_FULL_MESSAGE, CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { isCompactionCommand } from "./CommandPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/**
 * Gets chats past a provider's limit on images in one request.
 *
 * Harnesses resend every image in the conversation with each request, so an
 * agent that keeps viewing screenshots or rendered frames eventually passes
 * the provider's total (OpenCode Zen: "inlined media exceeds the 33554432 byte
 * total limit"), and every later turn fails the same way. Compacting replaces
 * the history, and its images, with a summary. The worker compacts with the
 * harness's own command, then continues the chat.
 *
 * Antigravity's own summarization resends the same images, so its compaction
 * fails too. Its adapter retires the session instead, and the next turn starts a
 * fresh native session with this chat's history. The worker sends that turn only
 * when it cannot repeat anything: see `mediaLimitPromptRecoveryIsSafe`.
 *
 * Claude refuses every further message the same way once a chat has grown past its model's
 * context window, which happens when its own compaction is off or gave up. `/compact` still
 * works then, and what it refused is in the history, so the same two commands get it going.
 */

/** The provider wording, kept loose enough for other gateways' versions of it. */
export const MEDIA_LIMIT_MESSAGE = "media exceeds";
const MINUTE_MS = 60_000;
/** Older failures are left for the user; the chat may have moved on. */
const FAILURE_WINDOW_MS = 30 * MINUTE_MS;
/** The scheduler ticks every few seconds; the database is read this often. */
const SWEEP_INTERVAL_MS = 10_000;
/**
 * A compaction that keeps the images (or a chat that refills them at once)
 * fails the same way; one automatic try per chat per window, then the error
 * stays for the user.
 */
const RECOVERY_WINDOW_MS = 30 * MINUTE_MS;

/** The harness's compaction command: `/compact`, or Qwen Code's `/compress`. */
export function compactionCommand(provider: ServerProvider | undefined): string | null {
  const names = new Set((provider?.slashCommands ?? []).map((command) => command.name));
  if (names.has("compact")) return "/compact";
  if (names.has("compress")) return "/compress";
  return null;
}

const ANTIGRAVITY_DRIVER = "antigravity";

/**
 * Typed by the user in a client, not a slash command, wake, schedule, notice, delegated result
 * or another chat's message. Only such a request may be sent again, or open a fresh session.
 */
export function isExplicitUserRequest(message: OrchestrationV2ConversationMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.senderThreadId === undefined &&
    message.senderLabel === undefined &&
    message.linkedPeer === undefined &&
    !isSlashCommand(message.text)
  );
}

type SessionRunInput = {
  readonly run: OrchestrationV2Run;
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number];
  readonly runs: OrchestrationV2ThreadProjection["runs"];
  readonly attempts: OrchestrationV2ThreadProjection["attempts"];
};

/** The last run before `run` that went to the session its provider thread holds now. */
export function previousSessionRun(
  input: SessionRunInput,
  driver: string,
): OrchestrationV2Run | undefined {
  const { run, providerThread } = input;
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (providerThread.driver !== driver || nativeId == null) return undefined;
  const previous = input.runs.findLast(
    (source) =>
      source.ordinal < run.ordinal &&
      source.providerThreadId === providerThread.id &&
      source.startedAt !== null &&
      source.status !== "rolled_back",
  );
  const attempt = input.attempts.find((candidate) => candidate.id === previous?.activeAttemptId);
  return attempt?.nativeThreadId === nativeId ? previous : undefined;
}

/**
 * The previous run of a session that a build before this one, or a wake that ended without a
 * stop reason, recorded as finishing on agy's media-limit warning instead of failing. Returns that
 * run when the cheap checks pass; its last reply decides. Only the user's next request switches
 * sessions; nothing is sent on the chat's behalf, since its old work may be done elsewhere.
 */
export function mediaLimitedSessionCandidate(
  input: SessionRunInput & { readonly message: OrchestrationV2ConversationMessage },
): OrchestrationV2Run | undefined {
  const { run, providerThread } = input;
  if (
    providerThread.nativeMetadata?.invalidatedAcpSessionId ===
      providerThread.nativeThreadRef?.nativeId ||
    // Retries, restarts and Resume keep their own session rules.
    run.providerRetryContinuationOfRunId !== undefined ||
    run.restartContinuationOfRunId !== undefined ||
    run.promptRecoveryOfRunId !== undefined ||
    !isExplicitUserRequest(input.message)
  )
    return undefined;
  const previous = previousSessionRun(input, ANTIGRAVITY_DRIVER);
  return previous?.status === "completed" || previous?.status === "failed" ? previous : undefined;
}

/**
 * A wake, update or restart that carries on work the session itself started. Once the adapter
 * retires an Antigravity session for the media limit, carrying such work into a fresh session
 * could repeat it, so it waits for the user instead.
 */
export function strandedMediaLimitWorkCandidate(
  input: SessionRunInput & { readonly message: OrchestrationV2ConversationMessage },
): OrchestrationV2Run | undefined {
  const { run, message, providerThread } = input;
  const kind = message.notification?.source.kind;
  if (
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeMetadata?.invalidatedAcpSessionId !==
      providerThread.nativeThreadRef.nativeId ||
    !(
      run.restartContinuationOfRunId !== undefined ||
      message.creationSource === "provider" ||
      kind === "background_task" ||
      kind === "subagent" ||
      kind === "command" ||
      kind === "monitor"
    )
  )
    return undefined;
  const previous = previousSessionRun(input, ANTIGRAVITY_DRIVER);
  return previous?.status === "failed" ? previous : undefined;
}

/** Whether a run's errors include Antigravity's media limit. */
export function failedOnMediaLimit(items: ReadonlyArray<OrchestrationV2TurnItem>): boolean {
  return items.some(
    (item) => item.type === "error" && item.failure.code === ANTIGRAVITY_MEDIA_LIMIT_CODE,
  );
}

/** agy's media-limit warning, and nothing else, as a reply. */
export function isMediaLimitReply(reply: string | null): boolean {
  return antigravityMediaLimitReply(reply) !== undefined;
}

// Items that show text or the failure, never work. Anything else may have had an effect.
const INERT_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_message",
  "assistant_message",
  "reasoning",
  "error",
  "system_notice",
  "notification",
]);

/**
 * Whether a run that failed on Antigravity's media limit may go again by itself: the user asked
 * for it, the one attempt ran no tool, command, edit, subagent or other work before the failure,
 * and the adapter retired the very session it ran on, so the next turn starts a fresh one
 * instead of loading it again. Anything else waits for the user's next message.
 */
export function mediaLimitPromptRecoveryIsSafe(
  context: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "messages" | "providerThreads" | "turnItems"
  >,
  runId: RunId,
): boolean {
  const run = context.runs.find((candidate) => candidate.id === runId);
  if (run?.status !== "failed") return false;
  const message = context.messages.find((candidate) => candidate.id === run.userMessageId);
  const providerThread = context.providerThreads.find(
    (candidate) => candidate.id === run.providerThreadId,
  );
  const attempts = context.attempts.filter((candidate) => candidate.runId === runId);
  const nativeId = providerThread?.nativeThreadRef?.nativeId;
  const items = context.turnItems.filter((item) => item.runId === runId);
  return (
    message !== undefined &&
    isExplicitUserRequest(message) &&
    providerThread?.driver === ANTIGRAVITY_DRIVER &&
    nativeId != null &&
    providerThread.nativeMetadata?.invalidatedAcpSessionId === nativeId &&
    attempts.length === 1 &&
    attempts[0]!.id === run.activeAttemptId &&
    attempts[0]!.nativeThreadId === nativeId &&
    items.every((item) => INERT_ITEM_TYPES.has(item.type)) &&
    failedOnMediaLimit(items)
  );
}

/** One continuation per failed run, keyed so a repeated sweep or a restart cannot send two. */
export function freshSessionRecoveryCommand(stop: {
  readonly threadId: ThreadId;
  readonly runId: string;
}): Extract<OrchestrationV2Command, { type: "message.dispatch" }> {
  const id = `media-limit-fresh-session:${stop.runId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: stop.threadId,
    text: "Your previous Antigravity session for this chat stopped before it could act on the latest request, because the chat's images passed the size limit for one request. This is a fresh session with the chat's history. Handle that latest request now. View images only when you need to, and downscale them first.",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Continuing in a fresh session: the chat's images passed Antigravity's limit",
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  };
}

const RECOVERY_WORDS = {
  "media-limit": {
    summary: "Compacting: the chat's images passed the provider's size limit",
    prompt:
      "Continue where you left off. The chat was compacted because its images passed the provider's size limit; from now on, view images at a smaller size (downscale renders and screenshots first) and only when you need to.",
  },
  "context-full": {
    summary: "Compacting: the chat got too long for the model",
    prompt:
      "The chat was compacted because it got too long for the model, which refused the last message. Handle that message now, or go on where you left off.",
  },
} as const;

export function mediaLimitRecoveryCommands(
  stop: { readonly threadId: ThreadId; readonly runId: string },
  command: string,
  cause: keyof typeof RECOVERY_WORDS = "media-limit",
): ReadonlyArray<OrchestrationV2Command> {
  // One recovery per failed run, even if a sweep repeats or the server restarts.
  const compactId = `${cause}-compact:${stop.runId}`;
  const continueId = `${cause}-continue:${stop.runId}`;
  const { summary, prompt } = RECOVERY_WORDS[cause];
  return [
    {
      type: "message.dispatch",
      commandId: CommandId.make(compactId),
      messageId: MessageId.make(compactId),
      threadId: stop.threadId,
      text: command,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary,
      },
      attachments: [],
      // Server notices must queue; the chat is idle, so this starts at once
      // and the continue below waits for it.
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    },
    {
      type: "message.dispatch",
      commandId: CommandId.make(continueId),
      messageId: MessageId.make(continueId),
      threadId: stop.threadId,
      text: prompt,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "Continuing after compacting",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    },
  ];
}

export const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  let lastSweepMs = Number.NEGATIVE_INFINITY;
  const recovered = new Map<ThreadId, number>();

  return Effect.fn("MediaLimitRecoveryWorker.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (!Scheduler.intervalPassed(lastSweepMs, nowMs, SWEEP_INTERVAL_MS)) return;
    lastSweepMs = nowMs;
    for (const [threadId, atMs] of recovered) {
      if (nowMs - atMs >= RECOVERY_WINDOW_MS) recovered.delete(threadId);
    }
    const stopsBy = (messageContains: string) =>
      projections.getSignedOutStops({
        since: DateTime.makeUnsafe(nowMs - FAILURE_WINDOW_MS),
        messageContains,
      });
    const stops = [
      ...(yield* stopsBy(MEDIA_LIMIT_MESSAGE)).map((stop) => ({
        stop,
        cause: "media-limit" as const,
      })),
      ...(yield* stopsBy(CLAUDE_CONTEXT_FULL_MESSAGE)).map((stop) => ({
        stop,
        cause: "context-full" as const,
      })),
    ];
    if (stops.length === 0) return;
    const snapshots = yield* providers.getProviders;
    for (const { stop, cause } of stops) {
      if (recovered.has(stop.threadId)) continue;
      const provider = snapshots.find(
        (candidate) => candidate.instanceId === stop.providerInstanceId,
      );
      if (cause === "context-full") {
        if (provider?.driver !== CLAUDE_PROVIDER) continue;
        // A failed /compact or continuation can still be the latest failure after
        // a restart or when the in-memory recovery window expires. Leave it stopped.
        const { runs, messages, turnItems } = yield* projections.getThreadRecords(
          stop.threadId,
          ["runs", "messages", "turnItems"],
          {
            runIds: [stop.runId],
            messageRunIds: [stop.runId],
            messageRoles: ["user"],
            turnItemRunIds: [stop.runId],
            turnItemTypes: ["error", "run_interrupt_request"],
          },
        );
        const request = messages.find((message) => message.id === runs[0]?.userMessageId);
        if (
          !request ||
          isCompactionCommand(request) ||
          request.id.startsWith("context-full-continue:") ||
          ProjectionStore.stopWasRequested(turnItems) ||
          !turnItems.some(
            (item) =>
              item.type === "error" &&
              item.status === "failed" &&
              item.failure.class === "provider_error" &&
              item.failure.message === CLAUDE_CONTEXT_FULL_MESSAGE,
          )
        )
          continue;
      }
      let commands: ReadonlyArray<OrchestrationV2Command>;
      if (provider?.driver === ANTIGRAVITY_DRIVER) {
        // Its /compact resends the same images. A run that did any work waits for the user.
        const safe = yield* projections.getTurnStartContext(stop.threadId, stop.runId).pipe(
          Effect.map((context) => mediaLimitPromptRecoveryIsSafe(context, stop.runId)),
          Effect.orElseSucceed(() => false),
        );
        if (!safe) continue;
        commands = [freshSessionRecoveryCommand(stop)];
      } else {
        const command = compactionCommand(provider);
        if (command === null) continue;
        // A continue without its compaction would hit the same limit at once.
        commands = mediaLimitRecoveryCommands(stop, command, cause);
      }
      if (
        !ProjectionStore.isCurrentRecoveryStop(
          stop,
          yield* projections.getThreadShell(stop.threadId),
          yield* DateTime.now,
        )
      )
        continue;
      recovered.set(stop.threadId, nowMs);
      yield* Effect.forEach(commands, threads.dispatch, {
        discard: true,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.media-limit-recovery.dispatch-failed", {
            threadId: stop.threadId,
            cause,
          }),
        ),
      );
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("media-limit-recovery", sweep());
  }),
);
