import {
  CommandId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Option from "effect/Option";
import { InternetReach, makeProviderProbe, ProviderReach } from "../provider/internetReach.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isCompactionCommand, isSignOutCommand } from "./CommandPolicy.ts";
import { makeProviderReachTarget, reachesProviderTarget } from "./ProviderRetry.ts";
import { neverReachedProvider } from "./RestartBackgroundNote.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  type ReplayableMessage,
  replayedText,
  unreadMidTurnMessages,
  withoutUnreadMessages,
  withUnreadMessages,
} from "./MidTurnMessageReplay.ts";

export const RETRY_PROMPT =
  "Continue where you left off. The previous turn ended with a transient provider failure. Preserve completed work and resume unfinished work from the existing conversation.";

const UNSURE_PROMPT =
  "The last turn failed while the request below was being sent, so it may or may not have reached you. If it is already in this conversation, do not start over or repeat steps that may have run: check what is done and finish the rest. Otherwise do it now.";

const messageOf = Effect.fnUntraced(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  run: OrchestrationV2Run,
) {
  const { messages } = yield* threads.getThreadRecords(run.threadId, ["messages"], {
    messageIds: [run.userMessageId],
  });
  return messages.find((message) => message.id === run.userMessageId);
});

/** What a retry repeats, and the run that first asked it. */
interface UncertainRequest {
  readonly runId: RunId;
  readonly message: ReplayableMessage;
}

/**
 * The request of a run that failed before the provider reported the turn. It may have arrived,
 * and its tools may have run, so it is never simply sent again: the agent gets it with a
 * warning. Undefined once a turn was reported, since the conversation then has it. A compaction
 * is never part of the conversation, so that one is always given.
 */
export const uncertainRequest = Effect.fn("ProviderRetryWorker.uncertainRequest")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  run: OrchestrationV2Run,
  own: OrchestrationV2ConversationMessage | undefined,
) {
  const of = (runId: RunId, message = own): UncertainRequest | undefined =>
    message && { runId, message };
  if (own !== undefined && isCompactionCommand(own)) return of(run.carriesRequestOfRunId ?? run.id);
  const visited = new Set<string>();
  let source: OrchestrationV2Run = run;
  while (true) {
    visited.add(source.id);
    const { attempts, providerTurns } = yield* threads.getThreadRecords(
      run.threadId,
      ["attempts", "providerTurns"],
      { attemptRunIds: [source.id], providerTurnRunIds: [source.id] },
    );
    if (!neverReachedProvider(source, attempts, providerTurns)) return undefined;
    // A retry only says to go on. What to go on with is in the run it retried.
    const previousId =
      source.carriesRequestOfRunId ??
      source.promptRecoveryOfRunId ??
      source.providerRetryContinuationOfRunId;
    if (previousId === undefined || visited.has(previousId)) break;
    const { runs } = yield* threads.getThreadRecords(run.threadId, ["runs"], {
      runIds: [previousId],
    });
    const previous = runs.find((candidate) => candidate.id === previousId);
    if (previous === undefined) break;
    source = previous;
  }
  return of(source.id, source.id === run.id ? own : yield* messageOf(threads, source));
});

/** Retries a failed run, re-sending the mid-turn messages it may not have read. */
export function providerRetryCommand(
  run: OrchestrationV2Run,
  unread: Effect.Success<ReturnType<typeof unreadMidTurnMessages>> = [],
  uncertain?: UncertainRequest,
) {
  const identity = `provider-retry:${run.id}:${run.automaticProviderRetry?.attempt}`;
  // Compacting again changes nothing. It only counts as a compaction word for word: with
  // anything around it, it would be an ordinary request.
  const request = uncertain?.message;
  const compaction = request !== undefined && isCompactionCommand(request);
  const unsure = compaction ? undefined : request;
  const again = compaction && unread.length === 0;
  const prompt = again
    ? request.text
    : unsure === undefined
      ? RETRY_PROMPT
      : `${UNSURE_PROMPT}\n\n${withoutUnreadMessages(replayedText(unsure), unread)}\n\n${RETRY_PROMPT}`;
  const { text } = withUnreadMessages(prompt, unread);
  const { attachments, context } = withUnreadMessages(
    prompt,
    unsure === undefined ? unread : [unsure, ...unread],
  );
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: run.threadId,
    ...(unread.length > 0
      ? {
          midTurnReplay: {
            prompt,
            messages: unread,
            ...(unsure === undefined ? {} : { request: unsure }),
          },
        }
      : {}),
    providerRetryContinuationOfRunId: run.id,
    ...(uncertain !== undefined && (again || unsure !== undefined)
      ? { carriesRequestOfRunId: uncertain.runId }
      : {}),
    text,
    ...(context === undefined ? {} : { context }),
    notification: {
      source: { kind: "system" as const },
      outcome: "updated" as const,
      summary: "Automatically retrying the same model",
    },
    attachments,
    modelSelection: run.modelSelection,
    dispatchMode: { type: "start_immediately" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
  };
}

