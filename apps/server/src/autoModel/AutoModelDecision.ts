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
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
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

export function makeAutoModelDecider() {
  const answers = new Map<string, AutoModelDecision>();
  const restingUntil = new Map<string, number>();

  return (
    session: AuthenticatedSession,
    input: AutoModelDecisionInput,
    enabled: Effect.Effect<boolean>,
  ): Effect.Effect<
    AutoModelDecision | null,
    EnvironmentAuthorizationError,
    ApiKeyStore.ApiKeyStore
  > =>
    Effect.gen(function* () {
      // Only the sessions that can train Auto may spend the decision model key.
      if (!canRecordAutoModelFeedback(session)) {
        return yield* new EnvironmentAuthorizationError({
          message: "Only an owner session may ask the Auto decision model.",
          ...authScopeRequiredResponse(AuthSettingsWriteScope),
        });
      }
      const text = input.text.trim().slice(0, AUTO_MODEL_DECISION_TEXT_LIMIT);
      if (text.length < 12 && input.attachmentCount === 0) return null;
      if (!(yield* enabled)) return null;
      const answerKey = `${input.attachmentCount}\0${text}`;
      const known = answers.get(answerKey);
      if (known !== undefined) return known;

      const keys = yield* ApiKeyStore.ApiKeyStore;
      const fetch = yield* FetchHttpClient.Fetch;
      for (const model of AUTO_MODEL_DECISION_MODELS) {
        const now = yield* Clock.currentTimeMillis;
        if ((restingUntil.get(model) ?? 0) > now) continue;
        const names = isGoogleDecision(model)
          ? [GEMINI_DECISION_KEY]
          : AUTO_MODEL_DECISION_KEY_NAMES;
        let key: Redacted.Redacted<string> | undefined;
        for (const name of names) {
          key = yield* keys.shared(name).pipe(Effect.orElseSucceed(() => undefined));
          if (key !== undefined && Redacted.value(key).trim()) break;
        }
        if (key === undefined || !Redacted.value(key).trim()) continue;
        const token = Redacted.value(key).trim();
        const quick = yield* Effect.tryPromise(async (signal) => {
          const response = await postAutoModelDecision(
            fetch,
            model,
            token,
            text,
            input.attachmentCount,
            signal,
          );
          return response.status === 200
            ? autoModelDecisionQuick(await response.text())
            : undefined;
        }).pipe(
          Effect.timeoutOption(MODEL_TIMEOUT),
          Effect.option,
          Effect.map((reply) => Option.getOrUndefined(Option.flatten(reply))),
        );
        if (quick === undefined) {
          restingUntil.set(model, now + REST_AFTER_FAILURE_MS);
          continue;
        }
        const decision: AutoModelDecision = { quick, model };
        if (answers.size >= REMEMBERED_ANSWERS) {
          const oldest = answers.keys().next();
          if (!oldest.done) answers.delete(oldest.value);
        }
        answers.set(answerKey, decision);
        return decision;
      }
      return null;
    });
}

export const decideAutoModelTask = makeAutoModelDecider();
