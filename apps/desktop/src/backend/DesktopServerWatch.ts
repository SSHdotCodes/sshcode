import type { DesktopServerTrouble } from "@t3tools/contracts";
import {
  DESKTOP_BACKEND_CHALLENGE_HEADER,
  DESKTOP_BACKEND_PROOF_HEADER,
  isValidDesktopBackendProof,
} from "@t3tools/shared/desktopBootstrapToken";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { findFolderTrouble, FreeDiskBytes } from "../app/folderTrouble.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { SERVER_TROUBLE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { BACKEND_READINESS_PATH, BACKEND_STOP_TIMEOUT } from "./DesktopBackendManager.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import { findFreePort, isPortFree } from "./DesktopBackendPort.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

const CHECK_WHILE_UP = Duration.seconds(15);
const CHECK_WHILE_DOWN = Duration.seconds(2);
const ANSWER_TIMEOUT = Duration.seconds(10);
/**
 * How long a server may run and answer nothing, also after its start, before the user is told.
 * The longest stop seen in 88 load runs with 60 to 150 agents was 3.5 s, and tens of seconds have
 * been seen on a crowded machine, so this leaves a wide margin.
 */
export const SILENT_LIMIT = Duration.minutes(3);
/** Starts that failed one after another, about ten seconds of trying, before the user is told. */
export const FAILED_STARTS_LIMIT = 4;
// A port can stay taken for a moment after its server died, so moving away from it waits a little.
const FAILED_STARTS_BEFORE_NEW_PORT = 3;
const MB = 1024 ** 2;
/** Free space at which the disk counts as full, and the space that ends it, so it does not flicker. */
const DISK_FULL_BYTES = 64 * MB;
const DISK_FINE_BYTES = 256 * MB;
/** How long a server may take to start before a window opens without it. */
const WINDOW_WAIT = Duration.seconds(10);

const { logInfo, logWarning } = makeComponentLogger("desktop-server-watch");

/**
 * Notices when the app's own server needs the user, and says so in the window: it keeps failing to
 * start, it runs but no longer answers, or it can no longer save anything. A running server is never restarted from here on its
 * own: it can be busy for a long time with many agents, and a restart would cut every one of them.
 */
