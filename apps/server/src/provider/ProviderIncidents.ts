import {
  type ProviderInstanceId,
  type ProviderInstanceConfigMap,
  type ServerProvider,
  type ServerProviderIncident,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";

const FEED_REQUEST_TIMEOUT_MS = 10_000;
const MAX_FEED_BYTES = 1_048_576;
const ACTIVE_RUN_QUERY_MS = 30_000;
const INCIDENT_REFRESH_MS = 5 * 60_000;
const INCIDENT_STALE_MS = 15 * 60_000;
const INCIDENT_TITLE_MAX_CHARS = 120;

/** Exact status list/order of the partial recovery index. */
export const ACTIVE_RUN_STATUS_IN_SQL = "'queued', 'preparing', 'starting', 'running', 'waiting'";

export interface ProviderStatusFeed {
  readonly key: string;
  readonly url: string;
  readonly pageUrl: string;
  readonly components: ReadonlyArray<string>;
}

/**
 * Official Statuspage summary.json feeds verified against live responses on
 * 2026-11-30. OpenAI is deliberately absent: status.openai.com returned a
 * stale incident.io-shaped response without the required incidents array.
 * Cursor's public page redirects to this compatibility endpoint, so the direct
 * URL is used because redirects are refused. Feed URLs never reach clients;
 * pageUrl is the only link.
 */
export const PROVIDER_STATUS_FEEDS = {
  claude: {
    key: "claude",
    url: "https://status.claude.com/api/v2/summary.json",
    pageUrl: "https://status.claude.com/",
    components: ["Claude Code", "Claude API (api.anthropic.com)"],
  },
  devin: {
    key: "devin",
    url: "https://www.devinstatus.com/api/v2/summary.json",
    pageUrl: "https://www.devinstatus.com/",
    components: ["Cloud Agent", "Cloud Agent (Enterprise)", "Desktop Agent"],
  },
  cursor: {
    key: "cursor",
    url: "https://status.x.ai/api/compat/summary.json",
    pageUrl: "https://status.cursor.com/",
    components: [
      "Grok Build and Cursor: CLI",
      "Grok Build and Cursor: Cloud Agents",
      "Third-party Model Providers",
    ],
  },
} as const satisfies Readonly<Record<string, ProviderStatusFeed>>;
export type ProviderStatusFeedKey = keyof typeof PROVIDER_STATUS_FEEDS;
export interface ProviderIncidentOverlay {
  readonly driver: ServerProvider["driver"];
  readonly incident: ServerProviderIncident;
}

const feedMatchesComponent = (feed: ProviderStatusFeed, component: string) =>
  feed.components.some((wanted) => component === wanted || component.startsWith(`${wanted}:`));

// eslint-disable-next-line no-control-regex -- terminal escapes are control characters.
const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-_])/gu;
const DISALLOWED_INCIDENT_CHARS = /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu;
const INVISIBLE_ALLOWLIST_EXCEPTIONS =
  // eslint-disable-next-line no-misleading-character-class -- combining characters are removed individually by design.
  /[\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0f\ufff9-\ufffb\u{e0100}-\u{e01ef}]/gu;

/** One allowlist sanitizer for every incident title shown to the owner. Agents never see it. */
export const sanitizeIncidentTitle = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const collapsed = value
    .replace(ANSI_ESCAPE, "")
    .replace(/\s+/gu, " ")
    .replace(DISALLOWED_INCIDENT_CHARS, "")
    .replace(INVISIBLE_ALLOWLIST_EXCEPTIONS, "")
    .replace(/ +/gu, " ")
    .trim();
  const capped = Array.from(collapsed).slice(0, INCIDENT_TITLE_MAX_CHARS).join("").trim();
  return capped.length === 0 ? undefined : capped;
};

const isoTime = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : DateTime.formatIso(DateTime.makeUnsafe(time));
};

