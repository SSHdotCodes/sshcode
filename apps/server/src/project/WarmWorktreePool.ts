// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native realpath preserves disk casing, lstat exposes nanosecond change times.
import * as NodeFSP from "node:fs/promises";

import { lock } from "proper-lockfile";
import { ProjectId, T3_PROJECT_FILE_NAME, ThreadId } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  projectScriptRuntimeEnv,
  projectScriptsInheritDefaults,
  resolveProjectScripts,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as JoinNext from "../orchestration-v2/joinNext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { freeDiskBytes } from "./diskSpace.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { resolveDeepestRealPath } from "../workspace/WorkspaceScope.ts";
import {
  WARM_WORKTREES_DIRECTORY,
  macWorktreeCacheArgs,
  recycledWorktreeRecordName,
  warmWorktreeRecordName,
} from "../worktreesDirectory.ts";
import * as ProjectService from "./ProjectService.ts";
import { holdsStrangersPullRequest, isOwnSetupCommand } from "./ownSetupCommand.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";

const MAX_IDLE_MS = Duration.toMillis(Duration.hours(24));
const BURST_WINDOW_MS = Duration.toMillis(Duration.minutes(2));
const BURST_RETENTION_MS = Duration.toMillis(Duration.minutes(30));
const MAX_ADAPTIVE_SPARES = 6;
const MAX_TRACKED_BURST = MAX_ADAPTIVE_SPARES - 1;
// Coalesce a burst of starts before spending disk I/O on the next spare.
const REFILL_QUIET_MS = Duration.toMillis(Duration.seconds(5));
const GROWTH_QUIET_MS = Duration.toMillis(Duration.seconds(55));
const RETRY_POLL_MS = Duration.toMillis(Duration.minutes(1));
const IDLE_POLL_MS = Duration.toMillis(Duration.minutes(10));
const MIN_FREE_BYTES = 20_000_000_000;
/** Below this, ready spares give their space back, oldest first. */
const RETIRE_FREE_BYTES = 10_000_000_000;
const GIB = 1024 ** 3;
// Leave room above the 5 GiB reserve while a clone-only refill is interrupted.
// A complete spare costs about 0.52 GiB on this repository's APFS volume.
const CLONE_REFILL_FREE_BYTES = 8 * GIB;
const CLONE_RETIRE_FREE_BYTES = 7 * GIB;
const NIL_SLOT_NAME = "00000000-0000-4000-8000-000000000000";
const SLOW_GIT_MS = 300_000;
const CHECKOUT_ROLLBACK_MS = 30_000;
// Reuse only reconfigures hooks and links, but runs on the start path under the host's load.
// A timeout discards the spare and sends the start through a full install.
const REUSE_TIMEOUT = Duration.seconds(30);
// The start path looks at the folder of every chat and project. One on a network folder that never
// answers must not hold up starts elsewhere: this one goes cold and the spare stays.
const HELD_TIMEOUT = Duration.seconds(5);
const SLOT_FILE = /^([0-9a-f-]{36})\.pool\.json$/;
const GitCommit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const isGitCommit = Schema.is(GitCommit);

const BurstDemand = Schema.Struct({
  size: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: MAX_TRACKED_BURST })),
  at: Schema.Finite,
});
type BurstDemand = typeof BurstDemand.Type;

const RepositoryDemand = Schema.Struct({
  gitDir: Schema.String,
  cwd: Schema.String,
  projectId: ProjectId,
  usedAt: Schema.Finite,
  activeSince: Schema.Finite,
  burst: Schema.optionalKey(BurstDemand),
});
type RepositoryDemand = typeof RepositoryDemand.Type;
type Target = RepositoryDemand & { readonly commit: string };

