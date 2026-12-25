import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderIncident,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  incidentFeedKeyForProvider,
  parseStatuspageSummary,
  ACTIVE_RUN_STATUS_IN_SQL,
  PROVIDER_STATUS_FEEDS,
  startProviderIncidentPolling,
} from "./ProviderIncidents.ts";

const decodeIncident = Schema.decodeUnknownSync(ServerProviderIncident);
type IncidentOverlays = ReadonlyMap<
  ProviderInstanceId,
  { readonly driver: ServerProvider["driver"]; readonly incident: ServerProviderIncident }
>;

const providerSnapshot = (instanceId: string, driver: string, enabled = true): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T20:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

const insertRun = (runId: string, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
      VALUES (${runId}, ${`thread:${runId}`}, 1, 'codex', NULL, ${status}, '2026-11-29T20:00:00.000Z', '{}')
    `;
  });

const updateRunStatus = (runId: string, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET status = ${status}
      WHERE run_id = ${runId}
    `;
  });

const openClaudeSummary = JSON.stringify({
  incidents: [
    {
      name: "Elevated Claude API errors",
      status: "investigating",
      started_at: "2026-11-29T20:00:00.000Z",
      shortlink: "https://status.claude.com/incidents/abc123",
      components: [{ name: "Claude API (api.anthropic.com)" }],
    },
  ],
});

describe("O8 review — untrusted URL validation", () => {
  it("restricts Statuspage incident links to https on the provider's known status host and enforces contract bounds", () => {
    for (const badUrl of [
      "javascript:alert(1)",
      "http://status.claude.com/incidents/1",
      "https://evil.example/phish",
      "",
      "   ",
      `https://status.claude.com/${"a".repeat(2_100)}`,
    ]) {
      const parsed = parseStatuspageSummary(
        JSON.stringify({
          incidents: [
            {
              name: "API errors",
              status: "investigating",
              started_at: "2026-11-29T20:00:00.000Z",
              shortlink: badUrl,
              components: [{ name: "Claude Code" }],
            },
          ],
        }),
        PROVIDER_STATUS_FEEDS.claude,
      );
      expect(parsed).not.toBeNull();
      const validated = decodeIncident(parsed);
      const parsedUrl = new URL(validated.url);
      expect(parsedUrl.protocol).toBe("https:");
      expect(parsedUrl.hostname).toBe("status.claude.com");
    }
  });
});

describe("O8 review — untrusted title sanitization and bounds", () => {
  it("strips control characters, ANSI escapes, and bidi overrides from Statuspage titles", () => {
    const statuspage = parseStatuspageSummary(
      JSON.stringify({
        incidents: [
          {
            name: "Outage\u0000\x1b[31m\u202espoof",
            status: "investigating",
            impact: "major",
            started_at: "2026-11-29T20:00:00.000Z",
            shortlink: "https://status.claude.com/incidents/1",
            components: [{ name: "Claude Code" }],
          },
        ],
      }),
      PROVIDER_STATUS_FEEDS.claude,
    );
    expect(statuspage).not.toBeNull();
    expect(statuspage!.title).not.toMatch(
      // oxlint-disable-next-line no-control-regex -- asserting control characters are gone requires matching them.
      /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u,
    );
  });
});

describe("O8 review — mapping, scheduled maintenance, and component filtering", () => {
  it("omits custom endpoints from cloud provider feeds", () => {
    const customClaudeId = ProviderInstanceId.make("claude_openrouter");
    expect(
      incidentFeedKeyForProvider(
        { driver: ProviderDriverKind.make("claudeAgent"), instanceId: customClaudeId },
        {
          [customClaudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
          } as never,
        },
      ),
    ).toBeNull();

    const customGrokId = ProviderInstanceId.make("grok_proxy");
    expect(
      incidentFeedKeyForProvider(
        { driver: ProviderDriverKind.make("grok"), instanceId: customGrokId },
        {
          [customGrokId]: {
            driver: ProviderDriverKind.make("grok"),
            enabled: true,
            environment: [
              {
                name: "GROK_MODELS_BASE_URL",
                value: "https://custom.example/v1",
                sensitive: false,
              },
            ],
          } as never,
        },
      ),
    ).toBeNull();
  });
});