/** Parses only the Statuspage summary.json shape. Feed links are deliberately ignored. */
export function parseStatuspageSummary(
  text: string,
  feed: ProviderStatusFeed,
): ServerProviderIncident | null {
  try {
    const summary: unknown = JSON.parse(text);
    if (typeof summary !== "object" || summary === null) return null;
    const incidents = (summary as { readonly incidents?: unknown }).incidents;
    if (!Array.isArray(incidents)) return null;
    for (const value of incidents) {
      if (typeof value !== "object" || value === null) continue;
      const incident = value as {
        readonly name?: unknown;
        readonly status?: unknown;
        readonly impact?: unknown;
        readonly started_at?: unknown;
        readonly created_at?: unknown;
        readonly components?: unknown;
      };
      if (
        incident.status !== "investigating" &&
        incident.status !== "identified" &&
        incident.status !== "monitoring"
      )
        continue;
      if (incident.impact === "none") continue;
      const components = Array.isArray(incident.components)
        ? incident.components.flatMap((component) =>
            typeof component === "object" &&
            component !== null &&
            typeof (component as { readonly name?: unknown }).name === "string"
              ? [(component as { readonly name: string }).name]
              : [],
          )
        : [];
      if (components.length > 0 && !components.some((name) => feedMatchesComponent(feed, name))) {
        continue;
      }
      const title = sanitizeIncidentTitle(incident.name);
      const since = isoTime(incident.started_at) ?? isoTime(incident.created_at);
      if (!title || !since) continue;
      const impact =
        incident.impact === "minor" || incident.impact === "major" || incident.impact === "critical"
          ? incident.impact
          : "open";
      return { title, since, url: feed.pageUrl, impact };
    }
  } catch {}
  return null;
}

const ENDPOINT_SETTING_KEY = /base[_-]?url|endpoint|proxy|gateway/i;
const CLAUDE_CLOUD_PROVIDER_ENV = /^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$|(?:^|_)PROVIDER$/i;
const CLAUDE_CLOUD_PROVIDER_KEY = /bedrock|vertex|foundry|(?:^|[_-])provider(?:[_-]|$)/i;
const CODEX_CLOUD_PROVIDER_KEY = /model[_-]?provider|base[_-]?url|(?:^|[_-])provider(?:[_-]|$)/i;
const CODEX_LAUNCH_OVERRIDE = /(?:^|\s)--oss(?:\s|$)|model[_-]?provider|base[_-]?url/i;
const CLAUDE_LAUNCH_OVERRIDE = /bedrock|vertex|foundry|--settings|base[_-]?url/i;

const configHasKey = (value: unknown, pattern: RegExp, depth = 0): boolean => {
  if (depth > 5 || typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some((entry) => configHasKey(entry, pattern, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(
    ([key, entry]) => pattern.test(key) || configHasKey(entry, pattern, depth + 1),
  );
};

const configStringAtKey = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = (value as Record<string, unknown>)[key];
  return typeof entry === "string" ? entry : undefined;
};

const usesOwnCloudService = (
  provider: Pick<ServerProvider, "driver" | "instanceId">,
  instances: ProviderInstanceConfigMap,
) => {
  const instance = instances[provider.instanceId];
  const environment = instance?.environment ?? [];
  const config = instance?.config;
  if (
    environment.some((variable) => ENDPOINT_SETTING_KEY.test(variable.name)) ||
    configHasKey(config, ENDPOINT_SETTING_KEY)
  )
    return false;
  if (provider.driver === "claudeAgent") {
    if (environment.some((variable) => CLAUDE_CLOUD_PROVIDER_ENV.test(variable.name))) return false;
    if (configHasKey(config, CLAUDE_CLOUD_PROVIDER_KEY)) return false;
    if (CLAUDE_LAUNCH_OVERRIDE.test(configStringAtKey(config, "launchArgs") ?? "")) return false;
  }
  if (provider.driver === "codex") {
    if (configHasKey(config, CODEX_CLOUD_PROVIDER_KEY)) return false;
    if (CODEX_LAUNCH_OVERRIDE.test(configStringAtKey(config, "launchArgs") ?? "")) return false;
  }
  return true;
};

/** Maps a live provider snapshot plus its settings entry to at most one official feed. */
export function incidentFeedKeyForProvider(
  provider: Pick<ServerProvider, "driver" | "instanceId">,
  instances: ProviderInstanceConfigMap,
): ProviderStatusFeedKey | null {
  if (!usesOwnCloudService(provider, instances)) return null;
  switch (provider.driver) {
    case "claudeAgent":
      return "claude";
    case "cursor":
      return "cursor";
    case "acpRegistry": {
      const config = instances[provider.instanceId]?.config;
      return typeof config === "object" &&
        config !== null &&
        (config as { readonly agentId?: unknown }).agentId === "devin"
        ? "devin"
        : null;
    }
    default:
      return null;
  }
}

const readBoundedUtf8 = (response: {
  readonly stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>;
}) =>
  Effect.gen(function* () {
    const chunks: Uint8Array[] = [];
    let received = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          received += chunk.byteLength;
          if (received > MAX_FEED_BYTES) return yield* Effect.fail("too large" as const);
          chunks.push(chunk);
        }),
      ),
    );
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  });

