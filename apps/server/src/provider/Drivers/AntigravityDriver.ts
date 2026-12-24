import { createProviderVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import { withAgentDeviceEnvironment } from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { AntigravitySettings, ProviderDriverKind, ProviderSetupError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
} from "@t3tools/shared/nodeRuntime";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import {
  makeAntigravityAuth,
  type AntigravityAuth,
  type AntigravityAuthRuntime,
} from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  antigravityCliUsageEnvironment,
  buildAntigravityAcpSpawnInput,
  buildAntigravityCliLoginCommand,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  resolveAntigravityPeerHomes,
  withAntigravityBrowserShim,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  antigravityCliSessionMode,
  antigravityModelOptions,
  antigravityThinkingConfig,
  antigravityGlobalMcpServers,
  makeAntigravityAcpRuntime,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  retireAntigravityRuntimeTempDirs,
  removeAntigravityCliSessionFiles,
  removeAntigravitySessionFiles,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeAntigravityAdapterV2 } from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAntigravitySideChat } from "../../orchestration-v2/Adapters/AntigravitySideChat.ts";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { ProviderDriverError } from "../Errors.ts";
import { makeAntigravityProvider } from "../AntigravityProvider.ts";
import {
  makeAgyUsageProbe,
  runAgyUsageCommand,
  type AgyUsageRead,
} from "../antigravityCliUsageLimits.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

/** Each instance owns its Google profile. Executable releases are shared by the environment. */
export const AntigravityDriver: ProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv,
  AntigravityUsage.AntigravityUsage
> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  usage: AntigravityUsage.antigravityUsageReader,
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const host = yield* ProviderHost.ProviderHost;
      const selfInvocation = yield* resolveSelfInvocation();
      const installation = yield* AntigravityInstallation.AntigravityInstallation;
      const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const modelCatalog = yield* ModelCatalog.ModelCatalog;
      const currentCatalog = modelCatalog.current(DRIVER);
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      const settings = { ...config, enabled } satisfies AntigravitySettings;
      const auth: AntigravityAuthConfig = {
        authMethod: settings.authMethod,
        apiKey: settings.apiKey,
        gcpProject: settings.gcpProject,
        gcpLocation: settings.gcpLocation,
      };
      const authConfigIssue = antigravityAuthConfigIssue(auth);
      const processEnvironment = yield* mergeProviderInstanceEnvironment(environment);
      const userHome = resolveAntigravityUserHome(
        yield* HostProcess.Platform,
        processEnvironment,
        yield* HostProcess.HomeDirectory,
      );
      const configuredInstances = yield* host.settings.get.pipe(
        Effect.map((current) => current.providerInstances),
        Effect.orElseSucceed(() => undefined),
      );
      const peerHomes = yield* resolveAntigravityPeerHomes(instanceId, configuredInstances);
      const directories = yield* resolveAntigravityInstanceDirectories(
        host.paths.stateDir,
        instanceId,
        userHome,
        { peerHomes },
      ).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Could not resolve the Antigravity profile directory.",
              cause,
            }),
        ),
      );
      const { profile: profileDirectory, cliDataDirectory, privateCli } = directories;
      const cliSignIn = path.join(cliDataDirectory, "antigravity-oauth-token");
      // No process of this instance exists yet, so every runtime temp
      // directory it owns is an orphan from a killed server. Older builds
      // unpacked inside the profile.
      for (const directory of [
        directories.runtimeTemp,
        path.join(profileDirectory, "antigravity-acp", "tmp"),
      ]) {
        const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        yield* Effect.forkScoped(removeRetired);
      }
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const resolveMaintenance = (options?: { readonly fresh?: boolean }) =>
        installation.maintenance(settings.binaryPath, processEnvironment, options);
      const classifyModels = (draft: ServerProviderDraft) =>
        currentCatalog.pipe(
          Effect.map((catalog) => stampIdentity(ModelCatalog.applyModelCatalog(draft, catalog))),
          Effect.flatMap((snapshot) =>
            Effect.gen(function* () {
              if (
                !snapshot.enabled ||
                !snapshot.installed ||
                !(yield* host.settings.get.pipe(
                  Effect.map((settings) => settings.enableProviderUpdateChecks !== false),
                  Effect.orElseSucceed(() => false),
                ))
              )
                return snapshot;
              const capabilities = yield* resolveMaintenance();
              return {
                ...snapshot,
                versionAdvisory: createProviderVersionAdvisory({
                  driver: DRIVER,
                  currentVersion: snapshot.version,
                  latestVersion: capabilities.latestVersion ?? null,
                  checkedAt: snapshot.checkedAt,
                  maintenanceCapabilities: capabilities,
                }),
              };
            }),
          ),
        );

      const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
        input: Omit<AntigravityAcpRuntimeInput, "spawn" | "childProcessSpawner">,
        disposable = false,
      ): Effect.fn.Return<
        AcpSessionRuntime.AcpSessionRuntime["Service"] & AntigravityAuthRuntime,
        AcpErrors.AcpError | ProviderSetupError,
        Scope.Scope
      > {
        if (authConfigIssue !== null) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "configure",
            detail: authConfigIssue,
          });
        }
        const executable = yield* installation
          .acquire(settings.binaryPath, processEnvironment)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "resolve",
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
        const profile = yield* prepareAntigravityProfile({
          profileDirectory,
          baseEnv: processEnvironment,
          auth,
          userHome,
          tempDirectory: directories.runtimeTemp,
          stateDir: host.paths.stateDir,
          cwd: input.cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError((cause) =>
            isNodeRuntimeUnavailableError(cause.cause)
              ? new ProviderSetupError({
                  instanceId,
                  operation: "start",
                  detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                  cause,
                })
              : cause,
          ),
        );
        // Each process unpacks into its own directory that dies with the
        // runtime scope, after the child is killed. A shared directory would
        // let one session's teardown delete files a sibling still reads.
        // Removal is best effort: a handle can outlive the kill on Windows,
        // and the sweep on the next driver start reclaims what is left.
        const runtimeTempDirectory = yield* Effect.acquireRelease(
          fileSystem
            .makeTempDirectory({
              directory:
                input.processEnvironment?.TMPDIR ??
                (environment.some((variable) => variable.name === "TMPDIR")
                  ? processEnvironment.TMPDIR
                  : undefined) ??
                profile.tempDirectory,
              prefix: "run-",
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSetupError({
                    instanceId,
                    operation: "start",
                    detail: "Could not create an Antigravity runtime temp directory.",
                    cause,
                  }),
              ),
            ),
          (directory) =>
            fileSystem
              .remove(directory, { recursive: true, force: true })
              .pipe(
                Effect.catch(() =>
                  Effect.logWarning("Could not remove an Antigravity runtime temp directory."),
                ),
              ),
        );
        const spawn = buildAntigravityAcpSpawnInput({
          installation: executable,
          privateCli,
          profile,
          cwd: input.cwd,
          baseEnv: withAgentDeviceEnvironment(
            { ...processEnvironment, ...input.processEnvironment },
            input,
          ),
          auth,
          runtimeTempDirectory,
        });
        const tempDirectory =
          input.processEnvironment?.TMPDIR ??
          (environment.some((variable) => variable.name === "TMPDIR")
            ? processEnvironment.TMPDIR
            : undefined);
        const configuredSpawn =
          tempDirectory === undefined
            ? spawn
            : {
                ...spawn,
                env: {
                  ...spawn.env,
                  TMPDIR: tempDirectory,
                  TMP: tempDirectory,
                  TEMP: tempDirectory,
                },
              };
        const globalMcpServers = disposable
          ? []
          : yield* fileSystem
              .readFileString(path.join(userHome, ".gemini", "config", "mcp_config.json"))
              .pipe(
                Effect.map(antigravityGlobalMcpServers),
                Effect.orElseSucceed(() => []),
              );
        const isCliSignIn =
          disposable && input.onAuthorizationUrl !== undefined && executable.harnessPath === null;
        const startRuntime = makeAntigravityAcpRuntime({
          globalMcpServers,
          runtimeVersion: executable.version,
          ...input,
          authMethod: auth.authMethod,
          childProcessSpawner: spawner,
          spawn: isCliSignIn
            ? yield* withAntigravityBrowserShim(
                configuredSpawn,
                profile,
                runtimeTempDirectory,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )
            : configuredSpawn,
        }).pipe(Effect.provideService(Crypto.Crypto, crypto));
        // Terminal login reuses the workspace and launch environment after ACP stops.
        const processScope = isCliSignIn ? yield* Scope.fork(yield* Scope.Scope) : undefined;
        const runtime = yield* processScope
          ? startRuntime.pipe(Effect.provideService(Scope.Scope, processScope))
          : startRuntime;
        return {
          ...runtime,
          ...(processScope
            ? {
                terminalLogin: {
                  ...buildAntigravityCliLoginCommand(configuredSpawn),
                  stopAcp: Scope.close(processScope, Exit.void),
                },
              }
            : {}),
          ...(executable.harnessPath === null
            ? { setMode: (modeId: string) => runtime.setMode(antigravityCliSessionMode(modeId)) }
            : {}),
          start: () =>
            runtime
              .start()
              .pipe(
                Effect.tapError((cause): Effect.Effect<void> =>
                  !disposable && isAntigravitySignInRequiredError(cause)
                    ? provider.onAuthRequired
                    : Effect.void,
                ),
              ),
        };
      });

      const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
        input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
      ) {
        const cwd = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
          .pipe(
            Effect.mapError(
              () =>
                new ProviderSetupError({
                  instanceId,
                  operation: "start",
                  detail: "Could not create an Antigravity setup workspace.",
                }),
            ),
          );
        let sessionId: string | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.all(
            [
              removeAntigravityCliSessionFiles({
                dataDirectory: cliDataDirectory,
                sessionId,
              }),
              removeAntigravitySessionFiles({
                profileDirectory,
                sessionId,
                cwd,
              }),
            ],
            { discard: true },
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
        );
        const runtime = yield* makeRuntime(
          {
            cwd,
            mcpServers: [],
            ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
          },
          true,
        );
        return {
          ...runtime,
          start: () =>
            runtime.start().pipe(
              Effect.tap((started) =>
                Effect.sync(() => {
                  sessionId = started.sessionId;
                }),
              ),
            ),
        };
      });

      const publishCatalog = (
        started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
        runtime: Pick<
          AcpSessionRuntime.AcpSessionRuntime["Service"],
          "getEvents" | "drainEvents" | "setModel"
        >,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* provider.onSessionStarted(started);
          yield* authFlow.onSignedInElsewhere;
          const commandsAdvertised = yield* Deferred.make<void>();
          yield* Stream.runForEach(runtime.getEvents(), (event) => {
            if (event._tag === "EventStreamBarrier") {
              return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
            }
            if (event._tag === "ConfigOptionsUpdated") {
              return provider.onConfigOptionsUpdated(event.configOptions, {
                fromCatalogProbe: true,
              });
            }
            return event._tag === "AvailableCommandsUpdated"
              ? provider
                  .onAvailableCommands(event.availableCommands)
                  .pipe(
                    Effect.andThen(Deferred.succeed(commandsAdvertised, undefined)),
                    Effect.asVoid,
                  )
              : Effect.void;
          }).pipe(Effect.forkScoped);
          // Thinking levels differ per model and are reported only for the selected one.
          const configOptions = started.sessionSetupResult.configOptions ?? [];
          const current = configOptions.find((option) => option.id === "model")?.currentValue;
          if (
            antigravityThinkingConfig(configOptions) !== undefined &&
            typeof current === "string"
          ) {
            for (const model of [...antigravityModelOptions(configOptions), { value: current }]) {
              yield* runtime.setModel(model.value).pipe(Effect.ignore);
            }
          }
          yield* Deferred.await(commandsAdvertised).pipe(Effect.timeoutOption("2 seconds"));
          yield* runtime.drainEvents;
        }).pipe(Effect.scoped);

      const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
        instanceId,
        makeRuntime: makeDisposableRuntime,
        onAuthenticated: publishCatalog,
        onSignedOut: Effect.suspend(() => provider.onSignedOut),
        usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      });

      // Kick the TTL-gated manifest refresh alongside the health check, as
      // Codex and Claude do. Without it an environment that only runs
      // Antigravity would keep classifying against a stale disk cache.
      // The probe must not spawn. The agent is a PyInstaller one-file bundle
      // that unpacks about 1 GB per launch, and the health check runs every
      // minute. Resolving the install on disk is enough to report installed
      // and version. The response below is synthetic: only agentInfo.version
      // is read from it. Sessions and manual refreshes still spawn.
      const probe = Effect.gen(function* () {
        yield* modelCatalog.refreshInBackground;
        if (authConfigIssue !== null) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "configure",
            detail: authConfigIssue,
          });
        }
        const executable = yield* installation
          .resolve(settings.binaryPath, processEnvironment)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "resolve",
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {} },
          },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
          agentInfo: {
            name: "antigravity-acp",
            title: "Google Antigravity",
            version: executable.version ?? "unknown",
          },
        };
      });

      // Only agy supports /usage. The original ACP server unpacks about 1 GB per
      // launch and has no usage command, so never run it for limits.
      const readCliUsage: Effect.Effect<AgyUsageRead> = Effect.gen(function* () {
        if (authConfigIssue !== null) return { _tag: "Failed" } as const;
        const executable = yield* installation.resolve(settings.binaryPath, processEnvironment);
        if (executable.harnessPath !== null) return { _tag: "Unsupported" } as const;
        if (privateCli && !(yield* fileSystem.exists(cliSignIn))) {
          return { _tag: "SignInRequired" } as const;
        }
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-usage-" });
        const profile = yield* prepareAntigravityProfile({
          profileDirectory,
          baseEnv: processEnvironment,
          auth,
          userHome,
          tempDirectory: directories.runtimeTemp,
          stateDir: host.paths.stateDir,
          cwd,
        });
        const spawn = buildAntigravityAcpSpawnInput({
          installation: executable,
          privateCli,
          profile,
          cwd,
          baseEnv: processEnvironment,
          auth,
        });
        return yield* runAgyUsageCommand({
          executablePath: spawn.command,
          cwd,
          env: privateCli ? yield* antigravityCliUsageEnvironment(profile, spawn.env) : spawn.env,
        });
      }).pipe(
        Effect.scoped,
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.catch(() => Effect.succeed({ _tag: "Failed" } as const)),
      );
      const usageProbe = yield* makeAgyUsageProbe({
        read: readCliUsage,
        mayRunInBackground: Effect.all([
          host.shouldRunBackgroundWork({ type: "provider-status" }),
          host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
        ]).pipe(Effect.map(([generic, instance]) => generic || instance)),
      });

      // The managed release can be either the original ACP server or agy.
      // Resolve it before publishing status so an old login cannot restore shared limits.
      const googleRuntime =
        enabled && antigravityAuthUsesBrowser(auth.authMethod)
          ? yield* installation
              .resolve(settings.binaryPath, processEnvironment)
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      let confirmSavedSignIn = Effect.void;
      const provider = yield* makeAntigravityProvider(settings, {
        stampIdentity: classifyModels,
        resolveMaintenance,
        probe,
        auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
        onUncheckedGoogleSignIn: Effect.suspend(() => confirmSavedSignIn),
        ...(googleRuntime?.harnessPath ? {} : { usageLimits: usageProbe }),
        supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => false),
        ),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Could not prepare the Antigravity provider status.",
              cause,
            }),
        ),
      );
      if (enabled && antigravityAuthUsesBrowser(auth.authMethod)) {
        if (
          privateCli &&
          googleRuntime?.harnessPath === null &&
          !(yield* fileSystem.exists(cliSignIn).pipe(Effect.orElseSucceed(() => false)))
        ) {
          yield* provider.onAuthRequired;
        }
        const attemptedVersions = new Map<string, number>();
        confirmSavedSignIn = authFlow.confirmSavedSignIn(
          Effect.gen(function* () {
            if (!(yield* provider.hasUncheckedGoogleSignIn)) return;
            const executable = yield* installation.resolve(settings.binaryPath, processEnvironment);
            const savedFile =
              executable.harnessPath === null
                ? cliSignIn
                : path.join(profileDirectory, "antigravity-acp", "acp_token.json");
            const info = yield* fileSystem.stat(savedFile).pipe(Effect.option);
            if (
              Option.isNone(info) ||
              info.value.type !== "File" ||
              Option.isNone(info.value.mtime)
            )
              return;
            const version = info.value.mtime.value.getTime();
            if (attemptedVersions.get(savedFile) === version) return;
            attemptedVersions.set(savedFile, version);
            const runtime = yield* makeDisposableRuntime({});
            const started = yield* runtime.start();
            yield* publishCatalog(started, runtime);
          }),
        );
        yield* provider.checkAvailability.pipe(Effect.delay("1 second"), Effect.forkScoped);
      }
      const defaultModel = currentCatalog.pipe(Effect.map((catalog) => catalog?.defaultChatModel));
      const orchestrationAdapter = yield* makeAntigravityAdapterV2({
        mediaSpawner: spawner,
        instanceId,
        selfInvocation,
        makeRuntime,
        withProcess: authFlow.withProcess,
        defaultModel,
        childWorkDirectories: [path.join(profileDirectory, "antigravity-acp"), cliDataDirectory],
        onSessionStarted: (started, cwd, session) =>
          provider
            .onSessionStarted(started, cwd, session)
            .pipe(Effect.andThen(authFlow.onSignedInElsewhere)),
        // A thread session's commands belong to its workspace, which the composer reads first.
        onSessionEvent: (event, cwd) => {
          if (event._tag === "ConfigOptionsUpdated") {
            return provider.onConfigOptionsUpdated(event.configOptions);
          }
          return event._tag === "AvailableCommandsUpdated"
            ? provider.onAvailableCommands(event.availableCommands, cwd)
            : Effect.void;
        },
        continuationRequests,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: loggers.native,
            provider: DRIVER,
            threadId,
          }),
      });
      // agy's `/btw` exists only in its terminal UI, so side questions get their own process.
      const openSideChat = yield* makeAntigravitySideChat({
        makeRuntime,
        withProcess: authFlow.withProcess,
        defaultModel,
        profileDirectory,
        cliDataDirectory,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const textGeneration = yield* makeAntigravityTextGeneration({
        profileDirectory,
        cliDataDirectory,
        defaultModel,
        withProcess: authFlow.withProcess,
        makeRuntime: (cwd) =>
          makeRuntime({
            cwd,
            mcpServers: [],
          }),
      });

      const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
        function* () {
          const processScope = yield* Scope.make();
          yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
          yield* authFlow
            .withProcess(
              Scope.close(processScope, Exit.void),
              Effect.gen(function* () {
                const runtime = yield* makeDisposableRuntime({});
                const started = yield* runtime.start();
                yield* publishCatalog(started, runtime);
              }),
            )
            .pipe(Effect.provideService(Scope.Scope, processScope));
        },
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: "90 seconds",
          orElse: () =>
            Effect.fail(
              new ProviderDriverError({
                driver: DRIVER,
                instanceId,
                detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
              }),
            ),
        }),
        Effect.tapError((cause) =>
          isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void,
        ),
        Effect.mapError((cause) =>
          cause._tag === "ProviderDriverError"
            ? cause
            : new ProviderDriverError({
                driver: DRIVER,
                instanceId,
                detail: isAntigravitySignInRequiredError(cause)
                  ? "Sign in to Antigravity in provider settings before refreshing models."
                  : cause._tag === "ProviderSetupError" &&
                      (cause.operation === "configure" ||
                        cause.operation === "resolve" ||
                        cause.operation === "start")
                    ? cause.detail
                    : refreshFailureDetail(cause),
                cause,
              }),
        ),
      );

      return {
        instanceId,
        driverKind: DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot: provider.snapshot,
        snapshotForCwd: (cwd) =>
          !enabled
            ? provider.snapshot.getSnapshot
            : discoverAntigravitySkills({ cwd, userHome, profileDirectory }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER,
                      instanceId,
                      detail: "Could not read Antigravity workspace skills.",
                      cause,
                    }),
                ),
              ),
        orchestrationAdapter: { ...orchestrationAdapter, openSideChat },
        textGeneration,
        auth: authFlow.controller,
        refreshModels,
      } satisfies ProviderInstance;
    }),
};
