import type { GrokSettings } from "../settings.ts";
import { grokProbeEnvironment, runGrokCliCommand } from "./probeEnvironment.ts";
import { resolveGrokHomePath } from "./home.ts";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  PROVIDER_STAT_CACHE_MAX_AGE_MS,
  statPathsFingerprint,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const GrokCredentials = Schema.Record(
  Schema.String,
  Schema.Struct({
    key: Schema.optional(Schema.String),
    auth_mode: Schema.optional(Schema.String),
    email: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeCredentials = Schema.decodeEffect(Schema.fromJsonString(GrokCredentials));
export const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";

export const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          end: Schema.optional(Schema.String),
          start: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

export function grokUsageResponseToLimits(
  response: typeof GrokUsageResponse.Type,
  checkedAt: string,
) {
  const reported = response.config?.creditUsagePercent;
  // xAI leaves the percentage out until usage registers: with a billing period in hand,
  // that is nothing used yet, so the plan shows at 0% instead of vanishing from Limits.
  const usedPercent =
    reported !== undefined && Number.isFinite(reported)
      ? reported
      : response.config?.currentPeriod?.end !== undefined
        ? 0
        : undefined;
  if (usedPercent === undefined) {
    // A billing read that succeeded but carries no percentage is an account
    // with nothing metered yet, not one that can never report: xAI omits the
    // field entirely (rather than sending 0) until usage registers, then fills
    // it in. Calling that `unsupported` would strand the account — the Limits
    // view drops unsupported entries and deliberately mutes their notice, so a
    // freshly signed-in Grok account would vanish with no explanation until it
    // happened to be used, and `applyUsageLimitsUpdate` would refuse the
    // mid-turn windows that could have recovered it.
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  return subscriptionLimits(checkedAt, usedPercent, response.config?.currentPeriod);
}

function subscriptionLimits(
  checkedAt: string,
  usedPercent: number,
  period: NonNullable<typeof GrokUsageResponse.Type.config>["currentPeriod"],
  limited?: boolean,
) {
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const start = period?.start ? DateTime.make(period.start) : Option.none();
  // Monthly billing periods follow calendar boundaries, rather than a half-week fallback.
  const monthlyMinutes = Option.isSome(reset)
    ? Math.round(
        (DateTime.toEpochMillis(reset.value) -
          DateTime.toEpochMillis(
            Option.isSome(start) && DateTime.isLessThan(start.value, reset.value)
              ? start.value
              : DateTime.subtract(reset.value, { months: 1 }),
          )) /
          60_000,
      )
    : 30 * 24 * 60;
  const windowDurationMins =
    kind === "weekly" ? 7 * 24 * 60 : kind === "monthly" ? monthlyMinutes : undefined;
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(limited === undefined ? {} : { limited }),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

/**
 * The grok.com login the CLI uses by default, or undefined when the CLI is
 * configured to pick another account, endpoint, or an API key.
 */
const readGrokCredential = Effect.fn("readGrokCredential")(function* (
  environment: NodeJS.ProcessEnv,
) {
  // T3's ACP adapter explicitly selects API-key auth when this variable is set.
  if (environment.XAI_API_KEY?.trim()) return undefined;
  // Alternate auth deployments can select another scope or account from the same file.
  if (
    [
      "GROK_OIDC_ISSUER",
      "GROK_OIDC_CLIENT_ID",
      "GROK_OAUTH2_ISSUER",
      "GROK_OAUTH2_CLIENT_ID",
      "GROK_OAUTH2_PRINCIPAL_TYPE",
      "GROK_OAUTH2_PRINCIPAL_ID",
      "GROK_AUTH_PROVIDER_COMMAND",
      "GROK_LOCAL_AUTH",
      "GROK_CLI_CHAT_PROXY_BASE_URL",
      "GROK_MODELS_BASE_URL",
      "GROK_CONFIG",
      "GROK_CONFIG_PATH",
    ].some((name) => environment[name]?.trim())
  ) {
    return undefined;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* resolveGrokHomePath({ homePath: "" }, environment);
  for (const configPath of [
    path.join(home, "config.toml"),
    path.join(home, "managed_config.toml"),
    path.join(home, "requirements.toml"),
    "/etc/grok/managed_config.toml",
    "/etc/grok/requirements.toml",
  ]) {
    const config = yield* fs.readFileString(configPath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
      }),
    );
    // These sections can change the selected account or endpoint. Leave custom deployments to the CLI.
    if (/^\s*(?:\[\[?\s*)?["']?(?:auth|grok_com_config|endpoints)["']?\s*[.\]=]/m.test(config)) {
      return undefined;
    }
  }
  const contents =
    environment.GROK_AUTH?.trim() ||
    (yield* fs.readFileString(path.join(home, "auth.json")).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
      }),
    ));
  const credentials = yield* decodeCredentials(contents);
  // Never pick an arbitrary account from other deployments stored in the same file.
  const credential =
    credentials["https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"] ??
    credentials["https://accounts.x.ai/sign-in"];
  return credential?.auth_mode === "api_key" ? undefined : credential;
});

/**
 * Reads the default grok.com login once and reports its usage limits along with
 * its email, so the email always names the account whose quota was read.
 */
export const readLegacyGrokAccount = Effect.fn("readLegacyGrokAccount")(function* (
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const probeFailed = failedUsageLimits(checkedAt);
  const credential = yield* Effect.option(
    readGrokCredential(environment).pipe(Effect.timeout("10 seconds")),
  );
  if (Option.isNone(credential)) return { email: undefined, usageLimits: probeFailed };
  const email = credential.value?.email?.trim() || undefined;
  const token = credential.value?.key?.trim();
  if (!token) {
    return { email, usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }) };
  }
  // A failed quota request still knows which account it asked about.
  const usageLimits = yield* Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(GROK_USAGE_URL).pipe(HttpClientRequest.bearerToken(token)),
    );
    const body = yield* HttpClientResponse.schemaBodyJson(GrokUsageResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return grokUsageResponseToLimits(body, checkedAt);
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => probeFailed),
  );
  return { email, usageLimits };
});

