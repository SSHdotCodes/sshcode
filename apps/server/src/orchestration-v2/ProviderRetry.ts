import {
  type OrchestrationV2AutomaticProviderRetry,
  type OrchestrationV2ProviderFailure,
  ProviderInstanceId,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { isObject } from "effect/Predicate";
import { parse as parseToml } from "smol-toml";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerSettingsService } from "../serverSettings.ts";
import { bypassesProxy, InternetReach, ProviderReach } from "../provider/internetReach.ts";
import {
  isProviderAnswerCutOff,
  isProviderBusyMessage,
  makeProviderFailure,
  isProviderConnectionFailure,
} from "@t3tools/provider-core/server/failure";
import { automaticProviderRetryLimit } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** Save the preference with the failure. The scheduler still checks the current choice. */
export const rememberLimitPreference = (
  failure: OrchestrationV2ProviderFailure,
  settings: ServerSettingsService["Service"]["getSettings"],
) =>
  failure.class === "usage_limit" && failure.resetAt
    ? settings.pipe(
        Effect.map(({ autoResumeLimitedThreads }) =>
          autoResumeLimitedThreads ? { autoResumeAtLimit: true as const } : {},
        ),
        Effect.orElseSucceed(() => ({})),
      )
    : Effect.succeed({});

const NETWORK_RETRY_WINDOW = { hours: 2 } as const;
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;
const LONGEST_RETRY_DELAY_MS = 600_000;
const ACCOUNT_CODE =
  /auth|unauthoriz|forbidden|quota|credit|usage.?limit|billing|payment|api_error_(?:401|402|403)/iu;
const RATE_LIMIT_CODE = /rate.?limit|api_error_429|^429$/iu;
// A 429 is the provider's limit whatever its words ("Resource exhausted. Please try again
// later."). The harness has retried it already, so another turn only meets it again:
// on 2026-11-16 five retries of Vertex's 429 held a subagent for 15 minutes.
const LIMIT_MESSAGE =
  /\bHTTP 429\b|"code":\s*429\b|\bRESOURCE_EXHAUSTED\b|resource (?:has been )?exhausted/iu;

/** Only terminal provider failures opt in; tool failures never reach this policy. */
export function nextAutomaticProviderRetry(
  failure: OrchestrationV2ProviderFailure,
  previous: OrchestrationV2AutomaticProviderRetry | undefined,
  now: DateTime.Utc,
): OrchestrationV2AutomaticProviderRetry | undefined {
  const code = failure.code ?? "";
  const limited = RATE_LIMIT_CODE.test(code) || LIMIT_MESSAGE.test(failure.message);
  // An overloaded or briefly unavailable model passes in moments, and most harnesses
  // leave the retry flag unset for it. It is retried unless the provider ruled that out.
  const busy = failure.class === "provider_error" && isProviderBusyMessage(failure.message);
  const network =
    failure.class === "transport_error" &&
    isProviderConnectionFailure(failure.message, failure.code);
  if (
    (failure.class !== "provider_error" && failure.class !== "transport_error") ||
    // A provider's retry flag must never override an explicit account failure or a limit.
    (ACCOUNT_CODE.test(code) && !(network && /^auth[_-]refresh/iu.test(code))) ||
    /^api_error_(?:404|501)$/u.test(code) ||
    limited ||
    (busy ? failure.retryable === false : failure.retryable !== true)
  )
    return undefined;
  const completedRetries = previous?.attempt ?? 0;
  if (network) {
    const networkDeadline =
      previous?.networkDeadline ?? DateTime.formatIso(DateTime.add(now, NETWORK_RETRY_WINDOW));
    const deadline = Date.parse(networkDeadline);
    const delay =
      RETRY_DELAYS_MS[completedRetries] ??
      Math.min(LONGEST_RETRY_DELAY_MS, 240_000 * 2 ** (completedRetries - RETRY_DELAYS_MS.length));
    if (DateTime.toEpochMillis(now) >= deadline)
      return { attempt: completedRetries, status: "exhausted", scheduledAt: null, networkDeadline };
    return {
      attempt: completedRetries + 1,
      status: "scheduled",
      scheduledAt: DateTime.formatIso(
        DateTime.makeUnsafe(Math.min(deadline, DateTime.toEpochMillis(now) + delay)),
      ),
      networkDeadline,
    };
  }
  const limit = automaticProviderRetryLimit(code);
  if (completedRetries >= limit) {
    return { attempt: limit, status: "exhausted", scheduledAt: null };
  }
  return {
    attempt: completedRetries + 1,
    status: "scheduled",
    scheduledAt: DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(now) + RETRY_DELAYS_MS[completedRetries]!),
    ),
  };
}

