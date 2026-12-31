import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The fixture adapts native stdio events to the PTY callbacks.
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";

import { grokSignInFailureMessage, makeGrokAuth } from "./auth.ts";
import { GrokDriver } from "./driver.ts";

const owner = "grok-signin-test";
const hasLoginPrompt = (state: ProviderAuthState) =>
  state.phase === "waiting" &&
  state.interaction?.type === "terminal" &&
  state.interaction.output.includes("Grok account sign-in");
const LOGIN_FAILURE_LINE =
  "Sign-in failed. Open https://account.example.test/help?token=secret for details.";

type FakeMode = "success" | "fail" | "noWrite";

const writeFakeGrok = (input: {
  readonly directory: string;
  readonly mode: FakeMode;
  readonly envLogPath: string;
  readonly inputLogPath: string;
  readonly pidLogPath: string;
}) =>
  writeFakeCli({
    directory: input.directory,
    name: "grok",
    source: `
      import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { createInterface } from "node:readline";
      const command = process.argv[2];
      const home = process.env.GROK_HOME;
      const authPath = join(home, "auth.json");
      if (command === "--version") {
        console.log("grok 1.0.92");
        process.exit(0);
      }
      if (command === "models") {
        console.log(existsSync(authPath) ? "You are logged in with grok.com." : "Not authenticated.");
        console.log("Available models:");
        console.log("  * grok-test (default)");
        process.exit(0);
      }
      if (command === "inspect") {
        console.log(JSON.stringify({ skills: [] }));
        process.exit(0);
      }
      if (command === "agent") {
        for await (const line of createInterface({ input: process.stdin })) {
          const { id } = JSON.parse(line);
          const modelState = {
            currentModelId: "grok-test",
            availableModels: [{ modelId: "grok-test", name: "Grok test" }],
          };
          const result = { protocolVersion: 1, agentCapabilities: {}, _meta: { modelState } };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }
      }
      if (command !== "login") process.exit(2);
      appendFileSync(${JSON.stringify(input.envLogPath)}, JSON.stringify({
        pid: process.pid,
        home,
        disableUpdater: process.env.GROK_DISABLE_AUTOUPDATER,
      }) + "\\n");
      if (${JSON.stringify(input.mode)} === "fail") {
        console.log(${JSON.stringify(LOGIN_FAILURE_LINE)});
        process.exit(1);
      }
      if (${JSON.stringify(input.mode)} === "noWrite") {
        console.log("Login command finished.");
        process.exit(0);
      }
      writeFileSync(${JSON.stringify(input.pidLogPath)}, String(process.pid));
      process.stdin.once("data", (chunk) => {
        appendFileSync(${JSON.stringify(input.inputLogPath)}, chunk.toString());
        mkdirSync(home, { recursive: true });
        writeFileSync(authPath, "fixture marker\\n");
        process.stdout.write("Signed in.\\n", () => process.exit(0));
      });
      process.stdin.resume();
      console.log("Grok account sign-in");
    `,
  });

// Bridge the fixture process to a real PTY without a native test dependency.
const ptyBridge = `
import errno, os, pty, select, signal, sys

pid, terminal = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)

child_status = None

def poll_child():
    global child_status
    if child_status is not None:
        return child_status
    try:
        done, status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        return 256
    if done == 0:
        return None
    child_status = status
    return status

def interrupt(*_):
    raise SystemExit(1)

signal.signal(signal.SIGTERM, interrupt)
status = 256
try:
    terminal_open = True
    while terminal_open:
        finished = poll_child() is not None
        fds = [terminal] if finished else [0, terminal]
        ready, _, _ = select.select(fds, [], [])
        for fd in ready:
            try:
                chunk = os.read(fd, 4096)
            except OSError as error:
                if error.errno != errno.EIO or fd != terminal:
                    raise
                chunk = b""
            if fd == terminal:
                if not chunk:
                    terminal_open = False
                else:
                    os.write(1, chunk)
            elif chunk:
                os.write(terminal, chunk)
    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        status = child_status if child_status is not None else 256
finally:
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    if os.WIFEXITED(status):
        raise SystemExit(os.WEXITSTATUS(status))
    raise SystemExit(1)
`;

