import { resolveTurnModelSelection, applyHarnessDefaults } from "../harnessDefaults.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type AntigravitySettings,
  type ServerProvider,
  type ModelSelection,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient } from "effect/http";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { acpMockAgentPath } from "../../testUtils/acpMockAgent.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    readonly cliInstance?: { readonly id: string; readonly home: string };
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  const cliInstance = options.cliInstance;
  const home = cliInstance?.home ?? path.join(root, "home");
  const instanceId = ProviderInstanceId.make(cliInstance?.id ?? path.basename(root));
  const mockAgentPath = acpMockAgentPath;
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      readonly browserUrls?: readonly string[];
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly omitModelOptions?: boolean;
      readonly initialMode?: string;
      /** Answers a model it does not know as agy does: invalid params. */
      readonly refusesModels?: boolean;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy_acp_server.par");
    const harnessPath = path.join(directory, "localharness_external");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        ...(cliInstance
          ? [
              'if [ "$1" = --version ]; then echo 1.5.32; exit; fi',
              'if [ "$1" = -p ] && [ "$2" = /usage ]; then',
              `  if [ "$HOME" != ${shellQuote(home)} ]; then`,
              '    [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = true ] || exit 2',
              "  fi",
              '  exec cat "$HOME/.gemini/antigravity-cli/usage.json"',
              "fi",
            ]
          : []),
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.browserUrls
          ? [
              `opener=$(command -v ${hostPlatform === "darwin" ? "open" : "xdg-open"})`,
              // Never fall through to an actual desktop opener if the shim is missing.
              'case "$opener" in "$TMPDIR"/browser/*) ;; *) exit 3 ;; esac',
              ...options.browserUrls.map((url) => `"$opener" ${shellQuote(url)} 2>/dev/null`),
            ]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export T3_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.omitModelOptions
          ? [
              "export T3_ACP_OMIT_MODEL_CONFIG_OPTION=1",
              "export T3_ACP_OMIT_INITIALIZE_MODEL_STATE=1",
              "export T3_ACP_OMIT_RESUME_MODELS=1",
            ]
          : []),
        ...(options.initialMode === undefined
          ? []
          : [`export T3_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        ...(options.refusesModels ? ["export T3_ACP_FAIL_SET_CONFIG_OPTION=1"] : []),
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.writeFileString(harnessPath, "#!/bin/sh\nexit 99\n");
    yield* fs.chmod(executablePath, 0o755);
    yield* fs.chmod(harnessPath, 0o755);
    return {
      executablePath,
      harnessPath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
    afterRelease: Effect.Effect<void>;
  } = {
    selected: cliInstance ? { ...first, harnessPath: null } : first,
    failResolution: false,
    beforeAcquire: Effect.void,
    afterRelease: Effect.void,
  };
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const released = yield* Queue.unbounded<string | null>();
  const launches: Array<{
    command: string;
    path: string | undefined;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    profileDirectory: string | undefined;
    harnessPath: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    tempDirectory: string | undefined;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => releases.push(selected.version)).pipe(
            Effect.andThen(Queue.offer(released, selected.version)),
            Effect.andThen(Effect.suspend(() => controls.afterRelease)),
          ),
        );
        return selected;
      }),
    maintenance: () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: AntigravityDriver.driverKind,
          packageName: null,
        }),
      ),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      launches.push({
        command: command.command,
        path: environment.PATH,
        args: command.args,
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        profileDirectory: environment.GEMINI_HOME,
        harnessPath: environment.ANTIGRAVITY_HARNESS_PATH,
        forceFileStorage: environment.AGY_ACP_FORCE_FILE_STORAGE,
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: environment.GEMINI_API_KEY,
        // Only the agent gets a per-process temp directory. Other launches
        // inherit the host TMPDIR.
        tempDirectory:
          environment.ANTIGRAVITY_HARNESS_PATH === undefined ? undefined : environment.TMPDIR,
        handle,
      });
      return handle;
    }),
  );
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "HOME", value: home },
      { name: "PATH", value: instancePath },
      { name: "T3_ACP_ANTIGRAVITY", value: "1" },
      { name: "T3_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "ANTIGRAVITY_HARNESS_PATH", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      // Cancelled startup can report a signal instead of a numeric exit code.
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      // Sessions may inherit a caller-owned TMPDIR. Only the driver's run directories are disposable.
      if (launch.tempDirectory && path.dirname(launch.tempDirectory) === directories.runtimeTemp) {
        expect(yield* fs.exists(launch.tempDirectory)).toBe(false);
      }
    }
  });
  const createSavedSignIn = Effect.fnUntraced(function* (cli = false) {
    const file = cli
      ? path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
      : path.join(profileDirectory, "antigravity-acp", "acp_token.json");
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "fixture");
    yield* fs.utimes(file, 100, 100);
    return file;
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    acquisitions,
    releases,
    nextRelease: Queue.take(released),
    createSavedSignIn,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected quota request")),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(hostPlatform !== "darwin" && hostPlatform !== "linux")(
    "only prepends the private browser shim for explicit agy sign-in and removes it afterwards",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const onboarding = "http://127.0.0.1:51233/onboarding?login=true&acpOnboarding=1";
        const google =
          "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http://localhost:51234/auth/callback";
        h.controls.selected = {
          ...(yield* h.makeExecutable("signed out agy", { browserUrls: [onboarding, google] })),
          harnessPath: null,
        };
        const auth = h.instance.auth!;
        yield* auth.start("settings");
        const states = yield* auth.subscribe("settings").pipe(
          Stream.takeUntil((state) => state.phase === "succeeded" || state.phase === "failed"),
          Stream.runCollect,
        );
        expect(states.flatMap((state) => state.authorizationUrl ?? [])).toEqual([
          `${onboarding}&useWebSocket=false`,
          google,
        ]);
        expect(states.at(-1)?.phase).toBe("succeeded");
        const signIn = h.launches.find((launch) => launch.args.includes("acp"));
        const directory = signIn?.path?.split(":")[0];
        expect(directory).toBeTruthy();
        expect(directory).not.toBe(h.instancePath.split(":")[0]);
        expect(signIn?.path).toBe(`${directory}:${h.instancePath}`);
        expect(yield* h.fs.exists(directory!)).toBe(false);

        h.controls.selected = { ...h.first, harnessPath: null };
        yield* h.refresh();
        expect(h.launches.at(-1)?.path).toBe(h.instancePath);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "keeps Google CLI usage and sign-in separate when instances share a host home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-shared-home-" });
        const account = (id: string) =>
          makeHarness({ cliInstance: { id, home } }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
          );
        const personal = yield* account("antigravity");
        const other = yield* account("antigravity_pro");
        const signIn = (geminiDir: string, remaining: number) =>
          Effect.gen(function* () {
            const dir = path.join(geminiDir, "antigravity-cli");
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(path.join(dir, "antigravity-oauth-token"), "fixture");
            const buckets = [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: remaining },
            ];
            yield* fs.writeFileString(
              path.join(dir, "usage.json"),
              JSON.stringify({
                status: "SUCCESS",
                command: { name: "usage", data: { groups: [{ buckets }] } },
              }),
            );
          });
        const read = (h: typeof personal) =>
          Effect.gen(function* () {
            yield* h.instance.snapshot.refreshUsage!;
            return (yield* h.instance.snapshot.getSnapshot).usageLimits?.windows.map(
              (window) => window.usedPercent,
            );
          });
        yield* signIn(path.join(home, ".gemini"), 0.75);
        // The previous managed ACP login is separate from agy's login.
        yield* other.createSavedSignIn(false);
        expect(yield* read(personal)).toEqual([25]);
        expect(yield* read(other)).toEqual([]);
        expect((yield* other.instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
        yield* signIn(other.profileDirectory, 0.25);
        yield* other.refresh();
        expect(yield* read(other)).toEqual([75]);
        expect(yield* read(personal)).toEqual([25]);
        expect(other.launches.find((launch) => launch.args[0] === "acp")?.args).toEqual([
          "acp",
          "--gemini-dir",
          other.profileDirectory,
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "keeps Google CLI usage and sign-in separate when instances share a custom home, while keeping default and separate-home controls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hostHome = yield* fs.makeTempDirectoryScoped({ prefix: "agy-host-home-" });
        const sharedCustomHome = yield* fs.makeTempDirectoryScoped({
          prefix: "agy-custom-shared-",
        });
        const separateHomeA = yield* fs.makeTempDirectoryScoped({ prefix: "agy-custom-sep-a-" });
        const separateHomeB = yield* fs.makeTempDirectoryScoped({ prefix: "agy-custom-sep-b-" });
        const envFor = (homeDir: string) => [
          { name: "HOME", value: homeDir, sensitive: false } as const,
        ];
        const providerInstances = {
          antigravity: { driver: "antigravity" as const },
          antigravity_a: {
            driver: "antigravity" as const,
            environment: envFor(sharedCustomHome),
          },
          antigravity_b: {
            driver: "antigravity" as const,
            environment: envFor(sharedCustomHome),
          },
          antigravity_sep_a: {
            driver: "antigravity" as const,
            environment: envFor(separateHomeA),
          },
          antigravity_sep_b: {
            driver: "antigravity" as const,
            environment: envFor(separateHomeB),
          },
        };
        const existingHost = yield* ProviderHost.ProviderHost;
        const customSettings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.layerTest({ providerInstances })),
        );
        const customHost = ProviderHost.ProviderHost.of({
          ...existingHost,
          settings: {
            ...existingHost.settings,
            get: customSettings.getSettings,
            withSnapshot: customSettings.withSettingsSnapshot,
          },
        });
        const account = (id: string, homeDir: string) =>
          makeHarness({ cliInstance: { id, home: homeDir } }).pipe(
            Effect.provideService(ProviderHost.ProviderHost, customHost),
            Effect.provideService(HostProcess.HomeDirectory, hostHome),
          );
        const signIn = (geminiDir: string, remaining: number) =>
          Effect.gen(function* () {
            const dir = path.join(geminiDir, "antigravity-cli");
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(path.join(dir, "antigravity-oauth-token"), "fixture");
            const buckets = [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: remaining },
            ];
            yield* fs.writeFileString(
              path.join(dir, "usage.json"),
              JSON.stringify({
                status: "SUCCESS",
                command: { name: "usage", data: { groups: [{ buckets }] } },
              }),
            );
          });
        const read = (h: Effect.Success<ReturnType<typeof account>>) =>
          Effect.gen(function* () {
            yield* h.instance.snapshot.refreshUsage!;
            return (yield* h.instance.snapshot.getSnapshot).usageLimits?.windows.map(
              (window) => window.usedPercent,
            );
          });

        // Two non-default instances sharing an explicit custom home != hostHome.
        const accountA = yield* account("antigravity_a", sharedCustomHome);
        const accountB = yield* account("antigravity_b", sharedCustomHome);
        // A login in the shared custom home must not sign in either isolated instance.
        yield* signIn(path.join(sharedCustomHome, ".gemini"), 0.9);
        expect(yield* read(accountA)).toEqual([]);
        expect(yield* read(accountB)).toEqual([]);
        expect((yield* accountA.instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
        expect((yield* accountB.instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");

        // Signing in A into its private CLI root leaves B signed out.
        yield* signIn(accountA.profileDirectory, 0.75);
        yield* accountA.refresh();
        expect(yield* read(accountA)).toEqual([25]);
        expect(yield* read(accountB)).toEqual([]);
        expect((yield* accountB.instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
        expect(accountA.launches.find((launch) => launch.args[0] === "acp")?.args).toEqual([
          "acp",
          "--gemini-dir",
          accountA.profileDirectory,
        ]);

        // Signing in B into its own private CLI root gives distinct roots and readings.
        yield* signIn(accountB.profileDirectory, 0.25);
        yield* accountB.refresh();
        expect(yield* read(accountB)).toEqual([75]);
        expect(yield* read(accountA)).toEqual([25]);
        expect(accountB.launches.find((launch) => launch.args[0] === "acp")?.args).toEqual([
          "acp",
          "--gemini-dir",
          accountB.profileDirectory,
        ]);
        expect(accountA.profileDirectory).not.toBe(accountB.profileDirectory);

        // Control 1: default instance keeps its normal login on hostHome.
        const defaultAccount = yield* account("antigravity", hostHome);
        yield* signIn(path.join(hostHome, ".gemini"), 0.5);
        yield* defaultAccount.refresh();
        expect(yield* read(defaultAccount)).toEqual([50]);
        expect(defaultAccount.launches.find((launch) => launch.args[0] === "acp")?.args).toEqual([
          "acp",
        ]);

        // Control 2: genuinely separate custom homes keep their own HOME/.gemini logins.
        const separateA = yield* account("antigravity_sep_a", separateHomeA);
        const separateB = yield* account("antigravity_sep_b", separateHomeB);
        yield* signIn(path.join(separateHomeA, ".gemini"), 0.75);
        yield* signIn(path.join(separateHomeB, ".gemini"), 0.25);
        yield* separateA.refresh();
        yield* separateB.refresh();
        expect(yield* read(separateA)).toEqual([25]);
        expect(yield* read(separateB)).toEqual([75]);
        expect(separateA.launches.find((launch) => launch.args[0] === "acp")?.args).toEqual([
          "acp",
        ]);
        expect(separateB.launches.find((launch) => launch.args[0] === "acp")?.args).toEqual([
          "acp",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("loads the catalog from a saved Google sign-in at startup", () =>
    Effect.gen(function* () {
      for (const cli of [false, true]) {
        const h = yield* makeHarness({
          environment: [{ name: "T3_ACP_REQUIRE_AUTH", value: "1" }],
        });
        if (cli) h.controls.selected = { ...h.first, harnessPath: null };
        yield* h.createSavedSignIn(cli);
        yield* TestClock.adjust("1 second");
        yield* h.nextRelease;
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot).toMatchObject({ status: "ready", auth: { status: "authenticated" } });
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(yield* h.instance.auth!.subscribe("settings").pipe(Stream.runHead)).toMatchObject({
          value: { phase: "idle", interaction: null, flowId: null },
        });
        expect(h.acquisitions).toHaveLength(1);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "leaves an unchecked sign-in alone until the saved file changes",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const finishCheck = yield* Deferred.make<void>();
        // A released lease does not mean the background check has finished cleaning up.
        h.controls.afterRelease = Deferred.await(finishCheck).pipe(Effect.interruptible);
        h.controls.selected = h.signedOut;
        const file = yield* h.createSavedSignIn();
        yield* h.instance.snapshot.refresh;
        yield* h.nextRelease;
        const before = yield* h.instance.snapshot.getSnapshot;
        expect(before).toMatchObject({
          status: "warning",
          auth: { status: "unknown" },
          models: [],
          message: "Antigravity is installed. Google account access is not checked yet.",
        });
        expect(yield* h.instance.auth!.subscribe("settings").pipe(Stream.runHead)).toMatchObject({
          value: { phase: "idle", interaction: null, authorizationUrl: null },
        });
        yield* h.instance.snapshot.refresh;
        yield* TestClock.adjust("2 seconds");
        expect(h.acquisitions).toHaveLength(1);
        h.controls.selected = h.second;
        yield* h.fs.utimes(file, 200, 200);
        yield* h.instance.snapshot.refresh;
        h.controls.afterRelease = Effect.void;
        yield* Deferred.succeed(finishCheck, undefined);
        expect(yield* h.nextRelease).toBe(h.second.version);
        expect((yield* h.instance.snapshot.getSnapshot).auth.status).toBe("authenticated");
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "does not launch the agent without a saved file or for an API key",
    () =>
      Effect.gen(function* () {
        const google = yield* makeHarness();
        const apiKey = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "fixture-api-key" },
        });
        yield* apiKey.createSavedSignIn();
        yield* google.instance.snapshot.refresh;
        yield* apiKey.instance.snapshot.refresh;
        yield* TestClock.adjust("2 seconds");
        expect(google.launches).toEqual([]);
        expect(apiKey.launches).toEqual([]);
        expect(google.acquisitions).toEqual([]);
        expect(apiKey.acquisitions).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("defers the saved sign-in check while a session is starting", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      h.controls.beforeAcquire = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const cwd = yield* h.fs.makeTempDirectoryScoped();
      const threadId = ThreadId.make("antigravity-saved-sign-in-session");
      const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      });
      const startup = yield* h.instance.orchestrationAdapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("antigravity-saved-sign-in-session"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(
          Effect.flatMap((session) =>
            session.ensureThread({ threadId, modelSelection, runtimePolicy }),
          ),
          Effect.forkScoped,
        );
      yield* Deferred.await(started);
      yield* h.createSavedSignIn();
      yield* h.instance.snapshot.refresh;
      yield* TestClock.adjust("2 seconds");
      expect(h.acquisitions).toHaveLength(1);
      expect(h.launches).toEqual([]);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(startup);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("defers the saved sign-in check while a user signs in", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const entered = yield* Deferred.make<void>();
      h.controls.beforeAcquire = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
      );
      const auth = h.instance.auth!;
      const flow = yield* auth.start("settings");
      yield* Deferred.await(entered);
      yield* h.createSavedSignIn();
      yield* h.instance.snapshot.refresh;
      yield* TestClock.adjust("2 seconds");
      expect(h.acquisitions).toHaveLength(1);
      yield* auth.cancel("settings", flow.flowId!);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("gives explicit sign-in priority over a background check", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      h.controls.beforeAcquire = Effect.suspend(() =>
        h.acquisitions.length === 1
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            )
          : Effect.void,
      );
      yield* h.createSavedSignIn();
      yield* h.instance.snapshot.refresh;
      yield* Deferred.await(entered);
      const auth = h.instance.auth!;
      const flow = yield* auth.start("settings");
      expect(flow.phase).toBe("starting");
      yield* Deferred.await(interrupted);
      const finished = yield* auth.subscribe("settings").pipe(
        Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
        Stream.runHead,
      );
      expect(finished).toMatchObject({ value: { flowId: flow.flowId, phase: "succeeded" } });
      expect(h.acquisitions).toHaveLength(2);
      yield* h.assertClosed;
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("opens agy CLI threads in Full access and Auto-accept edits", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const workspace = yield* h.fs.makeTempDirectoryScoped();
      const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };

      // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and T3 answers its requests.
      h.controls.selected = {
        ...(yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" })),
        harnessPath: null,
      };
      for (const runtimeMode of ["full-access", "auto-accept-edits"] as const) {
        const requestsBefore = (yield* h.readRequests).length;
        const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
        const cliPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode,
          interactionMode: "default",
          cwd: workspace,
        });
        const cliSession = yield* h.instance.orchestrationAdapter.openSession({
          threadId: cliThreadId,
          providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
          modelSelection,
          runtimePolicy: cliPolicy,
        });
        yield* cliSession.ensureThread({
          threadId: cliThreadId,
          modelSelection,
          runtimePolicy: cliPolicy,
        });
        expect(h.launches.at(-1)?.args).toEqual(["acp"]);
        expect(h.launches.at(-1)?.path).toBe(h.instancePath);
        expect(
          (yield* h.readRequests)
            .slice(requestsBefore)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "mode",
            )
            .map((request) => request.params?.value),
        ).toEqual(["default"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "reports the missing SOCKS dependency when session creation fails and keeps the catalog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: { details: "python-socks is required to use a SOCKS proxy" },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(
          "Could not refresh Antigravity models. The previous model list is unchanged. Antigravity reported: python-socks is required to use a SOCKS proxy",
        );
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        for (const [name, data] of [
          ["runtime unknown details", { details: `Token refresh failed for ${secret}` }],
          ["runtime object details", { details: { stack: "secret frame", env: { HOME: "/" } } }],
          ["runtime no details", ["python-socks is required to use a SOCKS proxy"]],
        ] as const) {
          h.controls.selected = yield* h.makeExecutable(name, { newSessionErrorData: data });
          const error = yield* h.refresh().pipe(Effect.flip);
          expect(error.detail).toBe(generic);
        }
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "preserves the Node install message when starting a standalone provider",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Install Node.js");
        expect(h.launches).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      ),
  );

  it.effect.skipIf(windowsHost)(
    "refreshes Google health and models without any quota request",
    () =>
      Effect.gen(function* () {
        let requests = 0;
        const h = yield* makeHarness().pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => {
              requests++;
              return Effect.die("Unexpected HTTP request");
            }),
          ),
        );
        // An upgraded installation can already have an agy-owned OAuth profile.
        const acp = h.path.join(h.profileDirectory, "antigravity-acp");
        yield* h.fs.makeDirectory(acp, { recursive: true });
        yield* h.fs.writeFileString(
          h.path.join(acp, "acp_token.json"),
          JSON.stringify({
            client_id: "fixture",
            client_secret: "fixture",
            refresh_token: "fixture",
            project_id: "fixture",
          }),
        );
        // The limits check runs beside the health check and lands on its own.
        const limitsPublished = yield* h.instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
          Stream.runHead,
          Effect.forkScoped,
        );
        // Let the waiter subscribe before the check it waits for.
        yield* Effect.yieldNow;
        yield* h.instance.snapshot.refresh;
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.models.length).toBeGreaterThan(0);
        // The bundled runtime has no `/usage`, so it is never launched to ask.
        const published = yield* Fiber.join(limitsPublished);
        expect(published._tag === "Some" ? published.value.usageLimits : undefined).toMatchObject({
          windows: [],
          unavailable: {
            reason: "unsupported",
            message: "Google doesn't share limits with apps yet",
          },
        });
        expect(h.launches.some((launch) => launch.args.includes("/usage"))).toBe(false);
        expect(requests).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("does not launch a process for a disabled instance", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ enabled: false });
      const snapshot = yield* h.instance.snapshot.refresh;
      expect(snapshot.status).toBe("disabled");
      expect(h.acquisitions).toEqual([]);
      expect(h.launches).toEqual([]);
      expect(yield* h.fs.exists(h.profileDirectory)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("refreshes models after slow process startup", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      h.controls.beforeAcquire = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(ready)),
      );
      const refresh = yield* h.refresh().pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("70 seconds");
      yield* Deferred.succeed(ready, undefined);
      yield* Fiber.join(refresh);
      const snapshot = yield* h.instance.snapshot.getSnapshot;
      expect(snapshot.auth.status).toBe("authenticated");
      expect(snapshot.models.length).toBeGreaterThan(0);
      yield* h.assertClosed;
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "refreshes through the selected executable and personal Google ACP",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const nativeLaunches = h.launches.filter((launch) => launch.harnessPath !== undefined);
        expect(nativeLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        expect(nativeLaunches.map((launch) => launch.harnessPath)).toEqual([
          h.first.harnessPath,
          h.second.harnessPath,
        ]);
        for (const launch of nativeLaunches) {
          expect(launch.args).toEqual(hostPlatform === "linux" ? ["--uid="] : []);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "auth/login",
          "session/new",
          "initialize",
          "auth/login",
          "session/new",
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "authenticates with the configured API key method and labels the account by method",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "fixture-gemini-key" },
        });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth).toMatchObject({
          status: "authenticated",
          type: "gemini-api-key",
          label: "Gemini API key",
        });
        expect(snapshot.models.length).toBeGreaterThan(0);
        const nativeLaunches = h.launches.filter((launch) => launch.harnessPath !== undefined);
        expect(nativeLaunches.map((launch) => launch.geminiApiKey)).toEqual(["fixture-gemini-key"]);
        const requests = yield* h.readRequests;
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["gemini-api-key"]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("reports the missing credential before launching a process", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ config: { authMethod: "gemini-api-key" } });
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toContain("API key");
      expect(h.launches.filter((launch) => launch.harnessPath !== undefined)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "clears account metadata when a text helper needs Google sign-in",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Repair Google login",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("TextGenerationError");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "keeps the shared catalog when an offline resume or refresh returns no model options",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeHarness();
          yield* h.refresh();
          const before = yield* h.instance.snapshot.getSnapshot;
          const requestCount = (yield* h.readRequests).length;
          const threadId = ThreadId.make("thread-offline-resume");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: yield* h.fs.makeTempDirectoryScoped(),
          });
          const resume = (model: string) =>
            h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("session-offline-resume"),
              initialNativeThreadId: "saved-thread",
              runtimePolicy,
              modelSelection: { instanceId: h.instance.instanceId, model },
            });
          const selected = "gemini-test-high";
          expect(before.models.map((model) => model.slug)).toContain(selected);
          h.controls.selected = yield* h.makeExecutable("offline", { omitModelOptions: true });
          yield* resume(selected).pipe(Effect.flip, Effect.scoped);
          expect((yield* h.instance.snapshot.refresh).models).toEqual(before.models);
          yield* h.refresh();
          expect((yield* h.instance.snapshot.getSnapshot).models).toEqual(before.models);

          h.controls.selected = h.first;
          yield* resume(selected).pipe(Effect.scoped);
          h.controls.selected = yield* h.makeExecutable("refusing", { refusesModels: true });
          const removed = yield* resume("gemini-removed").pipe(Effect.flip, Effect.scoped);
          expect(removed).toMatchObject({ cause: { _tag: "AcpModelSelectionError" } });
          const requests = (yield* h.readRequests).slice(requestCount);
          expect(requests.filter((request) => request.params?.configId === "model")).toMatchObject([
            { params: { sessionId: "saved-thread", value: selected } },
            // Its own list may be older than the model, so agy is asked.
            { params: { sessionId: "saved-thread", value: "gemini-removed" } },
          ]);
          expect(requests.some((request) => request.method === "session/prompt")).toBe(false);
        }),
      ),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "gives each process its own temp directory and removes it when the process closes",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const tempRoot = h.directories.runtimeTemp;
        yield* h.refresh();
        yield* h.refresh();
        const directories = h.launches.flatMap((launch) =>
          launch.tempDirectory === undefined ? [] : [launch.tempDirectory],
        );
        expect(directories).toHaveLength(2);
        for (const directory of directories) {
          expect(h.path.dirname(directory)).toBe(tempRoot);
        }
        expect(new Set(directories).size).toBe(2);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        // Older builds unpacked inside the profile.
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("probes through installation resolution without launching a process", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ enabled: true });
      const snapshot = yield* h.instance.snapshot.refresh;
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBe(h.first.version);
      expect(h.launches).toEqual([]);
      expect(h.acquisitions).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const defaults = {
          harnesses: {},
          modelEfforts: {
            "gemini-test-high": { value: "high", pickedAt: 1 },
            "gemini-test-low": { value: "high", pickedAt: 2 },
          },
        };
        const start = (modelSelection: ModelSelection) =>
          Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-thought-" });
              const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
              });
              const session = yield* h.instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  "provider-session-antigravity-thought-level",
                ),
                modelSelection,
                runtimePolicy,
              });
              const providerThread = yield* session.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
              });
              const now = yield* DateTime.now;
              yield* session.startTurn({
                appThread: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("project-antigravity-thought-level"),
                  title: "Antigravity thought level",
                  providerInstanceId: h.instance.instanceId,
                  modelSelection,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: providerThread.id,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
                threadId,
                runId: RunId.make("run-antigravity-thought-level"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
                rootNodeId: NodeId.make("node-antigravity-thought-level"),
                providerThread,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("message-antigravity-thought-level"),
                  text: "Say ok.",
                  attachments: [],
                },
                modelSelection,
                runtimePolicy,
              });
              yield* session.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runDrain,
              );
              const nativeId = providerThread.nativeThreadRef?.nativeId;
              if (!nativeId) {
                return yield* Effect.die("Expected Antigravity session to have a native thread id");
              }
              return nativeId;
            }),
          );

        // The mock agent's second model starts on Medium. Resolve exactly as
        // the turn worker does, then check the ACP requests, not just the UI.
        const pick = (model: string, options?: ModelSelection["options"]) =>
          resolveTurnModelSelection(
            { instanceId: h.instance.instanceId, model, ...(options && { options }) },
            [refreshed],
            defaults,
          )!;
        yield* start(pick("gemini-test-high"));
        const xhighSelection = pick("gemini-test-low", [{ id: "thought_level", value: "xhigh" }]);
        const nativeSessionId = yield* start(xhighSelection);
        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["high", "xhigh"]);
        expect(
          levelOf(applyHarnessDefaults([afterLiveSession], defaults)[0]!, "gemini-test-high"),
        ).toBe("high");

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "t3-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );
});
