/**
 * Puts a provider's failed runs on its snapshot (`ServerProvider.recentFailure`), so the
 * model picker, the composer and agent tools can see a usage limit or a failing provider
 * before the next run, not only inside the chat whose run failed. A failure saying the
 * model itself is gone is remembered for that model (see `unavailableModels.ts`).
 *
 * @module ProviderHealthReactor
 */
import {
  failureModels,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ProviderInstanceId,
  type ServerProviderRecentFailure,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  classifyProviderFailure,
  isModelGoneFailure,
  isModelUnusable,
  providerAccountFailureReason,
} from "@t3tools/provider-core/server/failure";

import { usageLimitModelIds } from "@t3tools/shared/accountBalance";
import { isRefusedKey } from "@t3tools/shared/refusedKey";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { hasKeyPerMaker, makerOf } from "../provider/keyPerMaker.ts";
import { modelFailureMessage } from "../provider/modelFailures.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";

const MESSAGE_MAX_LENGTH = 500;

export interface ProviderHealthUpdate {
  readonly instanceId: ProviderInstanceId;
  /** `null` clears the instance's failure. */
  readonly failure: ServerProviderRecentFailure | null;
  readonly preserveOutOfCredit?: boolean;
}

function shortMessage(message: string): string {
  const text = message.trim().replace(/\s+/g, " ");
  return text.length <= MESSAGE_MAX_LENGTH ? text : `${text.slice(0, MESSAGE_MAX_LENGTH - 1)}…`;
}

