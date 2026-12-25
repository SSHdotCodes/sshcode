// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Stands in for node:child_process, below Effect's spawner.
/**
 * Starts processes from a small helper process instead of from the server.
 *
 * On Linux every start forks the caller, and the kernel copies the caller's page tables while
 * its only JS thread waits: under 1 ms for a fresh Node process, 35 to 80 ms for a server
 * holding 1 to 2 GB. The launcher is a Node process that stays small, so its forks stay cheap,
 * and the server only writes a request to a socket.
 *
 * Output and input never pass through the launcher. The server opens one Unix socket per stdio
 * stream, the launcher hands its end of each to the child as fd 0, 1 or 2 (Node's own "pipe"
 * stdio is a socket pair too) and closes its copy. So backpressure, end of file and large
 * output are between the server and the child, and a launcher that dies takes no running
 * process or stream with it.
 *
 * What differs for the child is its parent: the launcher, which is itself a child of the
 * server. Session, process group, cgroup, limits and environment are what the server's own
 * child would get.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeEvents from "node:events";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

const TOKEN_LENGTH = 32;
const CONNECTION_ID_LENGTH = 12;
const RESTART_DELAY_MS = 1_000;
const RESTART_DELAY_MAX_MS = 60_000;
/** A launcher that lived this long starts the restart delays over. */
const STABLE_AFTER_MS = 60_000;
/**
 * Launchers that keep stopping before they are ready mean this machine cannot run one. With
 * the delays above that takes about three minutes, so a passing shortage does not count.
 */
const MAX_FAILED_STARTS = 8;
/** A start takes about a millisecond. One this late means the launcher hangs. */
const ANSWER_TIMEOUT_MS = 30_000;
const ORPHAN_POLL_MS = 100;
const STDIO_NAMES = ["stdin", "stdout", "stderr"];
/**
 * How many connections of each stdio stream wait for the next processes. Opening one takes a
 * whole turn of the event loop, 10 to 40 ms on a busy server, and Git commands run ten in a row.
 */
const READY_CONNECTIONS = 8;

/**
 * Runs with `node -e`, so one text serves the source tree, the bundle and Electron. Connections
 * are named by a header because accept order is all a Unix socket would otherwise tell; the
 * token keeps other local users, who can see an abstract socket's name, from handing in theirs.
 */
const launcherSource = `
"use strict";
const net = require("node:net");
const { spawn } = require("node:child_process");
process.title = "sshcode-launcher";
// The service manager and a terminal signal the whole group. The server decides when to stop,
// and this process goes when the server's end of the control socket closes.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
const control = new net.Socket({ fd: 3 });
const reply = (message) => control.write(JSON.stringify(message) + "\\n");
control.on("error", () => process.exit(0));
control.on("close", () => process.exit(0));
control.on("end", () => process.exit(0));
const connections = new Map();
const waiting = new Set();
const start = (request) => {
  const sockets = request.stdio.filter((id) => id !== null).map((id) => connections.get(id));
  if (sockets.includes(undefined)) return;
  waiting.delete(request);
  let child;
  try {
    child = spawn(request.file, request.args, {
      detached: request.detached,
      env: request.env,
      stdio: request.stdio.map((id) => (id === null ? "ignore" : connections.get(id))),
    });
  } catch (error) {
    reply({ id: request.id, error: describe(error) });
    return;
  } finally {
    // The child has its own copies. Ours would hold back its end of file.
    for (const id of request.stdio) connections.delete(id);
    for (const socket of sockets) socket.destroy();
  }
  if (child.pid !== undefined) reply({ id: request.id, pid: child.pid });
  child.on("error", (error) => {
    if (child.pid === undefined) reply({ id: request.id, error: describe(error) });
  });
  child.on("exit", (code, signal) => reply({ id: request.id, exit: [code, signal] }));
};
const describe = ({ message, code, errno, syscall }) => ({ message, code, errno, syscall });
const listen = ({ path, token }) =>
  net
    .createServer((socket) => {
      let header = "";
      socket.on("error", () => {});
      socket.on("data", function onData(chunk) {
        header += chunk.toString("latin1");
        if (header.length < ${TOKEN_LENGTH + CONNECTION_ID_LENGTH}) return;
        // The server sends nothing more until the child owns this socket.
        socket.pause();
        socket.off("data", onData);
        if (header.slice(0, ${TOKEN_LENGTH}) !== token) return void socket.destroy();
        connections.set(Number(header.slice(${TOKEN_LENGTH})), socket);
        for (const request of waiting) start(request);
      });
    })
    .listen({ path, backlog: 4096 }, () => reply({ ready: true }));
let buffered = "";
control.setEncoding("utf8");
control.on("data", (text) => {
  const lines = (buffered + text).split("\\n");
  buffered = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.listen) listen(message.listen);
    else if (message.cancel !== undefined) {
      for (const request of waiting) if (request.id === message.cancel) waiting.delete(request);
      for (const id of message.stdio) {
        connections.get(id)?.destroy();
        connections.delete(id);
      }
    } else {
      waiting.add(message);
      start(message);
    }
  }
});
`;