/** Exported for the local-server request test; production callers use the poller below. */
export const fetchStatuspageJson = (url: string) =>
  Effect.gen(function* () {
    const httpOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (!Option.isSome(httpOption)) return "unavailable";
    const response = yield* httpOption.value.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeaders({
          "user-agent": "status-reader",
          accept: "application/json",
        }),
      ),
    );
    if (response.status < 200 || response.status >= 300) return "unavailable";
    return yield* readBoundedUtf8(response);
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" as const }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.withTracerEnabled(false),
    Effect.timeout(Duration.millis(FEED_REQUEST_TIMEOUT_MS)),
    Effect.orElseSucceed(() => "unavailable" as const),
  );

const sameIncidents = (
  left: ReadonlyMap<ProviderInstanceId, ProviderIncidentOverlay>,
  right: ReadonlyMap<ProviderInstanceId, ProviderIncidentOverlay>,
) =>
  left.size === right.size &&
  [...left].every(([key, overlay]) => {
    const other = right.get(key);
    return (
      other !== undefined &&
      other.driver === overlay.driver &&
      other.incident.title === overlay.incident.title &&
      other.incident.since === overlay.incident.since &&
      other.incident.url === overlay.incident.url &&
      other.incident.impact === overlay.incident.impact
    );
  });

interface FeedIncidentState {
  readonly incident: ServerProviderIncident;
  readonly lastSuccessAt: number;
}

type FeedReading =
  | { readonly kind: "failure" }
  | { readonly kind: "success"; readonly incident: ServerProviderIncident | null };

/**
 * Starts the feed poller inside the registry that owns provider snapshots.
 * Missing settings/database services mean a focused unit-test layer, not a
 * server, so polling simply stays off there.
 */
