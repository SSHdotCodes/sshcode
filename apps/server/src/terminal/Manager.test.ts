// @effect-diagnostics nodeBuiltinImport:off -- The terminal tests resolve a local fixture URL to its filesystem path.
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  ProjectId,
  ThreadId,
  TerminalCwdNotFoundError,
  type TerminalError,
  DEFAULT_TERMINAL_ID,
  type TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalRestartInput,
  TerminalWriteInput,
  TerminalCloseInput,
  ProviderDriverKind,
  ProviderInstanceId,
  retainedTerminalHistory,
  ServerSettingsError,
  TerminalProviderInstanceNotFoundError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { TERMINAL_SIZE_MARK, terminalModesAfter } from "@t3tools/shared/terminalModes";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Data from "effect/Data";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { makePrepareTerminalLaunch } from "./prepareTerminalLaunch.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as TerminalManager from "./Manager.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import {
  applyTerminalAttachStreamEvent,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  nextTerminalAttachSeedState,
  terminalOutputText,
} from "../../../../packages/client-runtime/src/state/terminalSession.ts";

// The server omits DOM types, which include TypeScript's WebAssembly declarations.
declare const WebAssembly: {
  instantiate(
    bytes: ArrayBuffer,
    imports: { env: { log: () => void } },
  ): Promise<{ instance: { exports: Record<string, unknown> } }>;
};

const decodeTerminalClose = Schema.decodeUnknownSync(TerminalCloseInput);
const decodeTerminalWrite = Schema.decodeUnknownSync(TerminalWriteInput);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class WaitForConditionError extends Data.TaggedError("WaitForConditionError")<{
  readonly message: string;
}> {}

const initialSize = "\x1b]7770;100;24\x07";

class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly writes: string[] = [];
  readonly resizeCalls: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  readonly pid: number;
  writeFailure: unknown | undefined;
  resizeFailure: unknown | undefined;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  killed = false;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string): void {
    if (this.writeFailure !== undefined) {
      throw this.writeFailure;
    }
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    if (this.resizeFailure !== undefined) {
      throw this.resizeFailure;
    }
    this.resizeCalls.push({ cols, rows });
  }

  kill(signal?: string): void {
    this.killed = true;
    this.killSignals.push(signal);
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitOnSubscribe) callback(this.exitOnSubscribe);
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private readonly mode: "sync" | "async";
  private nextPid: number;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;

  constructor(mode: "sync" | "async" = "sync", firstPid = 9000) {
    this.mode = mode;
    this.nextPid = firstPid;
  }

  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const failure = this.spawnFailures.shift();
    if (failure) {
      return Effect.fail(
        new PtyAdapter.PtySpawnError({
          adapter: "fake",
          shell: input.shell,
          cause: failure,
        }),
      );
    }
    const process = new FakePtyProcess(this.nextPid++);
    process.exitOnSubscribe = this.exitOnSubscribe;
    this.processes.push(process);
    if (this.mode === "async") {
      return Effect.tryPromise({
        try: async () => process,
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "fake",
            shell: input.shell,
            cause,
          }),
      });
    }
    return Effect.succeed(process);
  }
}

const waitFor = <E, R>(
  predicate: Effect.Effect<boolean, E, R>,
  timeout: Duration.Input = 800,
): Effect.Effect<void, WaitForConditionError | E, R> =>
  predicate.pipe(
    Effect.filterOrFail(
      (done) => done,
      () => new WaitForConditionError({ message: "Condition not met" }),
    ),
    Effect.retry(Schedule.spaced("15 millis")),
    Effect.timeoutOption(timeout),
    Effect.flatMap((result) =>
      Option.match(result, {
        onNone: () =>
          Effect.fail(new WaitForConditionError({ message: "Timed out waiting for condition" })),
        onSome: () => Effect.void,
      }),
    ),
  );

function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

function restartInput(overrides: Partial<TerminalRestartInput> = {}): TerminalRestartInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );

const multiTerminalHistoryLogPath = (
  logsDir: string,
  threadId = "thread-1",
  terminalId = DEFAULT_TERMINAL_ID,
) =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => {
      const threadPart = `terminal_${Base64Url.encode(threadId)}`;
      return join(
        logsDir,
        terminalId === DEFAULT_TERMINAL_ID
          ? `${threadPart}.log`
          : `${threadPart}_${Base64Url.encode(terminalId)}.log`,
      );
    }),
  );

interface CreateManagerOptions {
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  registerTerminalProcesses?: (input: { readonly terminalId: string }) => Effect.Effect<void>;
  subprocessInspector?: (terminalPid: number) => Effect.Effect<{
    readonly hasRunningSubprocess: boolean;
    readonly childCommand: string | null;
    readonly processIds: ReadonlyArray<number>;
  }>;
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  >;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  historyByteLimit?: number;
  ptyAdapter?: FakePtyAdapter;
  resolveProviderInstanceEnvironment?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["resolveProviderInstanceEnvironment"];
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
}

interface ManagerFixture {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly ptyAdapter: FakePtyAdapter;
  readonly manager: TerminalManager.TerminalManager["Service"];
  readonly getEvents: Effect.Effect<ReadonlyArray<TerminalEvent>>;
}

const createManager = (
  historyLineLimit = 5,
  options: CreateManagerOptions = {},
): Effect.Effect<
  ManagerFixture,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope | ProcessRunner.ProcessRunner
> =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
      const logsDir = join(baseDir, "userdata", "logs", "terminals");
      const ptyAdapter = options.ptyAdapter ?? new FakePtyAdapter();

      const manager = yield* TerminalManager.makeWithOptions({
        logsDir,
        historyLineLimit,
        ptyAdapter,
        ...(options.historyByteLimit !== undefined
          ? { historyByteLimit: options.historyByteLimit }
          : {}),
        ...(options.shellResolver !== undefined ? { shellResolver: options.shellResolver } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.registerTerminalProcesses === undefined
          ? {}
          : { registerTerminalProcesses: options.registerTerminalProcesses }),
        ...(options.subprocessInspector !== undefined
          ? { subprocessInspector: options.subprocessInspector }
          : {}),
        ...(options.processTable !== undefined ? { processTable: options.processTable } : {}),
        ...(options.subprocessPollIntervalMs !== undefined
          ? { subprocessPollIntervalMs: options.subprocessPollIntervalMs }
          : {}),
        processKillGraceMs: options.processKillGraceMs ?? 1,
        ...(options.maxRetainedInactiveSessions !== undefined
          ? { maxRetainedInactiveSessions: options.maxRetainedInactiveSessions }
          : {}),
        ...(options.resolveProviderInstanceEnvironment !== undefined
          ? { resolveProviderInstanceEnvironment: options.resolveProviderInstanceEnvironment }
          : {}),
        ...(options.managedBinaryCacheDir === undefined
          ? {}
          : {
              managedBinaryCacheDir: options.managedBinaryCacheDir,
              managedBinaryToolsDir: options.managedBinaryToolsDir,
            }),
      });
      const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(eventsRef, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return {
        baseDir,
        logsDir,
        join,
        ptyAdapter,
        manager,
        getEvents: Ref.get(eventsRef),
      };
    }),
  );

/** Files whose first write of a terminal's history takes until the test lets it go on. */
const heldHistorySaves = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const reached = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let writes = 0;
  return {
    reached,
    release,
    fileSystem: {
      ...fileSystem,
      writeFileString: (...args: Parameters<typeof fileSystem.writeFileString>) =>
        Effect.suspend(() => {
          writes += 1;
          if (writes > 1) return fileSystem.writeFileString(...args);
          return Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(fileSystem.writeFileString(...args)),
          );
        }),
    },
  };
});

const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

// Apply the existing line policy, then find the longest code-point-aligned byte tail.
function retainedHistory(text: string, maxLines: number, maxBytes = Infinity): string {
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const retained = lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  const capped = terminated ? `${retained}\n` : retained;
  if (Buffer.byteLength(capped) <= maxBytes) return capped;
  const points = Array.from(capped);
  let start = points.length;
  let bytes = 0;
  while (start > 0) {
    const next = Buffer.byteLength(points[start - 1]!);
    if (bytes + next > maxBytes) break;
    bytes += next;
    start -= 1;
  }
  return points.slice(start).join("");
}

it("preserves line and byte limits across arbitrary chunks, Unicode, ANSI sequences, and clear", () => {
  let randomSeed = 0x20260904;
  const fragments = [
    "",
    "a",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    "café",
    "名",
    "🚀",
    "\u001b[31m",
    "\u001b[0m",
    "\u001b]8;;url\u0007",
    "\ud83d",
    "\ude80",
  ];
  const nextFragment = () => {
    randomSeed = (Math.imul(randomSeed, 1_664_525) + 1_013_904_223) >>> 0;
    return fragments[randomSeed % fragments.length]!;
  };

  for (const maxBytes of [0, 3, 8, 64, Infinity]) {
    for (const maxLines of [0, 1, 3, 5, 5_000]) {
      let expected = retainedHistory("before\ninitial\n", maxLines, maxBytes);
      const history = new TerminalManager.BoundedTerminalHistory(
        maxLines,
        "before\ninitial\n",
        maxBytes,
      );
      expect(history.value()).toBe(expected);

      for (let step = 0; step < 300; step += 1) {
        if (step % 73 === 0) {
          history.clear();
          expected = "";
          expect(history.value()).toBe(expected);
        }
        const chunk = nextFragment() + nextFragment();
        history.append(chunk);
        expected = retainedHistory(expected + chunk, maxLines, maxBytes);
        expect(history.value()).toBe(expected);
      }
    }
  }
});

it("bounds long partial lines and joins surrogate pairs across chunk boundaries", () => {
  const maxBytes = 65_539;
  let expected = "";
  const history = new TerminalManager.BoundedTerminalHistory(5_000, "", maxBytes);
  const writes = [
    "a".repeat(16_383) + "😀" + "b".repeat(70_000),
    "\r" + "c".repeat(70_000) + "\ud83d",
    "\ude80" + "d".repeat(100),
    "\uFEFF" + "名".repeat(30_000),
  ];
  for (const text of writes) {
    history.append(text);
    expected = retainedHistory(expected + text, 5_000, maxBytes);
    expect(history.value()).toBe(expected);
    expect(Buffer.byteLength(history.value())).toBeLessThanOrEqual(maxBytes);
  }
});

it("preserves retained lines as older storage is compacted", () => {
  for (const maxLines of [3, 5_000]) {
    let expected = "";
    const history = new TerminalManager.BoundedTerminalHistory(maxLines, expected);
    for (let batch = 0; batch < 40; batch += 1) {
      const chunk = Array.from({ length: 300 }, (_, line) => `${batch}:${line}\n`).join("");
      history.append(chunk);
      expected = retainedHistory(expected + chunk, maxLines);
      expect(history.value()).toBe(expected);
    }
  }
});

it("keeps the complete size at every byte cut in saved history", () => {
  const narrow = "\x1b]7770;34;18\x07";
  for (let cap = 4; cap <= 4 + narrow.length; cap++) {
    const history = new TerminalManager.BoundedTerminalHistory(
      5,
      initialSize + "past" + narrow + "last",
      cap,
    );
    const saved = history.takeUnsaved().text;
    expect(saved.endsWith(narrow + "last")).toBe(true);
    const restored = new TerminalManager.BoundedTerminalHistory(5, saved, cap);
    expect(restored.transcript()).toBe(saved);
  }
});

it("replayTail matches full replay trimming across chunks, modes, and pending sequences", () => {
  const fullTrim = (full: string, maxBytes: number) => {
    const kept = retainedTerminalHistory(full, maxBytes);
    if (kept.length === full.length) return full;
    const dropped = full.slice(0, full.length - kept.length);
    return terminalModesAfter(dropped) + kept;
  };

  // Multi-chunk buffer with earlier terminal modes, dropped prefix modes, multibyte chars, and trailing ESC.
  const history = new TerminalManager.BoundedTerminalHistory(5_000, "", 200_000);
  history.append(initialSize + "\u001b[?1049h\u001b[?2004h");
  for (let index = 0; index < 12; index += 1) {
    history.append(`chunk-${index}-` + "a".repeat(20_000) + "😀名\n");
  }
  const full = history.replay();
  for (const trailing of ["", "\u001b[?1000"]) {
    for (const budget of [0, 16, 128, 4_096, 65_536, 500_000]) {
      expect(history.replayTail(budget, trailing)).toBe(fullTrim(full + trailing, budget));
    }
  }
});

