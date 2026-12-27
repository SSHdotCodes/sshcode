import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Crypto from "effect/Crypto";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import { DEFAULT_DESKTOP_BACKEND_PORT, findFreePort } from "../backend/DesktopBackendPort.ts";
import * as DesktopServerWatch from "../backend/DesktopServerWatch.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandler.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import { StartupOver } from "./startupFailure.ts";
import * as DesktopRemoteUpdates from "../updates/DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const makeDesktopRunId = Crypto.Crypto.pipe(
  Effect.flatMap((crypto) => crypto.randomUUIDv4()),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedError<DesktopDevelopmentBackendPortRequiredError>()(
  "DesktopDevelopmentBackendPortRequiredError",
  {},
) {
  override get message(): string {
    return "T3CODE_PORT is required in desktop development.";
  }
}

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

/** Ends the start; main.ts says why once everything it began has stopped. */
const failStartup = Effect.fn("desktop.startup.failStartup")(function* <E>(
  stage: string,
  cause: Cause.Cause<E>,
) {
  const state = yield* DesktopState.DesktopState;
  yield* logStartupError("fatal startup error", { stage, message: Cause.pretty(cause) });
  if (yield* Ref.getAndSet(state.quitting, true)) yield* Ref.set(yield* StartupOver, true);
  return yield* Effect.failCause(cause);
});

export const stopAllPoolInstances = Effect.fn("desktop.app.stopAllPoolInstances")(
  function* (): Effect.fn.Return<void, never, DesktopBackendPool.DesktopBackendPool> {
    // Stop every backend in the pool with a timeout to guarantee the quit
    // path makes progress even if a backend hangs during teardown.
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instances = yield* pool.list;
    yield* Effect.forEach(
      instances,
      (instance) => instance.stop({ timeout: DesktopBackendManager.BACKEND_STOP_TIMEOUT }),
      { concurrency: "unbounded" },
    );
  },
);

