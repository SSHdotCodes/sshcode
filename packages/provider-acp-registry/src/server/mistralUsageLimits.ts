import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { MISTRAL_USAGE_URL } from "@t3tools/shared/usageLimits";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const number = Schema.Union([Schema.Number, Schema.NumberFromString]).check(Schema.isFinite());
const optional = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));
const Budget = Schema.Struct({
  usage_percentage: number,
  reset_at: optional(Schema.DateTimeUtcFromString),
  /** Whether the plan includes this allowance at all. */
  included: optional(Schema.Boolean),
  // Mistral removes the amount and its currency on 15 January 2027.
  initial_budget: optional(number.check(Schema.isGreaterThanOrEqualTo(0))),
  currency: optional(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u))),
  payg_enabled: optional(Schema.Boolean),
  windows: optional(Schema.Array(Schema.Unknown)),
});
const decodeBudgets = Schema.decodeUnknownEffect(
  Schema.Struct({ vibe_budget: optional(Budget), api_budget: optional(Budget) }),
);
/** The week inside the month. Without `resets_at` it starts with the next request. */
const decodeWeek = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.Literal("week"),
    usage_percentage: number,
    resets_at: optional(Schema.DateTimeUtcFromString),
  }),
);
const decodeSubscription = Schema.decodeUnknownEffect(
  Schema.Struct({
    payg_enabled: optional(Schema.Boolean),
    vibe_payg_enabled: optional(Schema.Boolean),
  }),
);

const WEEK_MINS = 7 * 24 * 60;

const externalUsage = { label: "Mistral Subscription", url: MISTRAL_USAGE_URL };

export const readMistralUsageLimits = Effect.fnUntraced(function* (
  resolveApiKey: Effect.Effect<Redacted.Redacted<string> | undefined>,
) {
  const apiKey = yield* resolveApiKey;
  const token = apiKey === undefined ? undefined : Redacted.value(apiKey).trim();
  if (!token) {
    const now = yield* DateTime.now;
    return {
      ...makeUnavailableUsageLimits({
        checkedAt: DateTime.formatIso(now),
        reason: "unsupported",
        message: "A Mistral API key is needed to report limits.",
      }),
      requiredApiKey: "MISTRAL_API_KEY",
      externalUsage,
    } satisfies ServerProviderUsageLimits;
  }

  const crypto = yield* Crypto.Crypto;
  const credentialFingerprint = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(`mistral-billing:${token}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const key = Redacted.make(token);
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const read = (endpoint: "budget" | "subscription") =>
    client
      .execute(
        HttpClientRequest.get(`https://api.mistral.ai/v1/billing/${endpoint}`).pipe(
          HttpClientRequest.bearerToken(key),
        ),
      )
      .pipe(Effect.flatMap((response) => response.json));

  return yield* Effect.all(
    {
      budgets: read("budget").pipe(Effect.flatMap(decodeBudgets)),
      subscription: read("subscription").pipe(Effect.flatMap(decodeSubscription)),
    },
    { concurrency: 2 },
  ).pipe(
    Effect.timeout("15 seconds"),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.result,
    Effect.flatMap((result) =>
      DateTime.now.pipe(
        Effect.map((now): ServerProviderUsageLimits => {
          const checkedAt = DateTime.formatIso(now);
          const metadata = { credentialFingerprint, externalUsage };
          if (result._tag === "Failure") {
            return {
              ...metadata,
              ...makeUnavailableUsageLimits({
                checkedAt,
                reason: "probeFailed",
                message: "Mistral could not report usage limits.",
              }),
            };
          }
          const { budgets, subscription } = result.success;
          const windows = [
            ...budgetWindows(
              { id: "vibe", label: "Vibe & Studio" },
              budgets.vibe_budget,
              subscription.vibe_payg_enabled,
            ),
            // Normal Vibe chats spend the Vibe & Studio allowance.
            ...budgetWindows(
              { id: "api", label: "API" },
              budgets.api_budget,
              subscription.payg_enabled,
            ).map((window) => ({ ...window, informational: true })),
          ];
          return {
            ...metadata,
            ...(windows.length > 0
              ? { checkedAt, windows }
              : makeUnavailableUsageLimits({
                  checkedAt,
                  reason: "unsupported",
                  message: "This Mistral account has no included usage.",
                })),
          };
        }),
      ),
    ),
  );
});

/** A budget's week, when Mistral reports one, and its month. */
function budgetWindows(
  { id, label }: { readonly id: string; readonly label: string },
  budget: typeof Budget.Type | null | undefined,
  subscriptionPayAsYouGo: boolean | null | undefined,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (budget == null || budget.included === false) return [];
  const payAsYouGo = subscriptionPayAsYouGo ?? budget.payg_enabled ?? false;
  const reading = (usedPercent: number, resetsAt: DateTime.Utc | null | undefined) => ({
    usedPercent: clampPercent(usedPercent),
    limited: usedPercent >= 100,
    ...(resetsAt == null ? {} : { resetsAt: DateTime.formatIso(resetsAt) }),
    ...(payAsYouGo ? { informational: true } : {}),
  });
  return [
    ...(budget.windows ?? []).flatMap((raw) =>
      Option.match(decodeWeek(raw), {
        onNone: () => [],
        onSome: (week) => [
          {
            id: `${id}_week`,
            kind: "weekly" as const,
            label: `${label} · Weekly`,
            windowDurationMins: WEEK_MINS,
            ...reading(week.usage_percentage, week.resets_at),
          },
        ],
      }),
    ),
    {
      id,
      kind: "monthly",
      label,
      ...reading(budget.usage_percentage, budget.reset_at),
      ...(budget.initial_budget == null || budget.currency == null
        ? {}
        : { includedBudget: { amount: budget.initial_budget, currency: budget.currency } }),
      payAsYouGo,
    },
  ];
}
