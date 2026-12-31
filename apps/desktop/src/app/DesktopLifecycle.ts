import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import { openChatWindows } from "../electron/chatWindows.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopState from "./DesktopState.ts";
import {
  confirmWorkflowLoss,
  flushRendererStorage,
  flushRendererStorageNow,
} from "./rendererStorage.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

export class DesktopLifecycleRelaunchError extends Schema.TaggedError<DesktopLifecycleRelaunchError>()(
  "DesktopLifecycleRelaunchError",
  {
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop relaunch failed for reason "${this.reason}".`;
  }
}

export type DesktopLifecycleRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow;

/**
 * @effect-expect-leaking DesktopEnvironment | DesktopShutdown | DesktopState | DesktopWindow | ElectronApp | ElectronDialog | ElectronTheme | ElectronWindow
 */
export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    readonly relaunch: (
      reason: string,
      restoreOnCancel?: Effect.Effect<void, Error>,
    ) => Effect.Effect<void, never, DesktopLifecycleRuntimeServices>;
    readonly register: Effect.Effect<void, never, Scope.Scope | DesktopLifecycleRuntimeServices>;
    readonly whenReady: Effect.Effect<
      void,
      ElectronApp.ElectronAppWhenReadyError,
      Scope.Scope | DesktopLifecycleRuntimeServices
    >;
  }
>()("@t3tools/desktop/app/DesktopLifecycle") {}

const { logInfo: logLifecycleInfo, logError: logLifecycleError } =
  makeComponentLogger("desktop-lifecycle");

function addScopedListener<Args extends ReadonlyArray<unknown>>(
  target: unknown,
  eventName: string,
  listener: (...args: Args) => void,
): Effect.Effect<void, never, Scope.Scope> {
  const eventTarget = target as {
    on: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
  };
  const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      eventTarget.on(eventName, untypedListener);
    }),
    () =>
      Effect.sync(() => {
        eventTarget.removeListener(eventName, untypedListener);
      }),
  ).pipe(Effect.asVoid);
}

/** The app windows of which `step` says that something is not saved. */
const unsavedWindows = Effect.fnUntraced(function* (
  step: (window: Electron.BrowserWindow) => Effect.Effect<boolean>,
) {
  const mainWindow = yield* (yield* ElectronWindow.ElectronWindow).main;
  return yield* Effect.filter([...Option.toArray(mainWindow), ...openChatWindows()], step, {
    concurrency: "unbounded",
  });
});

/** Has the page of every app window write what it still holds. */
export const flushWindowStorage = Effect.fn("desktop.flushWindowStorage")(function* (
  automatic = false,
) {
  const unsaved = yield* unsavedWindows((window) => flushRendererStorage(window, automatic));
  if (unsaved.length) return true;
  // While one page still saved, the owner could go on in it or in another window.
  const lookAgain = unsavedWindows((window) => flushRendererStorageNow(window, automatic));
  const changed = yield* lookAgain;
  if (!changed.length || automatic) return changed.length > 0;
  const left = yield* Effect.filter(
    changed,
    (window) => flushRendererStorage(window, automatic, true),
    { concurrency: "unbounded" },
  );
  return left.length > 0 || (yield* lookAgain).length > 0;
});

// A quit nobody watches, such as a restart, must end too. Longer than the servers' stop budget and
// than the time after which a repeated Quit ends it.
const SHUTDOWN_LIMIT = Duration.seconds(30);

/** Every way out of the app: save what the windows still hold, close them, then stop the servers. */
const requestDesktopShutdownAndWait = Effect.fn("desktop.lifecycle.requestShutdownAndWait")(
  function* (quit: QuitState, leaving?: "quit" | "restart") {
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const state = yield* DesktopState.DesktopState;
    (yield* Ref.getAndSet(state.workflowQuestion, null))?.dismiss();
    yield* desktopWindow.flushMainWindowBounds;
    const unsaved = yield* flushWindowStorage();
    if (leaving && unsaved) {
      DesktopState.showPendingQuitWindows(state);
      const owner = Option.getOrUndefined(yield* electronWindow.main);
      const dialog = yield* ElectronDialog.ElectronDialog;
      if (owner) yield* desktopWindow.activate.pipe(Effect.ignoreCause);
      if (
        owner &&
        !(yield* confirmWorkflowLoss(owner, dialog, state, leaving, quit.signal)) &&
        !(yield* Deferred.isDone(quit.signal))
      ) {
        yield* Ref.set(state.quitting, false);
        yield* Ref.set(state.openedWhileQuitting, false);
        quit.phase = "running";
        DesktopState.restorePendingQuitWindows(state);
        return false;
      }
    }
    if (quit.phase === "asking") {
      yield* Ref.set(state.openedWhileQuitting, false);
      yield* startWaitingForShutdown(quit);
    }
    // The question was on one window. Words typed in another meanwhile are saved as well.
    if (unsaved) yield* unsavedWindows((window) => flushRendererStorageNow(window));
    yield* electronWindow.destroyAll.pipe(
      Effect.catchCause((cause) =>
        logLifecycleError("failed to destroy windows before shutdown", { cause }),
      ),
    );
    // Usually all are destroyed. Restore any that survived a failed close.
    DesktopState.restorePendingQuitWindows(state);
    yield* shutdown.request;
    const stopped = yield* shutdown.awaitComplete.pipe(Effect.timeoutOption(SHUTDOWN_LIMIT));
    if (Option.isNone(stopped)) {
      yield* logLifecycleError("desktop shutdown stalled; going on without it");
    }
    return true;
  },
);

const relaunchSelf = Effect.gen(function* () {
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.relaunch({ execPath: process.execPath, args: process.argv.slice(1) });
});

/** At the end of a quit: brings the app back when someone opened it in the meantime. */
const reopenIfAsked = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.isDevelopment || !(yield* Ref.get(state.openedWhileQuitting))) return;
  yield* logLifecycleInfo("opened again while quitting; starting again");
  yield* relaunchSelf;
});

interface QuitState {
  phase: "running" | "asking" | "waiting" | "allowed";
  readonly signal: Deferred.Deferred<void>;
  /** Null until the first moment of a quit is on the clock. */
  waitingSinceNanos: bigint | null;
  /** Asked for while an update was on its way out, after so many answers to keep working. */
  afterUpdate: { readonly kept: number; sinceNanos: bigint } | null;
}

// Longer than a backend's stop budget (SIGTERM, 5s grace, SIGKILL, 1s wait),
// so a double Cmd-Q at the start of a normal quit cannot cut the backend stop
// short and orphan it.
const SHUTDOWN_STALL_THRESHOLD = Duration.seconds(10);

const startWaitingForShutdown = Effect.fn("desktop.lifecycle.startWaitingForShutdown")(function* (
  quit: QuitState,
  phase: "asking" | "waiting" = "waiting",
) {
  quit.phase = phase;
  quit.waitingSinceNanos = yield* Clock.monotonicTimeNanos;
});

// While a quit waits on shutdown, `quitting` makes activation open nothing. If
// that shutdown stalls, a repeated Quit or SIGTERM is the user's only way out
// short of SIGKILL.
const exitIfShutdownStalled = Effect.fn("desktop.lifecycle.exitIfShutdownStalled")(function* (
  sinceNanos: bigint | null,
  source: string,
  limit = SHUTDOWN_STALL_THRESHOLD,
) {
  const now = yield* Clock.monotonicTimeNanos;
  const pendingMs = Number((now - (sinceNanos ?? now)) / 1_000_000n);
  if (pendingMs < Duration.toMillis(limit)) {
    yield* logLifecycleInfo("quit already in progress", { source, pendingMs });
    return;
  }
  yield* logLifecycleError("desktop shutdown stalled; exiting without it", { source, pendingMs });
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.exit(0);
});

/**
 * An update that leaves stands for this quit too, and asks first if a drawing changed meanwhile.
 * If it is put off or fails, the quit still happens, unless the owner chose to keep working.
 */
const quitAfterUpdate = Effect.fn("desktop.lifecycle.quitAfterUpdate")(function* (
  quit: QuitState,
  source: string,
) {
  const electronApp = yield* ElectronApp.ElectronApp;
  const state = yield* DesktopState.DesktopState;
  const kept = yield* Ref.get(state.keptWorking);
  if (quit.afterUpdate?.kept === kept) {
    // An update that hangs must not hold on to the app. It writes its own files and stops the
    // servers first, so it gets as long as a whole shutdown.
    if (!(yield* Ref.get(state.workflowQuestion)))
      yield* exitIfShutdownStalled(quit.afterUpdate.sinceNanos, source, SHUTDOWN_LIMIT);
    return;
  }
  const waiting = { kept, sinceNanos: yield* Clock.monotonicTimeNanos };
  quit.afterUpdate = waiting;
  while ((yield* Ref.get(state.preparingUpdate)) || (yield* Ref.get(state.quitting))) {
    yield* Effect.sleep("100 millis");
    // Asked for again after an answer to keep working.
    if (quit.afterUpdate !== waiting) return;
    // The question may take its time.
    if (yield* Ref.get(state.workflowQuestion))
      waiting.sinceNanos = yield* Clock.monotonicTimeNanos;
  }
  quit.afterUpdate = null;
  if (kept === (yield* Ref.get(state.keptWorking))) yield* electronApp.quit;
});

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(effect: Effect.Effect<A, E, DesktopLifecycleRuntimeServices>) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "allowed") {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received");
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  // A second quit is not an answer: while the question is up it never gets here.
  if (quit.phase !== "running") {
    void runEffect(exitIfShutdownStalled(quit.waitingSinceNanos, "before-quit"));
    return;
  }
  quit.phase = "asking";
  quit.waitingSinceNanos = null;
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      yield* startWaitingForShutdown(quit, "asking");
      const installing = yield* Ref.getAndSet(state.quitting, true);
      yield* logLifecycleInfo("before-quit received");
      if (!(yield* requestDesktopShutdownAndWait(quit, installing ? undefined : "quit"))) return;
      // An update that is being installed opens the app itself.
      if (!installing) yield* reopenIfAsked;
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  ).finally(() => {
    if (quit.phase === "running") return;
    quit.phase = "allowed";
    void runEffect(
      Effect.gen(function* () {
        const electronApp = yield* ElectronApp.ElectronApp;
        yield* electronApp.quit;
      }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
    );
  });
}

function quitFromSignal(
  signal: "SIGINT" | "SIGTERM",
  runEffect: <A, E>(effect: Effect.Effect<A, E, DesktopLifecycleRuntimeServices>) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "asking") {
    // Answers the question. Without one on screen the windows may hang, so a repeated signal counts.
    Deferred.doneUnsafe(quit.signal, Effect.void);
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        if (!(yield* Ref.get(state.workflowQuestion)))
          yield* exitIfShutdownStalled(quit.waitingSinceNanos, signal);
      }),
    );
    return;
  }
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit.waitingSinceNanos, signal));
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const state = yield* DesktopState.DesktopState;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return yield* quitAfterUpdate(quit, signal);
      yield* startWaitingForShutdown(quit, "asking");
      yield* logLifecycleInfo("process signal received", { signal });
      if (!(yield* requestDesktopShutdownAndWait(quit, "quit"))) return;
      yield* reopenIfAsked;
      quit.phase = "allowed";
      yield* electronApp.quit;
    }).pipe(Effect.withSpan("desktop.lifecycle.processSignal")),
  );
}

const make = (quit: QuitState): DesktopLifecycle["Service"] => ({
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason, restoreOnCancel) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronDialog = yield* ElectronDialog.ElectronDialog;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    const restore = (restoreOnCancel ?? Effect.void).pipe(
      Effect.catchCause((cause) =>
        logLifecycleError("could not restore the previous setting", { cause }).pipe(
          Effect.andThen(
            electronDialog.showErrorBox(
              "SSHCode couldn't restore the previous setting",
              "Check the setting before restarting.",
            ),
          ),
        ),
      ),
    );
    const leaving = Effect.gen(function* () {
      const question = yield* Ref.get(state.workflowQuestion);
      return (
        quit.phase !== "running" ||
        (question !== null && question.leaving !== "reload") ||
        (yield* Ref.get(state.quitting))
      );
    });
    // Another way out was first. It applies the new setting too, unless the owner keeps working.
    const restoreIfStaying = Effect.gen(function* () {
      let free = 0;
      // Twice in a row: an answered question and the exit it allows are two steps.
      while (free < 2) {
        if (quit.phase === "waiting" || quit.phase === "allowed") return;
        yield* Effect.sleep("100 millis");
        free = (yield* leaving) ? 0 : free + 1;
      }
      yield* restore;
    });
    const restart = Effect.gen(function* () {
      yield* Effect.yieldNow;
      if ((yield* leaving) || (yield* Ref.getAndSet(state.quitting, true)))
        return yield* restoreIfStaying;
      yield* startWaitingForShutdown(quit, "asking");
      if (!(yield* requestDesktopShutdownAndWait(quit, "restart"))) return yield* restore;
      if (yield* Deferred.isDone(quit.signal)) {
        // The next start applies the new setting, as the restart would have.
        quit.phase = "allowed";
        yield* electronApp.quit;
        return;
      }
      if (environment.isDevelopment) {
        yield* electronApp.exit(75);
        return;
      }
      yield* relaunchSelf;
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        // The windows are gone by now, so staying would leave an app without any. A new
        // setting stays: the next start applies it.
        return logLifecycleError(error.message, { error }).pipe(
          Effect.andThen(
            electronDialog.showErrorBox("SSHCode couldn't restart", "Please open it again."),
          ),
          Effect.andThen(electronApp.exit(1)),
        );
      }),
    );
    // A caller with a pending setting holds its write permit until we restore or leave.
    if (restoreOnCancel) return yield* restart;
    yield* Effect.forkDetach(restart);
  }),
  register: Effect.gen(function* () {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const context = yield* Effect.context<DesktopLifecycleRuntimeServices>();
    const runEffect = Effect.runPromiseWith(context);
    yield* electronTheme.onUpdated(() => {
      void runEffect(
        desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
      );
    });
    yield* electronApp.onBeforeQuitForUpdate(() => {
      // Electron's updater owns the remaining quit/install/relaunch sequence.
      // Cancelling the following app "before-quit" event breaks that sequence,
      // most visibly on macOS where the native updater performs the relaunch.
      quit.phase = "allowed";
      // This event is synchronous and the updater's quit proceeds as soon as
      // the listener returns, so a forked destroyAll would race the quit
      // and windows could still be open when the process exits (visible on
      // macOS). Destroy them inline.
      Effect.runSyncWith(context)(
        electronWindow.destroyAll.pipe(
          Effect.andThen(logLifecycleInfo("allowing updater-controlled quit")),
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before updater quit", { cause }),
          ),
          Effect.withSpan("desktop.lifecycle.beforeQuitForUpdate"),
        ),
      );
    });
    const state = yield* DesktopState.DesktopState;
    yield* electronApp.on("before-quit", (event: Electron.Event) => {
      // Repeated Quit leaves its own question alone. The final quit must always go through.
      if (quit.phase === "asking" && Ref.getUnsafe(state.workflowQuestion))
        return event.preventDefault();
      if (quit.phase === "running" && Ref.getUnsafe(state.preparingUpdate)) {
        event.preventDefault();
        void runEffect(quitAfterUpdate(quit, "before-quit"));
        return;
      }
      handleBeforeQuit(event, runEffect, quit);
    });
    yield* electronApp.on("activate", () => {
      const question = Ref.getUnsafe(state.workflowQuestion);
      if (question && question.leaving !== "reload") {
        void runEffect(desktopWindow.activate.pipe(Effect.ignoreCause));
        return;
      }
      if (quit.phase === "asking") return;
      void runEffect(
        Effect.gen(function* () {
          if (yield* Ref.get(state.quitting)) {
            return yield* Ref.set(state.openedWhileQuitting, true);
          }
          // The Dock icon and a clicked alert end up here. They lead back to the window used last,
          // or to the main one when it is closed and nothing else would open it again.
          const main = yield* electronWindow.main;
          if (Option.isSome(main) && (yield* desktopWindow.chatWindows.revealLastUsed)) return;
          yield* desktopWindow.activate;
        }).pipe(Effect.withSpan("desktop.lifecycle.activate")),
      );
    });
    yield* electronApp.on("window-all-closed", () => {
      void runEffect(
        Effect.gen(function* () {
          const app = yield* ElectronApp.ElectronApp;
          if (environment.platform !== "darwin" && !(yield* Ref.get(state.quitting))) {
            yield* app.quit;
          }
        }).pipe(Effect.withSpan("desktop.lifecycle.windowAllClosed")),
      );
    });
  }).pipe(Effect.withSpan("desktop.lifecycle.register")),
  whenReady: Effect.gen(function* () {
    // On macOS Electron replaces earlier signal handlers during startup. After
    // the first signal its default handler would kill the app on the next one.
    yield* (yield* ElectronApp.ElectronApp).whenReady;
    if ((yield* DesktopEnvironment.DesktopEnvironment).platform === "win32") return;
    const runEffect = Effect.runPromiseWith(
      yield* Effect.context<DesktopLifecycleRuntimeServices>(),
    );
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      yield* addScopedListener(process, signal, () => quitFromSignal(signal, runEffect, quit));
    }
  }),
});

export const layer = Layer.sync(DesktopLifecycle, () =>
  make({
    phase: "running",
    waitingSinceNanos: null,
    afterUpdate: null,
    signal: Deferred.makeUnsafe<void>(),
  }),
);

// NodeRuntime.runMain also interrupts the whole app on SIGINT/SIGTERM, tearing down
// the servers and listeners even if the user chooses Keep working. Only the lifecycle
// above owns these signals. As before, a startup failure must exit with its code.
export const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  fiber.addObserver((exit) =>
    teardown(exit, (code) => {
      if (code !== 0) process.exit(code);
    }),
  );
});
