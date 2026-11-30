// @effect-diagnostics nodeBuiltinImport:off - the test server itself must be a real loopback HTTP server.
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import { describe } from "vite-plus/test";
import { incidentNote } from "../mcp/OrchestratorUsageLimits.ts";
import claudeFixture from "./fixtures/statuspage/claude.json" with { type: "json" };
import cursorFixture from "./fixtures/statuspage/cursor.json" with { type: "json" };
import devinFixture from "./fixtures/statuspage/devin.json" with { type: "json" };
import openaiFixture from "./fixtures/statuspage/openai.json" with { type: "json" };
import {
  fetchStatuspageJson,
  incidentFeedKeyForProvider,
  parseStatuspageSummary,
  sanitizeIncidentTitle,
  PROVIDER_STATUS_FEEDS,
} from "./ProviderIncidents.ts";

const incident = (overrides: Record<string, unknown> = {}) => ({
  name: "Elevated Claude API errors",
  status: "investigating",
  impact: "major",
  started_at: "2026-11-29T20:00:00.000Z",
  shortlink: "https://evil.example/phish",
  components: [{ name: "Claude API (api.anthropic.com)" }],
  ...overrides,
});
const summary = (incidents: ReadonlyArray<unknown>) => JSON.stringify({ incidents });

describe("provider incident Statuspage parsing", () => {
  it("parses an open incident and always uses the fixed provider status page URL", () => {
    expect(parseStatuspageSummary(summary([incident()]), PROVIDER_STATUS_FEEDS.claude)).toEqual({
      title: "Elevated Claude API errors",
      since: "2026-11-29T20:00:00.000Z",
      url: "https://status.claude.com/",
      impact: "major",
    });
  });

  it("counts only investigating, identified, and monitoring incidents whose impact is not none", () => {
    for (const status of ["investigating", "identified", "monitoring"]) {
      expect(
        parseStatuspageSummary(summary([incident({ status })]), PROVIDER_STATUS_FEEDS.claude),
      ).not.toBeNull();
    }
    for (const status of ["resolved", "postmortem", "completed", "scheduled"]) {
      expect(
        parseStatuspageSummary(summary([incident({ status })]), PROVIDER_STATUS_FEEDS.claude),
      ).toBeNull();
    }
    expect(
      parseStatuspageSummary(summary([incident({ impact: "none" })]), PROVIDER_STATUS_FEEDS.devin),
    ).toBeNull();
  });

  it("keeps JSON component filtering and shows componentless incidents", () => {
    expect(
      parseStatuspageSummary(
        summary([incident({ components: [{ name: "claude.ai" }] })]),
        PROVIDER_STATUS_FEEDS.claude,
      ),
    ).toBeNull();
    expect(
      parseStatuspageSummary(summary([incident({ components: [] })]), PROVIDER_STATUS_FEEDS.claude),
    ).not.toBeNull();
    expect(
      parseStatuspageSummary(
        summary([incident({ components: undefined })]),
        PROVIDER_STATUS_FEEDS.claude,
      ),
    ).not.toBeNull();
  });

  it("returns nothing for malformed JSON or missing required fields", () => {
    expect(parseStatuspageSummary("not json", PROVIDER_STATUS_FEEDS.claude)).toBeNull();
    expect(parseStatuspageSummary("{}", PROVIDER_STATUS_FEEDS.claude)).toBeNull();
    expect(
      parseStatuspageSummary(summary([incident({ name: "" })]), PROVIDER_STATUS_FEEDS.claude),
    ).toBeNull();
  });
});

describe("incident title sanitization", () => {
  it("strips controls, ANSI escapes, bidi and zero-width characters, whitespace, and caps at 120 chars", () => {
    const dirty = `Outage\u0000\x1b[31m\u202e\u200bspoof\nnext${"x".repeat(180)}`;
    const clean = sanitizeIncidentTitle(dirty)!;
    expect(clean).not.toMatch(
      // oxlint-disable-next-line no-control-regex -- asserting control characters are gone requires matching them.
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069]/u,
    );
    expect(clean).not.toContain("[31m");
    expect(clean).not.toMatch(/\s{2,}/u);
    expect(Array.from(clean).length).toBeLessThanOrEqual(120);
  });

  it("sanitizes feed titles before storing them", () => {
    const parsed = parseStatuspageSummary(
      summary([incident({ name: "Outage\u0000\x1b[31m\u202espoof" })]),
      PROVIDER_STATUS_FEEDS.claude,
    );
    expect(parsed?.title).toBe("Outagespoof");
  });
});