/** Qwen Code reports the UTC month and day without a year. Use the event's nearest year. */
function yearlessQuotaReset(message: string, occurredAt: number): number | undefined {
  const reset = /\bquota will reset at (\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC\b/iu.exec(message);
  if (reset === null) return undefined;
  const { year } = DateTime.toPartsUtc(DateTime.makeUnsafe(occurredAt));
  let nearest: number | undefined;
  for (const candidateYear of [year, year - 1, year + 1]) {
    const iso = `${candidateYear}-${reset[1]}T${reset[2]}.000Z`;
    const time = Date.parse(iso);
    if (!Number.isFinite(time) || DateTime.formatIso(DateTime.makeUnsafe(time)) !== iso) continue;
    if (nearest === undefined || Math.abs(time - occurredAt) < Math.abs(nearest - occurredAt)) {
      nearest = time;
    }
  }
  return nearest;
}

/**
 * The models that share the failed model's key, or undefined when every model does: one maker's
 * refused key or empty balance leaves the program's other makers working.
 */
function modelsOfMaker(
  provider: ServerProvider | undefined,
  model: string | undefined,
): ReadonlyArray<string> | undefined {
  if (provider === undefined || model === undefined) return undefined;
  const maker = makerOf(provider.driver, model);
  if (maker === undefined) return undefined;
  const slugs = provider.models.map(({ slug }) => slug);
  const same = slugs.filter((slug) => makerOf(provider.driver, slug) === maker);
  return same.length === slugs.length ? undefined : [...new Set([model, ...same])];
}

/**
 * Model output clears account health; a completion also clears transient failures.
 * A failed account, usage-limit or provider error item marks it. Errors the
 * provider is still retrying, and failures outside the provider (workspace setup, a bad
 * request), say nothing.
 */
export function providerHealthUpdate(
  event: OrchestrationV2DomainEvent,
  context?: { readonly provider?: ServerProvider | undefined; readonly model?: string | undefined },
): ProviderHealthUpdate | null {
  if (event.type === "run.updated") {
    return event.payload.status === "completed"
      ? { instanceId: event.payload.providerInstanceId, failure: null, preserveOutOfCredit: true }
      : null;
  }
  if (event.type !== "turn-item.updated") return null;
  if (
    event.providerInstanceId !== undefined &&
    event.payload.status !== "failed" &&
    (((event.payload.type === "assistant_message" || event.payload.type === "reasoning") &&
      event.payload.text.trim().length > 0) ||
      event.payload.type === "dynamic_tool" ||
      event.payload.type === "command_execution" ||
      event.payload.type === "file_search" ||
      event.payload.type === "web_search")
  )
    return { instanceId: event.providerInstanceId, failure: null };
  if (event.payload.type !== "error") return null;
  const item = event.payload;
  const instanceId = event.providerInstanceId;
  // A retry in progress stays "running"; it turns "failed" once the provider gives up.
  if (instanceId === undefined || item.status !== "failed") return null;
  const reportedKind = item.failure.class;
  const classified = classifyProviderFailure(item.failure.message, item.failure.code);
  const kind =
    reportedKind === "provider_error" && classified === "usage_limit" ? classified : reportedKind;
  if (kind === "transport_error" || kind === "validation_error" || kind === "unknown") return null;
  // The model availability tracker handles this exact selection. A retired
  // model says nothing about other models on the same account.
  if (
    kind === "provider_error" &&
    (isModelGoneFailure(item.failure) || isModelUnusable(item.failure.message))
  )
    return null;
  const ofMaker = modelsOfMaker(context?.provider, context?.model);
  // The card is about the whole program, so it says whose key or balance this is.
  const maker =
    ofMaker === undefined || context?.model === undefined
      ? undefined
      : (context.provider?.models.find(({ slug }) => slug === context.model)?.subProvider ??
        makerOf(context.provider?.driver, context.model));
  const named = (words: string) =>
    maker === undefined || words.length === 0 ? words : `${maker}: ${words}`;
  // A known reset keeps a quota error temporary. Bare 429/rate-limit failures
  // never imply exhausted credit. Reuse the adapters' account classifier.
  const outOfCredit =
    item.failure.resetAt == null &&
    kind !== "usage_limit" &&
    (kind === "billing_error" || classified === "billing_error");
  if (outOfCredit) {
    const message = shortMessage(item.failure.message);
    return {
      instanceId,
      failure: {
        kind: "billing_error",
        outOfCredit: true,
        message: named(
          message.length > 160 ? `${message.slice(0, 159)}…` : message || "Payment required.",
        ),
        occurredAt: DateTime.formatIso(event.occurredAt),
        ...(ofMaker === undefined ? {} : { onlyModels: ofMaker }),
      },
    };
  }
  const accountReason = providerAccountFailureReason(kind, item.failure);
  const keyRefused =
    kind === "authentication_error" && isRefusedKey(item.failure.message, item.failure.code);
  const message = shortMessage(named(accountReason ?? item.failure.message));
  if (message.length === 0) return null;
  const occurredAt = DateTime.toEpochMillis(event.occurredAt);
  // Billing/plan changes are infrequent; sign-in and permissions can be fixed
  // sooner. Expiry permits a new attempt, never promises the account recovered.
  const recheckMs =
    kind === "billing_error" || kind === "subscription_error"
      ? 6 * 60 * 60_000
      : accountReason
        ? 60 * 60_000
        : 5 * 60_000;
  const reportedReset = item.failure.resetAt
    ? Date.parse(item.failure.resetAt)
    : kind === "usage_limit"
      ? yearlessQuotaReset(item.failure.message, occurredAt)
      : undefined;
  const hasReset = reportedReset !== undefined && reportedReset > occurredAt;
  const resetAt = DateTime.formatIso(
    DateTime.makeUnsafe(hasReset ? reportedReset : occurredAt + recheckMs),
  );
  let modelIds: ReadonlyArray<string> | undefined;
  if (kind === "usage_limit" && context) {
    const modelSpecific =
      item.failure.usageLimitScope === "model" ||
      (context.provider?.driver === "opencode" && item.failure.code === "provider.free-limit");
    if (modelSpecific && context.model === undefined) return null;
    modelIds = context.provider
      ? usageLimitModelIds(
          context.provider,
          context.model,
          occurredAt,
          item.failure.usageLimitWindowIds,
          modelSpecific,
        )
      : undefined;
    if (modelSpecific && context.model !== undefined) modelIds ??= [context.model];
  } else if (
    // The plan lacks this one model; the account's others go on.
    kind === "subscription_error" &&
    context?.model !== undefined &&
    /\bmodel/iu.test(`${item.failure.code ?? ""} ${item.failure.message}`.replaceAll("_", " "))
  )
    modelIds = [context.model];
  modelIds ??= ofMaker;
  return {
    instanceId,
    failure: {
      kind,
      ...(keyRefused ? { keyRefused } : {}),
      message,
      occurredAt: DateTime.formatIso(event.occurredAt),
      resetAt,
      ...(kind === "usage_limit" && !hasReset ? { resetIsRecheck: true as const } : {}),
      ...(modelIds === undefined
        ? {}
        : kind === "usage_limit"
          ? { modelIds }
          : { onlyModels: modelIds }),
    },
  };
}

export interface ModelAvailabilityUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** The provider's words that the model is gone; `null` once a run on it completes. */
  readonly reason: string | null;
}