const Slot = Schema.Struct({
  gitDir: Schema.String,
  /** The commit the pool checked out here; retirement and claims accept no other HEAD. */
  commit: Schema.optionalKey(GitCommit),
  /** The pool ran a setup command here, so `node_modules` folders are its own. */
  setup: Schema.optionalKey(Schema.Boolean),
  setupPid: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(1))),
  recycled: Schema.optionalKey(Schema.Boolean),
  /** Removal began at this time. Such a slot is never claimable, whatever else the record says. */
  removing: Schema.optionalKey(Schema.Finite),
  /** Only the changes left by a failed setup or cancelled claim may be discarded. */
  discardState: Schema.optionalKey(Schema.String),
  ready: Schema.optionalKey(
    Schema.Struct({
      commit: GitCommit,
      key: Schema.String,
      activeSince: Schema.Finite,
      preparedAt: Schema.optionalKey(Schema.Finite),
    }),
  ),
  claim: Schema.optionalKey(
    Schema.Struct({
      threadId: ThreadId,
      branch: Schema.String,
      commit: GitCommit,
      ownsBranch: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
type Slot = typeof Slot.Type;
const SlotJson = Schema.fromJsonString(Slot);
const TargetsJson = Schema.fromJsonString(Schema.Array(RepositoryDemand));
const decodeSlot = Schema.decodeUnknownEffect(SlotJson);
const decodeTargets = Schema.decodeUnknownEffect(TargetsJson);
const encodeSlot = Schema.encodeEffect(SlotJson);
const encodeTargets = Schema.encodeEffect(TargetsJson);

class WarmWorktreeError extends Schema.TaggedError<WarmWorktreeError>()("WarmWorktreeError", {
  operation: Schema.String,
}) {}
const isWarmWorktreeError = Schema.is(WarmWorktreeError);

interface RefillCheck {
  readonly at: number;
  readonly reason: string;
}

interface ClaimInput {
  readonly onMiss?: (reason: string, lastRefill: RefillCheck | undefined) => void;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly ref: string;
  readonly baseRef: string;
  readonly branch: string;
  readonly requiresSetup?: boolean;
  readonly subagentWorktree?: boolean;
  /** Runs before cancellation can reach the caller. The thread must publish or abandon the lease. */
  readonly onClaimed: (lease: WorktreeLease) => void;
}

interface WorktreeLease {
  readonly path: string;
  readonly setupReady: boolean;
  /** The snapshot creates a new commit. Check its inputs before reusing the prepared install. */
  readonly reuseAfterSnapshot?: (commit: string) => Effect.Effect<boolean>;
  /** The thread's workspace metadata has committed. */
  readonly publish: Effect.Effect<void>;
  readonly abandon: Effect.Effect<void>;
}

interface ReleaseInput {
  readonly cwd: string;
  readonly path: string;
  readonly expectedHead?: string;
  readonly force?: boolean | undefined;
}

export class WarmWorktreePool extends Context.Service<
  WarmWorktreePool,
  {
    readonly claim: (input: ClaimInput) => Effect.Effect<WorktreeLease | null>;
    readonly noteWorktreeStart: (input: {
      projectId: ProjectId;
      cwd: string;
    }) => Effect.Effect<void>;
    readonly reserveForegroundSetup: Effect.Effect<void, never, Scope.Scope>;
    /** The caller holds the workspace lease through a possible Git removal. */
    readonly recycle: (input: ReleaseInput) => Effect.Effect<"recycled" | "in-use" | "unavailable">;
  }
>()("t3/project/WarmWorktreePool") {}

/** Further parallel installs and APFS copies contend for the same disk. */
export const WORKTREE_SETUP_CONCURRENCY = 2;

function processGroupExists(pid: number): boolean {
  try {
    signalProcessGroup(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export const make = (options?: {
  readonly hostIdle?: Effect.Effect<boolean>;
  readonly availableBytes?: (directory: string) => Effect.Effect<number | null>;
}) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    const env = yield* HostProcess.Environment;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Crypto.Crypto;
    const settings = yield* ServerSettings.ServerSettingsService;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const ownership = yield* Effect.serviceOption(ExecutionResources.ExecutionResources);
    const terminals = yield* Effect.serviceOption(TerminalManager.TerminalManager);
    const setup = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    const availableBytes = options?.availableBytes ?? freeDiskBytes;
    // Without the terminal or pin lookup nothing can show a spare is unused: the pool stays idle.
    const blind =
      Option.isNone(ownership) ||
      Option.isNone(terminals) ||
      terminals.value.hasOpenInWorkspace === undefined;

    // Windows uses a different shell and has no nice. Its normal launch path still applies.
    if (platform !== "darwin" && platform !== "linux") {
      return {
        claim: (input: ClaimInput) =>
          Effect.sync(() => {
            input.onMiss?.("unsupported-platform", undefined);
            return null;
          }),
        noteWorktreeStart: () => Effect.void,
        reserveForegroundSetup: Effect.void,
        recycle: () => Effect.succeed("unavailable" as const),
        maintain: Effect.void,
        awaitDemand: Effect.never,
      } satisfies WarmWorktreePool["Service"] & {
        maintain: Effect.Effect<void>;
        awaitDemand: Effect.Effect<void>;
      };
    }
    const legacyCapacity =
      env.T3CODE_WARM_WORKTREES_PER_REPO === "0"
        ? 0
        : env.T3CODE_WARM_WORKTREES_PER_REPO === "2"
          ? 2
          : env.T3CODE_WARM_WORKTREES_PER_REPO === "1"
            ? 1
            : undefined;
    const configuredCapacity = settings.getSettings.pipe(
      Effect.map((current) => current.spareWorktrees ?? legacyCapacity),
    );
    const shell = env.SHELL || "/bin/sh";
    // What a setup command gets: the login environment without this server's own settings and
    // tokens, as in the terminal where the same command runs for a worktree made on demand.
    const setupEnvironment = yield* mergeProviderInstanceEnvironment(undefined, env);
    // Effect's realPath keeps the caller's letter case; the native one returns the on-disk name,
    // so every path the pool compares has one spelling.
    const realNative = (target: string) => Effect.tryPromise(() => NodeFSP.realpath(target));
    // Resolve the real folder even on first run under a symlinked home: create it before realPath.
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true }).pipe(Effect.ignore);
    const root = path.join(
      yield* realNative(config.worktreesDir).pipe(
        Effect.orElseSucceed(() => path.resolve(config.worktreesDir)),
      ),
      WARM_WORKTREES_DIRECTORY,
    );
    const recentFile = path.join(root, "recent.json");
    const managedRoot = path.dirname(root);
    const recent = new Map<string, RepositoryDemand>();
    const requests = new Map<string, { times: number[]; burst: BurstDemand | undefined }>();
    const occupied = new Set<string>();
    const attempted = new Map<string, number>();
    const reservationGate = yield* Semaphore.make(1);
    const recentGate = yield* Semaphore.make(1);
    const configGates = new Map<string, Semaphore.Semaphore>();
    const withConfigLock = <A, E, R>(gitDir: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        let gate = configGates.get(gitDir);
        if (!gate) {
          gate = Semaphore.makeUnsafe(1);
          configGates.set(gitDir, gate);
        }
        return gate.withPermit(effect);
      });
    const wake = yield* Queue.sliding<void>(1);
    const maintenanceGate = yield* Semaphore.make(1);
    // Context for a miss. An earlier refill decision need not be the cause of this claim.
    let lastRefillCheck: RefillCheck | undefined;
    let foreground = 0;
    let foregroundStarted = Deferred.makeUnsafe<void>();
    let refillAfter = (yield* Clock.currentTimeMillis) + REFILL_QUIET_MS;
    let activeInstallPid: number | undefined;
    const postponeRefill = Effect.gen(function* () {
      refillAfter = (yield* Clock.currentTimeMillis) + REFILL_QUIET_MS;
      Queue.offerUnsafe(wake, undefined);
    });
    const reserveForegroundSetup = Effect.acquireRelease(
      Effect.gen(function* () {
        foreground++;
        if (foreground !== 1) return;
        const started = foregroundStarted;
        foregroundStarted = Deferred.makeUnsafe<void>();
        // Setup commands can hold shared package-store or Git locks.
        // Terminate the group so it can unwind those locks while foreground starts.
        const pid = activeInstallPid;
        if (pid !== undefined) {
          yield* Effect.try(() => signalProcessGroup(pid, "SIGTERM")).pipe(Effect.ignore);
        }
        yield* Deferred.succeed(started, undefined);
      }),
      () =>
        Effect.gen(function* () {
          foreground--;
          if (foreground === 0) yield* postponeRefill;
        }),
    );
    let idlePollMs = RETRY_POLL_MS;
    let nextGrowthAt = Infinity;
    const awaitDemand = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const wakeAt = now < refillAfter ? refillAfter : Math.min(now + idlePollMs, nextGrowthAt);
      yield* Queue.take(wake).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(0, wakeAt - now))),
      );
    });
    let ownsPool = false;
    let loaded = false;
    let recentChanged = false;

    const recordPath = (slot: string) => {
      const name =
        path.dirname(slot) === root
          ? warmWorktreeRecordName(path.basename(slot))
          : recycledWorktreeRecordName(slot, managedRoot, path);
      if (path.dirname(slot) === root && name !== null && !SLOT_FILE.test(name)) return null;
      return name === null ? null : path.join(root, name);
    };
    /** The atomic write rewrites a symlink's target; a pool file that is a link is never written. */
    const writePoolFile = (filePath: string, contents: string) =>
      fs.readLink(filePath).pipe(
        Effect.matchEffect({
          onFailure: () =>
            writeFileStringAtomically({ filePath, contents }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
          onSuccess: () => Effect.fail(new WarmWorktreeError({ operation: "pool file link" })),
        }),
      );
    /** Every record write re-checks the owner lock: another server may have taken the pool. */
    const writeRecord = (slot: string, record: Slot) =>
      Effect.gen(function* () {
        if (!ownsPool) return yield* new WarmWorktreeError({ operation: "pool ownership" });
        const filePath = recordPath(slot);
        if (filePath === null) return yield* new WarmWorktreeError({ operation: "record slot" });
        return yield* encodeSlot(record).pipe(
          Effect.flatMap((contents) => writePoolFile(filePath, contents)),
        );
      });
    /** Drops a slot's record file, never its checkout, and only while this server owns the pool. */
    const forget = (slot: string) =>
      Effect.suspend(() => {
        const filePath = recordPath(slot);
        return filePath === null || !ownsPool ? Effect.void : fs.remove(filePath, { force: true });
      });
    /** The pool lets go of a checkout it will not touch: it becomes an ordinary worktree. */
    const disown = (slot: string) =>
      forget(slot).pipe(Effect.andThen(git.invalidateWorktreeCreationCaches(slot)));
    const readRecord = (slot: string) => {
      const filePath = recordPath(slot);
      if (filePath === null) return Effect.succeed(null);
      return fs.readFileString(filePath).pipe(
        Effect.flatMap(decodeSlot),
        Effect.orElseSucceed(() => null),
      );
    };
    /** A record that is there and says nothing, as a power cut leaves it. */
    const isDamaged = (slot: string) => {
      const filePath = recordPath(slot);
      if (filePath === null) return Effect.succeed(false);
      return fs.readFileString(filePath).pipe(
        Effect.flatMap((contents) => Effect.isFailure(decodeSlot(contents))),
        Effect.orElseSucceed(() => false),
      );
    };
    const runGit = (
      cwd: string,
      args: readonly string[],
      background = false,
      forceKillAfterMs?: number,
    ) =>
      git.execute({
        operation: "WarmWorktreePool.git",
        cwd,
        args,
        allowNonZeroExit: true,
        ...(background ? { priority: "background" as const, timeoutMs: SLOW_GIT_MS } : {}),
        ...(forceKillAfterMs === undefined ? {} : { forceKillAfterMs }),
      });
    const run = (
      cwd: string,
      args: readonly string[],
      background = false,
      forceKillAfterMs?: number,
    ) =>
      runGit(cwd, args, background, forceKillAfterMs).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0 && !result.stdoutTruncated
            ? Effect.succeed(result.stdout)
            : Effect.fail(new WarmWorktreeError({ operation: args[0] ?? "git" })),
        ),
      );

    // Foreground admission can interrupt maintenance while Git is changing a
    // worktree. A command already in progress keeps its own timeout and disk
    // checks. Foreground callers do not join this fiber.
    const finishGitMutation = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      command.pipe(
        Effect.interruptible,
        Effect.forkChild,
        Effect.flatMap(Fiber.join),
        Effect.uninterruptible,
      );

    const acquireOwner = Effect.gen(function* () {
      if (ownsPool) return;
      yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
      if ((yield* realNative(root)) !== root) return;
      const release = yield* Effect.tryPromise(() =>
        lock(path.join(root, "owner"), {
          realpath: false,
          stale: 30_000,
          onCompromised: () => {
            ownsPool = false;
          },
        }),
      ).pipe(Effect.option);
      if (Option.isNone(release)) return;
      yield* Scope.addFinalizer(
        scope,
        Effect.tryPromise(() => release.value()).pipe(Effect.ignore),
      );
      ownsPool = true;
    }).pipe(Effect.uninterruptible, Effect.ignore);

    const loadRecent = Effect.gen(function* () {
      if (loaded) return;
      const stored = yield* fs.readFileString(recentFile).pipe(
        Effect.flatMap(decodeTargets),
        Effect.orElseSucceed(() => []),
      );
      for (const target of stored) {
        if (!recent.has(target.gitDir)) recent.set(target.gitDir, target);
      }
      loaded = true;
    }).pipe(recentGate.withPermit);

    const orderedRecent = () => [...recent.values()].sort((a, b) => b.usedAt - a.usedAt);
    const remember = (target: RepositoryDemand) => {
      recent.set(target.gitDir, target);
      recentChanged = true;
    };
    const saveRecent = Effect.gen(function* () {
      if (!recentChanged || !ownsPool) return;
      recentChanged = false;
      yield* encodeTargets(orderedRecent()).pipe(
        Effect.flatMap((contents) => writePoolFile(recentFile, contents)),
        Effect.tapError(() =>
          Effect.sync(() => {
            recentChanged = true;
          }),
        ),
      );
    }).pipe(recentGate.withPermit);

    const slots = Effect.gen(function* () {
      const entries = yield* fs.readDirectory(root);
      const paths = entries.flatMap((entry) => {
        const name = SLOT_FILE.exec(entry)?.[1];
        if (name !== undefined) return [path.join(root, name)];
        if (!entry.startsWith("recycled-") || !entry.endsWith(".pool.json")) return [];
        try {
          const slot = path.join(managedRoot, decodeURIComponent(entry.slice(9, -10)));
          return path.join(root, entry) === recordPath(slot) ? [slot] : [];
        } catch {
          return [];
        }
      });
      // A malformed record still counts toward the cap. Never mutate its checkout.
      return yield* Effect.forEach(paths, (slot) =>
        readRecord(slot).pipe(Effect.map((record) => ({ record, slot }))),
      );
    });

    const recentBurst = (gitDir: string, now: number) => {
      const burst = requests.get(gitDir)?.burst ?? recent.get(gitDir)?.burst;
      return burst !== undefined && now - burst.at < BURST_RETENTION_MS ? burst : undefined;
    };
    const recordRequest = (gitDir: string, now: number) => {
      const state = requests.get(gitDir) ?? { times: [], burst: undefined };
      const burst = recentBurst(gitDir, now);
      state.times = state.times.filter((at) => now - at < BURST_WINDOW_MS);
      state.times.push(now);
      if (state.times.length > MAX_TRACKED_BURST) state.times.shift();
      if (state.times.length >= (burst?.size ?? 2)) {
        state.burst = { size: state.times.length, at: now };
      }
      requests.set(gitDir, state);
    };
    const capacity = Effect.fnUntraced(function* (gitDir: string, copyOnWrite: boolean) {
      const configured = yield* configuredCapacity;
      if (configured !== undefined || !copyOnWrite) {
        const fixed = configured ?? 1;
        return { keep: fixed, refill: fixed, growAt: Infinity };
      }
      const now = yield* Clock.currentTimeMillis;
      const burst = recentBurst(gitDir, now);
      // Hold one extra when possible so a single start leaves enough for the next burst.
      const keep = burst === undefined ? 2 : Math.min(MAX_ADAPTIVE_SPARES, burst.size + 1);
      const quietAt = (recent.get(gitDir)?.usedAt ?? now) + GROWTH_QUIET_MS;
      // Keep earned spares available during the next wave. Above the default two,
      // defer new work so an arriving chat does not interrupt a speculative refill.
      return keep > 2 && now < quietAt
        ? { keep, refill: 2, growAt: quietAt }
        : { keep, refill: keep, growAt: Infinity };
    });

    /**
     * Only the most recently started repository holds spares, and the capacity is also the total.
     * Every record file counts, in any state, and a record of another repository blocks a new slot.
     */
    const reserveSlot = Effect.fnUntraced(function* (
      slot: string,
      record: Slot,
      copyOnWrite: boolean,
    ) {
      const { refill } = yield* capacity(record.gitDir, copyOnWrite);
      const current = yield* slots;
      const free = (yield* availableBytes(root)) ?? 0;
      if (
        !ownsPool ||
        current.length >= refill ||
        current.some((entry) => entry.record?.gitDir !== record.gitDir) ||
        free < (copyOnWrite ? CLONE_REFILL_FREE_BYTES : MIN_FREE_BYTES) ||
        foreground > 0
      )
        return null;
      yield* writeRecord(slot, record);
      return { cloneOnly: copyOnWrite && free < MIN_FREE_BYTES };
    }, reservationGate.withPermit);

    const identify = Effect.fnUntraced(function* (cwd: string, background = false) {
      const output = yield* run(
        cwd,
        ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
        background,
      );
      const [top, common, end] = output.split("\n");
      if (!top || !common || end !== "" || !path.isAbsolute(top) || !path.isAbsolute(common)) {
        return yield* new WarmWorktreeError({ operation: "identify repository" });
      }
      return { top: yield* realNative(top), gitDir: yield* realNative(common) };
    });
    // Sixty subagents started in one step all ask which repository their one source folder is.
    // Starts and background notes stay apart, because Git runs them with different priority.
    const identifySourceForStart = yield* JoinNext.makeRead((cwd) => identify(cwd));
    const identifySourceForNote = yield* JoinNext.makeRead((cwd) => identify(cwd, true));

    const plan = Effect.fnUntraced(function* (
      target: Pick<Target, "cwd" | "gitDir" | "projectId" | "commit">,
      background = false,
    ) {
      const [project, serverSettings] = yield* Effect.all(
        [projects.getById(target.projectId), settings.getSettings],
        { concurrency: 2 },
      );
      if (serverSettings.worktreesDirectory !== "" || Option.isNone(project)) return null;
      const source = project.value;
      const fileName = T3_PROJECT_FILE_NAME;
      const tree = yield* run(
        target.cwd,
        ["ls-tree", "--full-tree", "-z", target.commit, "--", fileName, ".gitmodules"],
        background,
      );
      const rootEntries = tree.split("\0");
      if (rootEntries.some((entry) => entry.endsWith("\t.gitmodules"))) return null;
      const configEntry = rootEntries.find((entry) => entry.endsWith(`\t${fileName}`));
      if (configEntry !== undefined && !/^100(?:644|755) blob /.test(configEntry)) return null;
      const file =
        configEntry !== undefined
          ? parseT3ProjectFile(
              yield* run(target.cwd, ["show", `${target.commit}:${fileName}`], background),
            )
          : null;
      if (configEntry !== undefined && file === null) return null;
      const cache = file?.worktreeSetupCache;
      const declared = file?.scripts?.find((script) => script.runOnWorktreeCreate);
      const script = setupProjectScript(resolveProjectScripts(serverSettings, source));
      const command =
        script?.command ??
        (projectScriptsInheritDefaults(serverSettings, source) ? declared?.command : undefined) ??
        null;
      if (command !== null && (!cache || command !== declared?.command)) return null;
      // A branch's own command that the project does not have is offered in the chat, never run
      // here. Neither is any command on a pull request from another repository.
      const askGit = (cwd: string, args: ReadonlyArray<string>) =>
        run(cwd, args, background).pipe(Effect.orElseSucceed(() => ""));
      if (
        command !== null &&
        ((yield* holdsStrangersPullRequest({
          checkout: target.cwd,
          commit: target.commit,
          git: askGit,
        }).pipe(Effect.provideService(Path.Path, path))) ||
          (script === null &&
            !(yield* isOwnSetupCommand({
              command,
              projectRoot: source.workspaceRoot,
              checkout: target.cwd,
              git: askGit,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ))))
      )
        return null;

      // Cold Git invokes post-checkout before setup. Only reuse where that hook
      // would be absent at checkout time, including ignored, generated dispatchers.
      const gitConfig = yield* runGit(
        target.cwd,
        [
          "config",
          "--null",
          "--get-regexp",
          "^(core\\.(hookspath|sparsecheckout|ignorestat|autocrlf|eol|symlinks|fsmonitor)|branch\\.autosetupmerge|checkout\\.workers|extensions\\.worktreeconfig|filter\\.)",
        ],
        background,
      );
      if (gitConfig.stdoutTruncated || (gitConfig.exitCode !== 0 && gitConfig.exitCode !== 1))
        return null;
      const configEntries = new Map(
        gitConfig.stdout.split("\0").flatMap((entry) => {
          if (entry === "") return [];
          const newline = entry.indexOf("\n");
          // A key with no value (`[core] sparseCheckout`) is boolean true to Git.
          return newline < 0
            ? [[entry, "true"] as const]
            : [[entry.slice(0, newline), entry.slice(newline + 1)] as const];
        }),
      );
      if (configEntries.has("core.sparsecheckout") || configEntries.has("core.ignorestat"))
        return null;
      if (["always", "inherit"].includes(configEntries.get("branch.autosetupmerge") ?? ""))
        return null;
      const hooks = configEntries.get("core.hookspath") ?? path.join(target.gitDir, "hooks");
      // Git expands `~` against the checkout's environment; only a cold checkout sees that hook as Git does.
      if (hooks.startsWith("~")) return null;
      if (path.isAbsolute(hooks)) {
        if (hooks !== "/dev/null" && (yield* fs.exists(path.join(hooks, "post-checkout"))))
          return null;
      } else {
        const segments = hooks.split("/");
        if (segments.some((segment) => segment === "..")) return null;
        const hookPath = path.join(hooks, "post-checkout");
        // Check ancestors for symlinks that could make a relative hooks path leave the tree.
        const hookEntries = yield* run(
          target.cwd,
          [
            "--literal-pathspecs",
            "ls-tree",
            "--full-tree",
            "-t",
            target.commit,
            "--",
            ...segments.map((_, i) => segments.slice(0, i + 1).join("/")),
            hookPath,
          ],
          background,
        );
        if (
          /^120000 /m.test(hookEntries) ||
          hookEntries.split("\n").some((entry) => entry.endsWith(`\t${hookPath}`))
        )
          return null;
      }

      const key = [
        command === null ? "no setup" : 1,
        process.version,
        architecture,
        shell,
        env.PATH,
        gitConfig.stdout,
      ].join("\0");
      const hash = yield* crypto.digest("SHA-256", new TextEncoder().encode(key));
      return {
        command,
        // Match the Mac foreground checkout default on unconfigured projects.
        // Keep the conservative background setting elsewhere.
        checkoutWorkers: platform === "darwin" && !configEntries.has("checkout.workers") ? 2 : 1,
        copyOnWrite: platform === "darwin" && command !== null && cache?.copyOnWrite === true,
        key: Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(""),
        // One plan covers one target commit for a single claim or maintenance
        // pass. Spares prepared at the same commit share the same input diff.
        matchingInputsByCommit: new Map<string, boolean>(),
        inputs: [
          `:(top,literal)${fileName}`,
          ":(top,literal).gitmodules",
          ":(top,glob)**/.gitattributes",
          ...(cache?.inputs ?? []).map((glob) => `:(top,glob)${glob}`),
        ],
      };
    });

    const sameInputs = Effect.fnUntraced(function* (
      target: Target,
      ready: { readonly commit: string; readonly key: string },
      setupPlan: NonNullable<Effect.Success<ReturnType<typeof plan>>>,
      background = false,
    ) {
      if (ready.key !== setupPlan.key) return false;
      if (ready.commit === target.commit) return true;
      const known = setupPlan.matchingInputsByCommit.get(ready.commit);
      if (known !== undefined) return known;
      const diff = yield* runGit(
        target.cwd,
        [
          "diff",
          "--quiet",
          "--no-ext-diff",
          "--no-relative",
          ready.commit,
          target.commit,
          "--",
          ...setupPlan.inputs,
          ":(top,glob)**/node_modules/**",
        ],
        background,
      );
      if (diff.exitCode === 0 || diff.exitCode === 1) {
        setupPlan.matchingInputsByCommit.set(ready.commit, diff.exitCode === 0);
      }
      return diff.exitCode === 0;
    });

    const canKeepSpare = Effect.fnUntraced(function* (
      target: Target,
      ready: NonNullable<Slot["ready"]>,
      setupPlan: NonNullable<Effect.Success<ReturnType<typeof plan>>>,
    ) {
      if (!(yield* sameInputs(target, ready, setupPlan, true))) return false;
      if (ready.commit === target.commit) return true;
      // The spare's detached HEAD alone should not keep an abandoned base alive.
      const refs = yield* run(
        target.cwd,
        [
          "for-each-ref",
          "--count=1",
          `--contains=${ready.commit}`,
          "--format=%(refname)",
          "refs/heads/",
          "refs/remotes/",
          "refs/tags/",
        ],
        true,
      );
      return refs !== "";
    });

    const runPhase = Effect.fnUntraced(function* (
      target: Target,
      slot: string,
      command: string,
      phase: "prepare" | "reuse",
      subagentWorktree = true,
      cloneOnly = false,
    ) {
      // The server journals the group before writing the start line. EOF after
      // that line means its owner exited, even when scope finalizers could not run.
      const prepareArgs = [
        "/bin/sh",
        "-c",
        `
          IFS= read -r ready || exit 1
          exec 3<&0
          (
            IFS= read -r unused <&3 || :
            trap '' TERM
            kill -TERM "-$$"
            sleep 2
            kill -KILL "-$$"
          ) &
          watchdog=$!
          status=0
          "$0" -c "$1" </dev/null 3<&- || status=$?
          kill "$watchdog" 2>/dev/null || :
          wait "$watchdog" 2>/dev/null || :
          exit "$status"
        `,
        shell,
        command,
      ];
      const childCommand = ChildProcess.make(
        phase === "prepare" ? "nice" : shell,
        phase === "prepare" ? ["-n", "15", ...prepareArgs] : ["-c", command],
        {
          cwd: slot,
          extendEnv: true,
          env: {
            ...setupEnvironment,
            ...projectScriptRuntimeEnv({ project: { cwd: target.cwd }, worktreePath: slot }),
            ...(subagentWorktree ? { T3CODE_SUBAGENT_WORKTREE: "1" } : {}),
            T3CODE_WORKTREE_SETUP_CACHE: phase,
            ...(cloneOnly ? { T3CODE_WORKTREE_SETUP_CLONE_ONLY: "1" } : {}),
            COLORTERM: "",
            NO_COLOR: "1",
            FORCE_COLOR: "0",
          },
          stdin: phase === "prepare" ? "pipe" : "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
          forceKillAfter: "2 seconds",
        },
      );
      const install = Effect.scoped(
        Effect.gen(function* () {
          const child = yield* Effect.acquireRelease(
            spawner.spawn(childCommand).pipe(
              Effect.tap((process) =>
                Effect.sync(() => {
                  activeInstallPid = process.pid;
                }),
              ),
            ),
            () =>
              Effect.sync(() => {
                activeInstallPid = undefined;
              }),
          );
          if (foreground > 0)
            return yield* new WarmWorktreeError({ operation: "foreground setup" });
          yield* writeRecord(slot, {
            gitDir: target.gitDir,
            commit: target.commit,
            setup: true,
            setupPid: child.pid,
          });
          if (foreground > 0)
            return yield* new WarmWorktreeError({ operation: "foreground setup" });
          yield* Stream.make("start\n").pipe(
            Stream.concat(Stream.never),
            Stream.encodeText,
            Stream.run(child.stdin),
            Effect.forkScoped,
          );
          // Stop signalling this group the moment the child is gone; its pid may be reused.
          return yield* child.exitCode.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (activeInstallPid === child.pid) activeInstallPid = undefined;
              }),
            ),
          );
        }),
      );
      const code = yield* phase === "prepare"
        ? install.pipe(Effect.timeout("10 minutes"))
        : spawner.exitCode(childCommand).pipe(Effect.timeout(REUSE_TIMEOUT));
      if (code !== 0) return yield* new WarmWorktreeError({ operation: phase });
    });

    const ownsCheckout = (slot: string, gitDir: string) =>
      identify(slot).pipe(
        Effect.map((repo) => repo.top === slot && repo.gitDir === gitDir),
        Effect.orElseSucceed(() => false),
      );
    const modulesReady = (slot: string) => {
      const modules = path.join(slot, "node_modules");
      return Effect.gen(function* () {
        return (
          (yield* realNative(modules)) === modules && (yield* fs.stat(modules)).type === "Directory"
        );
      }).pipe(Effect.orElseSucceed(() => false));
    };
    /**
     * Worktree-local config, or a post-checkout hook only this checkout sees (say, under kept
     * `node_modules`). A cold checkout has neither, so such a slot is never handed out.
     */
    const ownGitSetup = (slot: string, background: boolean) =>
      run(
        slot,
        ["rev-parse", "--absolute-git-dir", "--git-path", "hooks/post-checkout"],
        background,
      ).pipe(
        Effect.flatMap((output) => {
          const [privateDir, hook] = output.split("\n");
          if (!privateDir || !hook) return Effect.succeed(true);
          return Effect.all([
            fs.exists(path.join(privateDir, "config.worktree")),
            fs.exists(path.resolve(slot, hook)),
          ]).pipe(Effect.map(([config, ownHook]) => config || ownHook));
        }),
        Effect.orElseSucceed(() => true),
      );
    // Cleanup may happen much later, even after a restart. Git's v2 status
    // identifies staged blobs but only names unstaged and untracked files.
    // Include their identity and change times without reading ignored contents.
    const fingerprintChanges = Effect.fnUntraced(function* (slot: string, setup: boolean) {
      const status = yield* run(
        slot,
        [
          "status",
          "--porcelain=v2",
          "-z",
          "--no-renames",
          "--ignored=matching",
          "--untracked-files=all",
        ],
        true,
      );
      const parts = [status];
      for (const entry of status.split("\0")) {
        if (!entry) continue;
        if (
          setup &&
          entry.startsWith("! ") &&
          entry.endsWith("/") &&
          path.basename(entry.slice(2)) === "node_modules"
        )
          continue;
        // Ordinary entries have eight fields before the path. Keep conflicts,
        // nested repositories and anything we can't identify unambiguously.
        const name =
          /^[?!] (.+)$/s.exec(entry)?.[1] ??
          /^1 [^ ]+ N\.\.\. (?:[^ ]+ ){5}(.+)$/s.exec(entry)?.[1];
        if (!name || name.includes("\uFFFD") || name.endsWith("/")) return undefined;
        const info = yield* Effect.tryPromise(() =>
          NodeFSP.lstat(path.join(slot, name), { bigint: true }).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
          }),
        );
        if (info && !info.isFile() && !info.isSymbolicLink()) return undefined;
        parts.push(
          info
            ? [info.dev, info.ino, info.mode, info.size, info.ctimeNs, info.mtimeNs].join(":")
            : "missing",
        );
      }
      if (parts.length === 1) return undefined;
      const hash = yield* crypto.digest("SHA-256", new TextEncoder().encode(parts.join("\0")));
      return Buffer.from(hash).toString("hex");
    });

    const markForDiscard = Effect.fnUntraced(function* (slot: string, record: Slot) {
      const state = yield* fingerprintChanges(slot, record.setup === true).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      yield* writeRecord(slot, state === undefined ? record : { ...record, discardState: state });
    });

    /**
     * The checkout is exactly as the pool left it: HEAD at a commit the record names, detached or
     * on the branch this record's claim made, no tracked change, nothing untracked, and nothing
     * ignored but the `node_modules` folders of a setup the pool ran. Anything else stays as it is.
     * Failed starts must still match the changes recorded when the start ended.
     */
    const pristine = (slot: string, record: Slot, background: boolean) =>
      Effect.gen(function* () {
        const head = yield* runGit(slot, ["symbolic-ref", "--quiet", "HEAD"], background);
        const ownBranch =
          head.exitCode === 0 &&
          record.claim !== undefined &&
          head.stdout.trimEnd() === `refs/heads/${record.claim.branch}`;
        if (head.exitCode !== 1 && !ownBranch) return null;
        const at = (yield* run(slot, ["rev-parse", "--verify", "HEAD"], background)).trimEnd();
        if (![record.commit, record.ready?.commit, record.claim?.commit].includes(at)) return null;
        if (record.discardState !== undefined) {
          const current = yield* fingerprintChanges(slot, record.setup === true);
          return current === record.discardState ? at : null;
        }
        const status = yield* run(
          slot,
          ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"],
          background,
        ).pipe(Effect.withSpan("WarmWorktreePool.status"));
        const unchanged = status
          .split("\0")
          .every(
            (entry) =>
              entry === "" ||
              (record.setup === true &&
                entry.startsWith("!! ") &&
                entry.endsWith("/") &&
                path.basename(entry.slice(3)) === "node_modules"),
          );
        return unchanged ? at : null;
      }).pipe(Effect.orElseSucceed(() => null));
    const clean = (slot: string, keepModules: boolean, background: boolean) =>
      run(slot, ["clean", "-qffdx", ...(keepModules ? ["-e", "node_modules/"] : [])], background);
    const trackedChanges = (slot: string, background: boolean) =>
      run(
        slot,
        ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"],
        background,
      );

    const noteWorktreeStart = Effect.fn("WarmWorktreePool.noteWorktreeStart")(
      function* (input: { projectId: ProjectId; cwd: string }) {
        if (!ownsPool || (yield* configuredCapacity) === 0) return;
        yield* loadRecent;
        const identity = yield* identifySourceForNote(input.cwd);
        const project = yield* projects.getById(input.projectId);
        const workspaceRoot = Option.getOrUndefined(project)?.workspaceRoot;
        const rootIdentity =
          workspaceRoot === undefined
            ? null
            : yield* identifySourceForNote(workspaceRoot).pipe(Effect.orElseSucceed(() => null));
        const cwd = rootIdentity?.gitDir === identity.gitDir ? rootIdentity.top : identity.top;
        const usedAt = yield* Clock.currentTimeMillis;
        const previous = recent.get(identity.gitDir);
        const activeSince =
          previous && usedAt - previous.usedAt < MAX_IDLE_MS ? previous.activeSince : usedAt;
        const burst = recentBurst(identity.gitDir, usedAt);
        remember({
          gitDir: identity.gitDir,
          cwd,
          projectId: input.projectId,
          usedAt,
          activeSince,
          ...(burst === undefined ? {} : { burst }),
        });
        yield* saveRecent;
        Queue.offerUnsafe(wake, undefined);
      },
      (effect) => effect.pipe(Effect.ignore),
    );

    const atOrBelow = (slot: string, candidate: string) => {
      const relative = path.relative(slot, candidate);
      return (
        relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    };

    /**
     * Whether anything uses the slot: a saved chat (archived included), a project, an open
     * terminal or a pinned execution. Paths on both sides compare as canonical real paths, a
     * missing tail resolved through its deepest existing folder. Whatever cannot be checked
     * (a missing terminal or pin lookup, a path that cannot be resolved) counts as a use.
     * For the pool's own records a deleted chat counts too: a claim that crashed before its
     * lease was published may have handed the checkout to a chat the user deleted but kept.
     */
    const checkHeld = Effect.fnUntraced(function* (slot: string, includeDeleted = true) {
      if (Option.isNone(ownership) || Option.isNone(terminals)) return true;
      const openInWorkspace = terminals.value.hasOpenInWorkspace;
      const real = yield* resolveDeepestRealPath(slot, path);
      if (openInWorkspace === undefined || real === null) return true;
      const holds = (candidate: string | null) => candidate === null || atOrBelow(real, candidate);
      const worktrees = yield* threads.getThreadWorktreePaths({
        includeArchived: true,
        includeDeleted,
      });
      const used = yield* Effect.forEach(
        new Set(worktrees.map(({ worktreePath }) => worktreePath)),
        (worktreePath) => resolveDeepestRealPath(worktreePath, path),
        { concurrency: 8 },
      );
      if (used.some(holds)) return true;
      for (const { workspaceRoot } of yield* projects.listShells()) {
        if (holds(yield* resolveDeepestRealPath(workspaceRoot, path))) return true;
      }
      if (yield* openInWorkspace(real)) return true;
      for (const resource of yield* ownership.value.query({ pinsOnly: true })) {
        if (resource.workspace.type !== "local" || resource.workspace.cwd === null) continue;
        if (holds(yield* resolveDeepestRealPath(resource.workspace.cwd, path))) return true;
      }
      return false;
    });

    // Release callers still use the ownership check before removing a checkout.
    // A finished task never contributes a checkout to the spare pool.
    const recycle: WarmWorktreePool["Service"]["recycle"] = Effect.fn("WarmWorktreePool.recycle")(
      function* (input) {
        // References first, for any worktree anywhere. A deleted chat has released its path;
        // Storage Cleanup and removal ask on its behalf.
        if (yield* checkHeld(input.path, false).pipe(Effect.orElseSucceed(() => true)))
          return "in-use" as const;
        const slot = yield* realNative(input.path);
        if (recordPath(slot) === null) return "unavailable" as const;
        if (occupied.has(slot)) return "in-use" as const;
        if (input.expectedHead !== undefined) {
          const { commitSha } = yield* git.resolveCommit({ cwd: slot, revision: "HEAD" });
          if (commitSha !== input.expectedHead) return "in-use" as const;
        }
        return "unavailable" as const;
      },
      Effect.orElseSucceed(() => "unavailable" as const),
    );

    /**
     * Deletes a claim's branch in one compare-and-delete against the claimed commit, so a commit
     * made on it after any check survives. A branch some worktree has checked out stays.
     * Answers whether the branch was deleted.
     */
    const dropBranch = Effect.fnUntraced(function* (
      gitDir: string,
      claim: NonNullable<Slot["claim"]>,
      background: boolean,
    ) {
      const ref = `refs/heads/${claim.branch}`;
      const inRepository = (args: readonly string[]) =>
        runGit(root, ["--git-dir", gitDir, ...args], background);
      if (!ownsPool) return false;
      const worktrees = yield* inRepository(["worktree", "list", "--porcelain"]);
      // A list that failed or was cut short cannot show the branch is free.
      if (
        worktrees.exitCode !== 0 ||
        worktrees.stdoutTruncated ||
        worktrees.stdout.split("\n").includes(`branch ${ref}`) ||
        !ownsPool
      )
        return false;
      const deleted = yield* inRepository(["update-ref", "-d", ref, claim.commit]);
      if (deleted.exitCode !== 0) return false;
      // `branch -D` also dropped the merge-base note the claim wrote; keep that parity.
      yield* withConfigLock(
        gitDir,
        Effect.forEach(["gh-merge-base", GitVcsDriver.BRANCH_START_COMMIT_KEY], (key) =>
          inRepository(["config", "--unset", `branch.${claim.branch}.${key}`]),
        ),
      );
      return true;
    });

    /**
     * Only Git removes a slot, and only as the pool left it (`pristine`). Force is reserved for
     * verified, unchanged output of failed starts. A reference, a failed lookup, anything
     * changed, or any refusal keeps the folder and forgets the record, which turns it into an
     * ordinary worktree. A record marked `removing` is never offered and is retried on
     * every pass.
     */
    const retireSlot = Effect.fnUntraced(function* (slot: string, record: Slot) {
      if (!ownsPool) return;
      if (record.setupPid !== undefined && processGroupExists(record.setupPid)) return;
      yield* writeRecord(slot, {
        ...record,
        removing: record.removing ?? (yield* Clock.currentTimeMillis),
      });
      const keep = (reason: string) =>
        Effect.logWarning("Spare worktree kept", { reason }).pipe(Effect.andThen(disown(slot)));
      if (yield* checkHeld(slot).pipe(Effect.orElseSucceed(() => true)))
        return yield* keep("in use");
      const repository = yield* fs.exists(record.gitDir);
      if (yield* fs.exists(slot)) {
        if (!repository) return yield* keep("repository missing");
        // Git's own refusal misses ignored files, branches and commits; the record names all
        // the pool may have left here.
        if (!(yield* pristine(slot, record, true))) return yield* keep("changed since prepared");
        if (!ownsPool || foreground > 0) return;
        const removed = yield* finishGitMutation(
          runGit(
            root,
            [
              "--git-dir",
              record.gitDir,
              "worktree",
              "remove",
              ...(record.discardState !== undefined ? ["--force"] : []),
              "--",
              slot,
            ],
            true,
          ),
        );
        if (removed.exitCode !== 0 || (yield* fs.exists(slot)))
          return yield* keep("git refused removal");
      }
      // A crashed claim's branch goes only if that claim created it and nothing moved it.
      if (repository && record.claim?.ownsBranch === true)
        yield* dropBranch(record.gitDir, record.claim, true);
      yield* forget(slot);
    });

    const newSlotPath = (cwd: string, id: string) =>
      path.join(managedRoot, path.basename(cwd), `t3-${id}`);

    /**
     * Removes setup output other than `node_modules` from a slot the pool just installed into.
     * Setup can run for minutes, so references and ownership are checked right before; if either
     * fails the folder is kept and the record forgotten. Answers whether it cleaned.
     */
    const cleanAfterSetup = (slot: string) =>
      Effect.gen(function* () {
        if ((yield* readRecord(slot))?.setup !== true) return false;
        const inUse = yield* checkHeld(slot).pipe(Effect.orElseSucceed(() => true));
        if (!inUse && ownsPool) {
          yield* finishGitMutation(clean(slot, true, true));
          return true;
        }
        yield* Effect.logWarning("Spare worktree kept", { reason: "in use after setup" });
        yield* disown(slot);
        return false;
      });

    const prepare = Effect.fn("WarmWorktreePool.prepare")(function* (
      target: Target,
      setupPlan: NonNullable<Effect.Success<ReturnType<typeof plan>>>,
    ) {
      const repoDirectory = path.join(managedRoot, path.basename(target.cwd));
      const slot = newSlotPath(target.cwd, yield* crypto.randomUUIDv4());
      if (occupied.has(slot)) return;
      occupied.add(slot);
      return yield* Effect.gen(function* () {
        const registration: Slot = {
          gitDir: target.gitDir,
          commit: target.commit,
        };
        const recordFile = recordPath(slot);
        if (recordFile === null) return yield* new WarmWorktreeError({ operation: "record slot" });
        if ((yield* fs.exists(slot)) || (yield* fs.exists(recordFile))) return;
        yield* fs.makeDirectory(repoDirectory, { recursive: true });
        if ((yield* realNative(repoDirectory)) !== repoDirectory) return;
        const reservation = yield* reserveSlot(slot, registration, setupPlan.copyOnWrite);
        if (reservation === null) return;
        if (!ownsPool) return yield* new WarmWorktreeError({ operation: "pool ownership" });
        const checkDiskPressure = Effect.gen(function* () {
          const limit = reservation.cloneOnly ? CLONE_RETIRE_FREE_BYTES : MIN_FREE_BYTES;
          if (((yield* availableBytes(root)) ?? 0) < limit)
            return yield* new WarmWorktreeError({ operation: "disk pressure" });
        });
        const diskPressure = Effect.forever(
          Effect.sleep(reservation.cloneOnly ? "250 millis" : "5 seconds").pipe(
            Effect.andThen(checkDiskPressure),
          ),
        );
        if (foreground > 0) return;
        const cacheArgs =
          platform === "darwin"
            ? yield* macWorktreeCacheArgs(
                path,
                slot,
                runGit(target.cwd, ["config", "--get", "core.untrackedCache"], true),
              )
            : [];
        yield* finishGitMutation(
          Effect.raceFirst(
            run(
              target.cwd,
              [
                "-c",
                `checkout.workers=${setupPlan.checkoutWorkers}`,
                ...cacheArgs,
                "worktree",
                "add",
                "--detach",
                "--quiet",
                slot,
                target.commit,
              ],
              true,
              CHECKOUT_ROLLBACK_MS,
            ),
            diskPressure,
          ),
        );
        const command = setupPlan.command;
        if (command !== null) {
          yield* checkDiskPressure;
          // The setup record permits ignored modules. Check who left them before
          // the installer can write anything to this checkout.
          if (!(yield* pristine(slot, registration, true))) {
            if (yield* trackedChanges(slot, true)) yield* markForDiscard(slot, registration);
            return yield* new WarmWorktreeError({ operation: "verify new checkout" });
          }
          const installed = yield* Effect.raceFirst(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const outcome = yield* Effect.exit(
                  restore(runPhase(target, slot, command, "prepare", true, reservation.cloneOnly)),
                );
                // The installer can stop immediately. Finish removing its setup
                // output before maintenance tries to validate the spare.
                if (Exit.isFailure(outcome)) {
                  yield* Effect.gen(function* () {
                    if (!(yield* cleanAfterSetup(slot))) return;
                    const record = yield* readRecord(slot);
                    if (record) yield* markForDiscard(slot, record);
                  }).pipe(Effect.ignore);
                  return yield* outcome;
                }
                return yield* cleanAfterSetup(slot);
              }),
            ),
            diskPressure,
          );
          if (!installed) return;
        }
        const preparedRegistration: Slot = { ...registration, setup: command !== null };
        const dirty = yield* trackedChanges(slot, true);
        // modulesReady checks the installed root directory. A tracked test fixture
        // elsewhere in the tree provides no evidence that this directory was installed.
        const trackedRootModules = yield* run(
          slot,
          ["ls-files", "--", ":(top,glob)node_modules/**"],
          true,
        );
        if (
          dirty ||
          trackedRootModules ||
          (setupPlan.command !== null && !(yield* modulesReady(slot))) ||
          (yield* ownGitSetup(slot, true))
        ) {
          if (dirty) yield* markForDiscard(slot, preparedRegistration);
          else yield* writeRecord(slot, preparedRegistration);
          return yield* new WarmWorktreeError({ operation: "verify prepared checkout" });
        }
        yield* writeRecord(slot, {
          ...preparedRegistration,
          ready: {
            commit: target.commit,
            key: setupPlan.key,
            activeSince: target.activeSince,
            preparedAt: yield* Clock.currentTimeMillis,
          },
        });
        return true;
      }).pipe(Effect.ensuring(Effect.sync(() => occupied.delete(slot))));
    });

    const retire = (slot: string) =>
      Effect.suspend(() => {
        if (occupied.has(slot)) return Effect.void;
        occupied.add(slot);
        return readRecord(slot).pipe(
          Effect.flatMap((current) => (current ? retireSlot(slot, current) : Effect.void)),
          Effect.ensuring(Effect.sync(() => occupied.delete(slot))),
          Effect.ignore,
        );
      });

    /** Whether a repository may hold spares, answered before any Git command runs in it. */
    const eligible = Effect.fnUntraced(
      function* (demand: RepositoryDemand) {
        if ((yield* settings.getSettings).worktreesDirectory !== "") return false;
        if (Option.isNone(yield* projects.getById(demand.projectId))) return false;
        return (yield* fs.exists(demand.cwd)) && (yield* fs.exists(demand.gitDir));
      },
      Effect.orElseSucceed(() => false),
    );

    const maintainOwned = Effect.fn("WarmWorktreePool.maintain")(function* () {
      idlePollMs = IDLE_POLL_MS;
      yield* loadRecent;
      const now = yield* Clock.currentTimeMillis;
      lastRefillCheck = { at: now, reason: "maintenance" };
      for (const [gitDir, state] of requests) {
        if (now - state.times.at(-1)! >= BURST_RETENTION_MS) requests.delete(gitDir);
      }
      for (const target of recent.values()) {
        if (now - target.usedAt >= MAX_IDLE_MS) {
          recent.delete(target.gitDir);
          attempted.delete(target.gitDir);
          recentChanged = true;
        }
      }
      yield* saveRecent;
      // Only the repository started in most recently may hold spares.
      const active = orderedRecent()[0];
      const qualifies = active !== undefined && (yield* eligible(active));
      const head = qualifies
        ? yield* run(active.cwd, ["rev-parse", "--verify", "HEAD"], true).pipe(
            Effect.map((output) => output.trimEnd()),
            Effect.orElseSucceed(() => ""),
          )
        : "";
      const target = qualifies && isGitCommit(head) ? { ...active, commit: head } : undefined;
      const planned =
        target === undefined ? Option.none() : yield* plan(target, true).pipe(Effect.option);
      const copyOnWrite = Option.isSome(planned) && planned.value?.copyOnWrite === true;
      const { keep, refill, growAt } =
        active === undefined
          ? { keep: 0, refill: 0, growAt: Infinity }
          : yield* capacity(active.gitDir, copyOnWrite);
      // An unanswered plan keeps the spares for a later pass; a repository that no longer
      // qualifies loses them.
      const keepActive = qualifies && !(Option.isSome(planned) && planned.value === null);

      const kept: Array<{ readonly slot: string; readonly ready: NonNullable<Slot["ready"]> }> = [];
      for (const { slot, record } of yield* slots) {
        if (occupied.has(slot)) continue;
        if (record === null) {
          // It counts like any other and would keep every new spare away. Never mutate its checkout.
          if (yield* isDamaged(slot)) yield* disown(slot).pipe(Effect.ignore);
          continue;
        }
        const ready = record.ready;
        if (
          keepActive &&
          record.gitDir === active.gitDir &&
          ready !== undefined &&
          record.removing === undefined &&
          !record.claim &&
          !record.recycled &&
          path.dirname(slot) !== root &&
          ready.activeSince === active.activeSince &&
          now - (ready.preparedAt ?? ready.activeSince) < MAX_IDLE_MS &&
          kept.length < keep &&
          // A spare whose install inputs changed is retired; a fresh one is prepared below.
          (Option.isNone(planned) ||
            planned.value === null ||
            target === undefined ||
            (yield* canKeepSpare(target, ready, planned.value).pipe(
              Effect.orElseSucceed(() => true),
            )))
        )
          kept.push({ slot, ready });
        else yield* retire(slot);
      }

      let free = yield* availableBytes(root);
      kept.sort((a, b) => (a.ready.preparedAt ?? 0) - (b.ready.preparedAt ?? 0));
      const retireFloor = copyOnWrite ? CLONE_RETIRE_FREE_BYTES : RETIRE_FREE_BYTES;
      while (free !== null && free < retireFloor && kept.length > 0) {
        yield* retire(kept.shift()!.slot);
        free = yield* availableBytes(root);
      }
      if (refill === 0) return;
      if (foreground > 0) {
        idlePollMs = RETRY_POLL_MS;
        return;
      }
      if ((free ?? 0) < (copyOnWrite ? CLONE_REFILL_FREE_BYTES : MIN_FREE_BYTES)) {
        idlePollMs = RETRY_POLL_MS;
        lastRefillCheck = { at: now, reason: free === null ? "disk-unknown" : "disk-floor" };
        return;
      }
      if (target === undefined || Option.isNone(planned) || planned.value === null) {
        if (target !== undefined && Option.isNone(planned)) idlePollMs = RETRY_POLL_MS;
        return;
      }
      if ((attempted.get(target.gitDir) ?? -1) >= target.usedAt) return;
      const setupPlan = planned.value;
      // Every record file counts, and another repository's must be gone first.
      const records = yield* slots;
      if (records.some((e) => e.record?.gitDir !== target.gitDir)) {
        idlePollMs = RETRY_POLL_MS;
        return;
      }
      if (records.length < keep) nextGrowthAt = growAt;
      if (records.length >= refill) return;
      // A repository folder name too long for a record file can never hold a spare.
      if (recordPath(newSlotPath(target.cwd, NIL_SLOT_NAME)) === null) return;
      const start = foregroundStarted;
      const prepared = yield* prepare(target, setupPlan).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            // Disk pressure clears by itself; it must not hold off the next quiet pass.
            const pressure = isWarmWorktreeError(error) && error.operation === "disk pressure";
            if (pressure) idlePollMs = RETRY_POLL_MS;
            if (!pressure && start === foregroundStarted)
              attempted.set(target.gitDir, target.usedAt);
          }),
        ),
      );
      // Recheck disk and foreground load before the next fill, without an idle-minute gap.
      if (prepared && records.length + 1 < refill) Queue.offerUnsafe(wake, undefined);
    });

    const maintain = Effect.gen(function* () {
      if (blind) return;
      nextGrowthAt = Infinity;
      const now = yield* Clock.currentTimeMillis;
      if (!(yield* options?.hostIdle ?? Effect.succeed(true))) {
        idlePollMs = RETRY_POLL_MS;
        lastRefillCheck = { at: now, reason: "host-busy" };
        return;
      }
      yield* acquireOwner;
      if (!ownsPool) return;
      if (foreground > 0 || now < refillAfter) {
        idlePollMs = RETRY_POLL_MS;
        lastRefillCheck = { at: now, reason: foreground > 0 ? "foreground" : "quiet-period" };
        return;
      }
      lastRefillCheck = { at: now, reason: "setup-busy-or-recent" };
      yield* Effect.raceFirst(
        setup.whenIdle(maintainOwned(), REFILL_QUIET_MS),
        Deferred.await(foregroundStarted),
      );
    }).pipe(maintenanceGate.withPermit, Effect.ignore);

    /** Writes shared Git config, serializing same-repo writes and retrying external lock holders. */
    const writeConfig = Effect.fnUntraced(function* (
      gitDir: string,
      cwd: string,
      args: readonly string[],
    ) {
      yield* withConfigLock(
        gitDir,
        Effect.gen(function* () {
          for (const backoff of [40, 80, 160, 320, 640, undefined]) {
            const result = yield* runGit(cwd, ["config", ...args]);
            if (result.exitCode === 0) return;
            if (backoff === undefined || !/could not lock config file/i.test(result.stderr))
              return yield* new WarmWorktreeError({ operation: "config" });
            yield* Effect.sleep(Duration.millis(backoff + (yield* Random.nextIntBetween(0, 40))));
          }
        }),
      );
    });

    const attachBranchAtHead = Effect.fnUntraced(function* (
      slot: string,
      branch: string,
      commit: string,
    ) {
      const validated = yield* run(slot, ["check-ref-format", "--branch", branch]);
      if (validated.trimEnd() !== branch)
        return yield* new WarmWorktreeError({ operation: "branch" });
      const ref = `refs/heads/${branch}`;
      // The checkout and index already describe this commit. Create the branch and
      // attach HEAD in one transaction, with a compare against the verified SHA.
      const result = yield* git.execute({
        operation: "WarmWorktreePool.git",
        cwd: slot,
        args: ["update-ref", "-m", "checkout: attach worktree branch", "--stdin"],
        allowNonZeroExit: true,
        env: { LC_ALL: "C" },
        stdin: `start\ncreate ${ref} ${commit}\nsymref-update HEAD ${ref} oid ${commit}\nprepare\ncommit\n`,
      });
      if (result.exitCode === 0) return true;
      // Git versions without symbolic transaction commands reject the batch before commit.
      if (/unknown command: symref-update/.test(result.stderr)) return false;
      return yield* new WarmWorktreeError({ operation: "attach branch" });
    });

    /**
     * Undoes a claim on the start path without deleting the checkout: detach and leave the slot
     * for maintenance to retire. The branch goes only when this claim's own `checkout -b`
     * succeeded (`ownsBranch`), HEAD still names it, and it is still at the claimed commit when
     * deleted. When a step fails the claim journal stays, and retirement finishes later.
     */
    const rollback = (slot: string, journal: Slot) =>
      Effect.gen(function* () {
        const claim = journal.claim;
        if (!claim) return;
        // The workspace write can commit before cancellation reaches the
        // caller. Check before detaching its branch, not only before removal.
        // If the check fails, leave the journal for maintenance to retry.
        if (yield* checkHeld(slot).pipe(Effect.interruptible, Effect.timeout(HELD_TIMEOUT))) {
          return yield* disown(slot);
        }
        const head =
          claim.ownsBranch === true
            ? yield* runGit(slot, ["symbolic-ref", "--quiet", "HEAD"])
            : undefined;
        if (!ownsPool) return;
        const detached = yield* runGit(slot, ["checkout", "--quiet", "--detach"]);
        if (detached.exitCode !== 0) return;
        // A branch that could not go keeps the claim journal; retirement tries again.
        if (
          head?.exitCode === 0 &&
          head.stdout.trimEnd() === `refs/heads/${claim.branch}` &&
          !(yield* dropBranch(journal.gitDir, claim, false))
        )
          return;
        // The branch is gone or was never this claim's; the commits stay for retirement.
        yield* markForDiscard(slot, {
          ...journal,
          claim: { ...claim, ownsBranch: false },
          removing: yield* Clock.currentTimeMillis,
        });
      }).pipe(Effect.ignore);

    const claim: WarmWorktreePool["Service"]["claim"] = Effect.fn("WarmWorktreePool.claim")(
      function* (input) {
        const refillAtStart = lastRefillCheck;
        const miss = (reason: string) => {
          input.onMiss?.(reason, refillAtStart);
          return Effect.annotateCurrentSpan("worktree.claim", reason).pipe(Effect.as(null));
        };
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.thread_id": input.threadId,
          "worktree.claim": "claim-error",
          ...(lastRefillCheck && {
            "worktree.last_refill_check": lastRefillCheck.reason,
            "worktree.last_refill_check_ms": lastRefillCheck.at,
          }),
        });
        if (blind || !ownsPool) return yield* miss("pool-unavailable");
        const configured = yield* configuredCapacity;
        if (configured === 0) return yield* miss("disabled");
        const identity = yield* identifySourceForStart(input.cwd);
        yield* loadRecent;
        const previous = recent.get(identity.gitDir);
        const usedAt = yield* Clock.currentTimeMillis;
        if (platform === "darwin" && configured === undefined)
          recordRequest(identity.gitDir, usedAt);
        if (!previous || usedAt - previous.usedAt >= MAX_IDLE_MS)
          return yield* miss("no-recent-demand");
        const { activeSince } = previous;
        const records = yield* slots;
        const candidates = records.flatMap(({ slot, record }) =>
          record?.gitDir === identity.gitDir &&
          record.ready?.activeSince === activeSince &&
          usedAt - (record.ready.preparedAt ?? activeSince) < MAX_IDLE_MS &&
          record.removing === undefined &&
          !record.recycled &&
          path.dirname(slot) !== root &&
          !record.claim
            ? [{ slot, ready: record.ready }]
            : [],
        );
        if (candidates.length === 0)
          return yield* miss(
            records.some(({ record }) => record?.ready && record.gitDir !== identity.gitDir)
              ? "other-repository"
              : records.length === 0
                ? "pool-empty"
                : "no-ready-spare",
          );
        const ref = yield* git.resolveCommit({ cwd: input.cwd, revision: input.ref });
        if (!isGitCommit(ref.commitSha)) return yield* miss("invalid-ref");
        const target = {
          gitDir: identity.gitDir,
          cwd: input.cwd,
          projectId: input.projectId,
          commit: ref.commitSha,
          usedAt,
          activeSince,
        };
        const setupPlan = yield* plan(target);
        if (!setupPlan) return yield* miss("setup-ineligible");
        // Local branches and tags can use their resolved commit. Keep Git's
        // cold path for remote tracking, DWIM refs and revision expressions.
        if (input.ref !== "HEAD" && input.ref !== target.commit) {
          const symbolic = yield* run(input.cwd, [
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--end-of-options",
            input.ref,
          ]);
          if (!symbolic.startsWith("refs/heads/") && !symbolic.startsWith("refs/tags/"))
            return yield* miss("unsupported-ref");
        }
        const ranked = yield* Effect.forEach(candidates, (candidate) =>
          sameInputs(target, candidate.ready, setupPlan).pipe(
            Effect.orElseSucceed(() => false),
            Effect.map((same) => ({
              slot: candidate.slot,
              rank: same ? (candidate.ready.commit === target.commit ? 2 : 1) : 0,
            })),
          ),
        );
        // Pick and reserve with no await in between, so concurrent starts take different spares.
        // A spare with unchanged install inputs skips setup, so it goes first.
        const slot = ranked
          .filter((candidate) => !occupied.has(candidate.slot))
          .sort((a, b) => b.rank - a.rank)[0]?.slot;
        if (slot === undefined) return yield* miss("occupied");
        occupied.add(slot);
        let handedOver = false;
        const release = Effect.sync(() => {
          occupied.delete(slot);
        });
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const record = yield* readRecord(slot);
            if (
              !record ||
              record.gitDir !== target.gitDir ||
              record.ready?.activeSince !== activeSince ||
              record.removing !== undefined ||
              record.claim
            )
              return yield* miss("reservation-changed");
            const ready = record.ready;
            let journaled: Slot | undefined;
            let setupReady = false;
            let reuseAfterSnapshot: WorktreeLease["reuseAfterSnapshot"];
            const claimable = yield* restore(
              Effect.gen(function* () {
                const same = yield* sameInputs(target, ready, setupPlan);
                setupReady = same && !input.requiresSetup;
                const keepModules = setupPlan.command !== null;
                // Something already uses this checkout: never clean it or hand it out. A known
                // reference makes it an ordinary worktree, as retirement would.
                const inUse = yield* checkHeld(slot).pipe(
                  Effect.tap((used) => (used ? disown(slot) : Effect.void)),
                  Effect.timeout(HELD_TIMEOUT),
                  Effect.orElseSucceed(() => true),
                  Effect.withSpan("WarmWorktreePool.checkHeld"),
                );
                if (inUse) return false;
                // Only a spare exactly as prepared is handed out. Anything else is left as it is,
                // no longer the pool's, and the start goes cold.
                const at =
                  (yield* ownsCheckout(slot, target.gitDir)) &&
                  (!keepModules || (yield* modulesReady(slot))) &&
                  !(yield* ownGitSetup(slot, false))
                    ? yield* pristine(slot, record, false)
                    : null;
                if (at !== ready.commit) {
                  yield* disown(slot);
                  return false;
                }
                const coldPath = path.join(
                  path.dirname(root),
                  path.basename(input.cwd),
                  input.branch.replaceAll("/", "-"),
                );
                const branchRef = `refs/heads/${input.branch}`;
                const branchExists = yield* runGit(input.cwd, [
                  "show-ref",
                  "--verify",
                  "--quiet",
                  branchRef,
                ]);
                if (
                  branchExists.exitCode !== 1 ||
                  (coldPath !== slot && (yield* fs.exists(coldPath)))
                )
                  return false;
                const baseBranch = yield* git.resolveBranchName(input.cwd, input.baseRef);
                const claimed = {
                  threadId: input.threadId,
                  branch: input.branch,
                  commit: target.commit,
                };
                const pending: Slot = { ...record, claim: claimed };
                yield* writeRecord(slot, pending);
                journaled = pending;
                const created: Slot = { ...pending, claim: { ...claimed, ownsBranch: true } };
                yield* Effect.gen(function* () {
                  const attached =
                    at === target.commit &&
                    (yield* attachBranchAtHead(slot, input.branch, target.commit).pipe(
                      Effect.tap((attached) =>
                        Effect.sync(() => {
                          if (attached) journaled = created;
                        }),
                      ),
                      Effect.uninterruptible,
                    ));
                  if (!attached) {
                    yield* run(slot, [
                      "-c",
                      "checkout.workers=1",
                      "checkout",
                      "--quiet",
                      "-b",
                      input.branch,
                      target.commit,
                    ]);
                  }
                }).pipe(Effect.withSpan("WarmWorktreePool.checkout"));
                journaled = created;
                yield* writeRecord(slot, created);
                if (same && setupPlan.command !== null) {
                  const reuse = runPhase(
                    target,
                    slot,
                    setupPlan.command,
                    "reuse",
                    input.subagentWorktree === true,
                  ).pipe(Effect.withSpan("WarmWorktreePool.reuseSetup"));
                  if (input.requiresSetup) {
                    // The base matched above. Compare the frozen edits against that same base,
                    // using the new commit even if the parent's branch has moved since.
                    reuseAfterSnapshot = (commit) =>
                      sameInputs(target, { commit, key: ready.key }, setupPlan).pipe(
                        Effect.flatMap((matches) =>
                          matches ? Effect.isSuccess(reuse) : Effect.succeed(false),
                        ),
                        Effect.orElseSucceed(() => false),
                      );
                  } else yield* reuse;
                }
                yield* writeConfig(
                  target.gitDir,
                  input.cwd,
                  baseBranch
                    ? [`branch.${input.branch}.gh-merge-base`, baseBranch]
                    : [
                        `branch.${input.branch}.${GitVcsDriver.BRANCH_START_COMMIT_KEY}`,
                        target.commit,
                      ],
                );
                return true;
              }),
            ).pipe(
              Effect.onError(() =>
                Effect.suspend(() =>
                  journaled === undefined ? Effect.void : rollback(slot, journaled),
                ),
              ),
            );
            if (!claimable || journaled === undefined) return yield* miss("checkout-unavailable");
            const claimJournal = journaled;
            const lease: WorktreeLease = {
              path: slot,
              setupReady,
              ...(reuseAfterSnapshot && { reuseAfterSnapshot }),
              publish: postponeRefill.pipe(
                Effect.andThen(forget(slot)),
                Effect.andThen(git.invalidateWorktreeCreationCaches(slot)),
                Effect.ignore,
                Effect.ensuring(release),
              ),
              abandon: rollback(slot, claimJournal).pipe(Effect.ensuring(release)),
            };
            yield* Effect.annotateCurrentSpan({
              "worktree.claim": "hit",
              "worktree.setup_ready": setupReady,
            });
            input.onClaimed(lease);
            handedOver = true;
            return lease;
          }),
        ).pipe(Effect.ensuring(Effect.suspend(() => (handedOver ? Effect.void : release))));
      },
      (effect, input) =>
        effect.pipe(
          Effect.catch(() => {
            input.onMiss?.("claim-error", lastRefillCheck);
            return Effect.logWarning("Warm worktree claim failed").pipe(Effect.as(null));
          }),
        ),
    );

    yield* acquireOwner;
    return {
      claim,
      noteWorktreeStart,
      reserveForegroundSetup,
      recycle,
      maintain,
      awaitDemand,
    };
  });

export const layer = Layer.effect(
  WarmWorktreePool,
  Effect.gen(function* () {
    const pool = yield* make();
    yield* Effect.forever(pool.maintain.pipe(Effect.andThen(pool.awaitDemand))).pipe(
      Effect.forkScoped,
    );
    return WarmWorktreePool.of(pool);
  }),
);