const failedUsageLimits = (checkedAt: string) =>
  makeUnavailableUsageLimits({
    checkedAt,
    reason: "probeFailed",
    message: "Grok could not read usage limits.",
  });

const decodeCliUsage = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literals(["ok", "partial"]),
      period: Schema.String,
      usedPercent: Schema.Finite,
      resetsAt: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

const decodeIdentity = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      isAuthenticated: Schema.Literal(true),
      userInfo: Schema.Struct({ email: Schema.String }),
    }),
  ),
);

/** Longest a `grok whoami` identity reading is reused while `auth.json` stat looks unchanged. */
export const GROK_IDENTITY_CACHE_MAX_AGE_MS = PROVIDER_STAT_CACHE_MAX_AGE_MS;

export interface GrokIdentityCache {
  current?: {
    readonly fingerprint: string;
    readonly readAt: number;
    readonly email: string | undefined;
  };
}

const isLegacyUsageSubcommandError = (stderr: string) =>
  /(?:unrecognized subcommand|unknown (?:sub)?command) ['"`]usage['"`]|(?:unexpected argument|unknown (?:argument|option)) ['"`]--json['"`]/i.test(
    stderr,
  );

const isLegacyWhoamiSubcommandError = (stderr: string) =>
  /(?:unrecognized subcommand|unknown (?:sub)?command) ['"`]whoami['"`]|(?:unexpected argument|unknown (?:argument|option)) ['"`]--format['"`]/i.test(
    stderr,
  );

const grokIdentityStatKey = (environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    if (environment.GROK_AUTH?.trim() || environment.XAI_API_KEY?.trim()) return null;
    const path = yield* Path.Path;
    const home = yield* resolveGrokHomePath({ homePath: "" }, environment);
    return yield* statPathsFingerprint([
      path.join(home, "auth.json"),
      path.join(home, "config.toml"),
    ]);
  }).pipe(Effect.orElseSucceed(() => null));

/**
 * Reads only Grok's account email (`grok whoami --format json`). When `cache`
 * is provided, reuses the last reading while `auth.json` / `config.toml` stat
 * is unchanged for up to `maxAgeMs`.
 */