const CODEX_API_HOST = "api.openai.com";
const GENERAL_HOST = "one.one.one.one";
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;

const isLocalHost = (hostname: string) => {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost")
  );
};

const targetFromUrl = (raw: string, keepScheme: boolean): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
  if (!parsed?.hostname || isLocalHost(parsed.hostname)) return null;
  const host = parsed.hostname.replace(/^\[|\]$/gu, "");
  if (!keepScheme && parsed.protocol === "https:" && (!parsed.port || parsed.port === "443")) {
    return host;
  }
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${host.includes(":") ? `[${host}]` : host}${port}`;
};

// Instance ids carry an account suffix (claudeAgent_work, codex_work, antigravity_pro).
export function providerHost(instanceId: string) {
  if (instanceId.startsWith("claude")) return "api.anthropic.com";
  if (instanceId.startsWith("codex")) return "chatgpt.com";
  if (instanceId.startsWith("antigravity")) return "cloudcode-pa.googleapis.com";
  if (instanceId.startsWith("grok")) return "cli-chat-proxy.grok.com";
  if (instanceId.includes("mistral")) return "api.mistral.ai";
  return GENERAL_HOST;
}

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() || undefined : undefined;

// Only the selected provider matters. A configuration can list other gateways that
// this account never contacts, and launch arguments can override a saved choice.
function codexGateway(raw: string, launchArgs: string | undefined) {
  const args = tokenizeCliArgs(launchArgs);
  const overrides = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value =
      arg === "-c" || arg === "--config" ? args[++i] : /^(?:-c|--config)=(.*)$/u.exec(arg)?.[1];
    if (!value) continue;
    const eq = value.indexOf("=");
    if (eq > 0)
      overrides.set(
        value.slice(0, eq).trim(),
        value
          .slice(eq + 1)
          .trim()
          .replace(/^["']|["']$/gu, ""),
      );
  }
  let config: Record<string, unknown> = {};
  try {
    config = parseToml(raw);
  } catch {
    // A partially written config should not prevent other chats from resuming.
  }
  const profile = text(overrides.get("profile") ?? config.profile);
  const selected = profile && isObject(config.profiles) ? config.profiles[profile] : undefined;
  const name =
    overrides.get("model_provider") ??
    (isObject(selected) ? text(selected.model_provider) : undefined) ??
    text(config.model_provider) ??
    "openai";
  const provider = isObject(config.model_providers) ? config.model_providers[name] : undefined;
  return (
    overrides.get(`model_providers.${name}.base_url`) ??
    (isObject(provider) ? text(provider.base_url) : undefined) ??
    (name === "openai"
      ? (overrides.get("openai_base_url") ?? text(config.openai_base_url))
      : undefined)
  );
}

const makeCodexGateway = Effect.gen(function* () {
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const home = yield* HostProcess.HomeDirectory;
  return Effect.fnUntraced(function* (config: unknown, env: (key: string) => string | undefined) {
    const settings = isObject(config) ? config : {};
    if (settings.setupMode === "managed") return `https://${CODEX_API_HOST}`;
    const explicit =
      env("OPENAI_BASE_URL") ??
      /\bbase_url\s*=\s*["']?([^"'\s]+)/u.exec(text(settings.customArgs) ?? "")?.[1];
    if (explicit) return explicit;
    const folder =
      text(settings.shadowHomePath) ?? text(settings.homePath) ?? env("CODEX_HOME") ?? "~/.codex";
    const raw =
      fs && path
        ? yield* fs
            .readFileString(path.join(expandHomePath(folder, home), "config.toml"))
            .pipe(Effect.orElseSucceed(() => ""))
        : "";
    return codexGateway(raw, env("T3CODE_CODEX_LAUNCH_ARGS") ?? text(settings.launchArgs));
  });
});