const MAX_TRACKED_RUNS = 500;

/**
 * Remembers each run's model (the latest few hundred runs) so a failed run whose
 * provider says the model is gone records that exact instance and model, and a
 * completed run clears it.
 */
export function makeModelAvailabilityTracker() {
  type RunModel = Pick<ModelAvailabilityUpdate, "instanceId" | "model">;
  const runs = new Map<string, RunModel | undefined>();
  const rememberRun = (runId: string, target: RunModel | undefined) => {
    runs.delete(runId);
    runs.set(runId, target);
    if (runs.size > MAX_TRACKED_RUNS) runs.delete(runs.keys().next().value!);
  };
  const remember = (
    run: Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "modelSelection">,
  ) => {
    const target = { instanceId: run.providerInstanceId, model: run.modelSelection.model };
    rememberRun(run.id, target);
    return target;
  };
  const track = (event: OrchestrationV2DomainEvent): ModelAvailabilityUpdate | null => {
    if (event.type === "run.created" || event.type === "run.updated") {
      const target = remember(event.payload);
      return event.payload.status === "completed" ? { ...target, reason: null } : null;
    }
    if (
      event.type !== "turn-item.updated" ||
      event.payload.type !== "error" ||
      event.payload.status !== "failed"
    )
      return null;
    const runId = event.payload.runId ?? event.runId;
    const target = runId ? runs.get(runId) : undefined;
    if (!target || !isModelGoneFailure(event.payload.failure)) return null;
    return { ...target, reason: modelFailureMessage(event.payload.failure.message) };
  };
  return Object.assign(track, {
    /** The model of a run seen here, without a read: output arrives many times a second. */
    modelOf: (runId: string): string | undefined => runs.get(runId)?.model,
    remember,
    hasRun: (runId: string) => runs.has(runId),
    rememberMissing: (runId: string) => rememberRun(runId, undefined),
  });
}

/**
 * Whether work that went well began before `failure`, and so says nothing about it. With many
 * chats on one account, others still finish answers and commands after one is told of a limit.
 */
function beganBefore(
  event: OrchestrationV2DomainEvent,
  failure: ServerProviderRecentFailure | undefined,
): boolean {
  if (failure === undefined || (event.type !== "run.updated" && event.type !== "turn-item.updated"))
    return false;
  const { startedAt } = event.payload;
  return startedAt != null && DateTime.toEpochMillis(startedAt) < Date.parse(failure.occurredAt);
}

const OUTPUT_REPORT_MS = 2_000;

/**
 * Model output clears a provider's failure mark, but it streams many times a second. One item
 * per run every few seconds is enough, and the first one after any error always passes.
 */
