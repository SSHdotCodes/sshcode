import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { makeOpenCode2ModelLoader, OPENCODE_2_CATALOG_CACHE_MAX_AGE_MS } from "./status.ts";
import {
  classifyOpenCodeCliVersion,
  makeOpenCodeRuntimeProbe,
  OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS,
  probeOpenCodeRuntime,
} from "./versionProbe.ts";
import {
  OPENCODE_1_RESPONSES,
  OPENCODE_2_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";

const noBinary = {
  runOpenCodeCommand: () => Effect.die("A configured server must not run the local binary"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const probeServer = (serverUrl: string, serverPassword: string, http: HttpClient.HttpClient) =>
  probeOpenCodeRuntime({ binaryPath: "opencode", serverUrl, serverPassword }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, noBinary),
  );
const SERVER_URL = "http://127.0.0.1:4096/";

describe("OpenCode version probe", () => {
  it.effect("waits for a program that a busy computer starts slowly, but not for ever", () =>
    Effect.gen(function* () {
      const probe = (seconds: number) =>
        probeOpenCodeRuntime({ binaryPath: "opencode", serverUrl: "", serverPassword: "" }).pipe(
          Effect.provideService(HttpClient.HttpClient, {} as HttpClient.HttpClient),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            runOpenCodeCommand: () =>
              Effect.succeed({ stdout: "1.18.32\n", stderr: "", code: 0 }).pipe(
                Effect.delay(`${seconds} seconds`),
              ),
          } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
          Effect.exit,
          Effect.forkChild,
        );
      const slow = yield* probe(15);
      const stuck = yield* probe(600);
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(
        yield* Fiber.join(slow),
        Exit.succeed({ generation: "v1" as const, version: "1.18.32" }),
      );
      assert.strictEqual((yield* Fiber.join(stuck))._tag, "Failure");
    }),
  );

  it("classifies the recorded `opencode --version` output of both versions", () => {
    assert.deepStrictEqual(classifyOpenCodeCliVersion("1.18.32\n"), {
      generation: "v1",
      version: "1.18.32",
    });
    assert.deepStrictEqual(classifyOpenCodeCliVersion("opencode v2.0.18\n"), {
      generation: "v2",
      version: "2.0.18",
    });
    // LocalAI's patched build.
    assert.deepStrictEqual(classifyOpenCodeCliVersion("opencode v2.0.28-localai.1\n"), {
      generation: "v2",
      version: "2.0.28",
      customBuild: true,
      channel: "localai",
    });
    // A shared channel still names a custom build, and still uses opencode.db.
    assert.deepStrictEqual(classifyOpenCodeCliVersion("opencode v2.3.0-beta.1\n"), {
      generation: "v2",
      version: "2.3.0",
      customBuild: true,
      channel: "beta",
    });
    assert.isUndefined(classifyOpenCodeCliVersion("opencode dev build\n"));
  });

  it.effect("finds 2.x at /api/info without falling through to its HTML /global/health", () =>
    Effect.gen(function* () {
      const paths: Array<string> = [];
      const probed = yield* probeServer(
        SERVER_URL,
        "pw",
        replayOpenCodeServer(OPENCODE_2_RESPONSES, "pw", paths),
      );
      assert.deepStrictEqual(probed, { generation: "v2", version: "2.0.18" });
      assert.deepStrictEqual(paths, ["/api/info"]);
    }),
  );

  it.effect("skips the HTML 1.x serves at /api/info and finds it at /global/health", () =>
    Effect.gen(function* () {
      const paths: Array<string> = [];
      const probed = yield* probeServer(
        SERVER_URL,
        "pw",
        replayOpenCodeServer(OPENCODE_1_RESPONSES, "pw", paths),
      );
      assert.deepStrictEqual(probed, { generation: "v1", version: "1.18.32" });
      assert.deepStrictEqual(paths, ["/api/info", "/global/health"]);
    }),
  );

  it.effect("keeps a server URL's path prefix and query when probing", () =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      const replay = replayOpenCodeServer(OPENCODE_1_RESPONSES, "pw");
      // A reverse proxy mounting OpenCode under /opencode, reached with a routing query.
      const proxied = HttpClient.make((request, url) => {
        urls.push(url.href);
        return replay.execute(
          HttpClientRequest.setUrl(
            request,
            `http://127.0.0.1:4096${url.pathname.replace(/^\/opencode/, "")}`,
          ),
        );
      });
      const probed = yield* probeServer("http://proxy:8080/opencode/?route=oc", "pw", proxied);
      assert.strictEqual(probed.generation, "v1");
      assert.deepStrictEqual(urls, [
        "http://proxy:8080/opencode/api/info?route=oc",
        "http://proxy:8080/opencode/global/health?route=oc",
      ]);
    }),
  );

  it.effect("reports a rejected password instead of guessing a version", () =>
    Effect.gen(function* () {
      for (const responses of [OPENCODE_1_RESPONSES, OPENCODE_2_RESPONSES]) {
        const paths: Array<string> = [];
        const error = yield* Effect.flip(
          probeServer(SERVER_URL, "wrong", replayOpenCodeServer(responses, "pw", paths)),
        );
        assert.match(error.detail, /did not accept the password \(401\)/);
        assert.deepStrictEqual(paths, ["/api/info"]);
      }
    }),
  );

  it.effect("sends a non-ASCII password as UTF-8, as both versions expect", () =>
    Effect.gen(function* () {
      for (const [responses, password, generation] of [
        [OPENCODE_1_RESPONSES, "pässwörd", "v1"],
        [OPENCODE_2_RESPONSES, "pass€word", "v2"],
      ] as const) {
        const probed = yield* probeServer(
          SERVER_URL,
          password,
          replayOpenCodeServer(responses, password),
        );
        assert.strictEqual(probed.generation, generation);
      }
    }),
  );

  it.effect("does not take other JSON at /api/info for OpenCode 2", () =>
    Effect.gen(function* () {
      const impostor = {
        ...OPENCODE_1_RESPONSES,
        "/api/info": { status: 200, contentType: "application/json", body: '{"version":"3.4.1"}' },
        "/global/health": OPENCODE_1_RESPONSES["/api/info"],
      };
      const error = yield* Effect.flip(
        probeServer(SERVER_URL, "pw", replayOpenCodeServer(impostor, "pw")),
      );
      assert.match(error.detail, /did not identify itself as OpenCode/);
    }),
  );

  it.effect("never puts the configured URL or its credentials in an error detail", () =>
    Effect.gen(function* () {
      const secret = "userinfo-secret";
      const unreachable = HttpClient.make((request) =>
        Effect.die(`should not be reached for ${request.url}`),
      );
      // A fetch failure that echoes the full request URL, as Node's does.
      const refused = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: `connect ECONNREFUSED ${request.url}`,
            }),
          }),
        ),
      );
      for (const [serverUrl, http] of [
        [`127.0.0.1:4096?token=${secret}`, unreachable],
        [`localhost:4096/${secret}`, unreachable],
        [`http://user:${secret}@10.0.0.1:4096/?token=${secret}`, refused],
      ] as const) {
        const error = yield* Effect.flip(probeServer(serverUrl, secret, http));
        assert.notInclude(error.detail, secret, serverUrl);
        assert.notInclude(error.detail, "10.0.0.1", serverUrl);
      }
    }),
  );

  it.effect("remembers a probed runtime but never a failure", () =>
    Effect.gen(function* () {
      const outputs = ["", "opencode v2.0.18\n", "1.18.32\n"];
      let calls = 0;
      const runtime = {
        runOpenCodeCommand: () => {
          const stdout = outputs[calls++];
          return stdout
            ? Effect.succeed({ stdout, stderr: "", code: 0 })
            : Effect.fail(
                new OpenCodeRuntime.OpenCodeRuntimeError({ operation: "spawn", detail: "ENOENT" }),
              );
        },
      } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
      const probe = yield* makeOpenCodeRuntimeProbe(
        probeOpenCodeRuntime({ binaryPath: "opencode", serverUrl: "", serverPassword: "" }).pipe(
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("A local binary must not be probed over HTTP")),
          ),
        ),
      );

      yield* Effect.flip(probe.get);
      assert.isTrue((yield* probe.lastSuccess)._tag === "None");
      assert.strictEqual((yield* probe.get).generation, "v2");
      assert.strictEqual((yield* probe.get).generation, "v2");
      assert.strictEqual(calls, 2);
      // A status refresh re-probes, so an in-place downgrade or upgrade re-routes.
      assert.strictEqual((yield* probe.refresh).generation, "v1");
      assert.strictEqual((yield* probe.get).generation, "v1");
      assert.strictEqual(calls, 3);
    }),
  );

  it.effect(
    "reuses binary probe while stat is unchanged and re-probes on stat change or max age",
    () =>
      Effect.gen(function* () {
        let fingerprint: string | null = "/bin/opencode:100:50:1";
        let version = "opencode v2.0.18\n";
        let calls = 0;
        const runtime = {
          runOpenCodeCommand: () => {
            calls += 1;
            return Effect.succeed({ stdout: version, stderr: "", code: 0 });
          },
        } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

        const probe = yield* makeOpenCodeRuntimeProbe(
          probeOpenCodeRuntime({ binaryPath: "opencode", serverUrl: "", serverPassword: "" }).pipe(
            Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("A local binary must not be probed over HTTP")),
            ),
          ),
          { statKey: Effect.sync(() => fingerprint) },
        );

        assert.strictEqual((yield* probe.refresh).version, "2.0.18");
        assert.strictEqual(calls, 1);
        assert.isAtLeast(OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS, 60 * 60_000);

        // Unchanged binary stat within max age does not spawn again.
        yield* TestClock.adjust(`${OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS - 1_000} millis`);
        assert.strictEqual((yield* probe.refresh).version, "2.0.18");
        assert.strictEqual(calls, 1);

        // An in-place upgrade changes stat and re-probes immediately.
        fingerprint = "/bin/opencode:200:52:2";
        version = "opencode v2.1.0\n";
        assert.strictEqual((yield* probe.refresh).version, "2.1.0");
        assert.strictEqual(calls, 2);

        // After max age with unchanged stat, one verification probe runs.
        yield* TestClock.adjust(`${OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS} millis`);
        assert.strictEqual((yield* probe.refresh).version, "2.1.0");
        assert.strictEqual(calls, 3);
      }),
  );

  it.effect("keeps the runtime of an unchanged binary when checking it again fails", () =>
    Effect.gen(function* () {
      let fingerprint = "/bin/opencode:100:50:1";
      let busy = false;
      const probe = yield* makeOpenCodeRuntimeProbe(
        Effect.suspend(() =>
          busy
            ? Effect.fail("timed out")
            : Effect.succeed({ generation: "v2" as const, version: "2.0.18" }),
        ),
        { statKey: Effect.sync(() => fingerprint) },
      );
      yield* probe.refresh;

      busy = true;
      yield* TestClock.adjust(`${OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS} millis`);
      assert.strictEqual((yield* probe.refresh).generation, "v2");
      assert.strictEqual((yield* probe.get).generation, "v2");

      // Another binary may be the other major version, so its failure counts.
      fingerprint = "/bin/opencode:200:52:2";
      assert.strictEqual(yield* Effect.flip(probe.refresh), "timed out");
      assert.isTrue(Option.isNone(yield* probe.lastSuccess));
    }),
  );

  it.effect(
    "reuses OpenCode 2 catalog while backing file stat is unchanged, re-reads on change or max age",
    () =>
      Effect.gen(function* () {
        let fingerprint: string | null = "0:/bin/opencode:1|M";
        let calls = 0;
        let models = [{ providerID: "opencode", id: "m1", name: "Model 1", variants: [] }];
        const load = yield* makeOpenCode2ModelLoader(
          Effect.sync(() => {
            calls += 1;
            return models;
          }),
          { statKey: Effect.sync(() => fingerprint) },
        );

        const first = yield* load;
        assert.isTrue(first.fresh);
        assert.strictEqual(first.models.length, 1);
        assert.strictEqual(calls, 1);

        yield* TestClock.adjust(`${OPENCODE_2_CATALOG_CACHE_MAX_AGE_MS - 1_000} millis`);
        const cached = yield* load;
        assert.isTrue(cached.fresh);
        assert.strictEqual(calls, 1);

        // Sign-in or config edit changes stat -> immediately re-reads catalog.
        fingerprint = "0:/bin/opencode:1|E:200:42:9";
        models = [...models, { providerID: "opencode", id: "m2", name: "Model 2", variants: [] }];
        const updated = yield* load;
        assert.strictEqual(updated.models.length, 2);
        assert.strictEqual(calls, 2);

        // Max age expiry re-reads once even when stat stayed identical.
        yield* TestClock.adjust(`${OPENCODE_2_CATALOG_CACHE_MAX_AGE_MS} millis`);
        yield* load;
        assert.strictEqual(calls, 3);
      }),
  );
});