interface LauncherReply {
  readonly ready?: true;
  readonly id?: number;
  readonly pid?: number;
  readonly error?: {
    readonly message: string;
    readonly code?: string;
    readonly errno?: number;
    readonly syscall?: string;
  };
  readonly exit?: readonly [code: number | null, signal: NodeJS.Signals | null];
}

/** The server's pid and a random part follow. The QA sandbox's network guard lets these through. */
export const LAUNCHER_SOCKET_PREFIX = "\0sshcode-launcher-";

/** The launcher went away before it answered: nothing says the process was started. */
export class LauncherLostError extends Error {
  readonly code = "ELAUNCHERLOST";
  constructor() {
    super("The process launcher stopped before it started the process.");
  }
}

/** Load tests count and time starts here, next to `ChildProcess.prototype.spawn`. */
const spawnChannel = NodeDiagnosticsChannel.channel("sshcode.spawn-launcher");

/**
 * One stdio stream. The launcher reads the header and passes the socket on, and would swallow
 * anything it read after it, so later writes wait until the child owns the other end.
 */
class StdioSocket extends NodeNet.Socket {
  #headerSent = false;
  #held: Array<() => void> | undefined = [];

  handedOver() {
    const held = this.#held;
    this.#held = undefined;
    for (const run of held ?? []) run();
  }

  #afterHandover(run: () => void) {
    if (this.#held === undefined) run();
    else this.#held.push(run);
  }

  override _write(
    chunk: unknown,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    if (this.#headerSent) {
      this.#afterHandover(() => super._write(chunk, encoding, callback));
      return;
    }
    this.#headerSent = true;
    super._write(chunk, encoding, callback);
  }

  override _writev(
    chunks: Array<{ chunk: unknown; encoding: BufferEncoding }>,
    callback: (error?: Error | null) => void,
  ) {
    this.#afterHandover(() => super._writev!(chunks, callback));
  }

  override _final(callback: (error?: Error | null) => void) {
    this.#afterHandover(() => super._final(callback));
  }
}