const makePty = (stopped: Deferred.Deferred<void> = Deferred.makeUnsafe()) =>
  PtyAdapter.PtyAdapter.of({
    spawn: (input) =>
      Effect.sync(() => {
        const child = NodeChildProcess.spawn(
          "python3",
          ["-I", "-c", ptyBridge, input.shell, ...(input.args ?? [])],
          {
            cwd: input.cwd,
            env: { ...input.env, PATH: process.env.PATH },
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        child.stdout.setEncoding("utf8");
        child.once("close", () => Deferred.doneUnsafe(stopped, Effect.void));
        return {
          pid: child.pid!,
          write: (data) => {
            child.stdin.write(data);
          },
          resize: () => {},
          kill: () => {
            child.kill();
          },
          onData: (callback) => {
            child.stdout.on("data", callback);
            return () => {
              child.stdout.off("data", callback);
            };
          },
          onExit: (callback) => {
            const onClose = (code: number | null) =>
              callback({ exitCode: code ?? 1, signal: null });
            child.once("close", onClose);
            return () => {
              child.off("close", onClose);
            };
          },
        };
      }),
  });

const setupAuthProgram = Effect.fnUntraced(function* (input: {
  readonly mode: FakeMode;
  readonly usePty?: boolean;
  readonly authenticatedAfterRefresh?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "grok-signin-auth-" });
  const home = path.join(directory, "home");
  const envLogPath = path.join(directory, "environment.log");
  const inputLogPath = path.join(directory, "input.log");
  const pidLogPath = path.join(directory, "login.pid");
  const binaryPath = writeFakeGrok({
    directory,
    mode: input.mode,
    envLogPath,
    inputLogPath,
    pidLogPath,
  });
  const stopped = yield* Deferred.make<void>();
  const makeAuth = makeGrokAuth({
    instanceId: ProviderInstanceId.make("grok-auth-test"),
    binaryPath,
    cwd: directory,
    environment: {
      HOME: directory,
      GROK_HOME: home,
      GROK_DISABLE_AUTOUPDATER: "1",
      PATH: process.env.PATH,
    },
    authPath: path.join(home, "auth.json"),
    checkCanSignIn: Effect.succeed(true),
    refresh: Effect.succeed({
      auth: {
        status: input.authenticatedAfterRefresh === false ? "unauthenticated" : "authenticated",
      },
    }),
  });
  const auth = yield* input.usePty === false
    ? makeAuth
    : makeAuth.pipe(Effect.provideService(PtyAdapter.PtyAdapter, makePty(stopped)));
  const updates = yield* Queue.unbounded<ProviderAuthState>();
  yield* auth.subscribe(owner).pipe(
    Stream.runForEach((state) => Queue.offer(updates, state)),
    Effect.forkScoped,
  );
  yield* Queue.take(updates);
  const started = yield* auth.start(owner);
  const waitFor = (matches: (state: ProviderAuthState) => boolean) =>
    Queue.take(updates).pipe(Effect.repeat({ until: matches }));
  return {
    auth,
    started,
    waitFor,
    stopped,
    directory,
    home,
    envLogPath,
    inputLogPath,
    pidLogPath,
  };
});

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Grok sign-in tests must not make HTTP requests")),
    ),
  ),
);

const processIsRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it("removes links from the sign-in failure detail", () => {
  expect(grokSignInFailureMessage(LOGIN_FAILURE_LINE)).toBe(
    "Grok did not finish the sign-in. Start sign-in again. Sign-in failed. Open for details.",
  );
  expect(grokSignInFailureMessage(LOGIN_FAILURE_LINE)).not.toContain("https://");
});

it.layer(NodeServices.layer)("Grok sign-in", (it) => {
  const platform = HostProcess.Platform.defaultValue();
  const unix = platform === "darwin" || platform === "linux";
  const canUsePty =
    unix && NodeChildProcess.spawnSync("python3", ["-I", "-c", "import pty"]).status === 0;

  it.effect.skipIf(!canUsePty)("fails with the command's last line and no link", () =>
    Effect.gen(function* () {
      const run = yield* setupAuthProgram({ mode: "fail" });
      const waiting = yield* run.waitFor((state) => state.phase === "waiting");
      expect(waiting.interaction).toMatchObject({ type: "terminal" });
      const failed = yield* run.waitFor((state) => state.phase === "failed");
      expect(failed.message).toBe(
        "Grok did not finish the sign-in. Start sign-in again. Sign-in failed. Open for details.",
      );
      expect(failed.message).not.toContain("https://");
      expect(failed.interaction).toBeNull();
      yield* Deferred.await(run.stopped);
    }),
  );

  it.effect.skipIf(!canUsePty)("fails when exit 0 still leaves the instance signed out", () =>
    Effect.gen(function* () {
      const run = yield* setupAuthProgram({ mode: "noWrite", authenticatedAfterRefresh: false });
      yield* run.waitFor((state) => state.phase === "waiting");
      const failed = yield* run.waitFor((state) => state.phase === "failed");
      expect(failed.message).toBe("Grok did not finish the sign-in. Start sign-in again.");
      yield* Deferred.await(run.stopped);
    }),
  );

  it.effect.skipIf(!canUsePty)("cancel kills the login command", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const run = yield* setupAuthProgram({ mode: "success" });
      const waiting = yield* run.waitFor((state) => state.phase === "waiting");
      expect(waiting.interaction).toMatchObject({ type: "terminal" });
      if (!hasLoginPrompt(waiting)) yield* run.waitFor(hasLoginPrompt);
      const pid = Number((yield* fs.readFileString(run.pidLogPath)).trim());
      expect(Number.isInteger(pid)).toBe(true);
      yield* run.auth.cancel(owner, run.started.flowId!);
      yield* Deferred.await(run.stopped);
      expect(processIsRunning(pid)).toBe(false);
    }),
  );

  it.effect("without a PTY service it gives the plain local-terminal sentence", () =>
    Effect.gen(function* () {
      const run = yield* setupAuthProgram({ mode: "success", usePty: false });
      const failed = yield* run.waitFor((state) => state.phase === "failed");
      expect(failed.message).toBe(
        "Run `grok login` in a terminal on this computer, then come back.",
      );
      expect(failed.interaction).toBeNull();
    }),
  );
});

