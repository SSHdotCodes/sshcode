import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";

import { incidentNote } from "../mcp/OrchestratorUsageLimits.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  incidentFeedKeyForProvider,
  parseStatuspageSummary,
  PROVIDER_STATUS_FEEDS,
  sanitizeIncidentTitle,
  startProviderIncidentPolling,
} from "./ProviderIncidents.ts";

const AGENT_NOTE =
  /^(?:minor|major|critical|open) incident since [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (?:AM|PM) UTC$/;

const providerSnapshot = (instanceId: string, driver: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T20:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

describe("O8 review 3 — ruling 1: feed bytes never reach agents", () => {
  it("a feed whose every string field carries a marker yields an agent note without it", () => {
    const M = "ZZMARKZZ";
    const feed = JSON.stringify({
      page: { id: M, name: M, url: M, time_zone: M, updated_at: M },
      status: { indicator: M, description: M },
      components: [{ id: M, name: M, status: M, description: M }],
      incidents: [
        {
          id: M,
          name: `${M} title`,
          status: "investigating",
          impact: `${M}major`,
          shortlink: `https://${M}.example/`,
          created_at: "2026-11-29T20:35:00.000Z",
          started_at: `${M} 2026-11-29T20:35:00.000Z`,
          updated_at: M,
          monitoring_at: M,
          page_id: M,
          incident_updates: [{ body: M, status: M }],
          components: [
            { name: "Claude Code", status: M, description: M },
            { name: M, status: M },
          ],
        },
      ],
      scheduled_maintenances: [{ name: M }],
    });
    const incident = parseStatuspageSummary(feed, PROVIDER_STATUS_FEEDS.claude);
    expect(incident).not.toBeNull();
    const note = incidentNote(incident!);
    expect(note).toMatch(AGENT_NOTE);
    expect(note).toBe("open incident since Nov 29, 8:35 PM UTC");
    // Both tools put only incidentNote's string on the wire; the rest of the incident
    // stays on owner screens: the fixed page link and the sanitized title.
    expect(incident!.url).toBe(PROVIDER_STATUS_FEEDS.claude.pageUrl);
    expect(JSON.stringify(note)).not.toContain(M);
  });

  it("non-string impacts and odd or extreme dates still produce only fixed words and a time", () => {
    const impacts: ReadonlyArray<unknown> = [
      { toString: () => "major" },
      ["major"],
      "MAJOR",
      " major",
      7,
      null,
    ];
    const dates = [
      "+275760-09-13T00:00:00.000Z",
      "-000001-01-01T00:00:00.000Z",
      "1970-01-01T00:00:00Z",
      "Nov 29 2026 20:35 GMT",
      "2026-11-29",
      "0",
    ];
    for (const impact of impacts) {
      for (const started_at of dates) {
        const incident = parseStatuspageSummary(
          JSON.stringify({
            incidents: [{ name: "x", status: "identified", impact, started_at, components: [] }],
          }),
          PROVIDER_STATUS_FEEDS.claude,
        );
        if (incident === null) continue;
        expect(incident.impact).toBe("open");
        expect(incidentNote(incident)).toMatch(AGENT_NOTE);
      }
    }
  });
});

describe("O8 review 3 — ruling 3: launch args that redirect Claude", () => {
  const claudeWith = (launchArgs: string) => {
    const id = ProviderInstanceId.make("claude_settings_flag");
    return incidentFeedKeyForProvider(
      { driver: ProviderDriverKind.make("claudeAgent"), instanceId: id },
      {
        [id]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: { launchArgs },
        } as never,
      },
    );
  };

  it("does not stamp Anthropic incidents on Claude launched with an inline --settings base URL", () => {
    expect(
      claudeWith(`--settings '{"env":{"ANTHROPIC_BASE_URL":"https://openrouter.ai/api"}}'`),
    ).toBeNull();
  });

  it("treats a --settings file (unreadable here) as unsure, so no incident", () => {
    expect(claudeWith("--settings /Users/me/qwen-claude.json")).toBeNull();
  });
});

describe("O8 review 3 — ruling 5: re-enable refresh keeps the 5-minute fetch limit", () => {
  // The stock test settings layer has no change stream, so the review-2 "polls at once"
  // test passes through the 30 s tick and never runs the stream handler. This one does.
  const settingsWithChanges = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<ServerSettingsValue>();
      return ServerSettings.ServerSettingsService.of({
        ...base,
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        streamChanges: Stream.fromPubSub(changes),
      });
    }),
  ).pipe(Layer.provide(ServerSettings.layerTest()));

  it.effect("an unrelated settings write does not fetch the status pages again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
        VALUES ('run-1', 'thread:run-1', 1, 'claudeAgent', NULL, 'running', '2026-11-29T20:00:00.000Z', '{}')
      `;
      let fetches = 0;
      const published = yield* Ref.make<ReadonlyMap<ProviderInstanceId, unknown>>(new Map());
      yield* startProviderIncidentPolling({
        getProviders: Effect.succeed([providerSnapshot("claudeAgent", "claudeAgent")]),
        setProviderIncidents: (next) => Ref.set(published, next),
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => {
          fetches += 1;
          return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
        }),
      );
      const flush = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      yield* TestClock.adjust("1 second");
      yield* flush;
      expect(fetches).toBe(1);

      const settings = yield* ServerSettings.ServerSettingsService;
      for (const value of [true, false, true, false, true]) {
        yield* settings.updateSettings({ enableDeviceSupport: value });
        yield* TestClock.adjust("1 second");
        yield* flush;
      }
      // Five unrelated writes within a minute: still inside the 5-minute window.
      expect(fetches).toBe(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(SqlitePersistence.layerMemory, settingsWithChanges, FetchHttpClient.layer),
      ),
    ),
  );
});

describe("O8 review 3 — ruling 2 nits: invisible marks the allowlist keeps (owner screens only)", () => {
  it("drops braille blank, Mongolian free variation selectors and Khmer inherent vowels", () => {
    const hidden = "⠀᠋᠌᠍᠏឴឵";
    expect(sanitizeIncidentTitle(`API errors${hidden}`)).toBe("API errors");
  });

  it("keeps words apart when the feed separates them with a newline, tab or no-break space", () => {
    expect(sanitizeIncidentTitle("Elevated\nAPI\terrors today")).toBe("Elevated API errors today");
  });
});