/** The parts of Node's ChildProcess callers use, for a process the launcher started. */
class LaunchedProcess extends NodeEvents.EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly spawnfile: string;
  readonly spawnargs: ReadonlyArray<string>;
  readonly connected = false;
  readonly channel = null;
  readonly stdin: StdioSocket | null;
  readonly stdout: StdioSocket | null;
  readonly stderr: StdioSocket | null;
  readonly stdio: ReadonlyArray<StdioSocket | null>;
  #ended = false;
  #openStreams = 0;
  #referenced = true;
  #pendingKill: NodeJS.Signals | number | undefined;
  readonly #onSocketError: () => void;
  readonly #onReferenceChange: () => void;

  constructor(
    spawnfile: string,
    spawnargs: ReadonlyArray<string>,
    stdio: ReadonlyArray<StdioSocket | null>,
    events: {
      /** A stream could not reach the launcher, so the start waits for it in vain. */
      readonly onSocketError: () => void;
      readonly onReferenceChange: () => void;
    },
  ) {
    super();
    this.spawnfile = spawnfile;
    this.spawnargs = spawnargs;
    this.stdio = stdio;
    [this.stdin = null, this.stdout = null, this.stderr = null] = stdio;
    this.#onSocketError = events.onSocketError;
    this.#onReferenceChange = events.onReferenceChange;
    for (const socket of stdio) {
      if (socket === null) continue;
      this.#openStreams++;
      socket.on("error", this.#onSocketError);
      socket.on("close", () => {
        this.#openStreams--;
        this.#closeWhenDone();
      });
    }
  }

  /** Whether it keeps the server's event loop alive, as an unreferenced child does not. */
  get holdsLoop() {
    return this.#referenced && !this.#ended;
  }

  get started() {
    return this.pid !== undefined;
  }

  onStarted(pid: number) {
    this.pid = pid;
    for (const socket of this.stdio) {
      // From here a stream error is the child's, and unhandled it throws as it does natively.
      socket?.off("error", this.#onSocketError);
      socket?.handedOver();
    }
    this.emit("spawn");
    if (this.#pendingKill !== undefined) this.kill(this.#pendingKill);
  }

  onFailed(error: NodeJS.ErrnoException) {
    if (this.#ended || this.started) return;
    this.#ended = true;
    this.#onReferenceChange();
    this.exitCode = error.errno ?? -1;
    for (const socket of this.stdio) socket?.destroy();
    this.emit("error", error);
    this.#closeWhenDone();
  }

  onExit(code: number | null, signal: NodeJS.Signals | null) {
    if (this.#ended) return;
    this.#ended = true;
    this.#onReferenceChange();
    this.exitCode = code;
    this.signalCode = signal;
    this.stdin?.destroy();
    this.emit("exit", code, signal);
    // Node discards output nobody reads, so that "close" follows.
    process.nextTick(() => {
      for (const socket of this.stdio) if (socket?.readable) socket.resume();
    });
    this.#closeWhenDone();
  }

  /** Node's `signal` option: an abort kills the process and is reported as an "error". */
  abortOn(signal: AbortSignal, killSignal: NodeJS.Signals | number | undefined) {
    const abort = () => {
      if (!this.kill(killSignal)) return;
      const error = new Error("The operation was aborted", { cause: signal.reason });
      this.emit("error", Object.assign(error, { name: "AbortError", code: "ABORT_ERR" }));
    };
    const onAbort = () => {
      if (this.started) abort();
      else this.once("spawn", () => process.nextTick(abort));
    };
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      this.once("exit", () => signal.removeEventListener("abort", onAbort));
    }
  }

  #closeWhenDone() {
    if (this.#ended && this.#openStreams === 0) {
      this.#openStreams = -1;
      this.emit("close", this.exitCode, this.signalCode);
    }
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.#ended) return false;
    if (this.pid === undefined) {
      this.#pendingKill = signal;
      this.killed = true;
      return true;
    }
    try {
      process.kill(this.pid, signal);
    } catch (error) {
      // Gone, but its exit is still on the way: natively it would be a zombie, which takes signals.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    if (signal !== 0) this.killed = true;
    return true;
  }

  ref() {
    this.#referenced = true;
    this.#onReferenceChange();
  }

  unref() {
    this.#referenced = false;
    this.#onReferenceChange();
  }
}

interface Launcher {
  readonly pid: number;
  readonly launch: (
    file: string,
    args: ReadonlyArray<string>,
    options: {
      readonly detached: boolean;
      readonly env: Readonly<Record<string, string>>;
      readonly stdio: ReadonlyArray<"pipe" | "ignore">;
    },
  ) => LaunchedProcess;
  readonly stop: () => void;
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/**
 * Their exits went with the launcher and are no longer ours to collect, so watch for them to
 * go. How they ended is unknown; a signal keeps callers from taking it for a success.
 */
const watchOrphans = (orphans: Set<LaunchedProcess>) => {
  if (orphans.size === 0) return;
  const timer = setInterval(() => {
    for (const orphan of orphans) {
      if (isAlive(orphan.pid!)) continue;
      orphans.delete(orphan);
      orphan.onExit(null, "SIGHUP");
    }
    if (orphans.size === 0) clearInterval(timer);
    else if (![...orphans].some((orphan) => orphan.holdsLoop)) timer.unref();
  }, ORPHAN_POLL_MS);
};

const startLauncher = (events: {
  readonly onReady: (launcher: Launcher) => void;
  readonly onLost: () => void;
}): { readonly stop: () => void } => {
  const token = NodeCrypto.randomBytes(TOKEN_LENGTH / 2).toString("hex");
  // Abstract: no file to clean up when both processes are killed.
  const path = `${LAUNCHER_SOCKET_PREFIX}${process.pid}-${NodeCrypto.randomBytes(8).toString("hex")}`;
  const { NODE_OPTIONS: _, ...env } = process.env;
  const child = NodeChildProcess.spawn(
    process.execPath,
    // The small young generation keeps it near 75 MB; by default 8,000 starts take it past 150 MB.
    ["--input-type=commonjs", "--max-semi-space-size=1", "-e", launcherSource],
    { env, stdio: ["ignore", "ignore", "inherit", "pipe"] },
  );
  const control = (child.stdio as typeof child.stdio | undefined)?.[3] as
    | NodeNet.Socket
    | undefined;
  if (control === undefined) {
    // Out of file descriptors: Node reports the error, but gives the child no streams.
    child.on("error", () => events.onLost());
    return { stop: () => {} };
  }
  const processes = new Map<number, LaunchedProcess>();
  let nextId = 0;
  let nextConnection = 0;
  let over = false;

  const send = (message: unknown) => control.write(`${JSON.stringify(message)}\n`);
  const updateReference = () => {
    for (const launched of processes.values()) {
      if (launched.holdsLoop) {
        control.ref();
        return;
      }
    }
    control.unref();
  };

  const connect = (index: number) => {
    const id = nextConnection++;
    const socket = new StdioSocket({ readable: index !== 0 });
    socket.connect({ path });
    socket.write(`${token}${String(id).padStart(CONNECTION_ID_LENGTH, "0")}`, "latin1");
    return { id, socket };
  };

  /** Connections of stdin, stdout and stderr that wait for a process, the oldest first. */
  const ready = STDIO_NAMES.map(() => new Map<StdioSocket, { id: number; drop: () => void }>());

  const keepReady = (index: number) => {
    const waiting = ready[index]!;
    while (waiting.size < READY_CONNECTIONS) {
      const { id, socket } = connect(index);
      const drop = () => void waiting.delete(socket);
      socket.on("error", drop).on("close", drop).unref();
      waiting.set(socket, { id, drop });
    }
  };

  const takeConnection = (index: number) => {
    for (const [socket, { id, drop }] of ready[index]!) {
      drop();
      if (socket.destroyed) continue;
      socket.off("error", drop).off("close", drop).ref();
      return { id, socket };
    }
    return connect(index);
  };

  const closeReady = () => {
    for (const waiting of ready) for (const socket of waiting.keys()) socket.destroy();
  };

  const launch: Launcher["launch"] = (file, args, options) => {
    const id = nextId++;
    const connections = options.stdio.map((mode, index) =>
      mode === "pipe" ? takeConnection(index) : null,
    );
    const sockets = connections.map((connection) => connection?.socket ?? null);
    const stdio = connections.map((connection) => connection?.id ?? null);
    const launched = new LaunchedProcess(file, [file, ...args], sockets, {
      onSocketError: () => {
        if (!processes.delete(id)) return;
        send({ cancel: id, stdio: stdio.filter((connection) => connection !== null) });
        launched.onFailed(new LauncherLostError());
      },
      onReferenceChange: updateReference,
    });
    processes.set(id, launched);
    control.ref();
    send({ id, file, args, detached: options.detached, env: options.env, stdio });
    for (const [index, connection] of connections.entries()) {
      if (connection !== null) keepReady(index);
    }
    const timer = setTimeout(() => {
      // After a stall of the server itself, its answer may be waiting to be read.
      setImmediate(() => {
        if (!launched.started && processes.has(id)) onLost();
      });
    }, ANSWER_TIMEOUT_MS);
    timer.unref();
    launched.once("spawn", () => clearTimeout(timer));
    return launched;
  };

  const onReply = (message: LauncherReply) => {
    if (message.ready === true) {
      events.onReady({ pid: child.pid!, launch, stop });
      return;
    }
    const launched = processes.get(message.id!);
    if (launched === undefined) return;
    if (message.pid !== undefined) launched.onStarted(message.pid);
    else {
      processes.delete(message.id!);
      if (message.error !== undefined) {
        const { message: text, ...fields } = message.error;
        launched.onFailed(
          Object.assign(new Error(text), fields, {
            path: launched.spawnfile,
            spawnargs: launched.spawnargs.slice(1),
          }),
        );
      } else launched.onExit(...message.exit!);
      updateReference();
    }
  };

  const onLost = () => {
    if (over) return;
    over = true;
    closeReady();
    control.destroy();
    child.kill("SIGKILL");
    const orphans = new Set<LaunchedProcess>();
    for (const launched of processes.values()) {
      if (launched.started) orphans.add(launched);
    }
    const unanswered = [...processes.values()].filter((launched) => !launched.started);
    processes.clear();
    events.onLost();
    watchOrphans(orphans);
    for (const launched of unanswered) launched.onFailed(new LauncherLostError());
  };

  const stop = () => {
    if (over) return;
    over = true;
    closeReady();
    control.end();
  };

  let buffered = "";
  control.setEncoding("utf8");
  control.on("data", (text: string) => {
    const lines = (buffered + text).split("\n");
    buffered = lines.pop()!;
    for (const line of lines) onReply(JSON.parse(line) as LauncherReply);
  });
  control.on("error", onLost);
  control.on("close", onLost);
  child.on("error", onLost);
  child.on("exit", onLost);
  child.unref();
  control.unref();
  send({ listen: { path, token } });
  return { stop };
};

let current: Launcher | undefined;

/** The launcher's pid while it runs. Processes it started have it as their parent. */
export const launcherPid = () => current?.pid;

// The launcher covers what the server's commands use. Anything else keeps Node's own spawn.
const launchable = (options: NodeChildProcess.SpawnOptions) => {
  const { cwd, detached, env, shell, stdio, signal: _signal, killSignal: _kill, ...rest } = options;
  const { windowsHide: _hide, ...others } = rest;
  if (cwd !== undefined || shell) return undefined;
  if (Object.values(others).some((value) => value !== undefined)) return undefined;
  const modes =
    stdio === undefined || typeof stdio === "string" ? STDIO_NAMES.map(() => stdio) : stdio;
  // Extra descriptors would arrive non-blocking, which their readers do not expect.
  if (modes.length !== STDIO_NAMES.length) return undefined;
  const streams = modes.map((mode) => mode ?? "pipe");
  if (!streams.every((mode) => mode === "pipe" || mode === "ignore")) return undefined;
  const entries = Object.entries(env ?? process.env).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, String(value)] as const],
  );
  return { detached: detached === true, env: Object.fromEntries(entries), stdio: streams };
};

const hasNul = (values: Iterable<string>) => {
  for (const value of values) if (value.includes("\0")) return true;
  return false;
};

/**
 * `node:child_process` spawn, from the launcher when it runs and supports the options, and
 * natively otherwise. The pid of a launched process is known from its "spawn" event on.
 */
export const spawn = ((
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
) => {
  const launcher = current;
  const launch = launcher === undefined ? undefined : launchable(options);
  if (
    launcher === undefined ||
    launch === undefined ||
    // Node refuses these with an error of its own.
    hasNul([command, ...args, ...Object.keys(launch.env), ...Object.values(launch.env)])
  ) {
    return nativeSpawn(command, args, options);
  }
  const startedAt = spawnChannel.hasSubscribers ? performance.now() : 0;
  const launched = launcher.launch(command, args, launch);
  if (options.signal) launched.abortOn(options.signal, options.killSignal);
  if (spawnChannel.hasSubscribers) {
    spawnChannel.publish({ command, args, durationMs: performance.now() - startedAt });
  }
  return launched as unknown as NodeChildProcess.ChildProcess;
}) as typeof NodeChildProcess.spawn;

const nativeSpawn = NodeChildProcess.spawn;
const launchedEnvironments = new WeakSet<object>();

/**
 * Effect's Node spawner has no seam for another `spawn`: it calls the one `node:child_process`
 * exports, with the command's own `env` object when `extendEnv` is off. So that export goes to
 * the launcher for environments marked here, and is Node's for every other caller.
 */
export const markForLauncher = <Env extends NodeJS.ProcessEnv>(env: Env): Env => {
  launchedEnvironments.add(env);
  return env;
};

const routeMarkedSpawns = () => {
  const childProcess = NodeModule.createRequire(import.meta.url)(
    "node:child_process",
  ) as typeof NodeChildProcess;
  const replaced = childProcess.spawn;
  const routed = (...call: Parameters<typeof NodeChildProcess.spawn>) => {
    const [command, args, options] = call;
    return options?.env !== undefined && launchedEnvironments.has(options.env)
      ? spawn(command, args, options)
      : replaced(...call);
  };
  childProcess.spawn = routed as typeof NodeChildProcess.spawn;
  NodeModule.syncBuiltinESMExports();
  return () => {
    if (childProcess.spawn !== (routed as typeof NodeChildProcess.spawn)) return;
    childProcess.spawn = replaced;
    NodeModule.syncBuiltinESMExports();
  };
};

/**
 * Runs a launcher until the scope closes, and a new one when it dies. Start it early: this is
 * the one fork that still copies the server. Off Linux, where a start does not cost more in a
 * larger process, and in the single executable, which has no `-e`, processes start natively.
 */
export const start: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux" || (yield* HostProcess.IsExecutable)) return;
  if (current !== undefined) return;
  const warn = Effect.runForkWith(yield* Effect.context<never>());
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const restoreSpawn = routeMarkedSpawns();
      let stopped = false;
      let failedStarts = 0;
      let delay = RESTART_DELAY_MS;
      let timer: NodeJS.Timeout | undefined;
      let running: { readonly stop: () => void } | undefined;
      const run = () => {
        const startedAt = performance.now();
        running = startLauncher({
          onReady: (launcher) => {
            failedStarts = 0;
            if (!stopped) current = launcher;
          },
          onLost: () => {
            if (current === undefined) failedStarts++;
            current = undefined;
            if (stopped) return;
            if (failedStarts === MAX_FAILED_STARTS) {
              warn(Effect.logWarning("process launcher unavailable, processes start natively"));
              return;
            }
            if (performance.now() - startedAt > STABLE_AFTER_MS) delay = RESTART_DELAY_MS;
            warn(Effect.logWarning("process launcher stopped, starting another", { delay }));
            timer = setTimeout(run, delay);
            timer.unref();
            delay = Math.min(delay * 2, RESTART_DELAY_MAX_MS);
          },
        });
      };
      run();
      return () => {
        stopped = true;
        clearTimeout(timer);
        current = undefined;
        running?.stop();
        restoreSpawn();
      };
    }),
    (stop) => Effect.sync(stop),
  );
});

export const layer = Layer.effectDiscard(start);