it.layer(driverLayer)("Grok driver sign-in", (it) => {
  const platform = HostProcess.Platform.defaultValue();
  const unix = platform === "darwin" || platform === "linux";
  const canUsePty =
    unix && NodeChildProcess.spawnSync("python3", ["-I", "-c", "import pty"]).status === 0;

  it.effect.skipIf(!canUsePty)(
    "runs grok login in each instance's own home, including a shared-main-folder instance",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "grok-signin-driver-" });
        const firstHome = path.join(root, "first-home");
        const secondHome = path.join(root, "second-home");
        const envLogPath = path.join(root, "environment.log");
        const inputLogPath = path.join(root, "input.log");
        const pidLogPath = path.join(root, "login.pid");
        const binaryPath = writeFakeGrok({
          directory: root,
          mode: "success",
          envLogPath,
          inputLogPath,
          pidLogPath,
        });
        const create = (id: string, homePath: string, shareMainFolder: boolean) =>
          GrokDriver.create({
            instanceId: ProviderInstanceId.make(id),
            displayName: id,
            enabled: true,
            environment: [
              { name: "GROK_HOME", value: homePath, sensitive: false },
              { name: "GROK_LOCAL_AUTH", value: "1", sensitive: false },
              { name: "XAI_API_KEY", value: "", sensitive: false },
            ],
            config: { ...GrokDriver.defaultConfig(), binaryPath, homePath, shareMainFolder },
          });
        const first = yield* create("grok-first", firstHome, false);
        const second = yield* create("grok-second", secondHome, true);
        const signIn = Effect.fnUntraced(function* (instance: typeof first, expectedHome: string) {
          const updates = yield* Queue.unbounded<ProviderAuthState>();
          yield* instance.auth!.subscribe(owner).pipe(
            Stream.runForEach((state) => Queue.offer(updates, state)),
            Effect.forkScoped,
          );
          yield* Queue.take(updates);
          const started = yield* instance.auth!.start(owner);
          const waitFor = (matches: (state: ProviderAuthState) => boolean) =>
            Queue.take(updates).pipe(
              Effect.repeat({
                until: (state) =>
                  state.phase === "failed" || state.phase === "cancelled" || matches(state),
              }),
            );
          // The empty terminal is published before the CLI starts reading input.
          // A PTY can discard an answer sent during its initial setup.
          const waiting = yield* waitFor(hasLoginPrompt);
          expect(waiting.phase, waiting.message ?? undefined).toBe("waiting");
          expect(waiting.interaction).toMatchObject({ type: "terminal" });
          yield* instance.auth!.respond!(owner, {
            instanceId: instance.instanceId,
            flowId: started.flowId!,
            interactionId: waiting.interaction!.id,
            response: { type: "terminal", data: "yes\r" },
          });
          const succeeded = yield* waitFor((state) => state.phase === "succeeded");
          expect(succeeded.phase, succeeded.message ?? undefined).toBe("succeeded");
          expect(succeeded.interaction).toBeNull();
          expect(yield* fs.exists(path.join(expectedHome, "auth.json"))).toBe(true);
          const snapshot = yield* instance.snapshot.getSnapshot;
          expect(snapshot.auth.status).toBe("authenticated");
          expect(snapshot.auth.canLogout).toBe(false);
          expect(snapshot.setup).toMatchObject({ canAuthenticate: true, canInstall: false });
        });

        yield* signIn(first, firstHome);
        yield* signIn(second, secondHome);

        const environmentLines = (yield* fs.readFileString(envLogPath))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { home?: string; disableUpdater?: string });
        expect(environmentLines.map((line) => line.home)).toEqual([firstHome, secondHome]);
        expect(environmentLines.every((line) => line.disableUpdater === "1")).toBe(true);
        expect((yield* fs.readFileString(inputLogPath)).replace(/\s/g, "")).toBe("yesyes");
      }).pipe(Effect.provideService(PtyAdapter.PtyAdapter, makePty()), Effect.scoped),
  );
});