/**
 * Resolves the network endpoint this instance actually talks to when configured with a custom
 * gateway, API key, or instance-scoped proxy. Returns `null` for local/loopback endpoints that
 * should never be gated on public internet reachability.
 */
export const makeProviderReachTarget = Effect.gen(function* () {
  const processEnv = yield* HostProcess.Environment;
  const readCodexGateway = yield* makeCodexGateway;
  return Effect.fnUntraced(function* (
    instanceId: string,
    settings: Pick<ServerSettingsValue, "providerInstances"> | undefined,
  ) {
    const instance = settings?.providerInstances?.[ProviderInstanceId.make(instanceId)];
    const instanceVars = instance?.environment ?? [];
    const instanceEnv = (name: string) =>
      instanceVars.find((entry) => entry.name === name)?.value?.trim() || undefined;
    const envValue = (name: string) => instanceEnv(name) ?? (processEnv[name]?.trim() || undefined);

    const driver = instance?.driver ?? instanceId;
    const gateway = driver.startsWith("claude")
      ? envValue("ANTHROPIC_BASE_URL")
      : driver.startsWith("codex")
        ? yield* readCodexGateway(instance?.config, envValue)
        : undefined;
    const http = gateway?.startsWith("http:");
    const names = http ? ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] : PROXY_VARIABLES;
    const proxy = names.map(instanceEnv).find(Boolean);
    // An account can also set it empty, so that nothing goes past the computer's proxy.
    const accountExceptions =
      instanceEnv("NO_PROXY") ??
      instanceEnv("no_proxy") ??
      (instanceVars.some(({ name, value }) => /^no_proxy$/i.test(name) && value === "")
        ? ""
        : undefined);
    const noProxy = accountExceptions ?? processEnv.NO_PROXY ?? processEnv.no_proxy;
    if (gateway !== undefined) {
      const target = targetFromUrl(gateway, false);
      if (target === null) return null;
      // The probe treats full URLs as already resolved (they may be instance proxies).
      // Resolve the computer's proxy for custom ports here, preserving direct exceptions.
      const via = proxy ?? names.map(envValue).find(Boolean);
      if (!via) return target;
      if (bypassesProxy(gateway, noProxy)) return targetFromUrl(gateway, true);
      return targetFromUrl(via, true);
    }
    const host =
      instanceId.startsWith("codex") && instanceEnv("OPENAI_API_KEY") !== undefined
        ? CODEX_API_HOST
        : providerHost(instanceId);
    // A bare host goes through the computer's proxy choice in makeProviderProbe.
    // Resolve an account override here, including an exception to that proxy.
    if (proxy || accountExceptions !== undefined) {
      const via = proxy ?? names.map(envValue).find(Boolean);
      if (via) return bypassesProxy(host, noProxy) ? `https://${host}` : targetFromUrl(via, true);
    }
    return host;
  });
});

/** A fallback host is just another internet check. Only a known provider can veto a retry. */
export const reachesProviderTarget = (
  target: string | null,
  internet: Effect.Effect<boolean | undefined>,
  probe: (host: string) => Effect.Effect<boolean>,
): Effect.Effect<boolean> => {
  if (target === null) return Effect.succeed(true);
  if (target !== GENERAL_HOST) return probe(target);
  return internet.pipe(Effect.flatMap((up) => (up ? Effect.succeed(true) : probe(target))));
};

/**
 * Whether a run's provider can be reached, as far as this computer can tell. A network can block
 * the hosts the general check asks and still let this one through. Undefined when nothing here can tell.
 */
