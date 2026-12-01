import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import { makeAntigravityAuth } from "./AntigravityAuth.ts";
import { makeAntigravityAcpRuntime } from "./acp/AntigravityAcpSupport.ts";
import {
  buildAntigravityAcpSpawnInput,
  buildAntigravityCliLoginCommand,
} from "./antigravityAuthSupport.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const owner = "terminal-fixture";
const instanceId = ProviderInstanceId.make("antigravity-terminal-fixture");
const link = "https://example.test/signin?state=fixture";
const refusal =
  "No browser is available here (no graphical display is available to open a browser). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.";

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const setup = Effect.fnUntraced(function* (
  mode: "success" | "login-fails" | "still-refuses",
  usePty = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const crypto = yield* Crypto.Crypto;
  const directory = yield* fs.makeTempDirectoryScoped();
  const executable = path.join(directory, "fake-agy");
  const script = path.join(directory, "fake-agent.cjs");
  const profile = path.join(directory, "profile");
  const home = path.join(directory, "home");
  const launches = path.join(directory, "launches");
  const marker = path.join(directory, "marker");
  yield* fs.writeFileString(
    executable,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
  );
  yield* fs.chmod(executable, 0o755);
  yield* fs.writeFileString(
    script,
    `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const assert = require("node:assert/strict");
      const args = process.argv.slice(2);
      const terminal = args.includes("--login");
      const lines = readline.createInterface({ input: process.stdin });
      const record = (line) => fs.appendFileSync(${JSON.stringify(launches)}, line + "\\n");
      assert.equal(process.cwd(), ${JSON.stringify(directory)});
      assert.equal(process.env.HOME, ${JSON.stringify(home)});
      assert.equal(process.env.GEMINI_HOME, ${JSON.stringify(profile)});
      assert.equal(process.env.AGY_ACP_FORCE_FILE_STORAGE, "1");
      if (terminal) {
        assert.deepEqual(args, ["acp", "--login"]);
        assert.ok(process.stdout.isTTY);
        assert.equal(process.env.BROWSER, undefined);
        record("terminal");
        console.log("Open " + ${JSON.stringify(link)});
        if (${JSON.stringify(mode)} === "login-fails") {
          console.log("Approval failed at " + ${JSON.stringify(link)});
          process.exit(1);
        }
        lines.once("line", (line) => {
          assert.equal(line, "fixture-answer");
          fs.writeFileSync(${JSON.stringify(marker)}, "signed-in");
          process.exit(0);
        });
      } else {
        assert.deepEqual(args, ["acp"]);
        assert.equal(process.env.BROWSER, "browser-stand-in");
        lines.on("line", (line) => {
          const { id, method } = JSON.parse(line);
          record(method);
          const denied = method === "authenticate" &&
            (${JSON.stringify(mode)} === "still-refuses" || !fs.existsSync(${JSON.stringify(marker)}));
          const reply = denied
            ? { error: { code: -32603, message: ${JSON.stringify(refusal)} } }
            : { result: method === "initialize"
                ? { protocolVersion: 1, authMethods: [{ id: "oauth-personal", name: "Google" }] }
                : method === "session/new" ? { sessionId: "fixture" } : {} };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
        });
      }
    `,
  );
  const spawn = buildAntigravityAcpSpawnInput({
    installation: { executablePath: executable, harnessPath: null },
    profile: {
      platform: yield* HostProcess.Platform,
      geminiHome: profile,
      acpDirectory: profile,
      tempDirectory: directory,
      browserCommand: "browser-stand-in",
    },
    cwd: directory,
    baseEnv: { HOME: home, PATH: "/usr/bin:/bin" },
  });
  const authenticated = yield* Deferred.make<void>();
  const terminalExit = yield* Deferred.make<PtyAdapter.PtyExitEvent>();
  const makeAuth = makeAntigravityAuth({
    instanceId,
    makeRuntime: Effect.fnUntraced(function* (input) {
      const scope = yield* Scope.fork(yield* Scope.Scope);
      const runtime = yield* makeAntigravityAcpRuntime({
        ...input,
        cwd: directory,
        spawn,
        childProcessSpawner,
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(Crypto.Crypto, crypto),
      );
      return {
        ...runtime,
        terminalLogin: {
          ...buildAntigravityCliLoginCommand(spawn),
          stopAcp: Scope.close(scope, Exit.void),
        },
      };
    }),
    onAuthenticated: () => Deferred.succeed(authenticated, undefined),
    onSignedOut: Effect.void,
  });
  const auth = yield* usePty
    ? Effect.gen(function* () {
        const pty = yield* NodePtyAdapter.make();
        return yield* makeAuth.pipe(
          Effect.provideService(PtyAdapter.PtyAdapter, {
            spawn: (input) =>
              pty.spawn(input).pipe(
                Effect.tap((child) =>
                  Effect.sync(() => {
                    child.onExit((event) =>
                      Deferred.doneUnsafe(terminalExit, Effect.succeed(event)),
                    );
                  }),
                ),
              ),
          }),
        );
      })
    : makeAuth;
  const controller = auth.controller;
  const started = yield* controller.start(owner);
  const waitFor = (matches: (state: ProviderAuthState) => boolean) =>
    controller
      .subscribe(owner)
      .pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));
  const waitForPrompt = waitFor(
    (state) => state.interaction?.type === "terminal" && state.interaction.output.includes(link),
  );
  return {
    started,
    waitForPrompt,
    done: waitFor((state) => state.phase === "failed" || state.phase === "succeeded"),
    answer: controller.respond!(owner, {
      instanceId,
      flowId: started.flowId!,
      interactionId: "terminal",
      response: { type: "terminal", data: "fixture-answer\r" },
    }),
    cancel: controller.cancel(owner, started.flowId!),
    other: controller
      .subscribe("another-client")
      .pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
    authenticated: Deferred.isDone(authenticated),
    terminalExit: Deferred.await(terminalExit),
    requests: fs
      .readFileString(launches)
      .pipe(Effect.map((contents) => contents.trim().split("\n"))),
  };
});

