import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { MINIMAX_API_KEY_ENV } from "./minimaxAcp.ts";

export const MINIMAX_USAGE_URL = "https://www.minimax.io/v1/token_plan/remains";

const number = Schema.optional(
  Schema.NullOr(Schema.Union([Schema.Number, Schema.NumberFromString]).check(Schema.isFinite())),
);
/**
 * One model group of the M Plan, as `token_plan/remains` answered on 2026-12-03 (undocumented).
 * Times are epoch milliseconds. `interval` is the 5-hour window and `weekly` the 7-day one; each
 * starts at first use, so an unused plan reports a window that begins now. A group may count
 * only one of the two (M4 counts weekly only).
 */
const ModelRemains = Schema.Struct({
  model_name: Schema.optional(Schema.NullOr(Schema.String)),
  start_time: number,
  end_time: number,
  current_interval_total_count: number,
  current_interval_usage_count: number,
  current_interval_remaining_percent: number,
  weekly_start_time: number,
  weekly_end_time: number,
  current_weekly_total_count: number,
  current_weekly_usage_count: number,
  current_weekly_remaining_percent: number,
});
const Remains = Schema.Struct({
  model_remains: Schema.Array(Schema.Unknown),
  base_resp: Schema.optional(Schema.Struct({ status_code: number })),
});
const decodeRemains = Schema.decodeUnknownEffect(Remains);
const decodeModelRemains = Schema.decodeUnknownOption(ModelRemains);

type Count = number | null | undefined;

/** Percent used: MiniMax's own remaining percent, else its counts when the tier reports a total. */
function usedPercent(remaining: Count, used: Count, total: Count): number | undefined {
  if (typeof remaining === "number") return clampPercent(100 - remaining);
  if (typeof used === "number" && typeof total === "number" && total > 0)
    return clampPercent((used / total) * 100);
  return undefined;
}

function window(
  group: string,
  kind: "session" | "weekly",
  used: number | undefined,
  start: Count,
  end: Count,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (used === undefined) return [];
  const general = group === "general";
  const label = kind === "session" ? "5-hour" : "Weekly";
  const minutes =
    typeof start === "number" && typeof end === "number" && end > start
      ? Math.round((end - start) / 60_000)
      : undefined;
  return [
    {
      id: `${group}:${kind}`,
      kind,
      label: general ? label : `${group} · ${label}`,
      usedPercent: used,
      limited: used >= 100,
      ...(typeof end === "number" && end > 0
        ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(end)) }
        : {}),
      ...(minutes === undefined ? {} : { windowDurationMins: minutes }),
    },
  ];
}

/** The plan's windows, one or two per model group. Entries of an unknown shape are skipped. */
export function miniMaxUsageWindows(
  modelRemains: ReadonlyArray<unknown>,
): ReadonlyArray<ServerProviderUsageWindow> {
  const seen = new Set<string>();
  return modelRemains.flatMap((raw) => {
    const decoded = decodeModelRemains(raw);
    if (decoded._tag === "None") return [];
    const entry = decoded.value;
    const group = entry.model_name?.trim() || "general";
    if (seen.has(group)) return [];
    seen.add(group);
    return [
      ...window(
        group,
        "session",
        usedPercent(
          entry.current_interval_remaining_percent,
          entry.current_interval_usage_count,
          entry.current_interval_total_count,
        ),
        entry.start_time,
        entry.end_time,
      ),
      ...window(
        group,
        "weekly",
        usedPercent(
          entry.current_weekly_remaining_percent,
          entry.current_weekly_usage_count,
          entry.current_weekly_total_count,
        ),
        entry.weekly_start_time,
        entry.weekly_end_time,
      ),
    ];
  });
}

/** Reads the M Plan's 5-hour and weekly windows with the plan key. Read-only. */
export const readMiniMaxUsageLimits = Effect.fnUntraced(function* (
  resolveApiKey: Effect.Effect<Redacted.Redacted<string> | undefined>,
) {
  const apiKey = yield* resolveApiKey;
  const token = apiKey === undefined ? undefined : Redacted.value(apiKey).trim();
  if (!token) {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        reason: "unsupported",
        message: "A MiniMax plan key is needed to report limits.",
      }),
      requiredApiKey: MINIMAX_API_KEY_ENV,
    } satisfies ServerProviderUsageLimits;
  }

  const crypto = yield* Crypto.Crypto;
  const credentialFingerprint = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(`minimax-token-plan:${token}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const result = yield* client
    .execute(
      HttpClientRequest.get(MINIMAX_USAGE_URL).pipe(
        HttpClientRequest.bearerToken(Redacted.make(token)),
        HttpClientRequest.setHeader("User-Agent", "http-client/1.0"),
      ),
    )
    .pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeRemains),
      Effect.timeout("15 seconds"),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.result,
    );
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const windows =
    result._tag === "Success" && (result.success.base_resp?.status_code ?? 0) === 0
      ? miniMaxUsageWindows(result.success.model_remains)
      : [];
  if (windows.length === 0) {
    return {
      credentialFingerprint,
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "MiniMax could not report usage limits.",
      }),
    } satisfies ServerProviderUsageLimits;
  }
  return { credentialFingerprint, checkedAt, windows } satisfies ServerProviderUsageLimits;
});