export const makeReachesProvider = Effect.gen(function* () {
  const internet = Option.getOrUndefined(yield* Effect.serviceOption(InternetReach));
  const provider = Option.getOrUndefined(yield* Effect.serviceOption(ProviderReach));
  const serverSettings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const resolveProviderReachTarget = yield* makeProviderReachTarget;
  return (instanceId: string): Effect.Effect<boolean> | undefined => {
    if (internet === undefined) return undefined;
    if (provider === undefined) return internet;
    return Effect.gen(function* () {
      const settings =
        serverSettings === undefined
          ? undefined
          : yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      const target = yield* resolveProviderReachTarget(instanceId, settings);
      return yield* reachesProviderTarget(target, internet, provider);
    });
  };
});

/**
 * The harness can give up (including setting retryable=false) on the very stream an
 * outage cut. Only override its timeout for a connection problem, never a rejection.
 * A confirmed outage starts a fresh wait, even after five ordinary provider retries.
 */
export const retryAfterProviderFailure = Effect.fnUntraced(function* (
  failure: OrchestrationV2ProviderFailure,
  previous: OrchestrationV2AutomaticProviderRetry | undefined,
  now: DateTime.Utc,
  internetReachable: Effect.Effect<boolean> | undefined,
  harnessTimedOut: boolean,
) {
  const normal = nextAutomaticProviderRetry(failure, previous, now);
  if (
    internetReachable === undefined ||
    (failure.class !== "transport_error" && failure.class !== "provider_error") ||
    (!isProviderConnectionFailure(failure.message, failure.code) &&
      !isProviderAnswerCutOff(failure.message, failure.code))
  )
    return normal;

  // Re-apply the account, model, request and HTTP checks without the harness's timeout flag.
  if (failure.retryable === false && !harnessTimedOut) return normal;
  const checked = makeProviderFailure({
    class: failure.class,
    message: failure.message,
    code: failure.code,
    retryable: true,
  });
  if (nextAutomaticProviderRetry(checked, undefined, now) === undefined) return normal;
  const ordinary = normal ?? nextAutomaticProviderRetry(checked, previous, now);
  if (yield* internetReachable) {
    // A short outage may be over by the time the harness gives up. Keep
    // the usual retry limits for streams that still end with internet access.
    return ordinary;
  }
  // A cut answer (`provider_error`) proved the program could reach its real server.
  // If general internet is still up while our guessed host probe failed (VPN blocking
  // chatgpt.com, renamed vendor host, custom config), keep the five ordinary retries
  // running before falling back to an indefinite outage wait.
  if (
    failure.class === "provider_error" &&
    ordinary !== undefined &&
    ordinary.status === "scheduled" &&
    ordinary.networkDeadline === undefined
  ) {
    const internet = Option.getOrUndefined(yield* Effect.serviceOption(InternetReach));
    if (internet !== undefined && (yield* internet)) return ordinary;
  }
  return {
    attempt: 1,
    status: "scheduled" as const,
    scheduledAt: DateTime.formatIso(DateTime.add(now, { milliseconds: RETRY_DELAYS_MS[0] })),
    networkDeadline: DateTime.formatIso(DateTime.add(now, NETWORK_RETRY_WINDOW)),
  };
});

/** Keep the original backoff, but don't charge the time a due retry waited for connectivity. */
export function startedProviderRetry(
  retry: OrchestrationV2AutomaticProviderRetry,
  now: DateTime.Utc,
) {
  const late =
    retry.scheduledAt === null ? 0 : DateTime.toEpochMillis(now) - Date.parse(retry.scheduledAt);
  return {
    ...retry,
    ...(retry.networkDeadline !== undefined && late > 0
      ? {
          networkDeadline: DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse(retry.networkDeadline) + late),
          ),
        }
      : {}),
    status: "started" as const,
    scheduledAt: null,
  };
}

/** A retry scheduled for later than this was scheduled before the computer's clock went back. */
export const latestProviderRetryAt = (now: DateTime.Utc) =>
  DateTime.add(now, { milliseconds: LONGEST_RETRY_DELAY_MS });

export function isProviderRetryDue(scheduledAt: string, now: DateTime.Utc) {
  const at = Date.parse(scheduledAt);
  return (
    at <= DateTime.toEpochMillis(now) || at > DateTime.toEpochMillis(latestProviderRetryAt(now))
  );
}