export const startProviderIncidentPolling = (input: {
  readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly setProviderIncidents: (
    incidents: ReadonlyMap<ProviderInstanceId, ProviderIncidentOverlay>,
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    if (!Option.isSome(sqlOption) || !Option.isSome(settingsOption)) return;
    const sql = sqlOption.value;
    const settingsService = settingsOption.value;
    const publishedRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderIncidentOverlay>>(
      new Map(),
    );
    const feedStatesRef = yield* Ref.make<ReadonlyMap<ProviderStatusFeedKey, FeedIncidentState>>(
      new Map(),
    );
    const lastRefreshAtRef = yield* Ref.make<number | null>(null);
    const refreshLock = yield* Semaphore.make(1);

    const countRows = (rows: ReadonlyArray<{ readonly count: number }>) =>
      Number(rows[0]?.count ?? 0);
    // A queued message waits for a turn that runs, or for the user: alone it is no reason to ask.
    const activeChatCountWithIndex = sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_runs AS run
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
      WHERE run.status IN (${sql.literal(ACTIVE_RUN_STATUS_IN_SQL)}) AND run.status <> 'queued'
    `.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.map(countRows));
    const activeChatCountWithoutIndex = sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_runs AS run
      WHERE run.status IN (${sql.literal(ACTIVE_RUN_STATUS_IN_SQL)}) AND run.status <> 'queued'
    `.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.map(countRows));
    const activeChatCount = activeChatCountWithIndex.pipe(
      Effect.catch(() => activeChatCountWithoutIndex),
      Effect.orElseSucceed(() => 0),
    );

    const publish = (next: ReadonlyMap<ProviderInstanceId, ProviderIncidentOverlay>) =>
      Ref.modify(publishedRef, (previous) => {
        if (sameIncidents(previous, next)) return [false, previous] as const;
        return [true, next] as const;
      }).pipe(
        Effect.flatMap((changed) => (changed ? input.setProviderIncidents(next) : Effect.void)),
      );

    const expireFeedStates = (now: number) =>
      Ref.update(feedStatesRef, (previous) => {
        const next = new Map(previous);
        for (const [key, state] of previous) {
          if (now - state.lastSuccessAt >= INCIDENT_STALE_MS) next.delete(key);
        }
        return next;
      });

    const assignmentsFor = (
      providers: ReadonlyArray<ServerProvider>,
      instances: ProviderInstanceConfigMap,
    ) => {
      const assignments = new Map<
        ProviderStatusFeedKey,
        Array<Pick<ServerProvider, "driver" | "instanceId">>
      >();
      for (const provider of providers) {
        if (!provider.enabled) continue;
        const key = incidentFeedKeyForProvider(provider, instances);
        if (key === null) continue;
        assignments.set(key, [
          ...(assignments.get(key) ?? []),
          { driver: provider.driver, instanceId: provider.instanceId },
        ]);
      }
      return assignments;
    };

    const currentIncidents = (
      providers: ReadonlyArray<ServerProvider>,
      instances: ProviderInstanceConfigMap,
      now: number,
      visible: boolean,
    ) =>
      Ref.get(feedStatesRef).pipe(
        Effect.map((states) => {
          const next = new Map<ProviderInstanceId, ProviderIncidentOverlay>();
          if (!visible) return next;
          const assignments = assignmentsFor(providers, instances);
          for (const [key, state] of states) {
            if (now - state.lastSuccessAt >= INCIDENT_STALE_MS) continue;
            for (const provider of assignments.get(key) ?? []) {
              next.set(provider.instanceId, { driver: provider.driver, incident: state.incident });
            }
          }
          return next;
        }),
      );

    const clearAll = Ref.set(feedStatesRef, new Map()).pipe(
      Effect.andThen(Ref.set(lastRefreshAtRef, null)),
      Effect.andThen(publish(new Map())),
    );

    const refresh = Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (settings?.providerIncidentsEnabled === false) return;
      const providerSnapshots = yield* input.getProviders.pipe(Effect.orElseSucceed(() => []));
      const instances = settings?.providerInstances ?? {};
      const assignments = assignmentsFor(providerSnapshots, instances);
      if (assignments.size === 0) {
        yield* Ref.set(feedStatesRef, new Map());
        yield* publish(new Map());
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      const readings = yield* Effect.forEach(
        [...assignments],
        ([key]): Effect.Effect<readonly [ProviderStatusFeedKey, FeedReading]> =>
          fetchStatuspageJson(PROVIDER_STATUS_FEEDS[key].url).pipe(
            Effect.map((text): readonly [ProviderStatusFeedKey, FeedReading] => [
              key,
              text === "unavailable"
                ? { kind: "failure" }
                : {
                    kind: "success",
                    incident: parseStatuspageSummary(text, PROVIDER_STATUS_FEEDS[key]),
                  },
            ]),
            Effect.catchCause(() =>
              Effect.succeed([key, { kind: "failure" }] as readonly [
                ProviderStatusFeedKey,
                FeedReading,
              ]),
            ),
          ),
        { concurrency: 2 },
      );
      yield* Ref.update(feedStatesRef, (previous) => {
        const next = new Map(previous);
        for (const [key, reading] of readings) {
          if (reading.kind === "failure") {
            const state = next.get(key);
            if (state && now - state.lastSuccessAt >= INCIDENT_STALE_MS) next.delete(key);
          } else if (reading.incident === null) {
            next.delete(key);
          } else {
            next.set(key, { incident: reading.incident, lastSuccessAt: now });
          }
        }
        return next;
      });
      yield* currentIncidents(providerSnapshots, instances, now, true).pipe(
        Effect.flatMap(publish),
      );
    });
    const refreshLocked = refreshLock.withPermit(refresh);

    const refreshIfDue = (force: boolean) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const last = yield* Ref.get(lastRefreshAtRef);
        if (!force && last !== null && now - last < INCIDENT_REFRESH_MS) return;
        yield* Ref.set(lastRefreshAtRef, now);
        yield* refreshLocked;
      });

    yield* Stream.runForEach(settingsService.streamChanges, (settings) =>
      (settings.providerIncidentsEnabled === false
        ? clearAll
        : Effect.gen(function* () {
            if ((yield* activeChatCount) === 0) {
              yield* publish(new Map());
              return;
            }
            yield* refreshIfDue(false);
          })
      ).pipe(Effect.catchCause(() => Effect.void)),
    ).pipe(Effect.forkScoped);

    const tick = Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (settings?.providerIncidentsEnabled === false) {
        yield* clearAll;
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      yield* expireFeedStates(now);
      if ((yield* activeChatCount) === 0) {
        yield* publish(new Map());
        return;
      }
      const providerSnapshots = yield* input.getProviders.pipe(Effect.orElseSucceed(() => []));
      const instances = settings?.providerInstances ?? {};
      yield* currentIncidents(providerSnapshots, instances, now, true).pipe(
        Effect.flatMap(publish),
      );
      yield* refreshIfDue(false);
    }).pipe(Effect.catchCause(() => Effect.void));

    yield* Effect.forever(
      tick.pipe(Effect.andThen(Effect.sleep(Duration.millis(ACTIVE_RUN_QUERY_MS)))),
    ).pipe(Effect.forkScoped);
  });