export function makeHealthEventFilter(now: () => number = () => performance.now()) {
  const reportedAt = new Map<string, number>();
  return (event: OrchestrationV2DomainEvent): boolean => {
    if (event.type !== "turn-item.updated") return true;
    if (event.payload.type === "error") {
      reportedAt.clear();
      return true;
    }
    if (event.providerInstanceId === undefined) return false;
    const key = `${event.providerInstanceId}\n${event.runId ?? event.payload.runId ?? ""}`;
    const at = now();
    if (at - (reportedAt.get(key) ?? Number.NEGATIVE_INFINITY) < OUTPUT_REPORT_MS) return false;
    if (providerHealthUpdate(event) === null) return false;
    if (reportedAt.size >= MAX_TRACKED_RUNS) reportedAt.clear();
    reportedAt.set(key, at);
    return true;
  };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const modelAvailability = makeModelAvailabilityTracker();
    const healthEvents = Orchestrator.streamDomainEventsFiltered(orchestrator, {
      eventTypes: ["run.created", "run.updated", "turn-item.updated"],
      filter: makeHealthEventFilter(),
    });
    yield* forkParked(
      Stream.runForEach(healthEvents, (event) =>
        Effect.gen(function* () {
          let update = providerHealthUpdate(event);
          const availability = modelAvailability(event);
          yield* providers.recordModelHealthEvent(event);
          if (update !== null) {
            const instanceId = update.instanceId;
            const provider = (yield* providers.getProviders).find(
              (p) => p.instanceId === instanceId,
            );
            const runId =
              event.runId ?? (event.type === "turn-item.updated" ? event.payload.runId : undefined);
            let model =
              event.type === "run.updated"
                ? event.payload.modelSelection.model
                : runId === undefined || runId === null
                  ? undefined
                  : modelAvailability.modelOf(runId);
            // Only a failure that may be about some models is worth a read of the chat's runs,
            // once per failed run. Output never is: it streams, and a chat can hold thousands of
            // runs. Output of a run not seen here leaves a scoped failure standing.
            if (
              model === undefined &&
              (update.failure?.kind === "usage_limit" ||
                update.failure?.kind === "subscription_error" ||
                (update.failure !== null && hasKeyPerMaker(provider?.driver))) &&
              runId !== undefined &&
              runId !== null &&
              !modelAvailability.hasRun(runId)
            ) {
              const records = yield* orchestrator.getThreadRecords(event.threadId, ["runs"]).pipe(
                Effect.catch(() =>
                  Effect.logWarning("Could not read the run for a provider usage limit", {
                    threadId: event.threadId,
                    runId,
                  }).pipe(Effect.as(undefined)),
                ),
              );
              const run = records?.runs.find((candidate) => candidate.id === runId);
              if (run !== undefined) model = modelAvailability.remember(run).model;
              else modelAvailability.rememberMissing(runId);
            }
            if (update.failure !== null) update = providerHealthUpdate(event, { provider, model });
            // Output on a healthy provider has nothing to clear; avoid a traced call per chunk.
            // Output on an unrelated model does not clear a scoped limit.
            if (
              update !== null &&
              !(
                update.failure === null &&
                provider !== undefined &&
                provider.recentFailure === undefined
              ) &&
              !(update.failure === null && beganBefore(event, provider?.recentFailure)) &&
              !(
                update.failure === null &&
                provider?.recentFailure !== undefined &&
                failureModels(provider.recentFailure) !== undefined &&
                (model === undefined ||
                  failureModels(provider.recentFailure)?.includes(model) !== true)
              )
            ) {
              yield* providers.setProviderRecentFailure(update);
            }
          }
          if (availability !== null) yield* providers.setModelUnavailable(availability);
        }),
      ).pipe(
        // Health is a hint for the next pick; losing it must never disturb the server.
        Effect.catchCause((cause) =>
          Effect.logWarning("Provider health tracking stopped", { cause }),
        ),
      ),
    );
  }),
);