export const sweep = (probe = makeProviderProbe()) => sweepWith(probe);

const sweepWith = Effect.fn("ProviderRetryWorker.sweep")(function* (
  probe: (host: string) => Effect.Effect<boolean>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const now = yield* DateTime.now;
  const candidates = yield* projections.getProviderRetryCandidates(now);
  if (candidates.length === 0) return;
  const internetReachable = Option.getOrUndefined(yield* Effect.serviceOption(InternetReach));
  const serverSettings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const resolveProviderReachTarget = yield* makeProviderReachTarget;
  const settings =
    serverSettings === undefined
      ? undefined
      : yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  const checkInternet = yield* Effect.cached(internetReachable ?? Effect.undefined);
  // Start independent host checks together so a slow network costs one timeout
  // for several providers. Only probes share permits. Dispatch stays in order.
  const probes = yield* Semaphore.make(3);
  const checks = new Map<string, Fiber.Fiber<boolean>>();
  const waiting = new Map<OrchestrationV2Run, Fiber.Fiber<boolean>>();
  const targets = new Map<string, string | null>();
  for (const run of candidates) {
    // Even a scheduled capacity retry can come due just as the internet goes out.
    // A local model or local gateway can carry on without it, and so can a provider
    // this network lets through.
    // Only time spent retrying a reachable provider counts against the retry
    // window. A scheduled retry can wait for its host across sleep and restarts.
    if (
      run.automaticProviderRetry?.networkDeadline !== undefined ||
      (yield* checkInternet) === false
    ) {
      const id = run.modelSelection.instanceId;
      let target = targets.get(id);
      if (target === undefined) {
        target = yield* resolveProviderReachTarget(id, settings);
        targets.set(id, target);
      }
      if (target === null) continue;
      let check = checks.get(target);
      if (check === undefined) {
        check = yield* reachesProviderTarget(target, checkInternet, probe).pipe(
          probes.withPermit,
          Effect.forkChild,
        );
        checks.set(target, check);
      }
      waiting.set(run, check);
    }
  }
  for (const run of candidates) {
    const check = waiting.get(run);
    if (check && !(yield* Fiber.join(check))) continue;
    const cancel = threads.dispatch({
      type: "provider-retry.cancel",
      commandId: CommandId.make(`provider-retry-cancel:${run.id}`),
      threadId: run.threadId,
      runId: run.id,
    });
    yield* Effect.gen(function* () {
      const own = yield* messageOf(threads, run);
      // Only one from before sign-outs stopped getting a retry at all.
      if (own !== undefined && isSignOutCommand(own)) return yield* cancel;
      const [unread, request] = yield* Effect.all([
        unreadMidTurnMessages(threads, run.threadId, run),
        uncertainRequest(threads, run, own),
      ]);
      return yield* threads.dispatch(providerRetryCommand(run, unread, request));
    }).pipe(
      Effect.catchTags({ ThreadManagementProviderInstanceDisabledError: () => cancel }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Provider retry dispatch failed", {
          threadId: run.threadId,
          runId: run.id,
          cause,
        }),
      ),
    );
  }
});

// Due times and attempt counts are persisted with the terminal failure. The
// shared scheduler can recover them after restart without replaying a prompt.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const probe = Option.getOrUndefined(yield* Effect.serviceOption(ProviderReach));
    yield* scheduler.register("provider-retry", sweep(probe));
  }),
);
