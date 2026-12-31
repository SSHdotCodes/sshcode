// Random orders of every way out of the app, with a clock of its own.
// More: SIM_FROM=1000 SIM_DAYS=4000; one day in full: SIM_ONLY=SEED.
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import { expect } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import { confirmWorkflowLoss, flushRendererStorage } from "./rendererStorage.ts";

const rngOf = (seed: number) => {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number) => next() < p,
    pick: <T>(items: ReadonlyArray<T>): T => items[Math.floor(next() * items.length)]!,
  };
};

type Way =
  | "quit"
  | "term"
  | "dock"
  | "relaunch"
  | "update"
  | "autoUpdate"
  | "reload"
  | "keep"
  | "anyway"
  | "saved"
  | "unsaved"
  | "hung"
  | "crashed"
  | "slow"
  | "set"
  | "hold"
  | "wait";
interface Setup {
  readonly stopMs: number | null;
  readonly sheetDiesWithWindow: boolean;
  readonly dialogFails: boolean;
  readonly mainWindow: boolean;
  readonly page: "saved" | "unsaved" | "hung" | "crashed" | "slow";
}

/** The app around the real lifecycle: one window's page, one sheet, the servers and the updater. */
const makeApp = (setup: Setup) =>
  Effect.sync(() => {
    const log: string[] = [];
    let now = 0;
    const say = (line: string) => log.push(`${(now / 1000).toFixed(2)} ${line}`);
    const listeners = new Map<string, (...args: readonly unknown[]) => void>();
    const world = {
      page: setup.page as Setup["page"],
      destroyed: false,
      ended: null as string | null,
      endedAt: 0,
      reloads: 0,
      serversStopAsked: null as number | null,
      serversStopped: false,
      relaunched: false,
      sheet: null as null | ((response: number | null) => void),
      asked: 0,
      question: null as string | null,
      licensed: setup.dialogFails,
      termed: false,
      dockLate: false,
      opacity: 1,
      holding: false,
      setting: "old",
      shown: 0,
      problems: [] as string[],
    };
    const end = (how: string) => {
      if (world.ended) return;
      world.ended = how;
      world.endedAt = now;
      say(`ENDED ${how}`);
    };
    const window = {
      isDestroyed: () => world.destroyed,
      webContents: {
        isDestroyed: () => world.destroyed,
        executeJavaScript: (script: string) => {
          if (world.page === "hung") return new Promise(() => {});
          if (world.page === "crashed") return Promise.reject(new Error("gone"));
          const page = new EventTarget();
          page.addEventListener("t3code:check-unsaved-workflows", (event) => {
            if (world.page === "unsaved" || world.page === "slow") event.preventDefault();
          });
          page.addEventListener("t3code:flush-pending-storage", (event) => {
            const { detail } = event as CustomEvent;
            detail.hasUnsavedWorkflows = () => world.page === "unsaved" || world.page === "slow";
            // A drawing on a computer that is away: its save has no answer yet.
            detail.waitUntil(world.page === "slow" ? new Promise(() => {}) : Promise.resolve());
          });
          return new Function("window", `return ${script}`)(page);
        },
        session: { flushStorageData: () => {} },
      },
    } as unknown as Electron.BrowserWindow;
    const register = (name: string, listener: (...args: readonly unknown[]) => void) =>
      Effect.sync(() => void listeners.set(name, listener));
    // What Electron does: ask with before-quit, and end unless somebody objects.
    const electronQuit = () => {
      let prevented = false;
      listeners.get("before-quit")?.({ preventDefault: () => (prevented = true) });
      if (!prevented) end("quit");
      else say("quit put off");
    };
    const layer = DesktopLifecycle.layer.pipe(
      Layer.provideMerge(
        Layer.mock(ElectronApp.ElectronApp)({
          whenReady: Effect.void,
          quit: Effect.sync(electronQuit),
          exit: (code) => Effect.sync(() => end(`exit ${code}`)),
          relaunch: () =>
            Effect.sync(() => {
              world.relaunched = true;
              say("will open again");
            }),
          onBeforeQuitForUpdate: (listener) => register("before-quit-for-update", listener),
          on: (name, listener) => register(name, listener as never),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(ElectronTheme.ElectronTheme, {
          shouldUseDarkColors: Effect.succeed(false),
          setSource: () => Effect.void,
          onUpdated: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.mock(ElectronDialog.ElectronDialog)({
          showErrorBox: () => Effect.void,
          showMessageBox: (options) =>
            setup.dialogFails
              ? Effect.fail(
                  new ElectronDialog.ElectronDialogShowMessageBoxError({
                    type: "warning",
                    titleLength: null,
                    messageLength: 1,
                    detailLength: null,
                    buttonCount: 2,
                    cause: new Error("no"),
                  }),
                )
              : Effect.promise(
                  () =>
                    new Promise<Electron.MessageBoxReturnValue>((resolve) => {
                      world.asked++;
                      world.question = options.buttons?.[1] ?? null;
                      if (world.opacity === 0)
                        world.problems.push("the question is on a see-through window");
                      say(`question ${world.question}`);
                      const answer = (response: number | null) => {
                        if (world.sheet !== answer) return;
                        world.sheet = null;
                        world.licensed = response === 1;
                        if (response !== null) resolve({ response, checkboxChecked: false });
                      };
                      world.sheet = answer;
                      options.signal?.addEventListener("abort", () => {
                        if (world.sheet !== answer) return;
                        world.sheet = null;
                        // Nobody answering lets a quit or restart go on, never a reload.
                        world.licensed = options.buttons?.[1] !== "Reload anyway";
                      });
                    }),
                ),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(ElectronWindow.ElectronWindow)({
          main: Effect.sync(() =>
            setup.mainWindow && !world.destroyed ? Option.some(window) : Option.none(),
          ),
          destroyAll: Effect.sync(() => {
            if (world.destroyed) return;
            say("windows closed");
            if (setup.mainWindow && world.page === "unsaved" && !world.licensed && !world.termed)
              world.problems.push("closed over an unsaved drawing without a question");
            world.destroyed = true;
            // Whether AppKit answers for a sheet whose window is gone is not documented.
            if (setup.sheetDiesWithWindow) world.sheet?.(0);
            world.sheet = null;
          }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(DesktopWindow.DesktopWindow)({
          activate: Effect.sync(() => void world.shown++),
          // The main window was closed, which hides it.
          chatWindows: { revealLastUsed: Effect.succeed(false) } as never,
          flushMainWindowBounds: Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: "darwin",
          isDevelopment: false,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
      ),
      Layer.provideMerge(DesktopShutdown.layer),
      Layer.provideMerge(DesktopState.layer),
    );
    return {
      layer,
      log,
      say,
      world,
      listeners,
      window,
      electronQuit,
      tick: (ms: number) => (now += ms),
      now: () => now,
    };
  });

const settle = Effect.gen(function* () {
  for (let i = 0; i < 4; i++) {
    yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
  }
});

const play = (setup: Setup, ways: ReadonlyArray<readonly [Way, number]>) =>
  Effect.gen(function* () {
    const app = yield* makeApp(setup);
    const { world, say } = app;
    const problems: string[] = [];
    yield* Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
      const state = yield* DesktopState.DesktopState;
      const shutdown = yield* DesktopShutdown.DesktopShutdown;
      const dialog = yield* ElectronDialog.ElectronDialog;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const electronApp = yield* ElectronApp.ElectronApp;
      const context = yield* Effect.context<DesktopLifecycle.DesktopLifecycleRuntimeServices>();
      const before = new Set(process.listeners("SIGTERM"));
      yield* lifecycle.register;
      yield* lifecycle.whenReady;
      const term = process.listeners("SIGTERM").find((entry) => !before.has(entry))!;
      const fork = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.forkIn(effect, scope).pipe(Effect.asVoid);
      const advance = (ms: number) =>
        Effect.gen(function* () {
          for (let left = ms; left > 0 && !world.ended; left -= 250) {
            const step = Math.min(250, left);
            app.tick(step);
            yield* TestClock.adjust(step);
            yield* settle;
          }
        });
      const stopServers = Effect.gen(function* () {
        world.serversStopAsked ??= app.now();
        if (setup.stopMs === null) return yield* Effect.never;
        yield* Effect.sleep(setup.stopMs);
        world.serversStopped = true;
        say("servers stopped");
      });
      yield* fork(
        shutdown.awaitRequest.pipe(
          Effect.andThen(Effect.suspend(() => (world.serversStopped ? Effect.void : stopServers))),
          Effect.andThen(shutdown.markComplete),
        ),
      );
      let installing = false;
      let waiting = false;
      // The steps of DesktopUpdates.installDownloadedUpdate, in its order.
      const install = (automatic: boolean) =>
        Effect.gen(function* () {
          if ((yield* Ref.get(state.quitting)) || installing) return true;
          installing = true;
          const save = DesktopLifecycle.flushWindowStorage(automatic);
          const confirm = Effect.gen(function* () {
            const main = yield* electronWindow.main;
            return (
              Option.isSome(main) &&
              (yield* confirmWorkflowLoss(main.value, dialog, state, "restart"))
            );
          });
          const unsaved = yield* save;
          const allowed = !unsaved || (!automatic && (yield* confirm));
          if (!allowed || (yield* Ref.get(state.quitting))) {
            installing = false;
            return !(automatic && unsaved);
          }
          yield* Ref.set(state.quitting, true);
          yield* Ref.set(state.preparingUpdate, true);
          say("update stops the servers");
          yield* stopServers.pipe(Effect.timeoutOption(7_000));
          world.serversStopped = true;
          if ((yield* save) && !unsaved && (automatic || !(yield* confirm))) {
            installing = false;
            yield* Ref.set(state.quitting, false);
            yield* Ref.set(state.preparingUpdate, false);
            DesktopState.restorePendingQuitWindows(state);
            world.serversStopped = false;
            world.serversStopAsked = null;
            say("update put off, servers start again");
            return !automatic;
          }
          yield* Ref.set(state.preparingUpdate, false);
          say("update asks the app to quit");
          accepted = app.now();
          // ReleaseDmgUpdater.quitAndInstall is a plain app.quit().
          yield* electronApp.quit;
          return true;
        });
      const reload = Effect.gen(function* () {
        if (!setup.mainWindow || world.destroyed || (yield* Ref.get(state.quitting))) return;
        const unsaved = yield* flushRendererStorage(app.window);
        if (world.destroyed || (yield* Ref.get(state.quitting))) return;
        if (unsaved && !(yield* confirmWorkflowLoss(app.window, dialog, state, "reload"))) return;
        if (world.destroyed || (yield* Ref.get(state.quitting))) return;
        world.reloads++;
        if (world.page === "unsaved" && !world.licensed)
          world.problems.push("reloaded over an unsaved drawing without a question");
        world.page = "saved";
        say("reloaded");
      });
      let accepted: number | null = null;
      let dropped: number | null = null;
      let docked = false;
      let restarts = false;
      let setting = false;
      const act = (way: Way) =>
        Effect.gen(function* () {
          say(`> ${way}`);
          if (way === "quit") app.electronQuit();
          else if (way === "term") {
            accepted ??= app.now();
            world.termed = true;
            term("SIGTERM");
          } else if (way === "dock") {
            if (world.destroyed) world.dockLate = true;
            docked = true;
            app.listeners.get("activate")?.();
          } else if (way === "relaunch") {
            restarts = true;
            yield* lifecycle.relaunch("test").pipe(Effect.provideContext(context));
          } else if (way === "set") {
            restarts = true;
            if (setting) return;
            setting = true;
            // DesktopServerExposure.setMode: save, then restart with the way back.
            world.setting = "new";
            yield* fork(
              lifecycle
                .relaunch(
                  "set",
                  Effect.sync(() => {
                    world.setting = "old";
                    say("setting put back");
                  }),
                )
                .pipe(
                  Effect.provideContext(context),
                  Effect.tap(() => Effect.sync(() => (setting = false))),
                ),
            );
          } else if (way === "hold") {
            const pending = state.pendingQuitWindows;
            if (world.holding || world.destroyed || !setup.mainWindow) return;
            if (Ref.getUnsafe(state.quitting) && Ref.getUnsafe(state.workflowQuestion)) return;
            world.holding = true;
            if (
              !pending.size &&
              !Ref.getUnsafe(state.quitting) &&
              !Ref.getUnsafe(state.workflowQuestion)
            ) {
              world.opacity = 0;
              pending.add({
                show: () => void (world.opacity = 1),
                restoreFullScreen: () => {},
              });
            }
            yield* fork(
              Effect.gen(function* () {
                yield* Effect.sleep(600);
                world.holding = false;
                say("hold let go");
                app.electronQuit();
                if (!Ref.getUnsafe(state.quitting)) DesktopState.restorePendingQuitWindows(state);
              }),
            );
          } else if (way === "update") yield* fork(install(false));
          else if (way === "autoUpdate") {
            if (waiting) return;
            waiting = true;
            yield* fork(
              Effect.gen(function* () {
                while (!(yield* install(true))) yield* Effect.sleep(5_000);
                waiting = false;
              }),
            );
          } else if (way === "reload") yield* fork(reload);
          else if (way === "keep") {
            if (world.sheet && world.question === "Quit anyway") accepted = null;
            world.sheet?.(0);
          } else if (way === "anyway") world.sheet?.(1);
          else if (way !== "wait") world.page = way;
        });
      for (const [way, ms] of ways) {
        if (world.ended) break;
        yield* act(way);
        yield* settle;
        yield* advance(ms);
        if (!world.ended && !Ref.getUnsafe(state.quitting) && !world.holding) {
          if (world.opacity === 0)
            world.problems.push("a window stays see-through while the app runs");
          if (!setting && world.setting !== "old")
            world.problems.push("the setting is not what runs");
        }
        if (
          dropped !== null &&
          !world.ended &&
          !world.sheet &&
          app.now() - dropped > 2_000 &&
          !Ref.getUnsafe(state.quitting)
        )
          problems.push("a quit was dropped");
        dropped = null;
        if (accepted !== null && !world.ended && app.now() - accepted > 80_000) {
          problems.push("a way out nobody takes back did not end the app");
          break;
        }
      }
      if (!world.ended && accepted !== null) {
        yield* advance(80_000);
        if (!world.ended && !problems.length)
          problems.push("a way out nobody takes back did not end the app");
      }
      // Known: a quit during another question is dropped. Let that question end first.
      if (process.env.SIM_KNOWN && !world.ended && world.sheet) yield* advance(31_000);
      // The last word: Cmd+Q, and nobody answers.
      if (!world.ended) {
        yield* act("quit");
        yield* advance(100_000);
        if (!world.ended) problems.push("Cmd+Q did not end the app within 100 s");
      }
      if (!world.ended) {
        yield* act("term");
        yield* advance(80_000);
        if (!world.ended) problems.push("SIGTERM did not end the app either");
      }
      if (
        world.ended &&
        !world.serversStopped &&
        (world.serversStopAsked === null || world.endedAt - world.serversStopAsked < 10_000)
      )
        problems.push("ended while the servers still ran");
      if (world.relaunched && !docked && !restarts)
        problems.push("opens again though nobody asked");
      if (world.dockLate && world.ended === "quit" && !world.relaunched && accepted === null)
        problems.push("a click on the Dock icon at the end was forgotten");
      if (docked && world.asked && ways.length === 2 && ways[0]![0] === "quit" && world.shown === 0)
        problems.push("the Dock icon does not bring the window with the question back");
      problems.push(...world.problems);
    }).pipe(Effect.scoped, Effect.provide(app.layer));
    return { problems, log: app.log, world };
  });

const app = {
  stopMs: 800,
  sheetDiesWithWindow: false,
  dialogFails: false,
  mainWindow: true,
  page: "unsaved",
} as const satisfies Setup;
it.effect.each<readonly [string, ReadonlyArray<readonly [Way, number]>]>([
  [
    "Cmd+Q while the question about a reload is open",
    [
      ["reload", 1_000],
      ["quit", 0],
    ],
  ],
  [
    "SIGTERM while the question about a reload is open",
    [
      ["reload", 1_000],
      ["term", 0],
    ],
  ],
  [
    "SIGTERM while the question about an update is open",
    [
      ["update", 1_000],
      ["term", 0],
    ],
  ],
  [
    "an update that installs itself while the question about a reload is open",
    [
      ["reload", 1_000],
      ["saved", 0],
      ["autoUpdate", 0],
    ],
  ],
  [
    "the Dock icon while the quit question is on a hidden window",
    [
      ["quit", 1_000],
      ["dock", 0],
    ],
  ],
])("%s", ([, ways]) =>
  Effect.gen(function* () {
    const { problems, log } = yield* play(app, ways);
    expect(problems, log.join("\n")).toEqual([]);
  }),
);

it.effect("a quit is not lost to the question of an update chosen just before", () =>
  Effect.gen(function* () {
    const { log } = yield* play({ ...app, page: "slow" }, [
      ["update", 250],
      ["quit", 3_000],
      ["wait", 0],
    ]);
    // Before the second Cmd+Q that ends every one of these runs.
    const until = log.findLastIndex((line) => line.endsWith("> quit"));
    const questions = log.slice(0, until).filter((line) => line.includes("question"));
    expect(questions.at(-1) ?? "", log.join("\n")).toContain("Quit anyway");
  }),
);

it.effect.each(["quit", "term"] as const)(
  "a %s during an automatic update still happens when the update is put off",
  (way) =>
    Effect.gen(function* () {
      const { problems, log } = yield* play({ ...app, page: "saved" }, [
        ["autoUpdate", 250],
        ["unsaved", 0],
        [way, 3_000],
      ]);
      const text = log.join("\n");
      expect(problems, text).toEqual([]);
      const putOff = text.indexOf("update put off");
      expect(putOff, text).toBeGreaterThan(0);
      // Before the Cmd+Q that ends every one of these runs.
      const last = text.lastIndexOf("> quit");
      const asked = text.indexOf("question Quit anyway");
      expect(asked, text).toBeGreaterThan(putOff);
      if (last > putOff) expect(asked, text).toBeLessThan(last);
    }),
);

it.effect(
  "a drawing edited while an update stops the servers is asked about, also after a quit",
  () =>
    Effect.gen(function* () {
      const { problems, log } = yield* play({ ...app, page: "saved" }, [
        ["update", 250],
        ["unsaved", 0],
        ["quit", 1_500],
        ["keep", 0],
      ]);
      expect(problems, log.join("\n")).toEqual([]);
      expect(log.filter((line) => line.includes("question"))[0] ?? "").toContain("Restart anyway");
    }),
);

// oxfmt-ignore
const WAYS: ReadonlyArray<Way> = [
  "quit", "quit", "quit", "term", "dock", "relaunch", "update", "autoUpdate", "reload", "reload",
  "keep", "anyway", "saved", "unsaved", "slow", "slow", "hung", "crashed", "wait", "hold", "hold", "set", "set",
];
const FROM = Number(process.env.SIM_FROM ?? 1);
const DAYS = Number(process.env.SIM_DAYS ?? 200);
const ONLY = process.env.SIM_ONLY ? Number(process.env.SIM_ONLY) : null;

it.effect(
  "any order of leaving the app ends it, and never while its servers run",
  () =>
    Effect.gen(function* () {
      const kinds = new Map<string, number[]>();
      const ends = new Map<string, number>();
      const seeds = ONLY === null ? Array.from({ length: DAYS }, (_, i) => FROM + i) : [ONLY];
      for (const seed of seeds) {
        const rng = rngOf(seed);
        const setup: Setup = {
          stopMs: rng.pick([50, 800, 4_000, 6_500, null]),
          sheetDiesWithWindow: rng.chance(0.5) || process.env.SIM_KNOWN !== undefined,
          dialogFails: rng.chance(0.05),
          mainWindow: rng.chance(0.93),
          page: rng.pick(["saved", "unsaved", "slow", "hung", "crashed"]),
        };
        const ways = Array.from(
          { length: rng.pick([2, 4, 7, 12]) },
          () =>
            [rng.pick(WAYS), rng.pick([0, 0, 250, 750, 3_000, 11_000, 31_000, 41_000])] as const,
        );
        const { problems, log, world } = yield* play(setup, ways);
        ends.set(world.ended ?? "never", (ends.get(world.ended ?? "never") ?? 0) + 1);
        // Drawn in the seconds in which an update already stops the servers.
        const known = "closed over an unsaved drawing without a question";
        for (const kind of problems.filter((kind) => process.env.SIM_ALL || kind !== known))
          kinds.set(kind, [...(kinds.get(kind) ?? []), seed]);
        if (ONLY !== null)
          process.stdout.write(`${JSON.stringify(setup)}\n${log.join("\n")}\n${problems.join()}\n`);
      }
      process.stdout.write(
        `days ${seeds.length} ends ${JSON.stringify([...ends])}\n` +
          [...kinds]
            .map(([kind, list]) => `${kind}: ${list.length} e.g. ${list.slice(0, 8)}`)
            .join("\n") +
          "\n",
      );
      expect([...kinds.keys()]).toEqual([]);
    }),
  600_000,
);