export class DesktopServerWatch extends Context.Service<
  DesktopServerWatch,
  {
    readonly trouble: Effect.Effect<DesktopServerTrouble | null>;
    /** Stops the server if it runs, then starts it. */
    readonly restart: Effect.Effect<void>;
    /** Watches for as long as the app runs. */
    readonly run: Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopServerWatch") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const state = yield* DesktopState.DesktopState;
  const httpClient = yield* HttpClient.HttpClient;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | NetService.NetService
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const freeDiskBytes = yield* FreeDiskBytes;
  const troubleRef = yield* Ref.make<DesktopServerTrouble | null>(null);

  const setTrouble = Effect.fnUntraced(function* (trouble: DesktopServerTrouble | null) {
    const previous = yield* Ref.getAndSet(troubleRef, trouble);
    if (previous?.title === trouble?.title && previous?.detail === trouble?.detail) return;
    if (trouble === null) yield* logInfo("the server is fine again");
    else yield* logWarning(trouble.title, { detail: trouble.detail });
    yield* electronWindow.sendAll(SERVER_TROUBLE_CHANNEL, trouble);
  });

  // Verify the listener still holds our child's secret when one was issued so another local
  // program taking over the port cannot masquerade as a healthy server.
  const answers = (httpBaseUrl: URL, bootstrapSecret?: string) =>
    Effect.suspend(() => {
      const url = new URL(BACKEND_READINESS_PATH, httpBaseUrl);
      if (bootstrapSecret === undefined) {
        return httpClient.get(url).pipe(
          Effect.timeoutOption(ANSWER_TIMEOUT),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false),
        );
      }
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      const challenge = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader(DESKTOP_BACKEND_CHALLENGE_HEADER, challenge),
      );
      return httpClient.execute(request).pipe(
        Effect.map((response) => {
          if (response.status >= 200 && response.status < 300) {
            const proof = response.headers[DESKTOP_BACKEND_PROOF_HEADER];
            return (
              typeof proof === "string" &&
              isValidDesktopBackendProof(bootstrapSecret, challenge, proof)
            );
          }
          return true;
        }),
        Effect.timeoutOption(ANSWER_TIMEOUT),
        Effect.map(Option.getOrElse(() => false)),
        Effect.orElseSucceed(() => false),
      );
    });

  const portIsFixed = Option.isSome(environment.configuredBackendPort);

  const leaveTakenPort = Effect.gen(function* () {
    const { port } = yield* serverExposure.backendConfig;
    if (yield* isPortFree(port)) return;
    const next = yield* findFreePort;
    yield* logWarning("another program took the server's port; using another one", { port, next });
    yield* serverExposure.configureFromSettings({ port: next });
  }).pipe(
    Effect.catch((error) => logWarning("could not find another port", { error: error.message })),
    Effect.provide(services),
  );

  const describeFailedStart = Effect.gen(function* () {
    const kind = "not-starting" as const;
    const folder = yield* findFolderTrouble(environment.stateDir);
    if (folder === "disk-full") {
      return {
        kind,
        title: "SSHCode's server can't start because the disk is full",
        detail: "Free up some space. It starts by itself once there is room.",
      };
    }
    if (folder === "not-writable") {
      return {
        kind,
        title: "SSHCode's server can't start because it can't write to its folder",
        detail: `Allow writing to ${environment.stateDir}. It starts by itself once it can.`,
      };
    }
    const { port } = yield* serverExposure.backendConfig;
    if (portIsFixed && !(yield* isPortFree(port))) {
      return {
        kind,
        title: `SSHCode's server can't start because another program uses port ${port}`,
        detail: "Quit that program. The server starts by itself once the port is free.",
      };
    }
    return {
      kind,
      title: "SSHCode's server can't start",
      detail: `It keeps trying by itself. What went wrong is in ${environment.path.join(environment.logDir, "server-child.log")}.`,
    };
  }).pipe(Effect.provide(services));

  const notAnswering: DesktopServerTrouble = {
    kind: "not-answering",
    title: "SSHCode's server has stopped answering",
    detail: `Nothing for ${Duration.toMinutes(SILENT_LIMIT)} minutes. It may only be busy. After a restart, chats pick up where they left off.`,
  };

  const slowStart: DesktopServerTrouble = {
    kind: "not-answering",
    title: "SSHCode's server is taking long to start",
    detail: `Over ${Duration.toMinutes(SILENT_LIMIT)} minutes so far. It may be preparing a large history. A restart begins again.`,
  };

  const diskFull: DesktopServerTrouble = {
    kind: "disk-full",
    title: "The disk is full",
    detail: "SSHCode can't save new messages until you free up some space.",
  };

  // Time counts only while the app itself is awake, so a sleeping computer is no silent server.
  const longestCheck = Duration.toMillis(CHECK_WHILE_UP) + Duration.toMillis(ANSWER_TIMEOUT);
  let checkedAt = yield* Clock.currentTimeMillis;
  let silentMs = 0;
  let downMs = 0;
  let diskIsFull = false;

  const check = Effect.gen(function* () {
    const primary = yield* pool.primary;
    const { desiredRunning, ready, activePid, restartAttempt } = yield* primary.snapshot;
    const config = yield* primary.currentConfig;
    const answered =
      ready &&
      Option.isSome(config) &&
      (yield* answers(config.value.httpBaseUrl, config.value.bootstrap?.desktopBootstrapSecret));
    const now = yield* Clock.currentTimeMillis;
    // Never below zero: a clock set back would undo the silence counted so far.
    const awakeMs = Math.max(0, Math.min(now - checkedAt, longestCheck));
    checkedAt = now;

    if (!desiredRunning || (yield* Ref.get(state.quitting))) {
      silentMs = 0;
      downMs = 0;
      return yield* setTrouble(null);
    }
    if (ready) {
      downMs = 0;
      silentMs = answered ? 0 : silentMs + awakeMs;
      const free = yield* freeDiskBytes(environment.stateDir);
      diskIsFull = free !== null && free < (diskIsFull ? DISK_FINE_BYTES : DISK_FULL_BYTES);
      if (diskIsFull) return yield* setTrouble(diskFull);
      return yield* setTrouble(silentMs >= Duration.toMillis(SILENT_LIMIT) ? notAnswering : null);
    }

    silentMs = 0;
    downMs += awakeMs;
    const failing = restartAttempt >= FAILED_STARTS_LIMIT;
    // The Mac app opens its window before the server is up, and leaves it closed when closed.
    if (environment.platform !== "darwin" && downMs >= Duration.toMillis(WINDOW_WAIT)) {
      yield* desktopWindow.createMainIfBackendReady.pipe(
        Effect.catch((error) =>
          logWarning("could not open a window without the server", { error: error.message }),
        ),
      );
    }
    if (failing) {
      // While the next try is under way, its own server holds the port. What was said stays.
      if (Option.isNone(activePid)) yield* setTrouble(yield* describeFailedStart);
    } else if (Option.isSome(activePid) && downMs >= Duration.toMillis(SILENT_LIMIT)) {
      yield* setTrouble(slowStart);
    }
    if (
      !portIsFixed &&
      restartAttempt >= FAILED_STARTS_BEFORE_NEW_PORT &&
      Option.isNone(activePid)
    ) {
      yield* leaveTakenPort;
    }
  });

  return DesktopServerWatch.of({
    trouble: Ref.get(troubleRef),
    restart: Effect.gen(function* () {
      if (yield* Ref.get(state.quitting)) return;
      const primary = yield* pool.primary;
      yield* logInfo("server restart asked for");
      silentMs = 0;
      downMs = 0;
      yield* setTrouble(null);
      yield* primary.stop({ timeout: BACKEND_STOP_TIMEOUT });
      yield* primary.start;
    }).pipe(Effect.withSpan("desktop.serverWatch.restart")),
    run: check.pipe(
      Effect.catchCause((cause) => logWarning("server check failed", { cause })),
      Effect.andThen(pool.primary),
      Effect.flatMap((primary) => primary.snapshot),
      Effect.flatMap(({ ready }) => Effect.sleep(ready ? CHECK_WHILE_UP : CHECK_WHILE_DOWN)),
      Effect.forever,
    ),
  });
});

export const layer = Layer.effect(DesktopServerWatch, make);
