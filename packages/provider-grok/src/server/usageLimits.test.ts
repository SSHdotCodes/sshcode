import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { pickAccountForNewSession } from "@t3tools/shared/accountBalance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";
import {
  GROK_IDENTITY_CACHE_MAX_AGE_MS,
  type GrokIdentityCache,
  grokUsageResponseToLimits,
  readGrokAccount,
  readGrokEmail,
  readGrokUsageLimits,
} from "./usageLimits.ts";

effectIt.layer(NodeServices.layer)("Grok account", (it) => {
  it.effect("falls back to legacy billing when the CLI does not recognize usage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(home, "auth.json"),
        JSON.stringify({
          "cursor::session": { email: null },
          "https://accounts.x.ai/sign-in": { key: "test-credential", email: null },
        }),
      );
      const binaryPath = writeFakeCli({
        directory: home,
        name: "old-grok",
        source: `console.error("error: unrecognized subcommand 'usage'"); process.exit(2);`,
      });
      const account = yield* readGrokAccount(
        { binaryPath },
        { ...process.env, GROK_HOME: home },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ config: { creditUsagePercent: 37 } }),
              ),
            ),
          ),
        ),
      );
      expect(account.email).toBeUndefined();
      expect(account.usageLimits.windows[0]?.usedPercent).toBe(37);
    }),
  );
  const quota = {
    status: "ok",
    period: "weekly",
    usedPercent: 11.03,
    resetsAt: "2026-12-07T23:37:00Z",
    partialFailure: null,
  };
  it.effect.each([
    ["weekly allowance", JSON.stringify(quota), 0, 11.03],
    ["exhausted allowance", JSON.stringify({ ...quota, usedPercent: 100 }), 0, 100],
    [
      "partial pay-as-you-go failure",
      JSON.stringify({ ...quota, partialFailure: "payAsYouGo" }),
      0,
      11.03,
    ],
    [
      "missing subscription data",
      JSON.stringify({ status: "ok", partialFailure: "subscription" }),
      0,
      undefined,
    ],
    ["non-zero exit", JSON.stringify(quota), 1, undefined],
    ["malformed usage", "not-json", 0, undefined],
  ] as const)("reads the configured CLI's %s", ([, output, exitCode, expectedPercent]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const binaryPath = writeFakeCli({
        directory: home,
        name: "configured-grok",
        source: `
        if (process.env.GROK_HOME !== ${JSON.stringify(home)} || process.env.GROK_DISABLE_AUTOUPDATER !== "1") process.exit(3);
        switch (process.argv.slice(2).join(" ")) {
          case "usage --json":
            console.log(${JSON.stringify(output)});
            process.exit(${exitCode});
            break;
          case "whoami --format json":
            console.log(JSON.stringify({ isAuthenticated: true, userInfo: { email: "account@example.test" } }));
            break;
          default: process.exit(4);
        }`,
      });
      const account = yield* readGrokAccount(
        { binaryPath },
        { ...process.env, GROK_HOME: home },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected legacy billing request")),
        ),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () => Effect.die("unexpected credential read"),
          }),
        ),
      );
      expect(account.email === "account@example.test").toBe(true);
      if (expectedPercent === undefined) {
        expect(account.usageLimits.unavailable?.reason).toBe("probeFailed");
      } else {
        expect(account.usageLimits.windows).toEqual([
          {
            id: "subscription",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expectedPercent,
            limited: expectedPercent >= 100,
            resetsAt: "2026-12-07T23:37:00.000Z",
            windowDurationMins: 10_080,
          },
        ]);
      }
    }),
  );

  it.effect(
    "caches grok whoami while auth.json stat is unchanged and re-reads on change or max age",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const authPath = path.join(home, "auth.json");
        const countPath = path.join(home, "whoami.count");
        const emailPath = path.join(home, "email.txt");
        yield* fs.writeFileString(authPath, '{"session":1}');
        yield* fs.writeFileString(emailPath, "first@example.test");
        const binaryPath = writeFakeCli({
          directory: home,
          name: "cached-grok",
          source: `
        import * as nodeFs from "node:fs";
        if (process.argv.slice(2).join(" ") === "whoami --format json") {
          nodeFs.appendFileSync(${JSON.stringify(countPath)}, "1\\n");
          const email = nodeFs.readFileSync(${JSON.stringify(emailPath)}, "utf8").trim();
          console.log(JSON.stringify({ isAuthenticated: true, userInfo: { email } }));
          process.exit(0);
        }
        if (process.argv.slice(2).join(" ") === "usage --json") {
          console.log(JSON.stringify({ status: "ok", period: "weekly", usedPercent: 22 }));
          process.exit(0);
        }
        process.exit(4);`,
        });
        const env = { ...process.env, GROK_HOME: home };
        const cache: GrokIdentityCache = {};
        const readCount = () =>
          fs.readFileString(countPath).pipe(
            Effect.map((text) => text.trim().split("\n").filter(Boolean).length),
            Effect.orElseSucceed(() => 0),
          );

        expect(yield* readGrokEmail({ binaryPath }, env, { cache })).toBe("first@example.test");
        expect(yield* readCount()).toBe(1);

        // Unchanged auth.json within max age reuses cached email with 0 spawns.
        yield* TestClock.adjust(`${GROK_IDENTITY_CACHE_MAX_AGE_MS - 1_000} millis`);
        expect(yield* readGrokEmail({ binaryPath }, env, { cache })).toBe("first@example.test");
        expect(yield* readCount()).toBe(1);

        // Usage-only probe never spawns whoami.
        const limits = yield* readGrokUsageLimits({ binaryPath }, env).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected legacy billing request")),
          ),
        );
        expect(limits.windows[0]?.usedPercent).toBe(22);
        expect(yield* readCount()).toBe(1);

        // Changing auth.json immediately invalidates whoami cache.
        yield* fs.writeFileString(emailPath, "second@example.test");
        yield* fs.writeFileString(authPath, '{"session":2,"switched":true}');
        expect(yield* readGrokEmail({ binaryPath }, env, { cache })).toBe("second@example.test");
        expect(yield* readCount()).toBe(2);

        // After max age with unchanged auth.json, re-verifies once.
        yield* TestClock.adjust(`${GROK_IDENTITY_CACHE_MAX_AGE_MS} millis`);
        expect(yield* readGrokEmail({ binaryPath }, env, { cache })).toBe("second@example.test");
        expect(yield* readCount()).toBe(3);
      }),
  );
});

