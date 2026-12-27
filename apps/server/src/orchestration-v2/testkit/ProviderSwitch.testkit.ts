import {
  type ChatAttachment,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

export interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly modelSelection: ModelSelection;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}

function unimplemented(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

export function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
  readonly responseByThreadId?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  readonly refuseStarts?: {
    readonly remaining: Ref.Ref<number>;
    readonly reason: Pick<
      ProviderAdapter.ProviderAdapterTurnStartError,
      "cause" | "refusedBeforePrompt"
    >;
  };
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterV2SessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly invalidated?: boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  /** Each rewind of a session: whose it was, the last run it kept, and whether injected history goes. */
  readonly rollbacks?: Ref.Ref<ReadonlyArray<readonly [ProviderDriverKind, number, boolean]>>;
  /** The runs whose turns each rewind was told its session holds. */
  readonly rewoundTurns?: Ref.Ref<ReadonlyArray<ReadonlyArray<number>>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  /** What failed runs report instead of a made-up failure. */
  readonly failure?: { readonly code: string; readonly message: string };
  readonly limitedRunOrdinals?: ReadonlySet<number>;
  readonly capturedCompactions?: Ref.Ref<ReadonlyArray<ModelSelection>>;
  readonly stickyNativeThread?: boolean;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly droppedPromptRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly onInterrupt?: Effect.Effect<void>;
  readonly backgroundWorkForThread?: Ref.Ref<boolean>;
  /** These runs never get past the start of their program, before or after the prompt went out. */
  readonly hangingStarts?: {
    readonly runOrdinals: ReadonlySet<number>;
    readonly promptOffered: boolean;
    readonly reached: Queue.Enqueue<number>;
  };
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  /** Answers side questions (Claude's `/btw`) with this text, recording each question. */
  readonly sideAnswer?: Effect.Effect<string>;
  readonly sideQuestions?: Ref.Ref<ReadonlyArray<string>>;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.runtimeStarts !== undefined) {
          yield* Ref.update(input.runtimeStarts, (starts) => [
            ...starts,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        }
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        let registeredThread: OrchestrationV2ProviderThread | undefined;
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          ...(input.backgroundWork
            ? { hasPendingBackgroundWork: Ref.get(input.backgroundWork) }
            : {}),
          ...(input.backgroundWorkForThread
            ? { hasPendingBackgroundWorkForThread: () => Ref.get(input.backgroundWorkForThread!) }
            : {}),
          events: Stream.fromPubSub(events),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.sideAnswer === undefined
            ? {}
            : {
                askSideQuestion: ({ question }: { readonly question: string }) =>
                  (input.sideQuestions === undefined
                    ? Effect.void
                    : Ref.update(input.sideQuestions, (all) => [...all, question])
                  ).pipe(
                    Effect.andThen(input.sideAnswer!),
                    Effect.map((response) => Option.some({ response })),
                  ),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (input.stickyNativeThread && registeredThread !== undefined)
                return registeredThread;
              const createdAt = yield* DateTime.now;
              const generation =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (value) => value + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${generation}`;
              registeredThread = {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
              return registeredThread;
            }),
          canReuseLoadedThread: (thread) =>
            thread.nativeMetadata?.invalidatedAcpSessionId === undefined,
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (
                providerThread.nativeMetadata?.invalidatedAcpSessionId !== undefined ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              )
                return yield* unimplemented(input.driver, "simulated native resume failure");
              registeredThread = providerThread;
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                  Ref.update(input.injectedHistory!, (current) => [
                    ...current,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          reportsPromptOffer: true,
          compactThread: (turnInput) =>
            Effect.gen(function* () {
              if (input.capturedCompactions !== undefined)
                yield* Ref.update(input.capturedCompactions, (current) => [
                  ...current,
                  turnInput.modelSelection,
                ]);
              return yield* runtime.startTurn(turnInput);
            }),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts.remaining, (left) =>
                  Math.max(0, left - 1),
                )) > 0
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  ...input.refuseStarts.reason,
                });
              if (input.hangingStarts?.runOrdinals.has(turnInput.runOrdinal)) {
                if (input.hangingStarts.promptOffered) turnInput.onPromptOffer?.();
                yield* Queue.offer(input.hangingStarts.reached, turnInput.runOrdinal);
                return yield* Effect.never;
              }
              turnInput.onPromptOffer?.();
              yield* Effect.yieldNow;
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  modelSelection: turnInput.modelSelection,
                  text: turnInput.message.text,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const eventTime = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              const terminalStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) ||
                input.limitedRunOrdinals?.has(turnInput.runOrdinal)
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : "completed";
              const response =
                input.responseByThreadId?.[turnInput.threadId]?.[turnInput.runOrdinal] ??
                input.responseByRunOrdinal[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const promptDropped =
                terminalStatus === "interrupted" &&
                input.droppedPromptRunOrdinals?.has(turnInput.runOrdinal) === true;
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: terminalStatus,
                    ...(promptDropped ? { promptDropped: true } : {}),
                    startedAt: eventTime,
                    completedAt: eventTime,
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure: makeProviderFailure({
                          message: "Simulated provider failure.",
                          code: "simulated_failure",
                          ...input.failure,
                          class: input.limitedRunOrdinals?.has(turnInput.runOrdinal)
                            ? "usage_limit"
                            : "provider_error",
                        }),
                      }
                    : { status: terminalStatus, failure: null }),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                },
              ];
              if (input.invalidated && input.brokenRunOrdinals?.has(turnInput.runOrdinal)) {
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: {
                    ...turnInput.providerThread,
                    nativeMetadata: {
                      invalidatedAcpSessionId: turnInput.providerThread.nativeThreadRef!.nativeId!,
                    },
                    status: "error",
                  },
                });
              }
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              const turnEvent = providerEvents[0];
              if (reportedUsage && turnEvent?.type === "provider_turn.updated") {
                yield* PubSub.publish(events, {
                  ...turnEvent,
                  providerTurn: {
                    ...turnEvent.providerTurn,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(eventTime) },
                  },
                });
              }
              for (const event of providerEvents) {
                if (promptDropped && event.type === "turn_item.updated") continue;
                yield* PubSub.publish(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => input.onInterrupt ?? Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unimplemented(input.driver, "readThreadSnapshot unused in provider switch test"),
          rollbackThread: ({
            providerThread,
            target,
            providerThreadTurns,
            dropsInjectedHistory,
          }) =>
            input.rollbacks === undefined
              ? unimplemented(input.driver, "rollbackThread unused in provider switch test")
              : Ref.update(input.rollbacks, (all) => [
                  ...all,
                  [input.driver, target.appRunOrdinal, dropsInjectedHistory === true] as const,
                ]).pipe(
                  Effect.andThen(
                    input.rewoundTurns === undefined
                      ? Effect.void
                      : Ref.update(input.rewoundTurns, (all) => [
                          ...all,
                          providerThreadTurns.map((turn) => turn.ordinal),
                        ]),
                  ),
                  Effect.as({
                    // A session that keeps nothing starts over, as Claude's and ACP's do.
                    providerThread:
                      target.appRunOrdinal > 0 || providerThread.nativeThreadRef === null
                        ? providerThread
                        : {
                            ...providerThread,
                            nativeThreadRef: {
                              ...providerThread.nativeThreadRef,
                              nativeId: `${providerThread.nativeThreadRef.nativeId}:blank`,
                            },
                          },
                    messages: [],
                    runtimeRequests: [],
                  }),
                ),
          forkThread: () =>
            unimplemented(input.driver, "forkThread unused in provider switch test"),
        };
        return runtime;
      }),
  };
}