describe("O8 review — outbound HTTP hygiene, response streaming cap, and lifecycle", () => {
  const runSinglePoll = (fakeFetch: typeof globalThis.fetch) =>
    Effect.gen(function* () {
      yield* insertRun("run-1", "running");
      const published = yield* Ref.make<IncidentOverlays>(new Map());
      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
        setProviderIncidents: (next) => Ref.set(published, next),
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
    });

  it.effect("uses the recovery index for the active-chat query", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_runs AS run
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        WHERE run.status IN (${sql.literal(ACTIVE_RUN_STATUS_IN_SQL)}) AND run.status <> 'queued'
      `;
      expect(rows.map((row) => row.detail).join("\n")).toContain(
        "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_recovery_idx (status=?)",
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("keeps polling when the recovery index is missing by retrying without INDEXED BY", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP INDEX orchestration_v2_projection_runs_recovery_idx`;
      yield* insertRun("run-1", "running");
      const fetched = yield* Deferred.make<void>();
      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
        setProviderIncidents: () => Effect.void,
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => {
          Deferred.doneUnsafe(fetched, Effect.void);
          return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
        }),
      );
      yield* Deferred.await(fetched);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );

  it.effect("sends no trace-propagation headers (traceparent / b3) on outbound feed requests", () =>
    Effect.gen(function* () {
      const seenHeaders: Array<ReadonlyArray<string>> = [];
      const fetched = yield* Deferred.make<void>();
      yield* runSinglePoll(async (_input, init) => {
        seenHeaders.push([...new Headers(init?.headers).keys()].map((name) => name.toLowerCase()));
        Deferred.doneUnsafe(fetched, Effect.void);
        return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
      });
      yield* Deferred.await(fetched);
      expect(seenHeaders.length).toBe(1);
      expect(seenHeaders[0]).not.toContain("traceparent");
      expect(seenHeaders[0]).not.toContain("b3");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );

  it.effect("disables automatic cross-host redirects on outbound feed requests", () =>
    Effect.gen(function* () {
      const seenRedirects: Array<RequestInit["redirect"]> = [];
      const fetched = yield* Deferred.make<void>();
      yield* runSinglePoll(async (_input, init) => {
        seenRedirects.push(init?.redirect);
        Deferred.doneUnsafe(fetched, Effect.void);
        return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
      });
      yield* Deferred.await(fetched);
      expect(seenRedirects).toEqual(["manual"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );

  it.effect(
    "stops reading oversized feed responses once past the 1 MiB bound instead of buffering the full body",
    () =>
      Effect.gen(function* () {
        const streamDone = yield* Deferred.make<void>();
        let chunksRead = 0;
        yield* runSinglePoll(async () => {
          // Stream 16 chunks of 128 KiB (2 MiB total, > 1 MiB cap).
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (chunksRead >= 16) {
                controller.close();
                Deferred.doneUnsafe(streamDone, Effect.void);
                return;
              }
              chunksRead += 1;
              controller.enqueue(new Uint8Array(128 * 1024).fill(65));
            },
            cancel() {
              Deferred.doneUnsafe(streamDone, Effect.void);
            },
          });
          return new Response(stream, { status: 200 });
        });
        yield* Deferred.await(streamDone);
        // Must abort/cancel once past the 1 MiB cap rather than reading all 16 chunks (2 MiB).
        expect(chunksRead).toBeLessThan(16);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerSettings.layerTest(),
            FetchHttpClient.layer,
          ),
        ),
      ),
  );

  it.effect(
    "clears open incidents promptly when providerIncidentsEnabled is turned off, even while idle",
    () =>
      Effect.gen(function* () {
        yield* insertRun("run-1", "running");
        const firstPublish = yield* Deferred.make<void>();
        const published = yield* Ref.make<IncidentOverlays>(new Map());

        const fakeFetch: typeof globalThis.fetch = async () =>
          new Response(openClaudeSummary, { status: 200 });

        yield* startProviderIncidentPolling({
          getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
          setProviderIncidents: (next) =>
            Ref.set(published, next).pipe(
              Effect.andThen(
                next.size > 0 ? Deferred.succeed(firstPublish, undefined) : Effect.void,
              ),
              Effect.asVoid,
            ),
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));

        yield* Deferred.await(firstPublish);
        expect((yield* Ref.get(published)).size).toBe(1);

        // Chat finishes, then owner disables provider incident checks.
        yield* updateRunStatus("run-1", "completed");
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ providerIncidentsEnabled: false });

        // Advance past a polling tick: incident mark must be cleared once disabled.
        yield* TestClock.adjust("1 minute");
        yield* Effect.yieldNow;
        expect((yield* Ref.get(published)).size).toBe(0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerSettings.layerTest(),
            FetchHttpClient.layer,
          ),
        ),
      ),
  );

  it.effect("polls at once when providerIncidentsEnabled is turned back on", () =>
    Effect.gen(function* () {
      yield* insertRun("run-1", "running");
      let fetches = 0;
      const firstPublish = yield* Deferred.make<void>();
      const published = yield* Ref.make<IncidentOverlays>(new Map());
      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
        setProviderIncidents: (next) =>
          Ref.set(published, next).pipe(
            Effect.andThen(next.size > 0 ? Deferred.succeed(firstPublish, undefined) : Effect.void),
            Effect.asVoid,
          ),
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => {
          fetches += 1;
          return new Response(openClaudeSummary, { status: 200 });
        }),
      );
      yield* Deferred.await(firstPublish);
      expect(fetches).toBe(1);

      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ providerIncidentsEnabled: false });
      yield* TestClock.adjust("1 minute");
      yield* Effect.yieldNow;
      expect((yield* Ref.get(published)).size).toBe(0);
      expect(fetches).toBe(1);

      yield* settings.updateSettings({ providerIncidentsEnabled: true });
      yield* TestClock.adjust("30 seconds");
      yield* Effect.yieldNow;
      expect(fetches).toBe(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );

  it.effect("does not keep an incident stuck indefinitely after all chats stop", () =>
    Effect.gen(function* () {
      yield* insertRun("run-1", "running");
      const firstPublish = yield* Deferred.make<void>();
      const published = yield* Ref.make<IncidentOverlays>(new Map());

      const fakeFetch: typeof globalThis.fetch = async () =>
        new Response(openClaudeSummary, { status: 200 });

      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
        setProviderIncidents: (next) =>
          Ref.set(published, next).pipe(
            Effect.andThen(next.size > 0 ? Deferred.succeed(firstPublish, undefined) : Effect.void),
            Effect.asVoid,
          ),
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));

      yield* Deferred.await(firstPublish);
      expect((yield* Ref.get(published)).size).toBe(1);

      // All chats finish; hours pass with no active chat.
      yield* updateRunStatus("run-1", "completed");
      yield* TestClock.adjust("10 minutes");
      yield* Effect.yieldNow;
      // Stale incident must not remain pinned forever once polling stops.
      expect((yield* Ref.get(published)).size).toBe(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );

  it.effect("asks no status page while the only messages left are queued ones", () =>
    Effect.gen(function* () {
      yield* insertRun("run-held", "queued");
      const steps: Array<string> = [];
      const fetched = yield* Deferred.make<void>();
      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
        setProviderIncidents: () => Effect.void,
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => {
          steps.push("asked");
          Deferred.doneUnsafe(fetched, Effect.void);
          return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
        }),
      );
      yield* TestClock.adjust("20 minutes");

      steps.push("a chat works");
      yield* insertRun("run-1", "running");
      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(fetched);
      expect(steps).toEqual(["a chat works", "asked"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );

  it.effect("isolates one malformed feed so other providers' resolved incidents still clear", () =>
    Effect.gen(function* () {
      yield* insertRun("run-1", "running");
      let claudeFetches = 0;
      let cursorFetches = 0;
      const firstPublish = yield* Deferred.make<void>();
      const secondPollFetched = yield* Deferred.make<void>();
      const published = yield* Ref.make<IncidentOverlays>(new Map());

      const fakeFetch: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        if (url === PROVIDER_STATUS_FEEDS.claude.url) {
          claudeFetches += 1;
          if (claudeFetches === 1) return new Response(openClaudeSummary, { status: 200 });
          if (claudeFetches >= 2 && cursorFetches >= 2) {
            Deferred.doneUnsafe(secondPollFetched, Effect.void);
          }
          return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
        }
        cursorFetches += 1;
        if (cursorFetches >= 2) {
          if (claudeFetches >= 2) {
            Deferred.doneUnsafe(secondPollFetched, Effect.void);
          }
          // On poll 2, Cursor returns malformed XML.
          return new Response(`<feed><entry><title>Broken</title></entry></feed>`, { status: 200 });
        }
        return new Response(`<feed></feed>`, { status: 200 });
      };

      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([
          providerSnapshot("claudeAgent", "claudeAgent"),
          providerSnapshot("cursor", "cursor"),
        ]),
        setProviderIncidents: (next) =>
          Ref.set(published, next).pipe(
            Effect.andThen(next.size > 0 ? Deferred.succeed(firstPublish, undefined) : Effect.void),
            Effect.asVoid,
          ),
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));

      yield* Deferred.await(firstPublish);
      expect((yield* Ref.get(published)).has(ProviderInstanceId.make("claudeAgent"))).toBe(true);

      yield* TestClock.adjust("5 minutes");
      yield* Deferred.await(secondPollFetched);
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;

      // Claude's resolved incident must clear even though Cursor's feed was malformed.
      expect((yield* Ref.get(published)).has(ProviderInstanceId.make("claudeAgent"))).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          FetchHttpClient.layer,
        ),
      ),
    ),
  );
});