describe("recorded live Statuspage fixtures", () => {
  it("keeps only feeds whose recorded responses fit the parser shape", () => {
    for (const feed of Object.values(PROVIDER_STATUS_FEEDS)) {
      const fixture = { claude: claudeFixture, devin: devinFixture, cursor: cursorFixture }[
        feed.key as "claude" | "devin" | "cursor"
      ];
      expect(Array.isArray(fixture.incidents)).toBe(true);
      expect(Array.isArray(fixture.components)).toBe(true);
      const componentNames = fixture.components.map((component) => component.name);
      for (const wanted of feed.components) {
        expect(componentNames).toContain(wanted);
      }
      expect(parseStatuspageSummary(JSON.stringify(fixture), feed)).toBeNull();
    }
  });

  it("records why the OpenAI endpoint is not a feed", () => {
    expect("incidents" in openaiFixture).toBe(false);
    expect("openai" in PROVIDER_STATUS_FEEDS).toBe(false);
  });
});

describe("incident feed mapping", () => {
  it("maps own-cloud built-ins and Devin, but not custom endpoints", () => {
    expect(
      incidentFeedKeyForProvider({ driver: "claudeAgent", instanceId: "claudeAgent" } as never, {}),
    ).toBe("claude");
    expect(
      incidentFeedKeyForProvider({ driver: "codex", instanceId: "codex" } as never, {}),
    ).toBeNull();
    expect(
      incidentFeedKeyForProvider({ driver: "cursor", instanceId: "cursor" } as never, {}),
    ).toBe("cursor");
    expect(
      incidentFeedKeyForProvider(
        { driver: "acpRegistry", instanceId: "devin" } as never,
        {
          devin: { driver: "acpRegistry", config: { agentId: "devin" } } as never,
        } as never,
      ),
    ).toBe("devin");

    expect(
      incidentFeedKeyForProvider(
        { driver: "claudeAgent", instanceId: "custom" } as never,
        {
          custom: {
            driver: "claudeAgent",
            environment: [{ name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai" }],
          } as never,
        } as never,
      ),
    ).toBeNull();
    expect(
      incidentFeedKeyForProvider(
        { driver: "codex", instanceId: "custom" } as never,
        {
          custom: {
            driver: "codex",
            config: { launchArgs: "-c model_provider=openrouter" },
          } as never,
        } as never,
      ),
    ).toBeNull();
    expect(
      incidentFeedKeyForProvider({ driver: "opencode", instanceId: "opencode" } as never, {}),
    ).toBeNull();
    expect(
      incidentFeedKeyForProvider({ driver: "grok", instanceId: "grok" } as never, {}),
    ).toBeNull();
  });
});

describe("statuspage request", () => {
  it.effect("sends exactly the generic application headers and no tracing headers", () =>
    Effect.gen(function* () {
      const seen: string[][] = [];
      const server = NodeHttp.createServer((request, response) => {
        seen.push(Object.keys(request.headers).sort());
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ incidents: [] }));
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(0, "127.0.0.1", () => resume(Effect.void));
        }),
        () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const address = server.address();
      if (address === null || typeof address === "string") return yield* Effect.die("no port");
      const text = yield* fetchStatuspageJson(`http://127.0.0.1:${address.port}/summary.json`);
      expect(text).toBe(JSON.stringify({ incidents: [] }));
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toContain("traceparent");
      expect(seen[0]).not.toContain("b3");
      expect(seen[0]).not.toContain("cookie");
      expect(seen[0]).not.toContain("authorization");
      expect(seen[0]).toEqual(expect.arrayContaining(["accept", "host", "user-agent"]));
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  );
});

describe("incidentNote", () => {
  it("formats the exact agent-facing incident note in UTC", () => {
    expect(
      incidentNote({
        title: "STATUSPAGE_MARKER_DO_NOT_LEAK",
        since: "2026-11-29T20:35:00Z",
        url: "https://status.claude.com/",
        impact: "critical",
      }),
    ).toBe("critical incident since Nov 29, 8:35 PM UTC");
  });
});