it.layer(NodeServices.layer)("Antigravity CLI terminal sign-in", (it) => {
  it.effect.skipIf(hostPlatform === "win32")(
    "accepts input and authenticates in a fresh ACP process",
    () =>
      Effect.gen(function* () {
        const run = yield* setup("success");
        expect(yield* run.waitForPrompt).toMatchObject({
          phase: "waiting",
          flowId: run.started.flowId,
          expiresAt: run.started.expiresAt,
        });
        expect(yield* run.other).toMatchObject({ flowId: null, interaction: null });
        yield* run.answer;
        expect(yield* run.done).toMatchObject({ phase: "succeeded", interaction: null });
        expect(yield* run.authenticated).toBe(true);
        expect(yield* run.requests).toEqual([
          "initialize",
          "authenticate",
          "terminal",
          "initialize",
          "authenticate",
          "session/new",
        ]);
      }),
  );

  it.effect.skipIf(hostPlatform === "win32")(
    "reports the last line with links removed if login exits nonzero",
    () =>
      Effect.gen(function* () {
        const run = yield* setup("login-fails");
        expect(yield* run.done).toMatchObject({
          phase: "failed",
          interaction: null,
          message: "Google sign-in did not finish. Start sign-in again. Approval failed at",
        });
        expect(yield* run.requests).toEqual(["initialize", "authenticate", "terminal"]);
      }),
  );

  it.effect.skipIf(hostPlatform === "win32")(
    "gives the agent's sentence if it still refuses after login",
    () =>
      Effect.gen(function* () {
        const run = yield* setup("still-refuses");
        yield* run.waitForPrompt;
        yield* run.answer;
        expect(yield* run.done).toMatchObject({
          phase: "failed",
          interaction: null,
          message: refusal,
        });
        expect(yield* run.requests).toEqual([
          "initialize",
          "authenticate",
          "terminal",
          "initialize",
          "authenticate",
        ]);
        expect(yield* run.authenticated).toBe(false);
      }),
  );

  it.effect.skipIf(hostPlatform === "win32")(
    "gives manual instructions without a PTY service",
    () =>
      Effect.gen(function* () {
        const run = yield* setup("success", false);
        expect(yield* run.done).toMatchObject({
          phase: "failed",
          message:
            "This computer has no screen to open Google's sign-in page. Run `agy acp --login` in a terminal there, then press Sign in again.",
        });
        expect(yield* run.requests).toEqual(["initialize", "authenticate"]);
      }),
  );

  it.effect.skipIf(hostPlatform === "win32")("cancels and terminates the login process", () =>
    Effect.gen(function* () {
      const run = yield* setup("success");
      yield* run.waitForPrompt;
      expect(yield* run.cancel).toMatchObject({ phase: "cancelled", interaction: null });
      expect((yield* run.terminalExit).signal).toBeGreaterThan(0);
      yield* Effect.flip(run.answer);
      expect(yield* run.authenticated).toBe(false);
    }),
  );

  it.effect.skipIf(hostPlatform === "win32")(
    "terminates the terminal at the original deadline",
    () =>
      Effect.gen(function* () {
        const run = yield* setup("success");
        yield* run.waitForPrompt;
        yield* TestClock.adjust("5 minutes");
        expect(yield* run.done).toMatchObject({
          phase: "failed",
          message: "Google sign-in expired. Start sign-in again.",
        });
        expect((yield* run.terminalExit).signal).toBeGreaterThan(0);
      }),
  );
});