export const readGrokEmail = Effect.fn("readGrokEmail")(function* (
  settings: Pick<GrokSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
  options?: {
    readonly cache?: GrokIdentityCache;
    readonly maxAgeMs?: number;
  },
) {
  const cache = options?.cache;
  const maxAgeMs = options?.maxAgeMs ?? GROK_IDENTITY_CACHE_MAX_AGE_MS;
  const fingerprint = cache ? yield* grokIdentityStatKey(environment) : null;
  const now = yield* Clock.currentTimeMillis;
  if (
    cache?.current !== undefined &&
    fingerprint !== null &&
    cache.current.fingerprint === fingerprint &&
    now - cache.current.readAt < maxAgeMs
  ) {
    return cache.current.email;
  }

  const identity = yield* runGrokCliCommand(
    settings,
    ["whoami", "--format", "json"],
    grokProbeEnvironment(environment),
  ).pipe(Effect.timeout("15 seconds"), Effect.option);

  if (
    Option.isSome(identity) &&
    identity.value.code !== 0 &&
    isLegacyWhoamiSubcommandError(identity.value.stderr)
  ) {
    const credential = yield* Effect.option(
      readGrokCredential(environment).pipe(Effect.timeout("10 seconds")),
    );
    const email = Option.getOrUndefined(credential)?.email?.trim() || undefined;
    if (cache && fingerprint !== null && Option.isSome(credential)) {
      cache.current = { fingerprint, readAt: now, email };
    }
    return email;
  }

  const decoded = identity.pipe(
    Option.filter((result) => result.code === 0),
    Option.flatMap((result) => decodeIdentity(result.stdout)),
    Option.map((body) => body.userInfo.email.trim()),
    Option.filter((value) => value.length > 0),
  );
  const email = Option.getOrUndefined(decoded);
  if (cache && fingerprint !== null && Option.isSome(identity) && identity.value.code === 0) {
    cache.current = { fingerprint, readAt: now, email };
  }
  return email;
});

/**
 * Reads only Grok's usage limits (`grok usage --json`, falling back to legacy
 * billing HTTP on older CLIs) without spawning `grok whoami` or re-running the
 * full provider status probe.
 */
export const readGrokUsageLimits = Effect.fn("readGrokUsageLimits")(function* (
  settings: Pick<GrokSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const usage = yield* runGrokCliCommand(
    settings,
    ["usage", "--json"],
    grokProbeEnvironment(environment),
  ).pipe(Effect.timeout("15 seconds"), Effect.option);
  if (
    Option.isSome(usage) &&
    usage.value.code !== 0 &&
    isLegacyUsageSubcommandError(usage.value.stderr)
  ) {
    return (yield* readLegacyGrokAccount(environment)).usageLimits;
  }

  const quota = usage.pipe(
    Option.filter((result) => result.code === 0),
    Option.flatMap((result) => decodeCliUsage(result.stdout)),
  );
  // Pay-as-you-go and the subscription are independent. A partial billing reply
  // can still carry a complete subscription window.
  if (Option.isNone(quota)) return failedUsageLimits(checkedAt);
  const { usedPercent, period, resetsAt } = quota.value;
  return subscriptionLimits(
    checkedAt,
    usedPercent,
    {
      type: period.toUpperCase(),
      ...(resetsAt ? { end: resetsAt } : {}),
    },
    usedPercent >= 100,
  );
});

export const readGrokAccount = Effect.fn("readGrokAccount")(function* (
  settings: Pick<GrokSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
  options?: {
    readonly identityCache?: GrokIdentityCache;
    readonly maxAgeMs?: number;
  },
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const usage = yield* runGrokCliCommand(
    settings,
    ["usage", "--json"],
    grokProbeEnvironment(environment),
  ).pipe(Effect.timeout("15 seconds"), Effect.option);
  if (
    Option.isSome(usage) &&
    usage.value.code !== 0 &&
    isLegacyUsageSubcommandError(usage.value.stderr)
  ) {
    return yield* readLegacyGrokAccount(environment);
  }

  const email = yield* readGrokEmail(settings, environment, {
    ...(options?.identityCache ? { cache: options.identityCache } : {}),
    ...(options?.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
  });
  const quota = usage.pipe(
    Option.filter((result) => result.code === 0),
    Option.flatMap((result) => decodeCliUsage(result.stdout)),
  );
  // Pay-as-you-go and the subscription are independent. A partial billing reply
  // can still carry a complete subscription window.
  if (Option.isNone(quota)) return { email, usageLimits: failedUsageLimits(checkedAt) };
  const { usedPercent, period, resetsAt } = quota.value;
  return {
    email,
    usageLimits: subscriptionLimits(
      checkedAt,
      usedPercent,
      {
        type: period.toUpperCase(),
        ...(resetsAt ? { end: resetsAt } : {}),
      },
      usedPercent >= 100,
    ),
  };
});