it.layer(
  Layer.merge(NodeServices.layer, ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect.each([
    { method: "open", location: "managed" },
    { method: "restart", location: "managed" },
    { method: "open", location: "no Git permission" },
    { method: "open", location: "no chat permission" },
    { method: "attach", location: "read-only terminal" },
    { method: "open", location: "unrelated" },
    { method: "open", location: "changed binding" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const worktreesDir = path.join(baseDir, "worktrees");
        const worktreePath =
          location === "unmanaged"
            ? path.join(baseDir, "missing")
            : path.join(worktreesDir, "project", "feature");
        const cwd =
          location === "subdirectory"
            ? path.join(worktreePath, "src")
            : location === "unrelated"
              ? path.join(baseDir, "other")
              : worktreePath;
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;
        const prepareLaunch = yield* makePrepareTerminalLaunch(
          () =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("project-1"),
              worktreePath:
                location === "no-worktree"
                  ? null
                  : location === "changed binding"
                    ? path.join(worktreesDir, "other")
                    : worktreePath,
              branch: "feature",
            }),
          [
            ...(location === "read-only terminal" ? [] : ([AuthTerminalOperateScope] as const)),
            ...(location === "no chat permission" ? [] : ([AuthOrchestrationReadScope] as const)),
            ...(location === "no Git permission" ? [] : ([AuthSourceControlWriteScope] as const)),
          ],
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerConfig.ServerConfig)({
                worktreesDir,
              } as ServerConfig.ServerConfig["Service"]),
              ServerSettings.layerTest(),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
              }),
              Layer.mock(GitWorkflowService.GitWorkflowService)({
                pruneWorktrees: () => Effect.void,
                createWorktree: () =>
                  Effect.gen(function* () {
                    creations++;
                    yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie);
                    const cleanup = yield* withWorkspaceLease(
                      worktreePath,
                      Effect.sync(() => {
                        assert.equal(ptyAdapter.spawnInputs.length, 1);
                      }),
                    ).pipe(Effect.forkChild({ startImmediately: true }));
                    yield* Deferred.succeed(cleanupQueued, cleanup);
                    return {} as never;
                  }),
              }),
            ),
          ),
        );
        const input = openInput({
          cwd,
          worktreePath: location === "subdirectory" ? null : worktreePath,
        });
        const launch = prepareLaunch(input).pipe(
          Effect.flatMap(({ input, recover }) =>
            (method === "attach"
              ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
              : method === "restart"
                ? manager
                    .restart(restartInput({ cwd: input.cwd, worktreePath: input.worktreePath }))
                    .pipe(Effect.asVoid)
                : manager.open(input).pipe(Effect.asVoid)
            ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
          ),
        );
        if (location !== "managed" && location !== "subdirectory") {
          const error = yield* launch.pipe(Effect.flip);
          assert.deepEqual(error, new TerminalCwdNotFoundError({ cwd }));
          assert.equal(creations, 0);
          assert.equal(ptyAdapter.spawnInputs.length, 0);
          return;
        }
        yield* launch;
        yield* Fiber.join(yield* Deferred.await(cleanupQueued));
        assert.equal(creations, 1);
        assert.equal(ptyAdapter.spawnInputs.length, 1);
        assert.isTrue(yield* fs.exists(cwd));
      }),
  );

  it.effect("spawns lazily and reuses running terminal per thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const [first, second] = yield* Effect.all(
        [manager.open(openInput()), manager.open(openInput())],
        { concurrency: "unbounded" },
      );
      const third = yield* manager.open(openInput());

      assert.equal(first.threadId, "thread-1");
      assert.equal(first.terminalId, DEFAULT_TERMINAL_ID);
      assert.equal(second.threadId, "thread-1");
      assert.equal(third.threadId, "thread-1");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("attaches to running sessions without restarting them", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();

      yield* manager.open(openInput());
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        {
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          cols: 100,
          rows: 40,
        },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      const snapshot = (yield* Ref.get(attachEvents)).find((event) => event.type === "snapshot");
      expect(snapshot).toBeDefined();
      if (!snapshot || snapshot.type !== "snapshot") return;
      assert.equal(snapshot.snapshot.threadId, "thread-1");
      assert.equal(snapshot.snapshot.terminalId, DEFAULT_TERMINAL_ID);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("keeps attach streams live when a terminal id is closed and reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.open(openInput());

      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["snapshot", "closed", "snapshot"]);
      expect(
        events.filter((event) => event.type === "snapshot").map((event) => event.snapshot.status),
      ).toEqual(["running", "running"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("reads a terminal as it is now, within the client's history budget", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, maxHistoryBytes: 4 };
      const read = manager.current(target, (terminal) => terminal?.history ?? null);
      expect(yield* read).toBeNull();
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.emitData("older new");
      expect(yield* read).toBe(initialSize + " new");
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* read).toBeNull();
    }),
  );

  it.effect("attaches to exited sessions without restarting them", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager();

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitExit({ exitCode: 0, signal: 0 });

      yield* waitFor(
        Effect.map(getEvents, (events) => events.some((event) => event.type === "exited")),
        "1200 millis",
      );

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        openInput({
          env: {
            T3CODE_WORKTREE_PATH: "/tmp/should-not-restart",
          },
          worktreePath: "/tmp/should-not-restart",
        }),
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      const snapshot = (yield* Ref.get(attachEvents)).find((event) => event.type === "snapshot");
      expect(snapshot).toBeDefined();
      if (!snapshot || snapshot.type !== "snapshot") return;
      assert.equal(snapshot.snapshot.status, "exited");
      assert.equal(snapshot.snapshot.worktreePath, null);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("restarts inactive sessions from attach only when requested", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager();

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitExit({ exitCode: 0, signal: 0 });

      yield* waitFor(
        Effect.map(getEvents, (events) => events.some((event) => event.type === "exited")),
        "1200 millis",
      );

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        {
          ...openInput({
            env: {
              T3CODE_WORKTREE_PATH: "/tmp/restart-requested",
            },
            worktreePath: "/tmp/restart-requested",
          }),
          restartIfNotRunning: true,
        },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      const snapshot = (yield* Ref.get(attachEvents)).find((event) => event.type === "snapshot");
      expect(snapshot).toBeDefined();
      if (!snapshot || snapshot.type !== "snapshot") return;
      assert.equal(snapshot.snapshot.status, "running");
      assert.equal(snapshot.snapshot.worktreePath, "/tmp/restart-requested");
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  const makeDirectory = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
      fs.makeDirectory(filePath, { recursive: true }),
    );

  const chmod = (filePath: string, mode: number) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.chmod(filePath, mode));

  const pathExists = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.exists(filePath));

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

  const writeFileString = (filePath: string, contents: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
      fs.writeFileString(filePath, contents),
    );

  it.effect("reports a missing cwd without an artificial cause", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;

      const { manager, baseDir } = yield* createManager();
      const cwd = path.join(baseDir, "missing-cwd");
      const error = yield* Effect.flip(manager.open(openInput({ cwd })));

      expect(error).toMatchObject({
        _tag: "TerminalCwdNotFoundError",
        cwd,
      });
      expect("cause" in error).toBe(false);
    }),
  );

  it.effect("reports a cwd that is not a directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;

      const { manager, baseDir } = yield* createManager();
      const cwd = path.join(baseDir, "cwd-file");
      yield* writeFileString(cwd, "not a directory");
      const error = yield* Effect.flip(manager.open(openInput({ cwd })));

      expect(error).toMatchObject({
        _tag: "TerminalCwdNotDirectoryError",
        cwd,
      });
      expect("cause" in error).toBe(false);
    }),
  );

  it.effect("preserves non-notFound cwd stat failures", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;

      const path = yield* Path.Path;

      const { manager, baseDir } = yield* createManager();
      const blockedRoot = path.join(baseDir, "blocked-root");
      const blockedCwd = path.join(blockedRoot, "cwd");
      yield* makeDirectory(blockedCwd);
      yield* chmod(blockedRoot, 0o000);

      const error = yield* Effect.flip(manager.open(openInput({ cwd: blockedCwd }))).pipe(
        Effect.ensuring(chmod(blockedRoot, 0o755).pipe(Effect.ignore)),
      );

      expect(error).toMatchObject({
        _tag: "TerminalCwdStatError",
        cwd: blockedCwd,
        cause: {
          _tag: "PlatformError",
        },
      });
    }),
  );

  it.effect("finishes startup after the opening client disconnects", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const adapter = new FakePtyAdapter();
      const spawn = adapter.spawn.bind(adapter);
      adapter.spawn = (input) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(ready)),
          Effect.andThen(() => spawn(input)),
        );
      const { manager, getEvents } = yield* createManager(5, { ptyAdapter: adapter });
      const opening = yield* manager.open(openInput()).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const disconnect = yield* Fiber.interrupt(opening).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(ready, undefined);
      yield* Fiber.join(disconnect);
      expect((yield* getEvents).map((event) => event.type)).toEqual(["started"]);
      expect((yield* manager.open(openInput())).status).toBe("running");
      expect(adapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect.each(["restart", "open in another folder", "close"] as const)(
    "a client that leaves in the middle of a %s leaves no dead terminal behind",
    (action) =>
      Effect.gen(function* () {
        const saving = yield* heldHistorySaves;
        const { manager, ptyAdapter, baseDir, getEvents } = yield* createManager().pipe(
          Effect.provideService(FileSystem.FileSystem, saving.fileSystem),
        );
        yield* manager.open(openInput());
        const request: Effect.Effect<unknown, TerminalError> =
          action === "restart"
            ? manager.restart(restartInput())
            : action === "close"
              ? manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID })
              : manager.open(openInput({ cwd: baseDir }));
        const client = yield* request.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(saving.reached);
        const disconnect = yield* Fiber.interrupt(client).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(saving.release, undefined);
        yield* Fiber.join(disconnect);
        const status = yield* manager.current(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (snapshot) => snapshot?.status ?? "closed",
        );
        expect(status).toBe(action === "close" ? "closed" : "running");
        expect(ptyAdapter.processes).toHaveLength(action === "close" ? 1 : 2);
        expect((yield* getEvents).at(-1)?.type).toBe(
          action === "close" ? "closed" : action === "restart" ? "restarted" : "started",
        );
      }),
  );

  it.effect.each(["before", "after"] as const)(
    "a viewer sees the new terminal running when the old one closes just %s it looks",
    (when) =>
      Effect.gen(function* () {
        const saving = yield* heldHistorySaves;
        const { manager, ptyAdapter } = yield* createManager().pipe(
          Effect.provideService(FileSystem.FileSystem, saving.fileSystem),
        );
        const terminal = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        yield* manager.open(openInput());
        ptyAdapter.processes[0]!.emitData("old\n");
        const looking = yield* Deferred.make<void>();
        const reopened = yield* Deferred.make<void>();
        let seen = nextTerminalAttachSeedState();
        const attach = manager
          .attachStream(openInput(), (event) =>
            Effect.gen(function* () {
              seen = applyTerminalAttachStreamEvent(seen, event);
              yield* Deferred.succeed(looking, undefined);
              if (when === "after") yield* Deferred.await(reopened);
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        if (when === "before") {
          const closing = yield* manager
            .close(terminal)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(saving.reached);
          const viewer = yield* attach;
          yield* Deferred.succeed(saving.release, undefined);
          yield* Fiber.join(closing);
          yield* Fiber.join(viewer);
        } else {
          yield* Deferred.succeed(saving.release, undefined);
          const viewer = yield* attach;
          yield* Deferred.await(looking);
          yield* manager.close(terminal);
          yield* manager.open(openInput());
          yield* Deferred.succeed(reopened, undefined);
          yield* Fiber.join(viewer);
        }
        expect(yield* manager.current(terminal, (now) => now?.status)).toBe("running");
        expect(seen.status).toBe("running");
      }),
  );

  it.effect("restarting a terminal that just printed does not wait for its delayed save", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, {
        processKillGraceMs: 0,
      });
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.emitData("building\n");
      // The save of that line now waits for more output, and the clock stands still.
      yield* TestClock.adjust("10 millis");
      const restarting = yield* manager.restart(restartInput()).pipe(Effect.forkChild);
      const restarted = yield* Fiber.await(restarting).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(restarting);
      expect(Option.isSome(restarted)).toBe(true);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe("");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("closing a terminal does not wait until the output of other terminals is saved", () =>
    Effect.gen(function* () {
      const saving = yield* heldHistorySaves;
      const { manager, ptyAdapter } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, saving.fileSystem),
      );
      yield* manager.open(openInput());
      yield* manager.open(openInput({ terminalId: "term-2" }));
      ptyAdapter.processes[0]!.emitData("building\n");
      yield* Deferred.await(saving.reached);
      const closed = yield* manager
        .close({ threadId: "thread-1", terminalId: "term-2" })
        .pipe(Effect.timeoutOption("5 seconds"));
      yield* Deferred.succeed(saving.release, undefined);
      expect(Option.isSome(closed)).toBe(true);
    }),
  );

  it.effect("handles an exit replayed during subscription after publishing startup", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      ptyAdapter.exitOnSubscribe = { exitCode: 7, signal: null };
      const { manager, getEvents } = yield* createManager(5, { ptyAdapter });
      const exited = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      yield* Deferred.await(exited);
      const events = yield* getEvents;
      expect(events.map((event) => event.type)).toEqual(["started", "exited"]);
      expect(events[1]).toMatchObject({ exitCode: 7 });
      const attached: TerminalAttachStreamEvent[] = [];
      const stopAttach = yield* manager.attachStream(openInput(), (event) =>
        Effect.sync(() => {
          attached.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
      expect(attached.find((event) => event.type === "snapshot")).toMatchObject({
        snapshot: { status: "exited", exitCode: 7 },
      });
    }),
  );

  it.effect("supports asynchronous PTY spawn effects", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        ptyAdapter: new FakePtyAdapter("async"),
      });

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.processes).toHaveLength(1);
    }),
  );

  it.effect(
    "orders each successful size change before even synchronous redraws in live output and history",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const target = openInput();
        const output = yield* Queue.unbounded<string>();
        const stop = yield* manager.attachStream(target, (event) =>
          event.type === "snapshot" || event.type === "output"
            ? Queue.offer(
                output,
                event.type === "output" ? event.data : event.snapshot.history,
              ).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        expect(yield* Queue.take(output)).toBe(initialSize);
        const pty = ptyAdapter.processes[0]!;
        const resize = pty.resize.bind(pty);
        pty.resize = (cols, rows) => {
          resize(cols, rows);
          pty.emitData("redraw");
        };
        pty.emitData("before");
        pty.resizeFailure = new Error("resize failed");
        yield* Effect.flip(manager.resize({ ...target, cols: 99, rows: 24 }));
        pty.resizeFailure = undefined;
        yield* manager.resize({ ...target, cols: 25, rows: 24 });
        yield* manager.resize({ ...target, cols: 25, rows: 24 });
        const mark = "\x1b]7770;25;24\x07";
        const wide = "\x1b]7770;100;30\x07";
        const tall = "\x1b]7770;100;32\x07";
        const opened = yield* manager.open({ ...target, rows: 30 });
        const history = initialSize + "before" + mark + "redraw" + wide + "redraw";
        expect(opened.history).toBe(history);
        const attached = yield* Deferred.make<string>();
        const unsubscribe = yield* manager.attachStream({ ...target, rows: 32 }, (event) =>
          event.type === "snapshot"
            ? Deferred.succeed(attached, event.snapshot.history).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(yield* Deferred.await(attached)).toBe(history + tall + "redraw");
        for (const expected of ["before", mark, "redraw", wide, "redraw", tall, "redraw"])
          expect(yield* Queue.take(output)).toBe(expected);
        expect(pty.resizeCalls).toEqual([
          { cols: 25, rows: 24 },
          { cols: 100, rows: 30 },
          { cols: 100, rows: 32 },
        ]);
        yield* manager.clear(target);
        expect(yield* manager.current(target, (s) => s?.history)).toBe(tall);
        expect((yield* manager.restart(restartInput())).history).toBe(initialSize);
      }),
  );

  it.effect("only the server puts size marks in output, snapshots and saved history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents, logsDir } = yield* createManager(500);
      const target = openInput();
      yield* manager.open(target);
      const process = ptyAdapter.processes[0]!;
      const spoof = "\x1b]7770;1000;500\x07";
      const other = "\x1b]777;notify;ok\x07\x1b[32m界🙂\x1b[0m";
      const harmless = (text: string) => text.replaceAll("\x1b]7770;", "\x1b]7771;");
      let expected = "";
      const live = Effect.map(getEvents, (events) =>
        events.map((e) => (e.type === "output" ? e.data : "")).join(""),
      );
      for (let cut = 0; cut <= spoof.length; cut++) {
        process.emitData(other + spoof.slice(0, cut));
        const waits = cut < "\x1b]7770;".length;
        const shown = expected + other + (waits ? "" : harmless(spoof.slice(0, cut)));
        expect(yield* live).toBe(shown);
        expect(yield* manager.current(target, (s) => s?.history)).toBe(initialSize + shown);
        process.emitData(spoof.slice(cut) + "after");
        expected += other + harmless(spoof) + "after";
        expect(yield* live).toBe(expected);
      }
      // Taking out the inner mark would leave the outer one.
      for (const nested of [
        "\x1b]7770;40;\x1b]7770;2;2\x0710\x07",
        "\x1b\x1b]7770;]7770;3;3\x07",
        "\x1b]7770\x1b]7770;;4;4\x07",
      ]) {
        for (let cut = 0; cut <= nested.length; cut++) {
          process.emitData(nested.slice(0, cut));
          process.emitData(nested.slice(cut));
          expected += harmless(nested);
        }
        for (const ch of nested) process.emitData(ch);
        expected += harmless(nested);
      }
      expect(yield* live).toBe(expected);
      expect(TERMINAL_SIZE_MARK.test(expected)).toBe(false);
      yield* manager.close(target);
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe(initialSize + expected);
    }),
  );

  it.effect(
    "never lets stripped queries join program output into a forged size mark in history or secondary live streams",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager(500);
        const target = openInput();
        yield* manager.open(target);
        const process = ptyAdapter.processes[0]!;
        const secondary: string[] = [];
        const closePrimary = yield* manager.attachStream(target, () => Effect.void);
        const closeSecondary = yield* manager.attachStream(target, (event) =>
          Effect.sync(() => {
            if (event.type === "output") secondary.push(event.data);
          }),
        );

        const attacks = [
          "\x1b]7770\x1b[6n;1000;500\x07",
          "\x1b]77\x1b[5n70\x1b[c;1000;500\x07",
          "\x1b]\x1b]10;?\x077770;1000;500\x07",
          "\x1b]7770\x1bP$qm\x1b\\;1000;500\x07",
        ];
        for (const attack of attacks) {
          process.emitData(attack);
          for (let cut = 1; cut < attack.length; cut++) {
            process.emitData(attack.slice(0, cut));
            process.emitData(attack.slice(cut));
          }
          for (const ch of attack) process.emitData(ch);
        }

        // Real server resize interleaved with a split forged prefix must survive intact.
        process.emitData("\x1b]7770\x1b[6n");
        yield* manager.resize({ ...target, cols: 40, rows: 12 });
        process.emitData(";1000;500\x07plain");

        const history = yield* manager.current(target, (s) => s?.history ?? "");
        const secondaryOut = secondary.join("");
        const allSizeMarks = (text: string) =>
          [...text.matchAll(new RegExp(TERMINAL_SIZE_MARK.source, "g"))].map((m) => m[0]);

        expect(allSizeMarks(history)).toEqual([initialSize, "\x1b]7770;40;12\x07"]);
        expect(allSizeMarks(secondaryOut)).toEqual(["\x1b]7770;40;12\x07"]);
        expect(history.endsWith("plain")).toBe(true);

        // Ordinary output stays byte-for-byte identical.
        const ordinary = "plain line\r\n\x1b[32mgreen\x1b[0m 界🙂 \x1b]777;notify;ok\x07";
        const beforeOrdinary = yield* manager.current(target, (s) => s?.history ?? "");
        process.emitData(ordinary);
        expect(yield* manager.current(target, (s) => s?.history ?? "")).toBe(
          beforeOrdinary + ordinary,
        );

        closeSecondary();
        closePrimary();
        yield* manager.close(target);
        const saved = yield* readFileString(yield* historyLogPath(logsDir));
        expect(allSizeMarks(saved)).toEqual([initialSize, "\x1b]7770;40;12\x07"]);
      }),
  );

  it.effect("puts a size mark before the control that cuts an unfinished one short", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager();
      const target = openInput();
      yield* manager.open(target);
      const process = ptyAdapter.processes[0]!;
      let expected = "";
      let cols = 40;
      for (const next of ["\x1b[32mgreen\x1b[0m", "\x9b32mgreen", "\x18plain", "\x1aplain"]) {
        process.emitData("text\x1b[31");
        yield* manager.resize({ ...target, cols, rows: 24 });
        process.emitData(next);
        expected += `text\x1b[31\x1b]7770;${cols++};24\x07${next}`;
        expect((yield* getEvents).map((e) => (e.type === "output" ? e.data : "")).join("")).toBe(
          expected,
        );
        expect(yield* manager.current(target, (s) => s?.history)).toBe(initialSize + expected);
      }
    }),
  );

  it.effect("finishes a split control before a size mark in live output and replay", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager();
      const target = openInput();
      yield* manager.open(target);
      const process = ptyAdapter.processes[0]!;
      let cols = 40;
      let live = "";
      let replay = initialSize;
      for (const control of [
        "\x1b[31m",
        "\x1b]8;;link\x1b\\",
        "\x1b[6n",
        "\x1bP$q m\x1b\\",
        "\x1b(B",
      ]) {
        // ESC ] alone can still be a private mark. The next byte rules it out.
        const cut = control.startsWith("\x1b]") ? 3 : 2;
        process.emitData("before" + control.slice(0, cut));
        expect((yield* getEvents).at(-1)).toMatchObject({
          type: "output",
          data: "before" + control.slice(0, cut),
        });
        yield* manager.resize({ ...target, cols, rows: 24 });
        for (const byte of control.slice(cut, -1)) process.emitData(byte);
        process.emitData(control.at(-1) + "text");
        const mark = `\x1b]7770;${cols++};24\x07`;
        live += "before" + control + mark + "text";
        const query = control === "\x1b[6n" || control.startsWith("\x1bP");
        replay += "before" + (query ? "" : control) + mark + "text";
        expect((yield* getEvents).map((e) => (e.type === "output" ? e.data : "")).join("")).toBe(
          live,
        );
        expect(yield* manager.current(target, (s) => s?.history)).toBe(replay);
      }
    }),
  );

  it.effect(
    "only one writable viewer answers a live query, even after the last resize came from a closed window",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const target = openInput();
        const { threadId, terminalId } = target;
        const phone: string[] = [];
        const window: string[] = [];
        const record = (chunks: string[]) => (event: TerminalAttachStreamEvent) =>
          Effect.sync(() => {
            if (event.type === "output") chunks.push(event.data);
          });
        const stop = yield* manager.attachStream(
          { ...target, fallbackReplies: true },
          record(phone),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        const observe = yield* manager.observeStream({ threadId, terminalId }, () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(observe));
        const process = ptyAdapter.processes[0]!;
        const ask = "\x1b[6n\x1b[c\x1b[>c\x1b[?25$p\x1b[?u\x1b[>q";
        const colors = "\x1b]11;?\x07";
        const draw = "left\x1b[24Gright";
        process.emitData(ask + colors);
        expect(phone.join("")).toBe(ask + colors);
        const closeWindow = yield* manager.attachStream({ threadId, terminalId }, record(window));
        phone.length = 0;
        process.emitData(draw + ask + colors + draw);
        expect(window.join("")).toBe(draw + ask + colors + draw);
        expect(phone.join("")).toBe(draw + draw);
        phone.length = 0;
        process.emitData("\x1b[6");
        yield* manager.resize({ threadId, terminalId, cols: 120, rows: 30 });
        process.emitData("n" + draw + ask + colors);
        expect(phone.join("")).toBe("\x1b[6\x18\x1b]7770;120;30\x07" + draw);
        phone.length = 0;
        process.emitData("\x1b]11;");
        process.emitData("?\x07" + draw + "\x1b]11;#ffffff\x07\x1b]4;1;?\x07");
        expect(phone.join("")).toBe("\x1b]11;\x18" + draw + "\x1b]11;#ffffff\x07\x1b]4;1;?\x07");
        closeWindow();
        phone.length = 0;
        process.emitData(ask + colors);
        expect(phone.join("")).toBe(ask + colors);
      }),
  );

  it.effect("of two windows on one terminal, the one opened last answers a program", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = openInput();
      const shown = [[], []] as [string[], string[]];
      const open = (chunks: string[]) =>
        manager.attachStream(target, (event) =>
          Effect.sync(() => {
            if (event.type === "output") chunks.push(event.data);
          }),
        );
      const closeFirst = yield* open(shown[0]);
      yield* Effect.addFinalizer(() => Effect.sync(closeFirst));
      const closeSecond = yield* open(shown[1]);
      const process = ptyAdapter.processes[0]!;
      process.emitData("one\x1b[6ntwo");
      expect(shown.map((chunks) => chunks.join(""))).toEqual(["onetwo", "one\x1b[6ntwo"]);
      closeSecond();
      process.emitData("\x1b[6n");
      expect(shown[0].join("")).toBe("onetwo\x1b[6n");
    }),
  );

  it.effect.each([false, true])(
    "keeps the phone answering through a query absorbed by the other viewer's snapshot (fallback %s)",
    (fallbackReplies) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const target = openInput();
        const phone: string[] = [];
        const stop = yield* manager.attachStream({ ...target, fallbackReplies: true }, (event) =>
          Effect.sync(() => {
            if (event.type === "output") phone.push(event.data);
          }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        const process = ptyAdapter.processes[0]!;
        process.resize = () => process.emitData("\x1b[6n");
        const other: string[] = [];
        const close = yield* manager.attachStream(
          { ...target, cols: 110, fallbackReplies },
          (event) =>
            Effect.sync(() => {
              if (event.type === "output") other.push(event.data);
            }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(close));
        expect(phone.join("").split("\x1b[6n")).toHaveLength(2);
        expect(other.join("")).not.toContain("\x1b[6n");
        process.emitData("\x1b[6n");
        expect(phone.join("").split("\x1b[6n")).toHaveLength(2);
        expect(other.join("").split("\x1b[6n")).toHaveLength(2);
      }),
  );

  it.effect("a phone reconnecting alone receives the resize query as live output once", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = openInput();
      yield* manager.open(target);
      const process = ptyAdapter.processes[0]!;
      process.emitData("old\x1b[6n");
      process.resize = () => process.emitData("new\x1b[6n");
      const chunks: string[] = [];
      const close = yield* manager.attachStream(
        { ...target, cols: 110, fallbackReplies: true },
        (event) =>
          Effect.sync(() => {
            if (event.type === "snapshot") chunks.push(event.snapshot.history);
            if (event.type === "output") chunks.push(event.data);
          }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(close));
      expect(chunks.join("")).toBe(initialSize + "old\x1b]7770;110;24\x07new\x1b[6n");
      expect(chunks[0]).not.toContain("\x1b[6n");
    }),
  );

  it.effect("rejects a delayed program reply from a replaced shell without dropping input", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = openInput();
      const first = yield* manager.open(target);
      const current = yield* manager.restart(restartInput());
      const data = "\x1b[2;3R";
      yield* manager.write({ ...target, data, replyToShellId: first.shellId });
      yield* manager.write({ ...target, data: "x" });
      yield* manager.write({ ...target, data, replyToShellId: current.shellId });
      expect(ptyAdapter.processes[1]!.writes).toEqual(["x", data]);
    }),
  );

  it.effect("the rest of a paste cannot land in another shell under the same terminal number", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = openInput();
      const first = yield* manager.open(target);
      const write = (expectedShellId: string | undefined, data: string) =>
        manager.write(decodeTerminalWrite({ ...target, expectedShellId, data }));
      yield* write(first.shellId, "first part");
      const next = yield* manager.restart(restartInput());
      const late = yield* Effect.exit(write(first.shellId, "last part\r"));
      yield* write(next.shellId, "new input");
      expect(ptyAdapter.processes[0]!.writes).toEqual(["first part"]);
      expect(ptyAdapter.processes[1]!.writes).toEqual(["new input"]);
      expect(Exit.isFailure(late)).toBe(true);
    }),
  );

  it.effect(
    "late exit cleanup cannot kill the next shell or erase history kept at settlement",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const target = openInput();
        const first = yield* manager.open(target);
        const cleanup = (expectedShellId: string | undefined) =>
          manager.close(decodeTerminalClose({ ...target, expectedShellId, deleteHistory: true }));
        const next = yield* manager.restart(restartInput());
        yield* cleanup(first.shellId);
        expect(ptyAdapter.processes[1]!.killed).toBe(false);
        ptyAdapter.processes[1]!.emitData("kept output");
        yield* manager.close(target);
        yield* cleanup(next.shellId);
        const restored = yield* manager.open(target);
        expect(restored.history).toContain("kept output");
        yield* cleanup(restored.shellId);
        expect(ptyAdapter.processes[2]!.killed).toBe(true);
        expect((yield* manager.open(target)).history).not.toContain("kept output");
      }),
  );

  it.effect("keeps the shell id through reattachment and replaces it on restart", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      const target = openInput();
      const first = yield* manager.open(target);
      expect(first.shellId).toBeTruthy();
      expect((yield* manager.open(target)).shellId).toBe(first.shellId);
      expect((yield* manager.restart(restartInput())).shellId).not.toBe(first.shellId);
    }),
  );

  it.effect("forwards write and resize to active pty process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      yield* manager.write({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        data: "ls\n",
      });
      yield* manager.resize({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        cols: 120,
        rows: 30,
      });

      expect(process.writes).toEqual(["ls\n"]);
      expect(process.resizeCalls).toEqual([{ cols: 120, rows: 30 }]);
    }),
  );

  it.effect("preserves structured context and causes for PTY I/O failures", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      const writeCause = new Error("PTY input handle is unavailable");
      process.writeFailure = writeCause;
      const writeError = yield* Effect.flip(
        manager.write({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          data: "secret input that must not be attached to the error",
        }),
      );

      expect(writeError).toMatchObject({
        _tag: "TerminalWriteError",
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        terminalPid: process.pid,
      });
      expect(writeError.cause).toBe(writeCause);
      expect(writeError).not.toHaveProperty("data");

      const resizeCause = new Error("PTY resize handle is unavailable");
      process.resizeFailure = resizeCause;
      const resizeError = yield* Effect.flip(
        manager.resize({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          cols: 132,
          rows: 40,
        }),
      );

      expect(resizeError).toMatchObject({
        _tag: "TerminalResizeError",
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        terminalPid: process.pid,
        cols: 132,
        rows: 40,
      });
      expect(resizeError.cause).toBe(resizeCause);

      process.resizeFailure = undefined;
      yield* manager.open(openInput({ cols: 132, rows: 40 }));
      expect(process.resizeCalls).toEqual([{ cols: 132, rows: 40 }]);
    }),
  );

  it.effect("ignores delayed resize requests after a terminal closes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.resize({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        cols: 120,
        rows: 30,
      });

      expect(process.resizeCalls).toEqual([]);
    }),
  );

  it.effect("resizes running terminal on open when a different size is requested", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ cols: 100, rows: 24 }));
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      const reopened = yield* manager.open(openInput({ cols: 120, rows: 30 }));

      assert.equal(reopened.status, "running");
      expect(process.resizeCalls).toEqual([{ cols: 120, rows: 30 }]);
    }),
  );

  it.effect("supports multiple terminals per thread independently", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "term-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      yield* manager.write({ threadId: "thread-1", terminalId: "default", data: "pwd\n" });
      yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });

      expect(first.writes).toEqual(["pwd\n"]);
      expect(second.writes).toEqual(["ls\n"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("clears transcript and emits cleared event", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir, getEvents } = yield* createManager();
      const path = yield* Path.Path;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("hello\n");
      yield* waitFor(
        historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );
      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
      yield* waitFor(
        historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(readFileString),
          Effect.map((text) => text === ""),
        ),
      );

      const events = yield* getEvents;
      expect(events.some((event) => event.type === "cleared")).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "cleared" &&
            event.threadId === "thread-1" &&
            event.terminalId === DEFAULT_TERMINAL_ID,
        ),
      ).toBe(true);
    }),
  );

  it.effect("a client that joins in the middle of a colour sequence sees no loose characters", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("plain \u001b[38;5;");
      const seen: Array<string> = [];
      const stop = yield* manager.attachStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) =>
          Effect.sync(() => {
            if (event.type === "snapshot") seen.push(event.snapshot.history);
            if (event.type === "output") seen.push(event.data);
          }),
      );
      process.emitData("12mcolour");
      stop();
      expect(seen.join("")).toBe(initialSize + "plain \u001b[38;5;12mcolour");
    }),
  );

  it.effect(
    "a title or picture that never ends does not hold back what the terminal shows next",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(100_000);
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const history = Effect.map(manager.open(openInput()), (terminal) => terminal.history);
        // A terminal ends the title at the next escape, so the history does too.
        process.emitData("\u001b]0;half a title\u001b[31mred\u001b[0m\n");
        expect(yield* history).toBe(initialSize + "\u001b]0;half a title\u001b[31mred\u001b[0m\n");
        process.emitData("\u001bPq");
        const lines = Array.from({ length: 2_000 }, (_, line) => `line ${line}\n`);
        for (const line of lines) process.emitData(line);
        yield* manager.close({ threadId: "thread-1" });
        expect(yield* history).toContain(lines.join(""));
      }),
  );

  it.effect.each(["\u001b[", "\u009b", "\u001b("])(
    "bounds a never-ending escape sequence in history (%j)",
    (prefix) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit: 64 });
        const output = yield* Queue.unbounded<string>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" ? Effect.asVoid(Queue.offer(output, event.data)) : Effect.void,
        );
        yield* manager.open(openInput());
        const chunk = (prefix.endsWith("(") ? " " : "1").repeat(5_000);
        for (const data of [prefix + chunk, chunk]) {
          ptyAdapter.processes[0]!.emitData(data);
          expect(yield* Queue.take(output)).toBe(data);
        }
        stop();
        expect(yield* manager.current(openInput(), (snapshot) => snapshot?.history.length)).toBe(
          initialSize.length + 64,
        );
        yield* manager.close({ threadId: "thread-1" });
        expect((yield* manager.open(openInput())).history).toBe(initialSize + chunk.slice(-64));
      }),
  );

  it.effect("a client keeps what a terminal prints while its cleared history is being saved", () =>
    Effect.gen(function* () {
      const saving = yield* heldHistorySaves;
      const { manager, ptyAdapter } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, saving.fileSystem),
      );
      yield* manager.open(openInput());
      const terminal = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      let client = nextTerminalAttachSeedState();
      const printed = yield* Deferred.make<void>();
      const stop = yield* manager.attachStream(terminal, (event) =>
        Effect.suspend(() => {
          client = applyTerminalAttachStreamEvent(client, event);
          return event.type === "output"
            ? Effect.asVoid(Deferred.succeed(printed, undefined))
            : Effect.void;
        }),
      );
      const clearing = yield* manager
        .clear(terminal)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(saving.reached);
      ptyAdapter.processes[0]!.emitData("after\n");
      yield* Deferred.await(printed);
      yield* Deferred.succeed(saving.release, undefined);
      yield* Fiber.join(clearing);
      stop();
      expect(yield* manager.current(terminal, (snapshot) => snapshot?.history)).toBe(
        initialSize + "after\n",
      );
      expect(terminalOutputText(client.output)).toBe(initialSize + "after\n");
    }),
  );

  it.effect("clearing keeps an exit that is still in line and a sequence that is half here", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      const exited = yield* Deferred.make<void>();
      yield* manager.subscribe((event) =>
        event.type === "exited" ? Effect.asVoid(Deferred.succeed(exited, undefined)) : Effect.void,
      );
      process.emitData("old \u001b[38;5;");
      yield* Deferred.await(reached);
      process.emitData("12mnew");
      process.emitExit({ exitCode: 3, signal: null });
      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(exited);
      const terminal = yield* manager.current(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (snapshot) => snapshot,
      );
      expect(terminal).toMatchObject({
        status: "exited",
        exitCode: 3,
        history: initialSize + "\u001b[38;5;12mnew",
      });
      expect((yield* getEvents).filter((event) => event.type === "output")).toHaveLength(2);
    }),
  );

  it.effect("a terminal with a long history opens when its history file cannot be shortened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { manager, logsDir } = yield* createManager(3).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "writeFileString",
                pathOrDescriptor: path,
                description: "ENOSPC: no space left on device, write",
              }),
            ),
        }),
      );
      yield* fs.writeFileString(yield* historyLogPath(logsDir), "1\n2\n3\n4\n5\n");
      const opened = yield* manager.open(openInput());
      expect(opened).toMatchObject({ status: "running", history: initialSize + "3\n4\n5\n" });
    }),
  );

  it.effect("a terminal closed while its processes are read is not kept as a port's owner", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const read = yield* Deferred.make<void>();
      const registered: Array<string> = [];
      const second = yield* Deferred.make<void>();
      const { manager } = yield* createManager(5, {
        subprocessPollIntervalMs: 1,
        subprocessInspector: () =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(read)),
            Effect.as({ hasRunningSubprocess: true, childCommand: "node", processIds: [1] }),
          ),
        registerTerminalProcesses: ({ terminalId }) =>
          Effect.suspend(() => {
            registered.push(terminalId);
            return terminalId === "second" ? Deferred.succeed(second, undefined) : Effect.void;
          }),
      });
      yield* manager.open(openInput({ terminalId: "first" }));
      yield* Deferred.await(reading);
      yield* manager.close({ threadId: "thread-1", terminalId: "first" });
      yield* manager.open(openInput({ terminalId: "second" }));
      yield* Deferred.succeed(read, undefined);
      yield* Deferred.await(second);
      expect(registered).not.toContain("first");
    }),
  );

  it.effect("restarts terminal with empty transcript and respawns pty", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const firstProcess = ptyAdapter.processes[0];
      expect(firstProcess).toBeDefined();
      if (!firstProcess) return;
      firstProcess.emitData("before restart\n");
      const path = yield* Path.Path;
      yield* waitFor(
        historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );

      const snapshot = yield* manager.restart(restartInput());
      assert.equal(snapshot.history, initialSize);
      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      yield* waitFor(
        historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(readFileString),
          Effect.map((text) => text === ""),
        ),
      );
    }),
  );

  it.effect("restarts a running session when open is called with a different cwd", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir, baseDir } = yield* createManager();
      const path = yield* Path.Path;
      const originalCwd = path.join(baseDir, "original");
      const differentCwd = path.join(baseDir, "different");
      yield* makeDirectory(originalCwd);
      yield* makeDirectory(differentCwd);

      yield* manager.open(openInput({ cwd: originalCwd }));
      const firstProcess = ptyAdapter.processes[0];
      expect(firstProcess).toBeDefined();
      if (!firstProcess) return;

      firstProcess.emitData("before reopen\n");
      const logPath = yield* historyLogPath(logsDir);
      yield* waitFor(pathExists(logPath));

      const reopened = yield* manager.open(openInput({ cwd: differentCwd }));

      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      assert.equal(firstProcess.killed, true);
      assert.equal(reopened.cwd, differentCwd);
      assert.equal(reopened.history, initialSize);
      yield* waitFor(Effect.map(readFileString(logPath), (text) => text === ""));
    }),
  );

  it.effect("propagates explicit worktree metadata through snapshots and lifecycle events", () =>
    Effect.gen(function* () {
      const { manager, getEvents, baseDir } = yield* createManager();
      const path = yield* Path.Path;
      const firstWorktreePath = path.join(baseDir, "worktrees", "feature-a");
      const secondWorktreePath = path.join(baseDir, "worktrees", "feature-b");
      yield* makeDirectory(firstWorktreePath);
      yield* makeDirectory(secondWorktreePath);
      const startedSnapshot = yield* manager.open(
        openInput({
          cwd: firstWorktreePath,
          worktreePath: firstWorktreePath,
        }),
      );
      const restartedSnapshot = yield* manager.restart(
        restartInput({
          cwd: secondWorktreePath,
          worktreePath: secondWorktreePath,
        }),
      );

      assert.equal(startedSnapshot.worktreePath, firstWorktreePath);
      assert.equal(restartedSnapshot.worktreePath, secondWorktreePath);

      const events = yield* getEvents;
      const startedEvent = events.find(
        (event): event is Extract<TerminalEvent, { type: "started" }> => event.type === "started",
      );
      const restartedEvent = events.find(
        (event): event is Extract<TerminalEvent, { type: "restarted" }> =>
          event.type === "restarted",
      );

      assert.equal(startedEvent?.snapshot.worktreePath, firstWorktreePath);
      assert.equal(restartedEvent?.snapshot.worktreePath, secondWorktreePath);
    }),
  );

  it.effect("preserves worktree metadata when reopening an exited session", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents, baseDir } = yield* createManager();
      const path = yield* Path.Path;
      const worktreePath = path.join(baseDir, "worktrees", "feature-a");
      yield* makeDirectory(worktreePath);

      yield* manager.open(
        openInput({
          cwd: worktreePath,
          worktreePath,
        }),
      );

      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;
      process.emitExit({ exitCode: 0, signal: 0 });

      yield* waitFor(
        Effect.map(getEvents, (events) => events.some((event) => event.type === "exited")),
      );

      const reopenedSnapshot = yield* manager.open(
        openInput({
          cwd: worktreePath,
          worktreePath,
        }),
      );

      assert.equal(reopenedSnapshot.worktreePath, worktreePath);

      const events = yield* getEvents;
      const reopenedEvent = events
        .toReversed()
        .find(
          (event): event is Extract<TerminalEvent, { type: "started" }> => event.type === "started",
        );

      assert.equal(reopenedEvent?.snapshot.worktreePath, worktreePath);
    }),
  );

  it.effect("emits exited event and reopens with clean transcript after exit", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir, getEvents } = yield* createManager();
      const path = yield* Path.Path;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;
      process.emitData("old data\n");
      yield* waitFor(
        historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );
      process.emitExit({ exitCode: 0, signal: 0 });

      yield* waitFor(
        Effect.map(getEvents, (events) => events.some((event) => event.type === "exited")),
      );
      const reopened = yield* manager.open(openInput());

      assert.equal(reopened.history, initialSize);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(
        yield* historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(readFileString),
        ),
      ).toBe("");
    }),
  );

  it.effect("ignores trailing writes after terminal exit", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitExit({ exitCode: 0, signal: 0 });

      yield* manager.write({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        data: "\r",
      });
      expect(process.writes).toEqual([]);
    }),
  );

  it.effect("emits subprocess activity events when child-process state changes", () =>
    Effect.gen(function* () {
      let inspect: {
        readonly hasRunningSubprocess: boolean;
        readonly childCommand: string | null;
        readonly processIds: ReadonlyArray<number>;
      } = { hasRunningSubprocess: false, childCommand: null, processIds: [] };
      const { manager, getEvents } = yield* createManager(5, {
        subprocessInspector: () => Effect.succeed(inspect),
        subprocessPollIntervalMs: 20,
      });

      yield* manager.open(openInput());
      expect((yield* getEvents).some((event) => event.type === "activity")).toBe(false);

      const prefix = "a".repeat(127);
      inspect = {
        hasRunningSubprocess: true,
        childCommand: prefix + "😀tail",
        processIds: [100, 101],
      };
      yield* waitFor(
        Effect.map(getEvents, (events) =>
          events.some(
            (event) =>
              event.type === "activity" &&
              event.hasRunningSubprocess === true &&
              event.label === prefix,
          ),
        ),
        "1200 millis",
      );

      expect(yield* manager.hasRunningThreadCommand!("thread-1")).toBe(true);
      expect(yield* manager.hasRunningThreadCommand!("another-chat")).toBe(false);

      inspect = { hasRunningSubprocess: false, childCommand: null, processIds: [] };
      yield* waitFor(
        Effect.map(getEvents, (events) =>
          events.some(
            (event) =>
              event.type === "activity" &&
              event.hasRunningSubprocess === false &&
              event.label === "Terminal 1",
          ),
        ),
        "1200 millis",
      );
      expect(yield* manager.hasRunningThreadCommand!("thread-1")).toBe(false);
    }),
  );

  it.effect("tells when a typed command is done, however short or long it ran", () =>
    Effect.gen(function* () {
      let running = false;
      let checks = 0;
      const { manager } = yield* createManager(5, {
        subprocessInspector: () =>
          Effect.sync(() => {
            checks += 1;
            return {
              hasRunningSubprocess: running,
              childCommand: running ? "vim" : null,
              processIds: [],
            };
          }),
        subprocessPollIntervalMs: 5,
      });
      const ended = yield* Queue.unbounded<string>();
      yield* manager.subscribeCommandEnd!((cwd) => Queue.offer(ended, cwd));
      const input = openInput();
      yield* manager.open(input);
      const type = (data: string) =>
        manager.write({ threadId: input.threadId, terminalId: input.terminalId, data });
      const afterFourChecks = Effect.suspend(() => {
        const until = checks + 4;
        return waitFor(
          Effect.sync(() => checks >= until),
          "2 seconds",
        );
      });

      // Over before any activity check could see it.
      yield* type("git checkout main\r");
      expect(yield* Queue.take(ended)).toBe(input.cwd);

      running = true;
      yield* type("vim notes.md\r");
      yield* afterFourChecks;
      expect(yield* Queue.size(ended)).toBe(0);
      running = false;
      expect(yield* Queue.take(ended)).toBe(input.cwd);

      // Words that were not sent are no command.
      yield* type("rm -r");
      yield* afterFourChecks;
      expect(yield* Queue.size(ended)).toBe(0);
    }),
  );

  it.effect.each(["leaving the shell", "closing the terminal"] as const)(
    "tells that a typed command is done when %s comes right after it",
    (end) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          // No activity check comes in time, as when both are typed within a second.
          subprocessPollIntervalMs: 60_000,
          subprocessInspector: () =>
            Effect.succeed({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
        });
        const ended = yield* Queue.unbounded<string>();
        yield* manager.subscribeCommandEnd!((cwd) => Queue.offer(ended, cwd));
        const input = openInput();
        const terminal = { threadId: input.threadId, terminalId: input.terminalId };
        yield* manager.open(input);
        yield* manager.write({ ...terminal, data: "git commit -am done\r" });
        if (end === "closing the terminal") yield* manager.close(terminal);
        else ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null });
        expect(yield* Queue.take(ended).pipe(Effect.timeoutOption("2 seconds"))).toEqual(
          Option.some(input.cwd),
        );
      }),
  );

  it.effect("does not invoke subprocess polling until a terminal session is running", () =>
    Effect.gen(function* () {
      let checks = 0;
      const { manager } = yield* createManager(5, {
        subprocessInspector: () => {
          checks += 1;
          return Effect.succeed({
            hasRunningSubprocess: false,
            childCommand: null,
            processIds: [],
          });
        },
        subprocessPollIntervalMs: 20,
      });

      yield* Effect.sleep("80 millis");
      assert.equal(checks, 0);

      yield* manager.open(openInput());
      yield* waitFor(
        Effect.sync(() => checks > 0),
        "1200 millis",
      );
    }),
  );

  it.effect("derives subprocess activity for every terminal from one shared process snapshot", () =>
    Effect.gen(function* () {
      const runCalls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      // FakePtyAdapter assigns pids starting at 9000, so the two terminals
      // opened below run as pids 9000 and 9001.
      const psStdout = ["  100  9000 vim", "  101   100 git", "  200  9001 /usr/bin/python3"].join(
        "\n",
      );
      const processRunner: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) =>
          Effect.sync(() => {
            runCalls.push({ command: input.command, args: input.args });
            return {
              stdout: psStdout,
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      };

      const { manager, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 20,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provide(layerWithHostPlatform("linux")),
      );

      yield* manager.open(openInput());
      yield* manager.open(openInput({ threadId: "thread-2" }));

      yield* waitFor(
        Effect.map(
          getEvents,
          (events) =>
            events.some(
              (event) =>
                event.type === "activity" &&
                event.hasRunningSubprocess === true &&
                event.label === "vim",
            ) &&
            events.some(
              (event) =>
                event.type === "activity" &&
                event.hasRunningSubprocess === true &&
                event.label === "python3",
            ),
        ),
        "1200 millis",
      );
      yield* waitFor(
        Effect.sync(() => runCalls.length >= 3),
        "1200 millis",
      );

      // Every spawn is the shared table snapshot — no per-terminal `pgrep`
      // or per-child `ps -p` invocations.
      expect(runCalls.every((call) => call.args.join(" ") === "-eo pid=,ppid=,comm=")).toBe(true);
    }),
  );

  it.effect("keeps last known subprocess state when the process snapshot fails", () =>
    Effect.gen(function* () {
      let failSnapshots = false;
      let failedCalls = 0;
      const processRunner: ProcessRunner.ProcessRunner["Service"] = {
        run: () =>
          Effect.sync(() => {
            if (failSnapshots) failedCalls += 1;
            return {
              stdout: failSnapshots ? "" : "  100  9000 vim",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(failSnapshots ? 1 : 0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      };

      const { manager, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 20,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provide(layerWithHostPlatform("linux")),
      );

      yield* manager.open(openInput());
      yield* waitFor(
        Effect.map(getEvents, (events) =>
          events.some(
            (event) =>
              event.type === "activity" &&
              event.hasRunningSubprocess === true &&
              event.label === "vim",
          ),
        ),
        "1200 millis",
      );

      failSnapshots = true;
      yield* waitFor(
        Effect.sync(() => failedCalls >= 3),
        "1200 millis",
      );

      // A failed snapshot is not authoritative: no terminal flips to idle.
      const activityEvents = (yield* getEvents).filter((event) => event.type === "activity");
      expect(activityEvents.length).toBeGreaterThan(0);
      expect(activityEvents.every((event) => event.hasRunningSubprocess === true)).toBe(true);
    }),
  );

  it("calculates snapshot failure backoff and success reset delays", () => {
    assert.equal(TerminalManager.subprocessSnapshotPollDelayMs(1_000, 0), 1_000);
    assert.equal(TerminalManager.subprocessSnapshotPollDelayMs(1_000, 1), 2_000);
    assert.equal(TerminalManager.subprocessSnapshotPollDelayMs(1_000, 2), 4_000);
    assert.equal(TerminalManager.subprocessSnapshotPollDelayMs(1_000, 30), 60_000);
  });

  it.effect("uses process snapshots from the resource monitor", () =>
    Effect.gen(function* () {
      let snapshotCalls = 0;
      const { manager, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 20,
        processTable: Effect.sync(() => {
          snapshotCalls += 1;
          return [{ pid: 100, ppid: 9000, name: "ping.exe" }];
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput());
      yield* waitFor(
        Effect.map(getEvents, (events) =>
          events.some(
            (event) =>
              event.type === "activity" && event.hasRunningSubprocess && event.label === "ping",
          ),
        ),
        "1200 millis",
      );
      expect(snapshotCalls).toBeGreaterThan(0);
    }),
  );

  it.effect("closes only a thread's idle shells, ignoring a helper forked from the shell", () =>
    Effect.gen(function* () {
      // FakePtyAdapter assigns pids from 9000 in open order.
      const { manager, ptyAdapter } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          // An async prompt worker: a copy of the shell with no children.
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          // A subshell with a child is real work.
          { pid: 300, ppid: 9002, name: "zsh" },
          { pid: 301, ppid: 300, name: "sleep" },
          { pid: 9003, ppid: 1, name: "zsh" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle" }));
      yield* manager.open(openInput({ terminalId: "dev-server" }));
      yield* manager.open(openInput({ terminalId: "subshell" }));
      yield* manager.open(openInput({ threadId: "thread-2" }));

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
        true,
        false,
        false,
        false,
      ]);
    }),
  );

  it.effect("pins a worktree while a terminal in its subdirectory is open", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktree = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-worktree-" }),
      );
      const child = path.join(worktree, "nested");
      yield* fs.makeDirectory(child);
      yield* manager.open(openInput({ cwd: child }));
      expect(yield* manager.hasOpenInWorkspace!(worktree)).toBe(true);
      expect(yield* manager.hasOpenInWorkspace!(path.join(worktree, "unrelated"))).toBe(false);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* manager.hasOpenInWorkspace!(worktree)).toBe(false);
    }),
  );

  it.effect("pins a worktree a terminal opened under another letter case", (context) =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktree = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-case-" }),
      );
      const alias = path.join(path.dirname(worktree), path.basename(worktree).toUpperCase());
      if (!(yield* fs.exists(alias))) return context.skip("Requires a case-insensitive filesystem");
      yield* manager.open(openInput({ cwd: alias }));
      expect(yield* manager.hasOpenInWorkspace!(worktree)).toBe(true);
    }),
  );

  it.effect(
    "pins a worktree when a terminal opened a symlinked subdirectory that was later removed",
    () =>
      Effect.gen(function* () {
        const { manager } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const worktree = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-sub-real-" }),
        );
        const linkParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-sub-link-" });
        const link = path.join(linkParent, "wt-link");
        yield* fs.symlink(worktree, link);
        const child = path.join(link, "ephemeral");
        yield* fs.makeDirectory(child);
        yield* manager.open(openInput({ cwd: child }));
        yield* fs.remove(child, { recursive: true });
        expect(yield* manager.hasOpenInWorkspace!(worktree)).toBe(true);
      }),
  );

  it.effect("keeps terminals that get input or output while closeIdle checks them", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      // The typed command's process misses the snapshot, but its input or echo lands.
      let duringCheck: (pid: number) => Effect.Effect<void> = () => Effect.void;
      const { manager, getEvents } = yield* createManager(5, {
        ptyAdapter,
        subprocessPollIntervalMs: 60_000,
        subprocessInspector: (pid) =>
          duringCheck(pid).pipe(
            Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
          ),
      });
      yield* manager.open(openInput({ terminalId: "typed" }));
      yield* manager.open(openInput({ terminalId: "echoed" }));
      const [typed, echoed] = ptyAdapter.processes;
      duringCheck = (pid) =>
        pid === typed!.pid
          ? manager
              .write({ threadId: "thread-1", terminalId: "typed", data: "make build\r" })
              .pipe(Effect.orDie)
          : Effect.gen(function* () {
              echoed!.emitData("make build\r\n");
              yield* waitFor(
                Effect.map(getEvents, (events) => events.some((event) => event.type === "output")),
              );
            }).pipe(Effect.orDie);

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([false, false]);
    }),
  );

  it.effect("backs off the spawned fallback when the resource monitor snapshot fails", () =>
    Effect.gen(function* () {
      const fallbackCalls: Array<number> = [];
      const processRunner: ProcessRunner.ProcessRunner["Service"] = {
        run: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              fallbackCalls.push(now);
              return {
                stdout: "  100  9000 vim",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrInvalidUtf8: false,
                stdoutInvalidUtf8: false,
                stderrTruncated: false,
              };
            }),
          ),
      };

      const { manager, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 20,
        processTable: Effect.fail("sidecar unavailable").pipe(
          Effect.mapError((cause) => cause as never),
        ),
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provide(layerWithHostPlatform("linux")),
      );

      yield* manager.open(openInput());
      // The fallback data is still applied while the sidecar is down.
      yield* waitFor(
        Effect.map(getEvents, (events) =>
          events.some(
            (event) =>
              event.type === "activity" &&
              event.hasRunningSubprocess === true &&
              event.label === "vim",
          ),
        ),
        "1200 millis",
      );

      yield* waitFor(
        Effect.sync(() => fallbackCalls.length >= 4),
        "2000 millis",
      );
      // Four snapshots at the 20 ms base cadence would span ~60 ms. Backoff
      // (40 + 80 + 160 ms) stretches the same four snapshots past 150 ms, so
      // a stalled sidecar no longer hot-loops the spawned fallback.
      const spanMs = fallbackCalls[3]! - fallbackCalls[0]!;
      expect(spanMs).toBeGreaterThan(150);
    }),
  );

  it.effect("coalesces live history writes while retaining the latest output on close", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<string>();
      const output = yield* Queue.unbounded<string>();
      const trackedFileSystem = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, contents, options) =>
          fs
            .writeFileString(filePath, contents, options)
            .pipe(
              Effect.tap(() => (contents.length > 0 ? Queue.offer(writes, contents) : Effect.void)),
            ),
      });
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 }).pipe(
        Effect.provideService(FileSystem.FileSystem, trackedFileSystem),
      );
      yield* manager.open(openInput());
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(output, event.data).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const process = ptyAdapter.processes[0]!;

      process.emitData("first");
      yield* Queue.take(output);
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.size(writes)).toBe(0);

      process.emitData(" second");
      yield* Queue.take(output);
      yield* TestClock.adjust("50 millis");
      expect(yield* Queue.take(writes)).toBe(initialSize + "first second");

      process.emitData(" third");
      yield* Queue.take(output);
      const close = yield* manager.close({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(close);
      expect((yield* manager.open(openInput())).history).toBe(initialSize + "first second third");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the last complete history when the disk fills during a rewrite", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, text, options) =>
            fs.writeFileString(path, text.slice(0, 4), options).pipe(
              Effect.andThen(
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: path,
                    description: "ENOSPC",
                  }),
                ),
              ),
            ),
        }),
      );
      const saved = "build complete\n";
      yield* fs.writeFileString(yield* historyLogPath(logsDir), saved);
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.emitData("next build\n");
      yield* manager.close({ threadId: "thread-1" });
      expect((yield* manager.open(openInput())).history).toBe(initialSize + saved);
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
    }),
  );

  it.effect("adds only new output to a large history file, and heals after a failed write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<string>();
      const output = yield* Queue.unbounded<string>();
      let failNext = false;
      let replacement = "";
      const trackedFileSystem = FileSystem.FileSystem.of({
        ...fs,
        // Finish the atomic replacement, including its temporary directory cleanup, before
        // advancing the clock for the next save.
        remove: (path, options) =>
          fs
            .remove(path, options)
            .pipe(
              Effect.tap(() =>
                options?.recursive ? Queue.offer(writes, replacement) : Effect.void,
              ),
            ),
        writeFileString: (path, contents, writeOptions) => {
          if (!path.endsWith(".log")) {
            replacement = contents;
            return fs.writeFileString(path, contents, writeOptions);
          }
          // A full disk can leave part of the text behind.
          const failing = failNext;
          failNext = false;
          return fs
            .writeFileString(path, failing ? contents.slice(0, 7) : contents, writeOptions)
            .pipe(
              Effect.andThen(failing ? fs.readFile(`${path}.missing`) : Effect.void),
              Effect.asVoid,
              Effect.ensuring(Queue.offer(writes, contents)),
            );
        },
      });
      const { manager, ptyAdapter, logsDir } = yield* createManager(2_000, {
        processKillGraceMs: 0,
      }).pipe(Effect.provideService(FileSystem.FileSystem, trackedFileSystem));
      yield* manager.open(openInput());
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(output, event.data).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const process = ptyAdapter.processes[0]!;
      const line = (index: number) => `${String(index).padStart(6, "0")} ${"x".repeat(92)}\n`;
      const all: Array<string> = [];
      const save = Effect.fnUntraced(function* (count: number) {
        const lines = Array.from({ length: count }, (_, index) => line(all.length + index));
        all.push(...lines);
        process.emitData(lines.join(""));
        yield* Queue.take(output);
        yield* TestClock.adjust("250 millis");
        return (yield* Queue.take(writes)).length;
      });
      const logPath = yield* historyLogPath(logsDir);

      yield* save(2_000);
      let written = 0;
      for (let round = 0; round < 40; round += 1) written += yield* save(1);
      expect(written).toBe(40 * 100);
      expect(yield* fs.readFileString(logPath)).toBe(initialSize + all.join(""));

      failNext = true;
      yield* save(1);
      yield* save(1);
      expect(yield* fs.readFileString(logPath)).toBe(initialSize + all.slice(-2_000).join(""));

      // The file stays within twice the history however long the terminal runs.
      let largest = 0;
      for (let round = 0; round < 30; round += 1) {
        yield* save(150);
        largest = Math.max(largest, Number((yield* fs.stat(logPath)).size));
      }
      expect(largest).toBeGreaterThan(300_000);
      expect(largest).toBeLessThanOrEqual(400_000);

      const close = yield* manager.close({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(close);
      expect(yield* fs.readFileString(logPath)).toBe(initialSize + all.slice(-2_000).join(""));
      expect((yield* manager.open(openInput())).history).toBe(
        initialSize + all.slice(-2_000).join(""),
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("caps persisted history to configured line limit", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("line1\nline2\nline3\nline4\n");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      const nonEmptyLines = reopened.history.split("\n").filter((line) => line.length > 0);
      expect(nonEmptyLines).toEqual([initialSize + "line2", "line3", "line4"]);
    }),
  );

  it.effect("caps incrementally appended history without losing partial or empty lines", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("line1\n");
      process.emitData("\n");
      process.emitData("line3");
      process.emitData("-continued\nline4");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history).toBe(initialSize + "\nline3-continued\nline4");
    }),
  );

  it.effect("tells a new viewer the modes of a program whose start is no longer kept", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      const histories = yield* Ref.make<ReadonlyArray<string>>([]);
      const seenBy = Effect.fn("seenBy")(function* (maxHistoryBytes?: number) {
        const stop = yield* manager.attachStream(
          { ...openInput(), ...(maxHistoryBytes === undefined ? {} : { maxHistoryBytes }) },
          (event) =>
            event.type === "snapshot"
              ? Ref.update(histories, (all) => [...all, event.snapshot.history])
              : Effect.void,
        );
        stop();
        return (yield* Ref.get(histories)).at(-1);
      });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("\u001b[?1049h\u001b[?2004hone\ntwo\nthree\nfour\n");
      const modes = initialSize + "\u001b[?1049h\u001b[?2004h";

      expect(yield* seenBy()).toBe(`${modes}two\nthree\nfour\n`);
      expect(yield* seenBy(5)).toBe(`${modes}four\n`);

      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
      expect(yield* seenBy()).toBe(modes);

      // A new program starts with none.
      yield* manager.restart(restartInput());
      expect(yield* seenBy()).toBe(initialSize);
    }),
  );

  it.effect("bounds persisted and attached history without truncating live output", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, { historyByteLimit: 10 });
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const writes = ["a".repeat(32), "😀\rEND"];
      const process = ptyAdapter.processes[0]!;
      for (const text of writes) process.emitData(text);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe(initialSize + "aa😀\rEND");

      const reopened = yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.filter((event) => event.type === "output").map((event) => event.data)).toEqual(
        writes,
      );
      const snapshot = events.filter((event) => event.type === "snapshot").at(-1)?.snapshot;
      expect(snapshot?.history).toBe(initialSize + "aa😀\rEND");
      expect(snapshot?.sequence).toBe(reopened.sequence);
    }),
  );

  it.effect.each(["current", "legacy"] as const)(
    "reads only a Unicode-safe tail from oversized %s history",
    (source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let sourcePath: string | undefined;
        let closedReads = 0;
        const readRequests: number[] = [];
        const trackedFileSystem = FileSystem.FileSystem.of({
          ...fs,
          readFileString: (candidate, encoding) =>
            candidate === sourcePath
              ? Effect.die("History restoration must not read the whole file")
              : fs.readFileString(candidate, encoding),
          open: (candidate, options) =>
            Effect.gen(function* () {
              if (candidate !== sourcePath) return yield* fs.open(candidate, options);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  closedReads += 1;
                }),
              );
              const file = yield* fs.open(candidate, options);
              return new Proxy(file, {
                get(target, key) {
                  if (key === "read") {
                    return (buffer: Uint8Array) => {
                      readRequests.push(buffer.byteLength);
                      return target.read(buffer.subarray(0, 5));
                    };
                  }
                  return Reflect.get(target, key, target);
                },
              });
            }),
        });
        const { manager, logsDir } = yield* createManager(5, { historyByteLimit: 15 }).pipe(
          Effect.provideService(FileSystem.FileSystem, trackedFileSystem),
        );
        const nextPath = yield* historyLogPath(logsDir);
        sourcePath = source === "current" ? nextPath : path.join(logsDir, "thread-1.log");
        yield* fs.writeFileString(sourcePath, "old".repeat(32_768) + "😀\uFEFFnewest\ré");

        const snapshot = yield* manager.open(openInput());
        expect(snapshot.history).toBe(initialSize + "\uFEFFnewest\ré");
        expect(readRequests).toEqual([15, 10, 5]);
        expect(closedReads).toBe(1);
        expect(Buffer.from(yield* fs.readFile(nextPath)).toString()).toBe("\uFEFFnewest\ré");
        if (source === "legacy") expect(yield* fs.exists(sourcePath)).toBe(false);
        yield* manager.close({ threadId: "thread-1" });
        expect((yield* manager.open(openInput())).history).toBe(initialSize + "\uFEFFnewest\ré");
      }),
  );

  it.effect("retains plain Unicode and control characters around a split query", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const before = "café\t界🙂\u0007\u009c\u0085";
      const after = "e\u0301\r\n";

      process.emitData(before);
      process.emitData("\u001b[5");
      process.emitData(`n${after}`);
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toBe(initialSize + before + after);
    }),
  );

  it.effect("strips replay-unsafe terminal query and reply sequences from persisted history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      process.emitData("\u001b[32mok\u001b[0m ");
      process.emitData("\u001b]11;rgb:ffff/ffff/ffff\u0007");
      process.emitData("\u001b]4;1;?");
      process.emitData(";2;?\u0007");
      process.emitData("\u001b]\n4;1;?;;2;?\u0018");
      process.emitData("\u009d4;3;?\u009c");
      process.emitData("\u001b]4;1;red;2;?\u0007");
      process.emitData("\u001b[1;1R");
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(
        reopened.history.startsWith(
          initialSize + "prompt \u001b[32mok\u001b[0m \u001b]4;1;red;2;?\u0007done\n",
        ),
      ).toBe(true);
    }),
  );

  it.effect("restores dead-process history without resetting a live terminal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const wasm = yield* fs.readFile(
        NodeURL.fileURLToPath(
          new URL("../../../web/src/terminal/ghostty/vendor/ghostty-vt.wasm", import.meta.url),
        ),
      );
      const { instance } = yield* Effect.promise(() =>
        WebAssembly.instantiate(Uint8Array.from(wasm).buffer, { env: { log: () => {} } }),
      );
      const memory = instance.exports.memory as { buffer: ArrayBuffer };
      const call = (name: string, ...args: number[]) =>
        (instance.exports[name] as (...args: number[]) => number)(...args);
      const buffer = call("ghostty_wasm_alloc_u8_array", 16384);
      new Uint8Array(memory.buffer, buffer, 16384).fill(0);
      const view = () => new DataView(memory.buffer);
      view().setUint16(buffer, 100, true);
      view().setUint16(buffer + 2, 24, true);
      view().setUint32(buffer + 4, 100, true);
      expect(call("ghostty_terminal_new", 0, buffer + 8, buffer)).toBe(0);
      const terminal = view().getUint32(buffer + 8, true);
      expect(call("ghostty_key_encoder_new", 0, buffer + 12)).toBe(0);
      expect(call("ghostty_key_event_new", 0, buffer + 16)).toBe(0);
      const encoder = view().getUint32(buffer + 12, true);
      const key = view().getUint32(buffer + 16, true);
      call("ghostty_key_event_set_key", key, 22); // GhosttyKey C in the vendored ABI.
      call("ghostty_key_event_set_unshifted_codepoint", key, 99);
      new Uint8Array(memory.buffer, buffer + 96, 1).set([99]);
      call("ghostty_key_event_set_utf8", key, buffer + 96, 1);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          call("ghostty_key_event_free", key);
          call("ghostty_key_encoder_free", encoder);
          call("ghostty_terminal_free", terminal);
          call("ghostty_wasm_free_u8_array", buffer, 16384);
        }),
      );

      // Replay the actual server snapshot in the shipped emulator, not a second mode parser.
      const replay = (history: string) => {
        call("ghostty_terminal_reset", terminal);
        const bytes = new TextEncoder().encode(history);
        for (let offset = 0; offset < bytes.length; offset += 16256) {
          const chunk = bytes.subarray(offset, offset + 16256);
          new Uint8Array(memory.buffer, buffer + 128, chunk.length).set(chunk);
          call("ghostty_terminal_vt_write", terminal, buffer + 128, chunk.length);
        }
        const get = (name: string, field: number) => {
          view().setUint32(buffer + 20, 0, true);
          expect(call(name, terminal, field, buffer + 20)).toBe(0);
          return view().getUint32(buffer + 20, true);
        };
        const state = {
          cursor: [get("ghostty_terminal_get", 3), get("ghostty_terminal_get", 4)],
          screen: get("ghostty_terminal_get", 6),
          visible: get("ghostty_terminal_get", 7),
          kitty: get("ghostty_terminal_get", 8),
          mouse: get("ghostty_terminal_get", 11),
          modes: [1, 66, 67, 1004, 1006, 1035, 1036, 2004].map((mode) =>
            get("ghostty_terminal_mode_get", mode),
          ),
        };
        call("ghostty_key_encoder_setopt_from_terminal", encoder, terminal);
        call("ghostty_key_event_set_action", key, 0);
        call("ghostty_key_event_set_mods", key, 0);
        expect(
          call("ghostty_key_encoder_encode", encoder, key, buffer + 128, 16256, buffer + 80),
        ).toBe(0);
        const release = new TextDecoder().decode(
          new Uint8Array(memory.buffer, buffer + 128, view().getUint32(buffer + 80, true)),
        );
        call("ghostty_key_event_set_action", key, 1);
        call("ghostty_key_event_set_mods", key, 4);
        expect(
          call("ghostty_key_encoder_encode", encoder, key, buffer + 128, 16256, buffer + 80),
        ).toBe(0);
        const modifiedPress = new TextDecoder().decode(
          new Uint8Array(memory.buffer, buffer + 128, view().getUint32(buffer + 80, true)),
        );
        view().setUint32(buffer + 32, 32, true);
        expect(call("ghostty_terminal_select_all", terminal, buffer + 32)).toBe(0);
        expect(call("ghostty_terminal_set", terminal, 21, buffer + 32)).toBe(0);
        view().setUint32(buffer + 64, 16, true);
        view().setUint8(buffer + 72, 1);
        view().setUint8(buffer + 73, 1);
        expect(
          call(
            "ghostty_terminal_selection_format_buf",
            terminal,
            buffer + 64,
            buffer + 128,
            16256,
            buffer + 80,
          ),
        ).toBe(0);
        const text = new TextDecoder().decode(
          new Uint8Array(memory.buffer, buffer + 128, view().getUint32(buffer + 80, true)),
        );
        return { ...state, release, modifiedPress, text };
      };

      const { manager, ptyAdapter, logsDir } = yield* createManager(100);
      const logPath = yield* historyLogPath(logsDir);
      const text = `${Array.from({ length: 30 }, (_, i) => `history ${i}\r\n`).join("")}prompt % `;
      const dirty = `${text}\u001b[>7u\u001b[>0u\u001b[>7u\u001b[?1049h\u001b[7;18H\u001b[?47h\u001b[>4;2m\u001b[>7u\u001b[>0u\u001b[>7u\u001b[?25l\u001b[?1;66;67;1003;1004;1006;2004h\u001b[?1035;1036ldead app`;
      const clean = replay(text);
      expect(clean).toMatchObject({ screen: 0, visible: 1, kitty: 0, mouse: 0, release: "" });
      expect(clean.text).toContain("history 0");
      expect(replay(dirty)).toMatchObject({ screen: 1, visible: 0, kitty: 7, mouse: 1 });
      expect(replay(dirty).release).not.toBe("");
      yield* fs.writeFileString(logPath, dirty);

      const events: TerminalAttachStreamEvent[] = [];
      const outputReceived = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "output") yield* Deferred.succeed(outputReceived, undefined);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const first = yield* manager.open(openInput());
      expect(replay(first.history).cursor).toEqual(replay(dirty + "\u001b[?1049l").cursor);
      expect(replay(first.history)).toEqual(clean);
      expect(replay(first.history + "\u001b[<u\u001b[<u")).toEqual(clean);
      expect(replay(first.history + "\u001b[?1049h\u001b[<u\u001b[<unext app")).toEqual(
        replay(text + "\u001b[?1049hnext app"),
      );
      const trimmed = (history: string) => history.slice(history.indexOf("dead app"));
      expect(replay(trimmed(first.history)).cursor).toEqual(replay(trimmed(dirty)).cursor);
      expect(replay(first.history + "\u001b[?1049hnext app")).toEqual(
        replay(text + "\u001b[?1049hnext app"),
      );
      expect(events[0]).toMatchObject({ type: "snapshot", snapshot: { history: first.history } });
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      const freshOutput = "fresh shell\u001b[>7u\u001b[?1003;1004h";
      ptyAdapter.processes[0]!.emitData(freshOutput);
      yield* Deferred.await(outputReceived);
      const active = yield* manager.open(openInput());
      expect(active.history).toBe(first.history + freshOutput);
      expect(replay(active.history)).toMatchObject({ kitty: 7, mouse: 1 });
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(events[1]).toMatchObject({ type: "output", data: freshOutput });
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* fs.readFileString(logPath)).toBe(active.history);

      const restarted = yield* TerminalManager.makeWithOptions({
        logsDir,
        historyLineLimit: 100,
        ptyAdapter,
        processKillGraceMs: 1,
      });
      const second = yield* restarted.open(openInput());
      expect(replay(second.history)).toEqual(replay(text + "fresh shell"));
      yield* restarted.close({ threadId: "thread-1" });
      expect(yield* fs.readFileString(logPath)).toBe(second.history);
      const third = yield* restarted.open(openInput());
      expect(replay(third.history)).toEqual(replay(text + "fresh shell"));
      expect(ptyAdapter.spawnInputs).toHaveLength(3);

      const cut = yield* createManager(100);
      const mixed = `main\u001b[4;10H\u001b[?1049h${"\r".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES)}\u001b[7;18Hretained\u001b[?47hmore`;
      yield* fs.writeFileString(yield* historyLogPath(cut.logsDir), mixed);
      const snapshot = yield* cut.manager.open(openInput());
      const clientHistory = terminalOutputText(
        applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
          type: "snapshot",
          snapshot,
        }).output,
      );
      expect(replay(clientHistory).cursor).toEqual(
        replay("\u001b[7;18Hretained\u001b[?47hmore\u001b[?47l").cursor,
      );
      expect(replay(clientHistory)).toMatchObject({ screen: 0, kitty: 0, mouse: 0, release: "" });
      yield* cut.manager.close({ threadId: "thread-1" });
    }),
  );

  it.effect("strips replayable CSI and DCS traffic while preserving setters", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      // DECRQM/DECRPM, XTVERSION, and kitty-keyboard CSI query/reply traffic.
      process.emitData("\u001b[?2026$p\u001b[?2026;2$y\u001b[>q\u001b[?u\u001b[?31u");
      // DECRQSS and XTGETTCAP query/reply traffic in 7-bit DCS form.
      process.emitData("\u001bP$q m\u001b\\\u001bP1$r0m\u001b\\");
      process.emitData("\u001bP+q544e\u001b\\\u001bP1+r544e=1b\u001b\\");
      // The same DCS traffic in 8-bit form.
      process.emitData("\u0090$q m\u009c\u00901$r0m\u009c");
      process.emitData("\u0090+q544e\u009c\u00901+r544e=1b\u009c");
      // Setters and cursor movement share final bytes with query families but
      // have visible terminal-state value and must survive replay.
      process.emitData('\u001b[!p\u001b["p\u001b[4 q\u001b[u');
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(
        reopened.history.startsWith(
          initialSize + 'prompt \u001b[!p\u001b["p\u001b[4 q\u001b[udone\n',
        ),
      ).toBe(true);
    }),
  );

  it.effect("handles CSI and DCS query sequences split across output chunks", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("before ");
      process.emitData("\u001b[?2026$");
      process.emitData("pafter ");
      process.emitData("\u001bP$q ");
      process.emitData("m\u001b");
      process.emitData("\\after ");
      process.emitData("\u009b?3");
      process.emitData("1uafter ");
      process.emitData("\u0090+q544e");
      process.emitData("\u009cafter\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      assert.equal(reopened.history, initialSize + "before after after after after\n");
    }),
  );

  it.effect(
    "preserves clear and style control sequences while dropping chunk-split query traffic",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0];
        expect(process).toBeDefined();
        if (!process) return;

        process.emitData("before clear\n");
        process.emitData("\u001b[H\u001b[2J");
        process.emitData("prompt ");
        process.emitData("\u001b]11;");
        process.emitData("rgb:ffff/ffff/ffff\u0007\u001b[1;1");
        process.emitData("R\u001b[36mdone\u001b[0m\n");

        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        expect(
          reopened.history.startsWith(
            initialSize + "before clear\n\u001b[H\u001b[2Jprompt \u001b[36mdone\u001b[0m\n",
          ),
        ).toBe(true);
      }),
  );

  it.effect("does not leak final bytes from ESC sequences with intermediate bytes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("before ");
      process.emitData("\u001b(B");
      process.emitData("after\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.startsWith(initialSize + "before \u001b(Bafter\n")).toBe(true);
    }),
  );

  it.effect(
    "preserves chunk-split ESC sequences with intermediate bytes without leaking final bytes",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0];
        expect(process).toBeDefined();
        if (!process) return;

        process.emitData("before ");
        process.emitData("\u001b(");
        process.emitData("Bafter\n");

        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        expect(reopened.history.startsWith(initialSize + "before \u001b(Bafter\n")).toBe(true);
      }),
  );

  it.effect("deletes history file when close(deleteHistory=true)", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;
      process.emitData("bye\n");
      const path = yield* Path.Path;
      yield* waitFor(
        historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );

      yield* manager.close({ threadId: "thread-1", deleteHistory: true });
      expect(
        yield* historyLogPath(logsDir).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      ).toBe(false);
    }),
  );

  it.effect("closes all terminals for a thread when close omits terminalId", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "sidecar" }));
      const defaultProcess = ptyAdapter.processes[0];
      const sidecarProcess = ptyAdapter.processes[1];
      expect(defaultProcess).toBeDefined();
      expect(sidecarProcess).toBeDefined();
      if (!defaultProcess || !sidecarProcess) return;

      defaultProcess.emitData("default\n");
      sidecarProcess.emitData("sidecar\n");
      const path = yield* Path.Path;
      yield* waitFor(
        multiTerminalHistoryLogPath(logsDir, "thread-1", "default").pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );
      yield* waitFor(
        multiTerminalHistoryLogPath(logsDir, "thread-1", "sidecar").pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );

      yield* manager.close({ threadId: "thread-1", deleteHistory: true });

      assert.equal(defaultProcess.killed, true);
      assert.equal(sidecarProcess.killed, true);
      expect(
        yield* multiTerminalHistoryLogPath(logsDir, "thread-1", "default").pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      ).toBe(false);
      expect(
        yield* multiTerminalHistoryLogPath(logsDir, "thread-1", "sidecar").pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      ).toBe(false);
    }),
  );

  it.effect("escalates terminal shutdown to SIGKILL when process does not exit in time", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 10 });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      const closeFiber = yield* manager.close({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 millis");
      yield* Fiber.join(closeFiber);

      assert.equal(process.killSignals[0], "SIGHUP");
      expect(process.killSignals).toContain("SIGKILL");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("publishes closed events when terminals are explicitly closed", () =>
    Effect.gen(function* () {
      const { manager, getEvents } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "sidecar" }));

      yield* manager.close({ threadId: "thread-1" });

      const closedEvents = (yield* getEvents).filter(
        (event): event is Extract<TerminalEvent, { type: "closed" }> => event.type === "closed",
      );
      expect(closedEvents.map((event) => event.terminalId).sort()).toEqual(["default", "sidecar"]);
    }),
  );

  it.effect.each(["start", "restart", "close"] as const)(
    "another shell exiting during %s does not make a terminal disappear",
    (operation) =>
      Effect.gen(function* () {
        const saving = yield* heldHistorySaves;
        const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
          maxRetainedInactiveSessions: 1,
        }).pipe(Effect.provideService(FileSystem.FileSystem, saving.fileSystem));
        yield* manager.open(openInput({ threadId: "thread-2" }));
        if (operation !== "start") yield* manager.open(openInput());
        const change =
          operation === "close"
            ? manager.close({ threadId: "thread-1" })
            : manager.restart(restartInput()).pipe(Effect.asVoid);
        const changing = yield* change.pipe(Effect.forkChild);
        yield* Deferred.await(saving.reached);
        // With the history write still pending, the other shell fills the inactive slot.
        const exited = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "exited"
            ? Effect.asVoid(Deferred.succeed(exited, undefined))
            : Effect.void,
        );
        ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(exited);
        unsubscribe();
        yield* Deferred.succeed(saving.release, undefined);
        yield* Fiber.join(changing);
        if (operation === "close") {
          expect((yield* getEvents).at(-1)).toMatchObject({ type: "closed", threadId: "thread-1" });
        } else {
          const active = ptyAdapter.processes.at(-1)!;
          expect(yield* manager.current(openInput(), (snapshot) => snapshot?.pid)).toBe(active.pid);
          yield* manager.write({ ...openInput(), data: "pwd\r" });
          expect(active.writes).toEqual(["pwd\r"]);
        }
      }),
  );

  it.effect("evicts oldest inactive terminal sessions when retention limit is exceeded", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir, getEvents } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });

      yield* manager.open(openInput({ threadId: "thread-1" }));
      yield* manager.open(openInput({ threadId: "thread-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      first.emitData("first-history\n");
      second.emitData("second-history\n");
      const path = yield* Path.Path;
      yield* waitFor(
        historyLogPath(logsDir, "thread-1").pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap(pathExists),
        ),
      );
      first.emitExit({ exitCode: 0, signal: 0 });
      yield* Effect.sleep(Duration.millis(5));
      second.emitExit({ exitCode: 0, signal: 0 });

      yield* waitFor(
        Effect.map(
          getEvents,
          (events) => events.filter((event) => event.type === "exited").length === 2,
        ),
      );

      const reopenedSecond = yield* manager.open(openInput({ threadId: "thread-2" }));
      const reopenedFirst = yield* manager.open(openInput({ threadId: "thread-1" }));

      assert.equal(reopenedFirst.history, initialSize + "first-history\n");
      assert.equal(reopenedSecond.history, initialSize);
    }),
  );

  it.effect("migrates legacy transcript filenames to terminal-scoped history path on open", () =>
    Effect.gen(function* () {
      const { manager, logsDir } = yield* createManager();
      const path = yield* Path.Path;
      const legacyPath = path.join(logsDir, "thread-1.log");
      const nextPath = yield* historyLogPath(logsDir);
      yield* writeFileString(legacyPath, "legacy-line\n");

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.history, initialSize + "legacy-line\n");
      expect(yield* pathExists(nextPath)).toBe(true);
      expect(yield* readFileString(nextPath)).toBe("legacy-line\n");
      expect(yield* pathExists(legacyPath)).toBe(false);
    }),
  );

  it.effect("expires long-inactive unsuffixed histories at startup and preserves recent logs", () =>
    Effect.gen(function* () {
      const { logsDir, ptyAdapter } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stale = yield* historyLogPath(logsDir);
      const legacy = path.join(logsDir, "legacy-thread.log");
      const recent = path.join(logsDir, "recent.log");
      const rotated = path.join(logsDir, "retained.log.1");
      for (const file of [stale, legacy, recent, rotated])
        yield* fs.writeFileString(file, "history\n");
      for (const file of [stale, legacy, rotated]) yield* fs.utimes(file, 0, 0);
      const manager = yield* TerminalManager.makeWithOptions({
        logsDir,
        ptyAdapter,
        processKillGraceMs: 1,
      });

      expect(yield* fs.exists(stale)).toBe(false);
      expect(yield* fs.exists(legacy)).toBe(false);
      expect(yield* fs.readFileString(recent)).toBe("history\n");
      expect(yield* fs.readFileString(rotated)).toBe("history\n");
      expect((yield* manager.open(openInput())).history).toBe(initialSize);
    }),
  );

  it.effect("keeps a live terminal's history when the daily inactive-history sweep runs", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const swept = yield* Deferred.make<void>();
      let marker = "";
      const { manager, logsDir } = yield* createManager(5, {
        // Polls at least once a minute whatever is asked, so a day here would read this
        // computer's whole process list 1,440 times.
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([]),
        processKillGraceMs: 0,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            fs
              .remove(target, options)
              .pipe(
                Effect.andThen(
                  path.basename(target) === path.basename(marker)
                    ? Deferred.succeed(swept, undefined)
                    : Effect.void,
                ),
              ),
        }),
      );
      yield* manager.open(openInput());
      const active = yield* historyLogPath(logsDir);
      marker = path.join(logsDir, "expired.log");
      yield* fs.writeFileString(active, "live history\n");
      yield* fs.writeFileString(marker, "expired history\n");
      yield* fs.utimes(active, 0, 0);
      yield* fs.utimes(marker, 0, 0);
      yield* TestClock.adjust("24 hours");
      yield* Deferred.await(swept);
      expect(yield* fs.readFileString(active)).toBe("live history\n");
      expect(yield* fs.exists(marker)).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("shows a shell startup failure once on first attach and again on reconnect", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      ptyAdapter.spawnFailures.push(new Error("private spawn details"));
      const connect = Effect.fnUntraced(function* (mode: "attachStream" | "observeStream") {
        let state = nextTerminalAttachSeedState();
        const errors: string[] = [];
        const stop = yield* manager[mode](openInput(), (event) =>
          Effect.sync(() => {
            state = applyTerminalAttachStreamEvent(state, event);
            if (event.type === "error") errors.push(event.message);
          }),
        );
        stop();
        expect(errors).toHaveLength(state.status === "error" ? 1 : 0);
        return state;
      });
      for (const mode of ["attachStream", "observeStream"] as const) {
        const failed = yield* connect(mode);
        expect(failed.error).toContain("could not start a shell");
        expect(failed.error).not.toContain("private spawn details");
      }
      yield* manager.restart(restartInput());
      expect(yield* connect("attachStream")).toMatchObject({ status: "running", error: null });
    }),
  );

  it.effect("retries with fallback shells when preferred shell spawn fails", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const missingShell =
        platform === "win32" ? "C:\\definitely\\missing-shell.exe" : "/definitely/missing-shell -l";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => missingShell,
      });
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs.length).toBeGreaterThanOrEqual(2);
      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(
        platform === "win32" ? missingShell : "/definitely/missing-shell",
      );

      if (platform === "win32") {
        expect(
          ptyAdapter.spawnInputs.some(
            (input) =>
              input.shell === "pwsh.exe" ||
              input.shell === "powershell.exe" ||
              input.shell === "cmd.exe",
          ),
        ).toBe(true);
      } else {
        expect(
          ptyAdapter.spawnInputs
            .slice(1)
            .some((input) => input.shell !== "/definitely/missing-shell"),
        ).toBe(true);
      }
    }),
  );

  it.effect("prefers PowerShell over ComSpec for Windows terminals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]).toEqual(
        expect.objectContaining({
          shell: "pwsh.exe",
          args: ["-NoLogo"],
        }),
      );
    }),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("falls back to built-in PowerShell by absolute path on Windows", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        shellResolver: () => "C:\\missing\\custom-shell.exe",
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn custom-shell.exe ENOENT"),
        new Error("spawn pwsh.exe ENOENT"),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "C:\\missing\\custom-shell.exe",
        "pwsh.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ]);
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(["-NoLogo"]);
      expect(ptyAdapter.spawnInputs[2]?.args).toEqual(["-NoLogo"]);
    }),
  );

  it.effect.each(["linux", "darwin", "win32"] as const)(
    "advertises truecolor before the PTY backend on %s without replacing explicit values",
    (platform) =>
      Effect.gen(function* () {
        for (const [parentColor, runtimeColor, expected] of [
          [undefined, undefined, "truecolor"],
          ["", undefined, "truecolor"],
          ["24bit", undefined, "24bit"],
          ["24bit", "", ""],
          [undefined, "", ""],
          ["24bit", "custom", "custom"],
        ] as const) {
          const env = Object.freeze({ COLORTERM: parentColor });
          const { manager, ptyAdapter } = yield* createManager(5, {
            shellResolver: () => "/bin/sh",
            env,
          }).pipe(Effect.provide(layerWithHostPlatform(platform)));
          yield* manager.open(
            openInput({ env: runtimeColor === undefined ? {} : { COLORTERM: runtimeColor } }),
          );
          expect(ptyAdapter.spawnInputs[0]?.env.COLORTERM).toBe(expected);
          expect(env.COLORTERM).toBe(parentColor);
        }
      }),
  );

  it.effect("turns off fish terminal queries unless the user chose query-term", () =>
    Effect.gen(function* () {
      for (const [platform, env, runtimeEnv, expected] of [
        ["linux", {}, {}, { fish_features: "no-query-term" }],
        [
          "linux",
          { fish_features: "qmark-noglob" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,query-term" },
          {},
          { fish_features: "qmark-noglob,query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,no-query-term" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "query-term" },
          { fish_features: "qmark-noglob" },
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "qmark-noglob,query-term" },
          {},
          { Fish_Features: "qmark-noglob,query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "query-term" },
          { fish_features: "qmark-noglob" },
          { Fish_Features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "no-query-term" },
          { fish_features: "qmark-noglob,query-term" },
          { FISH_FEATURES: "qmark-noglob,query-term" },
        ],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput({ env: runtimeEnv }));
        const fishFeatures = Object.fromEntries(
          Object.entries(ptyAdapter.spawnInputs[0]!.env).filter(
            ([key]) => key.toLowerCase() === "fish_features",
          ),
        );
        expect.soft(fishFeatures, JSON.stringify({ platform, env, runtimeEnv })).toEqual(expected);
      }
    }),
  );

  it.effect("filters app runtime env variables from terminal sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PORT: "5173",
          T3CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          TEST_TERMINAL_KEEP: "keep-me",
          TMUX: "/tmp/tmux-1000/default,1234,0",
          TMUX_PANE: "%3",
          ZELLIJ_SESSION_NAME: "work",
          ZELLIJ_CONFIG_DIR: "/home/user/.config/zellij",
          TERM_PROGRAM: "WarpTerminal",
          TERM_PROGRAM_VERSION: "v1",
          TERM_SESSION_ID: "w0t0p0:1",
          LC_TERMINAL: "iTerm2",
          WT_SESSION: "1",
        },
      });
      yield* manager.open(openInput());
      yield* manager.open(openInput({ terminalId: "explicit", env: { TMUX_PANE: "%9" } }));
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_PORT).toBeUndefined();
      expect(spawnInput.env.VITE_DEV_SERVER_URL).toBeUndefined();
      // Arbitrary host env vars must pass through — terminals inherit the
      // user's environment apart from the explicit blocklist.
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
      expect(spawnInput.env.TMUX).toBeUndefined();
      expect(spawnInput.env.TMUX_PANE).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_SESSION_NAME).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_CONFIG_DIR).toBe("/home/user/.config/zellij");
      expect(ptyAdapter.spawnInputs[1]?.env.TMUX_PANE).toBe("%9");
      // Prompts and programs draw for the terminal these name, which is not this one.
      for (const key of ["TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "LC_TERMINAL"])
        expect(spawnInput.env[key]).toBeUndefined();
      expect(spawnInput.env.WT_SESSION).toBeUndefined();
    }),
  );

  it.effect("leaves out the Git password helper of the VS Code window it was started in", () =>
    Effect.gen(function* () {
      const gitVariables = (env: NodeJS.ProcessEnv) =>
        createManager(5, { env }).pipe(
          Effect.flatMap(({ manager, ptyAdapter }) =>
            manager
              .open(openInput())
              .pipe(
                Effect.map(() =>
                  Object.keys(ptyAdapter.spawnInputs[0]!.env).filter((key) => key.includes("GIT")),
                ),
              ),
          ),
        );
      expect(
        yield* gitVariables({
          GIT_ASKPASS: "/opt/code/extensions/git/dist/askpass.sh",
          VSCODE_GIT_ASKPASS_NODE: "/opt/code/code",
          VSCODE_GIT_ASKPASS_MAIN: "/opt/code/extensions/git/dist/askpass-main.js",
          VSCODE_GIT_IPC_HANDLE: "/run/user/1000/vscode-git-1.sock",
          GIT_EDITOR: "vim",
        }),
      ).toEqual(["GIT_EDITOR"]);
      expect(yield* gitVariables({ GIT_ASKPASS: "/usr/bin/ksshaskpass" })).toEqual(["GIT_ASKPASS"]);
    }),
  );

  it.effect("expands provider home paths passed to setup terminals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5);

      yield* manager.open({
        ...openInput(),
        env: {
          CODEX_HOME: "~/.codex-work",
          CLAUDE_CONFIG_DIR: "~/.claude-work",
          GROK_HOME: "~/.grok-work",
          CUSTOM_ACCOUNT: "~/leave-this-value-alone",
        },
      });

      const environment = ptyAdapter.spawnInputs[0]?.env;
      expect(environment?.CODEX_HOME).toMatch(/[\\/][.]codex-work$/);
      expect(environment?.CLAUDE_CONFIG_DIR).toMatch(/[\\/][.]claude-work$/);
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      expect(environment?.GROK_HOME).toBe(path.join(home, ".grok-work"));
      expect(environment?.CUSTOM_ACCOUNT).toBe("~/leave-this-value-alone");
    }),
  );

  it.effect.each([
    {
      name: "drops the npm prefix of the nvm Node that started the server",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/.nvm/versions/node/v22",
      kept: false,
    },
    {
      name: "drops the npm prefix of the Homebrew Node that started the server",
      platform: "darwin" as const,
      execPath: "/opt/homebrew/Cellar/node/26.15.1_2/bin/node",
      prefix: "/opt/homebrew",
      kept: false,
    },
    {
      name: "keeps an npm prefix the user set",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/custom-prefix",
      kept: true,
    },
  ])("$name", ({ platform, execPath, prefix, kept }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { npm_node_execpath: execPath, npm_config_prefix: prefix },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.npm_config_prefix).toBe(kept ? prefix : undefined);
    }),
  );

  it.effect("gives terminal shells a UTF-8 character locale when the server has none", () =>
    Effect.gen(function* () {
      // launchd and systemd start the background service with no LANG or LC_*.
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { PATH: "/usr/bin:/bin", TEST_TERMINAL_KEEP: "keep-me" },
      });
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env).toBeDefined();
      if (!env) return;

      const characterLocale = env.LC_ALL || env.LC_CTYPE || env.LANG;
      expect(characterLocale).toMatch(/UTF-?8/i);
    }).pipe(Effect.provide(layerWithHostPlatform("darwin"))),
  );

  it.effect.each([
    { installed: true, lang: undefined, expected: "C.UTF-8" },
    { installed: false, lang: undefined, expected: undefined },
    { installed: true, lang: "C", expected: undefined },
  ])(
    "Linux terminal locale with C.UTF-8 installed $installed and LANG $lang",
    ({ installed, lang, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { manager, ptyAdapter } = yield* createManager(5, {
          env: { PATH: "/usr/bin:/bin", LANG: lang },
          ptyAdapter: new FakePtyAdapter("sync", 4194300),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (file) =>
              file === "/usr/lib/locale/C.utf8/LC_CTYPE"
                ? Effect.succeed(installed)
                : fs.exists(file),
          }),
          Effect.provide(layerWithHostPlatform("linux")),
        );
        yield* manager.open(openInput());
        expect(ptyAdapter.spawnInputs[0]?.env.LC_CTYPE).toBe(expected);
      }),
  );

  it.effect("keeps the service launcher's own setting out of terminals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3_SERVICE_LAUNCHER_CONTEXT: "{}", TEST_TERMINAL_KEEP: "keep-me" },
      });
      yield* manager.open(openInput());
      // A server started there with it would refuse to start.
      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("T3_SERVICE_LAUNCHER_CONTEXT");
      expect(ptyAdapter.spawnInputs[0]?.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );

  it.effect("strips AppImage runtime env from terminal sessions", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3Codeabc123";
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user/project",
          PATH: `${appDir}/usr/bin:${appDir}:/usr/local/bin:/usr/bin:/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib:/home/user/.local/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
          TEST_TERMINAL_KEEP: "keep-me",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      // AppImage runtime markers must never reach the PTY — tools inside the
      // terminal otherwise resolve against the AppImage mount (e.g. PHP_BINARY
      // reporting the AppImage path instead of the real binary).
      expect(spawnInput.env.APPIMAGE).toBeUndefined();
      expect(spawnInput.env.APPDIR).toBeUndefined();
      expect(spawnInput.env.ARGV0).toBeUndefined();
      expect(spawnInput.env.OWD).toBeUndefined();
      // PATH/LD_LIBRARY_PATH keep the user's real entries but drop the AppImage
      // mount segments that the runtime prepended.
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      // XDG_DATA_DIRS keeps the host entries but drops the AppImage share dir.
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
      // GSETTINGS_SCHEMA_DIR pointed only at the mount, so it is removed and
      // gsettings falls back to the host schema location.
      expect(spawnInput.env.GSETTINGS_SCHEMA_DIR).toBeUndefined();
      // Unrelated host vars still pass through untouched.
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );

  it.effect("leaves the environment untouched when not launched from an AppImage", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          LD_LIBRARY_PATH: "/home/user/.local/lib",
          // Without APPIMAGE/APPDIR set, OWD is an ordinary variable and must
          // not be stripped — only an AppImage launch gives it special meaning.
          OWD: "/home/user/keep-this",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.OWD).toBe("/home/user/keep-this");
    }),
  );

  it.effect("injects runtime env overrides into spawned terminals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { env: { FORCE_COLOR: "3" } });
      yield* manager.open(
        openInput({
          env: {
            T3CODE_PROJECT_ROOT: "/repo",
            T3CODE_WORKTREE_PATH: "/repo/worktree-a",
            CUSTOM_FLAG: "1",
            NO_COLOR: "1",
            FORCE_COLOR: "0",
          },
        }),
      );
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      assert.equal(spawnInput.env.T3CODE_PROJECT_ROOT, "/repo");
      assert.equal(spawnInput.env.T3CODE_WORKTREE_PATH, "/repo/worktree-a");
      assert.equal(spawnInput.env.CUSTOM_FLAG, "1");
      assert.equal(spawnInput.env.NO_COLOR, "1");
      assert.equal(spawnInput.env.FORCE_COLOR, "0");
    }),
  );

  it.effect("resolves a provider instance environment before spawning", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_SECRET: "server-only" },
        resolveProviderInstanceEnvironment: (requestedId, env) =>
          Effect.succeed({
            ...env,
            PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
            CODEX_HOME: "/accounts/codex-work",
          }),
      });

      const snapshot = yield* manager.open(
        openInput({ providerInstanceId, env: { CLIENT_FLAG: "1" } }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("secret-value");
      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("/accounts/codex-work");
      expect(ptyAdapter.spawnInputs[0]?.env.CLIENT_FLAG).toBe("1");
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_SECRET).toBeUndefined();
      expect(snapshot).not.toHaveProperty("env");
      expect(snapshot).not.toHaveProperty("providerInstanceId");
    }),
  );

  it.effect("expands a provider home named in any case on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { GROK_HOME: "C:\\inherited-grok" },
      });

      yield* manager.open(openInput({ env: { grok_home: "~/.grok-work" } }));

      expect(ptyAdapter.spawnInputs[0]?.env.GROK_HOME).toBe(path.join(home, ".grok-work"));
    }).pipe(Effect.provide(layerWithHostPlatform("win32"))),
  );

  it.effect("fails closed when a provider instance is missing", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("deleted_instance");
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          Effect.fail(
            new TerminalProviderInstanceNotFoundError({
              providerInstanceId: ProviderInstanceId.make(requestedId),
            }),
          ),
      });

      const error = yield* manager.open(openInput({ providerInstanceId })).pipe(Effect.flip);

      assert.deepStrictEqual(
        error,
        new TerminalProviderInstanceNotFoundError({ providerInstanceId }),
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect("preserves the settings failure when provider environment resolution fails", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const settingsCause = new Error("secret store read failed");
      const settingsError = new ServerSettingsError({
        settingsPath: "/test/settings.json",
        operation: "read-secret",
        providerInstanceId,
        environmentVariable: "OPENROUTER_API_KEY",
        cause: settingsCause,
      });
      const serverSettings = ServerSettings.ServerSettingsService.of({
        start: Effect.void,
        ready: Effect.void,
        getSettings: Effect.fail(settingsError),
        getProviderPolicy: Effect.fail(settingsError),
        updateSettings: () => Effect.fail(settingsError),
        modifySettings: () => Effect.fail(settingsError),
        updateProviderInstance: () => Effect.fail(settingsError),
        withSettingsSnapshot: () => Effect.fail(settingsError),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.succeed(Stream.empty),
      });

      const error = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId: providerInstanceId,
        env: undefined,
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "TerminalProviderEnvironmentError",
        providerInstanceId,
      });
      expect(error.cause).toBe(settingsError);
      expect(error.message).not.toContain(settingsError.message);
      expect(error.message).not.toContain("OPENROUTER_API_KEY");
    }),
  );

  it.effect.each([
    {
      name: "Codex home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex" },
      expectedHome: "/configured/codex",
    },
    {
      name: "Codex shadow home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex", shadowHomePath: "/configured/codex-shadow" },
      expectedHome: "/configured/codex-shadow",
    },
    {
      name: "Claude home",
      driver: "claudeAgent",
      variable: "CLAUDE_CONFIG_DIR",
      config: { homePath: "/configured/claude" },
      expectedHome: "/configured/claude",
    },
  ])(
    "prefers $name over the instance environment",
    ({ name, driver, variable, config, expectedHome }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
          serverSettings,
          path,
          rawProviderInstanceId: "configured_home",
          env: undefined,
        });

        expect(environment[variable]).toBe(path.resolve(expectedHome));
        if (name === "Codex shadow home")
          expect(environment.CODEX_SQLITE_HOME).toBe(path.resolve("/configured/codex"));
      }).pipe(
        Effect.provide(
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("configured_home")]: {
                driver: ProviderDriverKind.make(driver),
                environment: [
                  { name: variable, value: "~/.environment-account", sensitive: false },
                ],
                config,
              },
            },
          }),
        ),
      ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "reports SQLite recovery before launching a configured shadow terminal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const shared = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-codex-shared-" });
        const shadow = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-codex-shadow-" });
        const link = path.join(shadow, "state_5.sqlite");
        yield* fs.symlink(path.join(shared, "state_5.sqlite"), link);
        const settings = ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_shadow")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: shared, shadowHomePath: shadow },
            },
          },
        });
        const error = yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          return yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
            serverSettings,
            path,
            rawProviderInstanceId: "codex_shadow",
            env: undefined,
          }).pipe(Effect.flip);
        }).pipe(Effect.provide(settings));
        expect(error.message).toContain("Codex SQLite recovery is required");
        expect(yield* fs.readLink(link)).toBe(path.join(shared, "state_5.sqlite"));
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "checks an explicitly selected terminal home for legacy SQLite links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-home-" });
        const selected = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-selected-" });
        const link = path.join(selected, "state_5.sqlite");
        yield* fs.symlink(path.join(home, "state_5.sqlite"), link);
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const error = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
          serverSettings,
          path,
          rawProviderInstanceId: "codex",
          env: { CODEX_HOME: selected },
          inheritedEnvironment: {},
          cwd: home,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
        expect(error.message).toContain("Codex SQLite recovery is required");
        expect(yield* fs.readLink(link)).toBe(path.join(home, "state_5.sqlite"));
      }).pipe(Effect.provide(ServerSettings.layerTest())),
  );

  it.effect("resolves the Codex default slot", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId: "codex",
        env: undefined,
      });

      expect(environment.CODEX_HOME).toMatch(/[\\/][.]codex-default$/);
    }).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: "~/.codex-default" },
            },
          },
        }),
      ),
    ),
  );

  it.effect("resolves the Claude default slot", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId: "claudeAgent",
        env: undefined,
      });

      expect(environment.CLAUDE_CONFIG_DIR).toMatch(/[\\/][.]claude-default$/);
    }).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: "~/.claude-default" },
            },
          },
        }),
      ),
    ),
  );

  it.effect("resolves an empty Codex default slot with default config", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId: "codex",
        env: { CODEX_HOME: "/inherited/codex-home" },
      });

      expect(environment.CODEX_HOME).toBe("/inherited/codex-home");
    }).pipe(
      Effect.provide(ServerSettings.ServerSettingsService.layerTest({ providerInstances: {} })),
    ),
  );

  it.effect("keeps unknown provider instance ids unavailable after default-slot hydration", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const error = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId: "codex_unknown",
        env: undefined,
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "TerminalProviderInstanceNotFoundError",
        providerInstanceId: "codex_unknown",
      });
    }).pipe(Effect.provide(ServerSettings.ServerSettingsService.layerTest())),
  );

  it.effect("restarts a running terminal when the resolved provider environment changes", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      let providerSecret = "first-secret";
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: () =>
          Effect.succeed({ PROVIDER_SECRET: providerSecret }),
      });

      yield* manager.open(openInput({ providerInstanceId }));
      providerSecret = "second-secret";
      yield* manager.open(openInput({ providerInstanceId }));

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(ptyAdapter.spawnInputs[1]?.env.PROVIDER_SECRET).toBe("second-secret");
    }),
  );

  it.effect("restarts with current provider secrets and clears bounded history", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const providerInstanceId = ProviderInstanceId.make("codex_restart");
      const { manager, ptyAdapter, logsDir } = yield* createManager(2, {
        historyByteLimit: 8,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
      });
      const homePath = path.join(logsDir, "codex");
      const updateSecret = (value: string) =>
        serverSettings.updateSettings({
          providerInstances: {
            [providerInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath },
              environment: [{ name: "PROVIDER_SECRET", value, sensitive: true }],
            },
          },
        });
      const input = {
        providerInstanceId,
        env: { CLIENT_FLAG: "1", PROVIDER_SECRET: "client-value" },
      };
      const outputProcessed = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* updateSecret("first-secret");
      yield* manager.restart(restartInput(input));
      const firstProcess = ptyAdapter.processes[0]!;
      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("first-secret");
      firstProcess.emitData("discarded\nold-one\nold-two\n");
      yield* Deferred.await(outputProcessed);
      expect((yield* manager.open(openInput(input))).history).toBe(initialSize + "old-two\n");

      yield* updateSecret("second-secret");
      const restarted = yield* manager.restart(restartInput(input));

      expect(firstProcess.killed).toBe(true);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(ptyAdapter.spawnInputs[1]?.env).toMatchObject({
        PROVIDER_SECRET: "second-secret",
        CODEX_HOME: homePath,
        CLIENT_FLAG: "1",
      });
      expect(restarted.history).toBe(initialSize);
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("env");
      expect(restarted).not.toHaveProperty("providerInstanceId");
      const logPath = yield* historyLogPath(logsDir);
      expect(yield* readFileString(logPath)).toBe("");

      ptyAdapter.processes[1]!.emitData("discarded again\nnew-one\nnew-two\n");
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(logPath)).toBe(initialSize + "new-two\n");
    }).pipe(
      Effect.provide(
        ServerSettings.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3code-terminal-provider-restart-" }),
          ),
        ),
      ),
    ),
  );

  it.effect("attaches to a running provider terminal without resolving the provider again", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      let providerAvailable = true;
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          providerAvailable
            ? Effect.succeed({ PROVIDER_SECRET: "secret-value" })
            : Effect.fail(
                new TerminalProviderInstanceNotFoundError({
                  providerInstanceId: ProviderInstanceId.make(requestedId),
                }),
              ),
      });
      yield* manager.open(openInput({ providerInstanceId }));
      providerAvailable = false;
      const events: TerminalAttachStreamEvent[] = [];

      const unsubscribe = yield* manager.attachStream(
        { ...openInput({ providerInstanceId }), restartIfNotRunning: true },
        (event) => Effect.sync(() => events.push(event)),
      );
      unsubscribe();

      expect(events[0]?.type).toBe("snapshot");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect("fails closed when attaching would create a missing provider terminal", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("deleted_instance");
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          Effect.fail(
            new TerminalProviderInstanceNotFoundError({
              providerInstanceId: ProviderInstanceId.make(requestedId),
            }),
          ),
      });

      const error = yield* manager
        .attachStream(openInput({ providerInstanceId }), () => Effect.void)
        .pipe(Effect.flip);

      assert.deepStrictEqual(
        error,
        new TerminalProviderInstanceNotFoundError({ providerInstanceId }),
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect("starts zsh with prompt spacer disabled to avoid `%` end markers", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/zsh",
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.args).toEqual(["-o", "nopromptsp"]);
    }),
  );

  it.effect("does not read a backslash in a POSIX shell name as a path separator", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/opt/team\\zsh",
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.args).toBeUndefined();
    }),
  );

  it.effect("bridges PTY callbacks back into Effect-managed event streaming", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        ptyAdapter: new FakePtyAdapter("async"),
      });

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("hello from callback\n");

      yield* waitFor(
        Effect.map(getEvents, (events) =>
          events.some((event) => event.type === "output" && event.data === "hello from callback\n"),
        ),
        "1200 millis",
      );
    }),
  );

  it.effect("pushes PTY callbacks to direct event subscribers", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        ptyAdapter: new FakePtyAdapter("async"),
      });
      const subscriberEvents = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(subscriberEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("hello from subscriber\n");

      yield* waitFor(
        Effect.map(Ref.get(subscriberEvents), (events) =>
          events.some(
            (event) => event.type === "output" && event.data === "hello from subscriber\n",
          ),
        ),
        "1200 millis",
      );
    }),
  );

  it.effect("subscribes terminal metadata with an initial snapshot and live deltas", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      const existing = yield* manager.open(openInput({ threadId: "existing-thread" }));

      const metadataEvents = yield* Ref.make<ReadonlyArray<TerminalMetadataStreamEvent>>([]);
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Ref.update(metadataEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      const initialEvents = yield* Ref.get(metadataEvents);
      expect(initialEvents[0]).toMatchObject({
        type: "snapshot",
        terminals: [
          {
            threadId: "existing-thread",
            terminalId: DEFAULT_TERMINAL_ID,
            shellId: existing.shellId,
          },
        ],
        serverStart: expect.any(String),
      });

      yield* manager.open(openInput({ threadId: "new-thread" }));

      yield* waitFor(
        Effect.map(Ref.get(metadataEvents), (events) =>
          events.some(
            (event) =>
              event.type === "upsert" &&
              event.terminal.threadId === "new-thread" &&
              event.terminal.terminalId === DEFAULT_TERMINAL_ID,
          ),
        ),
        "1200 millis",
      );

      yield* manager.close({ threadId: "new-thread", terminalId: DEFAULT_TERMINAL_ID });

      yield* waitFor(
        Effect.map(Ref.get(metadataEvents), (events) =>
          events.some(
            (event) =>
              event.type === "remove" &&
              event.threadId === "new-thread" &&
              event.terminalId === DEFAULT_TERMINAL_ID,
          ),
        ),
        "1200 millis",
      );
    }),
  );

  it.effect("removes terminal metadata subscriptions when initial delivery fails", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      yield* manager.open(openInput({ threadId: "existing-thread" }));

      const leakedLiveEvents = yield* Ref.make(0);
      const exit = yield* Effect.exit(
        manager.subscribeMetadata((event) =>
          event.type === "snapshot"
            ? Effect.die("snapshot listener failed")
            : Ref.update(leakedLiveEvents, (count) => count + 1),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);

      yield* manager.open(openInput({ threadId: "new-thread" }));
      expect(yield* Ref.get(leakedLiveEvents)).toBe(0);
    }),
  );

  it.effect(
    "streams attach snapshots followed by live events without duplicate start snapshots",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          ptyAdapter: new FakePtyAdapter("async"),
        });
        const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
        const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
          Ref.update(attachEvents, (events) => [...events, event]),
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        const process = ptyAdapter.processes[0];
        expect(process).toBeDefined();
        if (!process) return;

        expect(yield* Ref.get(attachEvents)).toMatchObject([
          {
            type: "snapshot",
            snapshot: {
              threadId: "thread-1",
              terminalId: DEFAULT_TERMINAL_ID,
            },
          },
        ]);

        process.emitData("hello from attach\n");

        yield* waitFor(
          Effect.map(Ref.get(attachEvents), (events) =>
            events.some((event) => event.type === "output" && event.data === "hello from attach\n"),
          ),
          "1200 millis",
        );

        const events = yield* Ref.get(attachEvents);
        expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);
      }),
  );

  it.effect.each(["attachStream", "observeStream"] as const)(
    "%s sends only the history the viewer retains",
    (method) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const opened = yield* manager.open(openInput());
        const received = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Deferred.succeed(received, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        const tail = `🌙${"a".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES - 3)}`;
        const history = `${"x".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES * 3)}${tail}`;
        ptyAdapter.processes[0]!.emitData(history);
        yield* Deferred.await(received);
        const snapshotHistory = (maxHistoryBytes?: number) =>
          Effect.gen(function* () {
            const output = yield* Deferred.make<string>();
            const unsubscribe = yield* manager[method](
              {
                threadId: opened.threadId,
                terminalId: opened.terminalId,
                ...(maxHistoryBytes === undefined ? {} : { maxHistoryBytes }),
              },
              (event) =>
                event.type === "snapshot"
                  ? Deferred.succeed(output, event.snapshot.history).pipe(Effect.asVoid)
                  : Effect.void,
            );
            yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
            return yield* Deferred.await(output);
          });
        const legacy = yield* snapshotHistory();
        const limited = yield* snapshotHistory(DEFAULT_MAX_TERMINAL_BUFFER_BYTES);
        assert.equal(Buffer.byteLength(legacy), initialSize.length + Buffer.byteLength(history));
        assert.equal(
          Buffer.byteLength(limited),
          initialSize.length + DEFAULT_MAX_TERMINAL_BUFFER_BYTES - 3,
        );
        assert.isTrue(limited === initialSize + tail.slice(2));
      }),
  );

  it.effect("observes terminal history and live output without changing the process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput({ env: { OBSERVER_TEST: "original" } }));
      const process = ptyAdapter.processes[0]!;
      const historyReceived = yield* Deferred.make<void>();
      const unsubscribeHistory = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(historyReceived, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("existing history\n");
      yield* Deferred.await(historyReceived);
      unsubscribeHistory();

      const observed = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const liveReceived = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Ref.update(observed, (events) => [...events, event]).pipe(
            Effect.andThen(
              event.type === "output"
                ? Deferred.succeed(liveReceived, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("live output\n");
      yield* Deferred.await(liveReceived);

      expect(yield* Ref.get(observed)).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            cwd: opened.cwd,
            worktreePath: opened.worktreePath,
            pid: opened.pid,
            history: initialSize + "existing history\n",
          },
        },
        { type: "output", data: "live output\n" },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.spawnInputs[0]?.env.OBSERVER_TEST).toBe("original");
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
    }),
  );

  it.effect("observes exited terminals without restarting and rejects missing sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const missingEvents: TerminalAttachStreamEvent[] = [];
      const missing = yield* manager
        .observeStream({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }, (event) =>
          Effect.sync(() => {
            missingEvents.push(event);
          }),
        )
        .pipe(Effect.flip);
      expect(missing._tag).toBe("TerminalSessionLookupError");
      expect(ptyAdapter.spawnInputs).toEqual([]);

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const exited = yield* Deferred.make<void>();
      const unsubscribeExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitExit({ exitCode: 7, signal: 0 });
      yield* Deferred.await(exited);
      unsubscribeExit();

      const events: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      );
      unsubscribe();
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { status: "exited", exitCode: 7, pid: null } },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
      expect(missingEvents).toEqual([]);
    }),
  );

  it.effect("buffers attach output delivered during the initial snapshot callback", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        ptyAdapter: new FakePtyAdapter("async"),
      });
      yield* manager.open(openInput());

      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Effect.gen(function* () {
          yield* Ref.update(attachEvents, (events) => [...events, event]);
          if (event.type === "snapshot") {
            yield* Effect.sync(() => process.emitData("during snapshot\n"));
            yield* Effect.yieldNow;
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* waitFor(
        Effect.map(Ref.get(attachEvents), (events) =>
          events.some((event) => event.type === "output" && event.data === "during snapshot\n"),
        ),
        "1200 millis",
      );

      expect(yield* Ref.get(attachEvents)).toMatchObject([
        { type: "snapshot" },
        { type: "output", data: "during snapshot\n" },
      ]);
    }),
  );

  it.effect(
    "a delayed output callback from the old shell cannot discard the new shell's queue",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const delivered = yield* Queue.unbounded<Fiber.Fiber<unknown, unknown>>();
        const releaseOld = yield* Deferred.make<void>();
        const releaseNew = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) => {
          if (event.type !== "output") return Effect.void;
          return Effect.gen(function* () {
            yield* Queue.offer(delivered, yield* Effect.fiber);
            yield* Deferred.await(event.data === "old" ? releaseOld : releaseNew);
          });
        });
        yield* manager.open(openInput());
        ptyAdapter.processes[0]!.emitData("old");
        const oldDrain = yield* Queue.take(delivered);
        yield* manager.restart(restartInput());
        const current = ptyAdapter.processes[1]!;
        current.emitData("first");
        const newDrain = yield* Queue.take(delivered);
        current.emitData(" second");
        current.emitExit({ exitCode: 7, signal: null });
        yield* Deferred.succeed(releaseOld, undefined);
        yield* Fiber.await(oldDrain);
        yield* Deferred.succeed(releaseNew, undefined);
        yield* Fiber.await(newDrain);
        unsubscribe();
        expect(yield* manager.current(openInput(), (snapshot) => snapshot)).toMatchObject({
          history: initialSize + "first second",
          status: "exited",
          exitCode: 7,
        });
      }),
  );

  it.effect("preserves queued PTY output ordering through exit callbacks", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        ptyAdapter: new FakePtyAdapter("async"),
      });

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("first\n");
      process.emitData("second\n");
      process.emitExit({ exitCode: 0, signal: 0 });

      yield* waitFor(
        Effect.map(getEvents, (events) => {
          const relevant = events.filter(
            (event) => event.type === "output" || event.type === "exited",
          );
          return relevant.length >= 3;
        }),
        "1200 millis",
      );

      const relevant = (yield* getEvents).filter(
        (event) => event.type === "output" || event.type === "exited",
      );
      expect(relevant).toEqual([
        expect.objectContaining({ type: "output", data: "first\n", sequence: 2 }),
        expect.objectContaining({ type: "output", data: "second\n", sequence: 3 }),
        expect.objectContaining({ type: "exited", exitCode: 0, exitSignal: 0, sequence: 4 }),
      ]);

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        {
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
        },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      const snapshot = (yield* Ref.get(attachEvents)).find((event) => event.type === "snapshot");
      expect(snapshot).toBeDefined();
      if (!snapshot || snapshot.type !== "snapshot") return;
      expect(snapshot.snapshot.sequence).toBe(4);
    }),
  );

  it.effect(
    "saves the last output of exited shells on shutdown before the next scheduled write",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const logsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
        const threads = ["thread-1", "thread-2"];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const ptyAdapter = new FakePtyAdapter();
            const manager = yield* TerminalManager.makeWithOptions({
              logsDir,
              ptyAdapter,
              maxRetainedInactiveSessions: 1,
              processTable: Effect.succeed([]),
            });
            const exited = yield* Queue.unbounded<string>();
            const unsubscribe = yield* manager.subscribe((event) =>
              event.type === "exited"
                ? Effect.asVoid(Queue.offer(exited, event.threadId))
                : Effect.void,
            );
            for (const threadId of threads) {
              yield* fs.writeFileString(yield* historyLogPath(logsDir, threadId), "started\n");
              yield* manager.open(openInput({ threadId }));
            }
            for (const [i, threadId] of threads.entries()) {
              ptyAdapter.processes[i]!.emitData("complete\n");
              ptyAdapter.processes[i]!.emitExit({ exitCode: 0, signal: null });
              expect(yield* Queue.take(exited)).toBe(threadId);
            }
            unsubscribe();
          }),
        );
        const saved = yield* Effect.forEach(threads, (id) =>
          Effect.flatMap(historyLogPath(logsDir, id), (path) => fs.readFileString(path)),
        );
        expect(saved).toEqual([
          initialSize + "started\ncomplete\n",
          initialSize + "started\ncomplete\n",
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("scoped runtime shutdown stops active terminals cleanly", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("sequential");
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 10,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      const closeScope = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 millis");
      yield* Fiber.join(closeScope);

      assert.equal(process.killSignals[0], "SIGHUP");
      expect(process.killSignals).toContain("SIGKILL");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("routes live terminal stream events only to subscribers of that session", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const receivedA = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const receivedB = yield* Queue.unbounded<TerminalAttachStreamEvent>();

      const stopA = yield* manager.attachStream(openInput({ threadId: "thread-a" }), (event) =>
        Effect.asVoid(Queue.offer(receivedA, event)),
      );
      const stopB = yield* manager.attachStream(openInput({ threadId: "thread-b" }), (event) =>
        Effect.asVoid(Queue.offer(receivedB, event)),
      );

      expect((yield* Queue.take(receivedA)).type).toBe("snapshot");
      expect((yield* Queue.take(receivedB)).type).toBe("snapshot");

      ptyAdapter.processes[0]!.emitData("hello-a\n");
      const outA = yield* Queue.take(receivedA);
      expect(outA).toMatchObject({ type: "output", data: "hello-a\n" });
      expect(yield* Queue.size(receivedB)).toBe(0);

      // Unsubscribing cleans up session listeners without disturbing other sessions.
      stopA();
      ptyAdapter.processes[0]!.emitData("after-stop-a\n");
      ptyAdapter.processes[1]!.emitData("hello-b\n");
      const outB = yield* Queue.take(receivedB);
      expect(outB).toMatchObject({ type: "output", data: "hello-b\n" });
      expect(yield* Queue.size(receivedA)).toBe(0);

      stopB();
    }),
  );
});
