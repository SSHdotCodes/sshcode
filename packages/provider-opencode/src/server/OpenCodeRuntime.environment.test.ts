// @effect-diagnostics globalFetchInEffect:off -- Probes a fake OpenCode server over real HTTP.
import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { describe, expect, it } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeConfigContent", () => {
  it("prefers the caller environment over the inherited environment", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeConfigContent(
        { OPENCODE_CONFIG_CONTENT: '{"source":"caller"}' },
        { OPENCODE_CONFIG_CONTENT: '{"source":"process"}' },
      ),
    ).toBe('{"source":"caller"}');
  });

  it("falls back to the inherited environment and then an empty config", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeConfigContent(undefined, {
        OPENCODE_CONFIG_CONTENT: '{"source":"process"}',
      }),
    ).toBe('{"source":"process"}');
    expect(OpenCodeRuntime.resolveOpenCodeConfigContent(undefined, {})).toBe("{}");
  });
});

describe("resolveOpenCodeServerPassword", () => {
  it("uses the local environment password when settings do not provide one", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: false, environment: { OPENCODE_SERVER_PASSWORD: " env password " } },
        {},
      ),
    ).toBe(" env password ");
  });

  it("uses the settings password for a local server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: false, serverPassword: " settings password " },
        {},
      ),
    ).toBe(" settings password ");
  });

  it("uses the settings password when local settings and environment differ", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        {
          external: false,
          serverPassword: "settings-password",
          environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
        },
        {},
      ),
    ).toBe("settings-password");
  });

  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

function makeHealthClient(
  result: (options?: { readonly signal?: AbortSignal }) => Promise<unknown>,
): OpencodeClient {
  return {
    global: {
      health: result,
    },
  } as unknown as OpencodeClient;
}