const bootstrap = (shellEnvironmentFiber: Fiber.Fiber<void> | null) =>
  Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
    const appActivation = yield* DesktopAppActivation.DesktopAppActivation;
    yield* logBootstrapInfo("bootstrap start");

    const settings = yield* desktopSettings.get;
    // The renderer is served from the bundled client (or Vite in development)
    // rather than through the local backend, so the window can open without one.
    const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
    yield* electronProtocol.registerDesktopProtocol({
      scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
      ...(environment.isDevelopment
        ? { targetOrigin: Option.getOrThrow(environment.devServerUrl) }
        : { assetDirectory: environment.clientAssetsDir }),
      clerkFrontendApiHostname: DesktopClerk.desktopClerkFrontendApiHostname,
    });
    yield* installDesktopIpcHandlers();
    yield* logBootstrapInfo("bootstrap ipc handlers registered");
    // Before any window: the preload merges these items before the app reads storage.
    yield* (yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage).load(
      yield* (yield* DesktopAppIdentity.DesktopAppIdentity).resolveUserDataPath,
    );

    yield* snapShot.initialize;
    yield* Deferred.succeed(state.windowsCanOpen, undefined);

    if (!settings.localEnvironmentEnabled) {
      yield* logBootstrapInfo("bootstrap skipping local environment (disabled in settings)");
      if (!(yield* Ref.get(state.quitting))) {
        yield* desktopWindow.createMainIfBackendReady;
      }
      if (shellEnvironmentFiber !== null) {
        yield* Fiber.join(shellEnvironmentFiber);
      }
      return;
    }

    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const primaryBackend = yield* pool.primary;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const wslBackend = yield* DesktopWslBackend.DesktopWslBackend;

    if (environment.isDevelopment && Option.isNone(environment.configuredBackendPort)) {
      return yield* new DesktopDevelopmentBackendPortRequiredError();
    }

    const backendPort = yield* Option.match(environment.configuredBackendPort, {
      onSome: (port) =>
        logBootstrapInfo("using configured backend port", { port }).pipe(Effect.as(port)),
      onNone: () =>
        findFreePort.pipe(
          Effect.tap((port) =>
            logBootstrapInfo("selected backend port via sequential scan", {
              port,
              startPort: DEFAULT_DESKTOP_BACKEND_PORT,
            }),
          ),
        ),
    });

    if (settings.serverExposureMode !== environment.defaultDesktopSettings.serverExposureMode) {
      yield* logBootstrapInfo("bootstrap restoring persisted server exposure mode", {
        mode: settings.serverExposureMode,
      });
    }
    const serverExposureState = yield* serverExposure.configureFromSettings({ port: backendPort });
    const backendConfig = yield* serverExposure.backendConfig;
    yield* logBootstrapInfo("bootstrap resolved backend endpoint", {
      baseUrl: backendConfig.httpBaseUrl.href,
    });
    if (serverExposureState.endpointUrl) {
      yield* logBootstrapInfo("bootstrap enabled network access", {
        endpointUrl: serverExposureState.endpointUrl,
      });
    } else if (
      settings.serverExposureMode === "network-accessible" &&
      serverExposureState.mode === "local-only"
    ) {
      yield* logBootstrapWarning(
        "bootstrap fell back to local-only because no advertised network host was available",
      );
    }

    if (!(yield* Ref.get(state.quitting))) {
      // The main window waits for the primary backend. In wsl-only mode that is
      // the WSL backend, which can be slow to cold-boot — show a "Connecting to
      // WSL" splash immediately so the app feels responsive instead of presenting
      // no window until WSL is ready. (Dual mode opens fast off the Windows
      // primary, so no splash there.)
      if (settings.wslOnly === true && settings.wslBackendEnabled === true) {
        yield* desktopWindow.showConnectingSplash;
      }
      // The renderer needs the configured endpoint to identify its saved list.
      // Only the child process needs the login shell, so the pool waits at spawn.
      yield* primaryBackend.start;
      yield* logBootstrapInfo("bootstrap backend start requested");
      // The renderer is bundled and shows the saved chat list while the server
      // starts, so on macOS the window opens now rather than once it is ready.
      if (
        environment.platform === "darwin" &&
        !environment.isDevelopment &&
        settings.wslOnly !== true &&
        Option.isSome(yield* primaryBackend.currentConfig)
      ) {
        yield* desktopWindow.ensureMain.pipe(
          Effect.tap(() => logBootstrapInfo("main window opened while the backend starts")),
          Effect.catch((error) =>
            logStartupError("early main window failed; it opens once the backend is ready", {
              error,
            }),
          ),
        );
      }
      if (shellEnvironmentFiber !== null) {
        yield* Fiber.join(shellEnvironmentFiber);
      }
      yield* Effect.forkScoped((yield* DesktopServerWatch.DesktopServerWatch).run);
      yield* appActivation.start.pipe(
        Effect.tap(() => logBootstrapInfo("desktop app control socket ready")),
        Effect.catch((error) =>
          logStartupError("desktop app control socket unavailable", { error }),
        ),
      );
      // Bring up the WSL backend if the user previously enabled it. The
      // primary is already starting; reconcile fires off the WSL register
      // in parallel rather than blocking primary readiness on a possibly
      // slow first wsl.exe spawn.
      yield* Effect.forkScoped(wslBackend.reconcile);
    }
  }).pipe(Effect.withSpan("desktop.bootstrap"));

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const linuxUrlHandler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
  const clerk = yield* DesktopClerk.DesktopClerk;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const preReadyElectronOptions = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;

  // On macOS, nothing before spawning the local backend depends on login-shell
  // env vars, so overlap the ~130ms login-shell probe with Electron's own boot
  // (`whenReady`, protocol/IPC registration, settings load, and port scan).
  // Linux still needs XDG_* synchronously before `whenReady` for password-store.
  const shellEnvironmentFiber =
    environment.platform === "darwin"
      ? yield* Effect.forkScoped(shellEnvironment.installIntoProcess)
      : null;
  if (shellEnvironmentFiber === null) {
    yield* shellEnvironment.installIntoProcess;
  }
  const hasCommandLinePasswordStore =
    preReadyElectronOptions.linuxPasswordStoreCommandLine !== null;
  const linuxElectronOptions =
    environment.platform === "linux" && !hasCommandLinePasswordStore
      ? DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess(
          yield* HostProcess.HomeDirectory,
        )
      : preReadyElectronOptions.linux;
  if (linuxElectronOptions !== null && !hasCommandLinePasswordStore) {
    if (
      linuxElectronOptions.passwordStore !== null ||
      preReadyElectronOptions.linux?.passwordStore !== null
    ) {
      yield* electronApp.removeCommandLineSwitch("password-store");
    }
    if (linuxElectronOptions.passwordStore !== null) {
      yield* electronApp.appendCommandLineSwitch(
        "password-store",
        linuxElectronOptions.passwordStore,
      );
    }
  }
  const userDataPath = yield* appIdentity.resolveUserDataPath;
  yield* electronApp.setPath("userData", userDataPath);
  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });
  yield* desktopSettings.load;
  // Before the server starts, which reads this file too and can't start with a damaged one.
  yield* (yield* DesktopClientSettings.DesktopClientSettings).get.pipe(Effect.ignore);

  if (linuxElectronOptions !== null) {
    yield* logStartupInfo("linux password store configured", {
      passwordStore: hasCommandLinePasswordStore
        ? "command-line"
        : (linuxElectronOptions.passwordStore ?? "electron-default"),
      xdgCurrentDesktop: process.env.XDG_CURRENT_DESKTOP ?? null,
      xdgSessionDesktop: process.env.XDG_SESSION_DESKTOP ?? null,
    });
  }

  yield* appIdentity.configure;
  yield* lifecycle.register;
  yield* clerk.configure;

  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => failStartup("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  if (environment.platform === "linux") {
    const selectedBackend = yield* safeStorage.selectedStorageBackend;
    yield* logStartupInfo("safe storage ready", {
      backend: Option.getOrElse(selectedBackend, () => "unknown"),
    });
  }
  yield* appIdentity.configure;
  yield* previewPasskeys.configure;
  yield* applicationMenu.configure;
  yield* updates.configure;
  yield* DesktopRemoteUpdates.listen;
  yield* linuxUrlHandler.register;
  yield* bootstrap(shellEnvironmentFiber).pipe(
    Effect.catchCause((cause) => failStartup("bootstrap", cause)),
  );
}).pipe(Effect.withSpan("desktop.startup"));

const scopedProgram = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;

    yield* Effect.addFinalizer(() =>
      // Stop every backend in the pool, not just the primary. The
      // electronApp.quit() path can race ahead of the layer-scope
      // cascade, so leaving the WSL instance for its parent scope
      // finalizer means it gets hard-killed by the OS instead of
      // receiving SIGTERM + grace.
      stopAllPoolInstances().pipe(
        Effect.ensuring(rendererHistory.shutdown),
        Effect.ensuring(shutdown.markComplete),
      ),
    );

    yield* startup;
    yield* Ref.set(yield* StartupOver, true);
    yield* shutdown.awaitRequest;
    // Before this scope closes, which takes the app's listeners away: while the servers stop, a
    // second Quit must still wait for them, and someone opening the app must still be heard.
    yield* stopAllPoolInstances();
  }),
);

export const program = scopedProgram.pipe(Effect.withSpan("desktop.app"));
