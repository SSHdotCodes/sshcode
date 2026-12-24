/**
 * AutoModelDecision — asks an outside decision model whether a new chat's first
 * message is a simple task, for the Auto model suggestion.
 *
 * Owner-only and controlled by Auto settings. Perplexity through OpenRouter
 * requires ZDR. The approved backup is Gemini Decision 2 on AI Studio with
 * its own all-chat key. Failed routes rest independently. Drafts and replies
 * never leave this in-memory cache for disk or logs.
 */
import {
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
  type AutoModelDecision,
  type AutoModelDecisionInput,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ModelRoutingHook from "../modelRouting/ModelRoutingHook.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import {
  AUTO_MODEL_DECISION_MODELS,
  AUTO_MODEL_DECISION_TEXT_LIMIT,
  GEMINI_DECISION_KEY,
  isGoogleDecision,
  postAutoModelDecision,
  autoModelDecisionQuick,
} from "./decision.logic.ts";
import { canRecordAutoModelFeedback } from "./feedback.logic.ts";

/** Saved for all sessions; the first one present is used. */
export const AUTO_MODEL_DECISION_KEY_NAMES = ["OPENROUTER_API_KEY"];
/** The suggestion appears after a typing pause, so a slow answer is no answer. */
const MODEL_TIMEOUT = "1200 millis";
const REST_AFTER_FAILURE_MS = 120_000;
const REMEMBERED_ANSWERS = 200;

/** What one decision route did for a draft, for the RPC span. Never draft text or a key. */
type RouteResult =
  | "answered"
  | "resting"
  | "missing-key"
  | "timeout"
  | "network"
  | "parse"
  | `http-${number}`;

export function makeAutoModelDecider() {
  const answers = new Map<string, AutoModelDecision>();
  const restingUntil = new Map<string, number>();

  return (
    session: AuthenticatedSession,
    input: AutoModelDecisionInput,
    settings: Pick<ServerSettings, "autoModelEnabled" | "autoModelDecision"> | null,
  ): Effect.Effect<
    AutoModelDecision | null,
    EnvironmentAuthorizationError,
    ApiKeyStore.ApiKeyStore
  > =>
    Effect.gen(function* () {
      // Only the sessions that can train Auto may spend the decision model key.
      if (!canRecordAutoModelFeedback(session)) {
        yield* Effect.annotateCurrentSpan("autoModel.outcome", "denied");
        return yield* new EnvironmentAuthorizationError({
          message: "Only an owner session may ask the Auto decision model.",
          ...authScopeRequiredResponse(AuthSettingsWriteScope),
        });
      }
      // The owner's switch holds for old clients that still keep their own.
      if (settings?.autoModelEnabled === false) return yield* finish("auto-off", null);
      const text = input.text.trim().slice(0, AUTO_MODEL_DECISION_TEXT_LIMIT);
      if (text.length < 12 && input.attachmentCount === 0) return yield* finish("short", null);
      if (settings?.autoModelDecision !== true) return yield* finish("decision-off", null);
      const answerKey = `${input.attachmentCount}\0${text}`;
      const known = answers.get(answerKey);
      if (known !== undefined) return yield* finish("remembered", known);

      const keys = yield* ApiKeyStore.ApiKeyStore;
      const fetch = yield* FetchHttpClient.Fetch;
      const routes: Array<string> = [];
      for (const model of AUTO_MODEL_DECISION_MODELS) {
        const now = yield* Clock.currentTimeMillis;
        if ((restingUntil.get(model) ?? 0) > now) {
          routes.push(`${model}=resting`);
          continue;
        }
        const names = isGoogleDecision(model)
          ? [GEMINI_DECISION_KEY]
          : AUTO_MODEL_DECISION_KEY_NAMES;
        let key: Redacted.Redacted<string> | undefined;
        for (const name of names) {
          key = yield* keys.shared(name).pipe(Effect.orElseSucceed(() => undefined));
          if (key !== undefined && Redacted.value(key).trim()) break;
        }
        if (key === undefined || !Redacted.value(key).trim()) {
          routes.push(`${model}=missing-key`);
          continue;
        }
        const token = Redacted.value(key).trim();
        const reply = yield* Effect.tryPromise(async (signal) => {
          const response = await postAutoModelDecision(
            fetch,
            model,
            token,
            text,
            input.attachmentCount,
            signal,
          );
          if (response.status !== 200) return `http-${response.status}` as const;
          return autoModelDecisionQuick(await response.text()) ?? ("parse" as const);
        }).pipe(
          Effect.timeoutOption(MODEL_TIMEOUT),
          Effect.map(Option.getOrElse((): RouteResult | number => "timeout")),
          Effect.orElseSucceed((): RouteResult | number => "network"),
        );
        if (typeof reply !== "number") {
          routes.push(`${model}=${reply}`);
          restingUntil.set(model, now + REST_AFTER_FAILURE_MS);
          continue;
        }
        routes.push(`${model}=answered`);
        const decision: AutoModelDecision = { quick: reply, model };
        if (answers.size >= REMEMBERED_ANSWERS) {
          const oldest = answers.keys().next();
          if (!oldest.done) answers.delete(oldest.value);
        }
        answers.set(answerKey, decision);
        // Notify optional local routing hook (fire-and-forget; never delays or alters Auto).
        const modelRouting = yield* Effect.serviceOption(ModelRoutingHook.ModelRoutingHook);
        if (Option.isSome(modelRouting) && modelRouting.value.enabled) {
          yield* modelRouting.value
            .shadowAutoDecision({
              text,
              attachmentCount: input.attachmentCount,
              autoDecision: decision,
            })
            .pipe(Effect.ignoreCause);
        }
        return yield* finish("answered", decision, routes);
      }
      return yield* finish("no-answer", null, routes);
    });
}

/** Records the outcome on the RPC span: the routes in order, each with what it did. */
const finish = <A extends AutoModelDecision | null>(
  outcome: string,
  answer: A,
  routes?: ReadonlyArray<string>,
) =>
  Effect.annotateCurrentSpan({
    "autoModel.outcome": outcome,
    "autoModel.answered": answer !== null,
    ...(routes === undefined ? {} : { "autoModel.routes": routes }),
  }).pipe(Effect.as(answer));

export const decideAutoModelTask = makeAutoModelDecider();