const checkedAt = "2026-11-17T16:40:00.000Z";
const now = Date.parse(checkedAt);
const limits = (type: string, usedPercent: number, end: string, start?: string) =>
  grokUsageResponseToLimits(
    {
      config: {
        creditUsagePercent: usedPercent,
        currentPeriod: { type, end, ...(start ? { start } : {}) },
      },
    },
    checkedAt,
  );

const account = (id: string, usageLimits: ServerProvider["usageLimits"]): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("grok"),
  continuation: { groupKey: "grok:shared" },
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [{ slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits,
});

describe("Grok quota periods", () => {
  it.each(["WEEKLY", "MONTHLY"])(
    "advances a passed %s reset by its period when balancing",
    (type) => {
      const refilled = account("grok", limits(type, 100, "2026-11-17T16:39:00.000Z"));
      const remaining = account("grok_work", limits(type, 30, "2026-11-21T00:40:00.000Z"));
      const pick = pickAccountForNewSession(
        [refilled, remaining],
        { instanceId: refilled.instanceId, model: "grok-4.7" },
        { now },
      );
      expect(pick?.instanceId).toBe(remaining.instanceId);
      expect(refilled.usageLimits?.windows[0]?.windowDurationMins).toBe(
        (type === "WEEKLY" ? 7 : 31) * 1440,
      );
    },
  );

  it("uses the reported monthly boundaries and otherwise the calendar month ending at reset", () => {
    expect(limits("MONTHLY", 10, "2026-03-01T00:00:00Z").windows[0]?.windowDurationMins).toBe(
      28 * 1440,
    );
    expect(
      limits("MONTHLY", 10, "2026-03-01T00:00:00Z", "2026-02-03T00:00:00Z").windows[0]
        ?.windowDurationMins,
    ).toBe(26 * 1440);
    expect(
      limits("UNKNOWN", 10, "2026-03-01T00:00:00Z").windows[0]?.windowDurationMins,
    ).toBeUndefined();
  });

  it("shows a period with nothing metered yet at 0%, and no window without a period", () => {
    const unmetered = grokUsageResponseToLimits(
      {
        config: {
          currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-11-23T20:00:00Z" },
        },
      },
      checkedAt,
    );
    expect(unmetered.windows).toHaveLength(1);
    expect(unmetered.windows[0]?.usedPercent).toBe(0);
    expect(unmetered.windows[0]?.kind).toBe("weekly");
    expect(unmetered.unavailable).toBeUndefined();
    expect(grokUsageResponseToLimits({ config: {} }, checkedAt).windows).toEqual([]);
  });
});