describe("verifyOpenCodeServerVersion", () => {
  effectIt.effect("accepts a supported server version", () =>
    Effect.gen(function* () {
      const version = yield* OpenCodeRuntime.verifyOpenCodeServerVersion(
        makeHealthClient(() => Promise.resolve({ data: { healthy: true, version: "1.14.19" } })),
      );
      expect(version).toBe("1.14.19");
    }),
  );

  effectIt.effect("rejects a server below the supported version", () =>
    Effect.gen(function* () {
      const error = yield* OpenCodeRuntime.verifyOpenCodeServerVersion(
        makeHealthClient(() => Promise.resolve({ data: { healthy: true, version: "1.14.18" } })),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(OpenCodeRuntime.OpenCodeRuntimeError);
      expect(error.detail).toContain("v1.14.18 is too old");
    }),
  );

  for (const data of [
    { healthy: true },
    { healthy: true, version: "not-a-version" },
    { healthy: false, version: "1.14.19" },
  ]) {
    effectIt.effect(`rejects an invalid health response: ${JSON.stringify(data)}`, () =>
      Effect.gen(function* () {
        const error = yield* OpenCodeRuntime.verifyOpenCodeServerVersion(
          makeHealthClient(() => Promise.resolve({ data })),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(OpenCodeRuntime.OpenCodeRuntimeError);
        expect(error.detail).toContain("needs OpenCode v1.14.19 or newer");
      }),
    );
  }

  effectIt.effect("preserves an unauthorized health error", () =>
    Effect.gen(function* () {
      const error = yield* OpenCodeRuntime.verifyOpenCodeServerVersion(
        makeHealthClient(() =>
          Promise.reject({ response: { status: 401 }, error: { message: "Unauthorized" } }),
        ),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(OpenCodeRuntime.OpenCodeRuntimeError);
      expect(error.detail).toContain("status=401");
      expect(error.detail).toContain("Unauthorized");
    }),
  );

  effectIt.effect("aborts a health request when the version check times out", () =>
    Effect.gen(function* () {
      let requestSignal: AbortSignal | undefined;
      const checkFiber = yield* OpenCodeRuntime.verifyOpenCodeServerVersion(
        makeHealthClient((options) => {
          requestSignal = options?.signal;
          return new Promise(() => undefined);
        }),
      ).pipe(Effect.flip, Effect.forkChild);

      yield* Effect.yieldNow;
      expect(requestSignal).toBeDefined();
      yield* TestClock.adjust("6 seconds");

      const error = yield* Fiber.join(checkFiber);
      expect(error.detail).toBe("OpenCode took too long to say its version. Try again.");
      expect(requestSignal?.aborted).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("OpenCode server output", () => {
  effectIt.live("drains stdout and stderr after startup so server requests can finish", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* HostProcess.Environment;
      const executablePath = yield* HostProcess.ExecutablePath;
      const platform = yield* HostProcess.Platform;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-output-" });
      const isWindows = platform === "win32";
      const binaryPath = path.join(tempDir, isWindows ? "opencode.cmd" : "opencode");
      const scriptPath = path.join(tempDir, "opencode.mjs");

      yield* fs.writeFileString(
        scriptPath,
        `import { createServer } from "node:http";
const writeOutput = (stream) => new Promise((resolve, reject) => {
  stream.write("x".repeat(2 * 1024 * 1024), (error) => error ? reject(error) : resolve());
});
const server = createServer(async (request, response) => {
  if (request.url.startsWith("/global/health")) {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ healthy: true, version: "1.14.19" }));
    return;
  }
  await Promise.all([writeOutput(process.stdout), writeOutput(process.stderr)]);
  response.end("drained");
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("opencode server listening on http://127.0.0.1:" + server.address().port + "\\n");
});
`,
      );
      yield* fs.writeFileString(
        binaryPath,
        [
          ...(isWindows ? ["@echo off"] : ["#!/bin/sh"]),
          isWindows
            ? '"%T3_TEST_NODE_BINARY%" "%T3_TEST_OPENCODE_SCRIPT%" %*'
            : 'exec "$T3_TEST_NODE_BINARY" "$T3_TEST_OPENCODE_SCRIPT" "$@"',
          "",
        ].join("\n"),
      );
      if (!isWindows) {
        yield* fs.chmod(binaryPath, 0o755);
      }

      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
      const server = yield* runtime.startOpenCodeServerProcess({
        binaryPath,
        directory: tempDir,
        port: 0,
        environment: {
          ...environment,
          T3_TEST_NODE_BINARY: executablePath,
          T3_TEST_OPENCODE_SCRIPT: scriptPath,
        },
      });
      const response = yield* HttpClient.get(`${server.url}/output`);

      expect(yield* response.text).toBe("drained");
      expect(yield* server.isRunning).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        OpenCodeRuntime.layer.pipe(
          Layer.provide(OpenCodeServerLedger.layerTest),
          Layer.provideMerge(NodeServices.layer),
        ),
        FetchHttpClient.layer,
      ]),
    ),
  );
});

describe("OpenCode server password", () => {
  effectIt.live(
    "gives a spawned server a fresh password when none is configured, and its own user name",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { OPENCODE_SERVER_PASSWORD: _inherited, ...environment } =
          yield* HostProcess.Environment;
        const executablePath = yield* HostProcess.ExecutablePath;
        const platform = yield* HostProcess.Platform;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
        const isWindows = platform === "win32";
        const binaryPath = path.join(tempDir, isWindows ? "opencode.cmd" : "opencode");
        const scriptPath = path.join(tempDir, "opencode.mjs");

        // Like OpenCode 1.x: every route is open unless the environment sets a password, and the
        // user name is "opencode" unless the environment sets another.
        yield* fs.writeFileString(
          scriptPath,
          `import { createServer } from "node:http";
const password = process.env.OPENCODE_SERVER_PASSWORD;
const username = process.env.OPENCODE_SERVER_USERNAME ?? "opencode";
const expected = password ? "Basic " + Buffer.from(username + ":" + password).toString("base64") : undefined;
const server = createServer((request, response) => {
  if (expected !== undefined && request.headers.authorization !== expected) {
    response.statusCode = 401;
    response.end();
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ healthy: true, version: "1.14.19" }));
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("opencode server listening on http://127.0.0.1:" + server.address().port + "\\n");
});
`,
        );
        yield* fs.writeFileString(
          binaryPath,
          [
            ...(isWindows ? ["@echo off"] : ["#!/bin/sh"]),
            isWindows
              ? '"%T3_TEST_NODE_BINARY%" "%T3_TEST_OPENCODE_SCRIPT%" %*'
              : 'exec "$T3_TEST_NODE_BINARY" "$T3_TEST_OPENCODE_SCRIPT" "$@"',
            "",
          ].join("\n"),
        );
        if (!isWindows) {
          yield* fs.chmod(binaryPath, 0o755);
        }

        const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
        const start = runtime.startOpenCodeServerProcess({
          binaryPath,
          directory: tempDir,
          port: 0,
          environment: {
            ...environment,
            // For the person's own `opencode serve`.
            OPENCODE_SERVER_USERNAME: "someone",
            T3_TEST_NODE_BINARY: executablePath,
            T3_TEST_OPENCODE_SCRIPT: scriptPath,
          },
        });
        const server = yield* start;
        const password = server.serverPassword ?? "";
        // 32 random bytes, base64url.
        expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect((yield* start).serverPassword).not.toBe(password);

        const status = (headers: Record<string, string>) =>
          Effect.promise(() =>
            fetch(`${server.url}/session`, { method: "POST", headers }).then(
              (response) => response.status,
            ),
          );
        const basic = (value: string) =>
          `Basic ${Buffer.from(`opencode:${value}`, "utf8").toString("base64")}`;
        expect(yield* status({})).toBe(401);
        expect(yield* status({ authorization: basic(`${password}x`) })).toBe(401);
        expect(yield* status({ origin: "https://other.example" })).toBe(401);
        expect(yield* status({ authorization: basic(password) })).toBe(200);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(OpenCodeServerLedger.layerTest),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});

effectIt.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "says at once that a signal killed the OpenCode server while it started",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-killed-" });
      const binaryPath = `${root}/opencode`;
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\necho starting >&2\nkill -KILL $$\n");
      yield* fs.chmod(binaryPath, 0o700);
      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
      const started = yield* runtime
        .startOpenCodeServerProcess({
          binaryPath,
          directory: root,
          port: 0,
          // Far past the test's own limit: only the exit can end the wait.
          timeoutMs: 600_000,
          environment: yield* HostProcess.Environment,
        })
        .pipe(Effect.result);
      expect(started._tag === "Failure" ? started.failure.detail : "started").toBe(
        "OpenCode server exited before startup completed (killed by SIGKILL).\n\nstderr:\nstarting",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        OpenCodeRuntime.layer.pipe(
          Layer.provide(OpenCodeServerLedger.layerTest),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

describe("OpenCode database lock startup", () => {
  effectIt.live.each([
    { mode: "transient", keepPipesOpen: false },
    { mode: "permanent", keepPipesOpen: false },
    { mode: "configuration", keepPipesOpen: false },
    { mode: "unrelated", keepPipesOpen: false },
    { mode: "transient", keepPipesOpen: true },
    { mode: "permanent", keepPipesOpen: true },
    { mode: "configuration", keepPipesOpen: true },
    { mode: "unrelated", keepPipesOpen: true },
  ] as const)(
    "handles $mode startup failures with bounded process ownership (open pipes: $keepPipesOpen)",
    ({ mode, keepPipesOpen }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-lock-" });
        const platform = yield* HostProcess.Platform;
        const executablePath = yield* HostProcess.ExecutablePath;
        const environment = yield* HostProcess.Environment;
        const scriptPath = `${root}/fake.mjs`;
        const attemptsPath = `${root}/attempts`;
        yield* fs.writeFileString(
          scriptPath,
          `
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
const path = process.env.T3_TEST_ATTEMPTS;
let attempt = 0;
try { attempt = Number(readFileSync(path, "utf8")); } catch {}
writeFileSync(path, String(++attempt));
if (${JSON.stringify(mode)} !== "transient" || attempt < 3) {
  // Keep a descendant in the owned process group holding both startup pipes.
  if (${keepPipesOpen}) {
    const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    descendant.unref();
  }
  // A lock mentioned outside the startup diagnostic is not a lock failure.
  if (${JSON.stringify(mode)} === "unrelated") writeSync(1, "note: database is locked was seen earlier\\n");
  writeSync(2, ${JSON.stringify(mode === "configuration" || mode === "unrelated" ? "Invalid configuration" : "SQLiteError: database is locked (SQLITE_BUSY)")} + "\\n");
  process.exit(1);
}
console.log("opencode server listening on http://127.0.0.1:4096");
process.stdin.resume();
setTimeout(() => {}, 10000);
`,
        );
        const binaryPath = `${root}/opencode${platform === "win32" ? ".cmd" : ""}`;
        yield* fs.writeFileString(
          binaryPath,
          platform === "win32"
            ? '@echo off\n"%T3_TEST_NODE_BINARY%" "%T3_TEST_OPENCODE_SCRIPT%" %*\n'
            : '#!/bin/sh\nexec "$T3_TEST_NODE_BINARY" "$T3_TEST_OPENCODE_SCRIPT" "$@"\n',
        );
        if (platform !== "win32") yield* fs.chmod(binaryPath, 0o700);
        const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
        const result = yield* Effect.result(
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: root,
            port: 0,
            timeoutMs: 15_000,
            environment: {
              ...environment,
              T3_TEST_NODE_BINARY: executablePath,
              T3_TEST_OPENCODE_SCRIPT: scriptPath,
              T3_TEST_ATTEMPTS: attemptsPath,
            },
            verify: () => Effect.succeed("1.14.19"),
          }),
        );
        expect(result._tag).toBe(mode === "transient" ? "Success" : "Failure");
        expect(Number(yield* fs.readFileString(attemptsPath))).toBe(
          mode === "transient" ? 3 : mode === "permanent" ? 4 : 1,
        );
        if (result._tag === "Success") {
          expect(yield* result.success.isRunning).toBe(true);
        } else {
          expect(result.failure.reason).toBe(mode === "permanent" ? "databaseLocked" : undefined);
          const stderr =
            mode === "permanent"
              ? "SQLiteError: database is locked (SQLITE_BUSY)"
              : "Invalid configuration";
          expect(result.failure.detail).toContain(`stderr:\n${stderr}`);
          expect(result.failure.cause).toMatchObject({ exitCode: 1, stderr: `${stderr}\n` });
        }
      }).pipe(
        Effect.scoped,
        Effect.provide([
          OpenCodeRuntime.layer.pipe(
            Layer.provide(OpenCodeServerLedger.layerTest),
            Layer.provideMerge(NodeServices.layer),
          ),
          FetchHttpClient.layer,
        ]),
      ),
  );
});

describe("OpenCode settings it cannot read", () => {
  effectIt.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "says where the mistake is, without colors and without the file, which can hold keys",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-settings-" });
        const binaryPath = `${root}/opencode`;
        // What OpenCode 1.19.5 prints before it exits.
        yield* fs.writeFileString(
          binaryPath,
          `#!/bin/sh
printf '\\033[91m\\033[1mError: \\033[0mConfig file at /home/me/opencode.json is not valid JSON(C): \\n' >&2
cat >&2 <<'END'
--- JSONC Input ---
{"apiKey": "sk-secret",, }
--- Errors ---
PropertyNameExpected at line 1, column 24
   Line 1: {"apiKey": "sk-secret",, }
                                 ^
--- End ---
END
exit 1
`,
          { mode: 0o700 },
        );
        const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
        const failure = yield* runtime
          .startOpenCodeServerProcess({ binaryPath, directory: root, port: 0 })
          .pipe(Effect.flip);
        expect(failure.detail).toBe(
          [
            "OpenCode server exited before startup completed (code: 1).",
            "stderr:\nError: Config file at /home/me/opencode.json is not valid JSON(C):\nPropertyNameExpected at line 1, column 24",
          ].join("\n\n"),
        );
        expect(JSON.stringify(failure.cause)).not.toContain("sk-secret");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(OpenCodeServerLedger.layerTest),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  effectIt.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "never leaks keys when an invalid opencode.json exceeds the 64 KiB startup stderr buffer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-large-settings-" });
        const binaryPath = `${root}/opencode`;
        const scriptPath = `${root}/opencode.mjs`;
        const executablePath = yield* HostProcess.ExecutablePath;
        yield* fs.writeFileString(
          scriptPath,
          `import * as fs from "node:fs";
const lines = [
  "Error: Config file at /home/me/opencode.json is not valid JSON(C):",
  "--- JSONC Input ---",
  "{",
];
for (let i = 0; i < 1500; i += 1) {
  lines.push('  "entry_' + i + '": "' + "a".repeat(60) + '",');
}
lines.push(
  '  "apiKey": "sk-secret-large",,',
  "}",
  "--- Errors ---",
  "PropertyNameExpected at line 1502, column 30",
  '   Line 1502:   "apiKey": "sk-secret-large",,',
  "                                             ^",
  "--- End ---",
  "",
);
fs.writeSync(2, lines.join("\\n"));
process.exit(1);
`,
        );
        yield* fs.writeFileString(
          binaryPath,
          `#!/bin/sh\nexec ${JSON.stringify(executablePath)} ${JSON.stringify(scriptPath)} "$@"\n`,
          { mode: 0o700 },
        );
        const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
        const failure = yield* runtime
          .startOpenCodeServerProcess({ binaryPath, directory: root, port: 0 })
          .pipe(Effect.flip);
        expect(failure.detail).not.toContain("sk-secret-large");
        expect(JSON.stringify(failure.cause)).not.toContain("sk-secret-large");
        expect(failure.detail).toContain("PropertyNameExpected at line 1502, column 30");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(OpenCodeServerLedger.layerTest),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  effectIt.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "never leaks keys from single-line or oversized encoded JSONC dumps on startup stderr",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-inline-settings-" });
        const binaryPath = `${root}/opencode`;
        const scriptPath = `${root}/opencode.mjs`;
        const executablePath = yield* HostProcess.ExecutablePath;
        yield* fs.writeFileString(
          scriptPath,
          `import * as fs from "node:fs";
const shortDump = JSON.stringify({
  error: "Not valid:\\n--- JSONC Input ---\\n{\\"apiKey\\":\\"sk-secret-inline\\"}\\n--- Errors ---\\nCommaExpected at line 1, column 20\\n   Line 1: {\\"apiKey\\":\\"sk-secret-inline\\"}\\n--- End ---",
  tag: "after-short",
});
fs.writeSync(2, shortDump + "\\n");
// Oversized (> 64 KiB) single-line encoded dump written in chunks without a closing --- End ---.
const prefix = '{"error":"--- JSONC Input ---\\\\n{\\\\"pad\\\\":\\\\"';
fs.writeSync(2, prefix);
const pad = "a".repeat(8_192);
for (let i = 0; i < 10; i += 1) fs.writeSync(2, pad);
fs.writeSync(2, '\\\\",\\\\"apiKey\\\\":\\\\"sk-secret-oversized\\\\"}');
process.exit(1);
`,
        );
        yield* fs.writeFileString(
          binaryPath,
          `#!/bin/sh\nexec ${JSON.stringify(executablePath)} ${JSON.stringify(scriptPath)} "$@"\n`,
          { mode: 0o700 },
        );
        const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
        const failure = yield* runtime
          .startOpenCodeServerProcess({ binaryPath, directory: root, port: 0 })
          .pipe(Effect.flip);
        expect(failure.detail).not.toContain("sk-secret-inline");
        expect(failure.detail).not.toContain("sk-secret-oversized");
        expect(JSON.stringify(failure.cause)).not.toContain("sk-secret-inline");
        expect(JSON.stringify(failure.cause)).not.toContain("sk-secret-oversized");
        expect(failure.detail).toContain("CommaExpected at line 1, column 20");
        expect(failure.detail).toContain("after-short");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(OpenCodeServerLedger.layerTest),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});