describe("O8 review — ProviderRegistry incident cleanup on instance rebuild/disable", () => {
  it.effect(
    "does not keep a stale incident when an instance is rebuilt with a different driver",
    () =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make("custom_slot");
        const claudeSnapshot = providerSnapshot("custom_slot", "claudeAgent");
        const codexSnapshot = providerSnapshot("custom_slot", "codex");

        const makeInstance = (snapshot: ServerProvider): ProviderInstance => ({
          instanceId: snapshot.instanceId,
          driverKind: snapshot.driver,
          continuationIdentity: {
            driverKind: snapshot.driver,
            continuationKey: snapshot.instanceId,
          },
          displayName: undefined,
          enabled: snapshot.enabled,
          snapshot: {
            getSnapshot: Effect.succeed(snapshot),
            refresh: Effect.succeed(snapshot),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
            resolveMaintenance: () => Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });

        const instancesRef = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
          makeInstance(claudeSnapshot),
        ]);
        const changes = yield* PubSub.unbounded<void>();
        const instanceRegistryLayer = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            listInstances: Ref.get(instancesRef),
            listUnavailable: Effect.succeed([]),
            getInstance: (wanted) =>
              Ref.get(instancesRef).pipe(
                Effect.map((list) => list.find((candidate) => candidate.instanceId === wanted)),
              ),
            streamChanges: Stream.fromPubSub(changes),
            subscribeChanges: PubSub.subscribe(changes),
          },
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          // A late overlay written for another driver is ignored rather than stamped on this instance.
          yield* registry.setProviderIncidents(
            new Map([
              [
                id,
                {
                  driver: ProviderDriverKind.make("codex"),
                  incident: {
                    title: "Wrong provider outage",
                    since: "2026-11-29T20:05:00.000Z",
                    url: "https://status.claude.com/",
                    impact: "critical",
                  },
                },
              ],
            ]),
          );
          expect((yield* registry.getProviders)[0]?.incident).toBeUndefined();

          yield* registry.setProviderIncidents(
            new Map([
              [
                id,
                {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  incident: {
                    title: "Claude outage",
                    since: "2026-11-29T20:00:00.000Z",
                    url: "https://status.claude.com/",
                    impact: "major",
                  },
                },
              ],
            ]),
          );
          expect((yield* registry.getProviders)[0]?.incident?.title).toBe("Claude outage");

          // Subscribe before rebuilding so we deterministically observe the rebuilt codex snapshot.
          const rebuiltSeen = yield* Deferred.make<ServerProvider>();
          yield* Stream.runForEach(registry.streamChanges, (providers) => {
            const candidate = providers.find((p) => p.instanceId === id && p.driver === "codex");
            return candidate
              ? Deferred.succeed(rebuiltSeen, candidate).pipe(Effect.asVoid)
              : Effect.void;
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;

          // Rebuild the same instanceId under a different driver (codex).
          yield* Ref.set(instancesRef, [makeInstance(codexSnapshot)]);
          yield* PubSub.publish(changes, undefined);

          const rebuilt = yield* Deferred.await(rebuiltSeen);
          expect(rebuilt.driver).toBe("codex");
          // Must NOT carry over Claude's outage onto the rebuilt Codex instance.
          expect(rebuilt.incident).toBeUndefined();
        }).pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provide(instanceRegistryLayer),
              Layer.provide(ModelManifest.layerTest),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-incident-review-" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
      }).pipe(Effect.scoped),
  );
});
