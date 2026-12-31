// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it as one } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useWatchedSignals } from "@t3tools/shared/testing/watchedSignals";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import {
  recycledWorktreeRecordName,
  WARM_WORKTREES_DIRECTORY,
  warmWorktreeRecordName,
} from "../worktreesDirectory.ts";
import { OTHER_REPOSITORY_SETTING } from "./ownSetupCommand.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as WarmWorktreePool from "./WarmWorktreePool.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const it = sideBySide(one);

/** The module object itself: what is replaced on it reaches every import after a sync. */
const fsPromises: { -readonly [K in keyof typeof NodeFSP]: (typeof NodeFSP)[K] } =
  NodeModule.createRequire(import.meta.url)("node:fs/promises");
const testOnly = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");
const testAlone = one.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");
const projectId = ProjectId.make("warm-project");
const nodeCommand = `"${process.execPath}" setup.mjs`;
const setupScript = `
  import * as fs from "node:fs";
  import * as path from "node:path";
  const phase = process.env.T3CODE_WORKTREE_SETUP_CACHE;
  const root = process.env.T3CODE_PROJECT_ROOT;
  if (phase !== "reuse") {
    fs.mkdirSync("node_modules/pkg", { recursive: true });
    fs.writeFileSync("node_modules/pkg/version", fs.readFileSync("pnpm-lock.yaml"));
    fs.symlinkSync(path.resolve("node_modules/pkg/version"), "node_modules/absolute-launcher");
    fs.appendFileSync(path.join(root, "installs"), (phase || "cold") + "\\n");
  }
  if (phase === "prepare" && fs.existsSync(path.join(root, "hold-prepare"))) {
    // A non-empty marker names a socket: a descendant holds a connection to it while alive.
    const socket = fs.readFileSync(path.join(root, "hold-prepare"), "utf8");
    if (socket) {
      const { spawn } = await import("node:child_process");
      const script = "require('node:net').connect(" + JSON.stringify(socket) + "); setInterval(() => {}, 1000);";
      spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    }
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (phase !== "prepare") {
    if (phase === "reuse" && fs.existsSync(path.join(root, "reject-reuse"))) process.exit(1);
    if (phase === "reuse" && fs.existsSync(path.join(root, "slow-reuse"))) {
      const { connect } = await import("node:net");
      await new Promise((resolve, reject) => {
        const socket = connect(fs.readFileSync(path.join(root, "slow-reuse"), "utf8"));
        socket.on("error", reject);
        socket.on("end", resolve);
        socket.resume();
      });
    }
    fs.symlinkSync(path.join(root, "project-local"), "configured");
  }
`;

const gitTestLayer = Layer.effect(
  GitVcsDriver.GitVcsDriver,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    return GitVcsDriver.GitVcsDriver.of({
      ...git,
      execute: (input) =>
        git.execute({
          ...input,
          env: { ...input.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        }),
    });
  }),
).pipe(Layer.provide(GitVcsDriver.layer));

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-warm-repo-" }));
  const config = yield* ServerConfig.ServerConfig;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const poolRoot = path.join(yield* fs.realPath(config.worktreesDir), WARM_WORKTREES_DIRECTORY);
  const runGit = (cwd: string, args: string[]) =>
    git
      .execute({ operation: "WarmWorktreePool.test.git", cwd, args })
      .pipe(Effect.map(({ stdout }) => stdout.trimEnd()));
  const write = (cwd: string, file: string, content: string) =>
    fs.writeFileString(path.join(cwd, file), content);
  const read = (cwd: string, file: string) => fs.readFileString(path.join(cwd, file));
  const commit = (cwd: string) => runGit(cwd, ["rev-parse", "HEAD"]);
  const branch = (cwd: string) => runGit(cwd, ["branch", "--show-current"]);
  const recordFile = (slot: string) => warmWorktreeRecordName(path.basename(slot));
  const slots = () =>
    fs
      .readDirectory(poolRoot)
      .pipe(
        Effect.map((entries) =>
          entries
            .filter((p) => p.endsWith(".pool.json"))
            .map((p) =>
              p.startsWith("recycled-")
                ? path.join(path.dirname(poolRoot), decodeURIComponent(p.slice(9, -10)))
                : path.join(poolRoot, p.slice(0, -".pool.json".length)),
            ),
        ),
      );
  const registered = (cwd: string) => runGit(cwd, ["worktree", "list", "--porcelain"]);
  const projects = new Map([[projectId, repo]]);
  const init = Effect.fnUntraced(function* (cwd: string) {
    yield* runGit(cwd, ["init", "--initial-branch=main", "-q"]);
    yield* runGit(cwd, ["config", "user.email", "fixture@example.test"]);
    yield* runGit(cwd, ["config", "user.name", "Fixture"]);
    yield* Effect.all(
      [
        write(
          cwd,
          "t3.json",
          JSON.stringify({
            worktreeSetupCache: { inputs: ["**/pnpm-lock.yaml", "setup.mjs"] },
            scripts: [{ name: "Setup", command: nodeCommand, runOnWorktreeCreate: true }],
          }),
        ),
        write(cwd, "setup.mjs", setupScript),
        write(cwd, "pnpm-lock.yaml", "v1"),
        write(cwd, ".gitignore", "node_modules/\nconfigured\n"),
        write(cwd, "project-local", "local fixture"),
        write(cwd, "README.md", "original"),
        write(cwd, "UNCHANGED.txt", "keep its mtime"),
      ],
      { concurrency: "unbounded" },
    );
    yield* runGit(cwd, ["add", "."]);
    yield* runGit(cwd, ["commit", "-qm", "initial"]);
  });
  yield* init(repo);

  let setupBusy = false;
  let hostBusy = false;
  let freeBytes: number | null = 20 * 1024 ** 3;
  // Consumed one per free-space probe before falling back to freeBytes.
  let freeReadings: Array<number> = [];
  const published = new Map<ThreadId, string>();
  /** Chats the user deleted; only callers that ask for deleted chats see them. */
  const deleted = new Map<ThreadId, string>();
  const env = yield* HostProcess.Environment;
  // Pin and terminal lookups a test does not provide itself find nothing open and nothing pinned.
  const quietPins = yield* ExecutionResources.ExecutionResources.pipe(
    Effect.provide(ExecutionResources.layer),
  );
  const quietTerminals = Layer.mock(TerminalManager.TerminalManager)({
    hasOpenInWorkspace: () => Effect.succeed(false),
  });
  const makePool = (
    perRepo = "1",
    onRefillSpawned?: (child: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<void>,
    /** Sets the setting and the environment fallback separately; the setting is read on each use. */
    capacity?: { readonly setting: () => number | undefined; readonly env: string | undefined },
    /** Leaves one lookup out, as a server wired without it would. */
    omit?: "pins" | "terminals",
    /** More of the environment the server was started with. */
    startedWith?: NodeJS.ProcessEnv,
  ) =>
    Effect.gen(function* () {
      const pins = yield* Effect.serviceOption(ExecutionResources.ExecutionResources);
      const terminals = yield* Effect.serviceOption(TerminalManager.TerminalManager);
      return Layer.mergeAll(
        omit === "pins"
          ? Layer.empty
          : Layer.succeed(
              ExecutionResources.ExecutionResources,
              Option.getOrElse(pins, () => quietPins),
            ),
        omit === "terminals"
          ? Layer.empty
          : Option.isSome(terminals)
            ? Layer.succeed(TerminalManager.TerminalManager, terminals.value)
            : quietTerminals,
      );
    }).pipe(
      Effect.flatMap((lookups) =>
        WarmWorktreePool.make({
          hostIdle: Effect.sync(() => !hostBusy),
          availableBytes: () => Effect.sync(() => freeReadings.shift() ?? freeBytes),
        }).pipe(Effect.provide(lookups)),
      ),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProjectService.ProjectService)({
            listShells: () => Effect.succeed([]),
            getById: (id) =>
              Effect.succeed(Option.fromNullishOr(projects.get(id))).pipe(
                Effect.map(
                  Option.map((cwd) => ({
                    id,
                    workspaceRoot: cwd,
                    title: "Fixture",
                    scripts: [],
                    repositoryIdentity: null,
                    faviconPath: null,
                    defaultModelSelection: null,
                    createdAt: "2000-01-01T00:00:00.000Z",
                    updatedAt: "2000-01-01T00:00:00.000Z",
                    deletedAt: null,
                  })),
                ),
              ),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadWorktreePaths: (options) =>
              Effect.sync(() =>
                [...published, ...(options?.includeDeleted ? deleted : [])].map(
                  ([threadId, worktreePath]) => ({ threadId, worktreePath }),
                ),
              ),
          }),
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
            whenIdle: (task) =>
              Effect.suspend(() => (setupBusy ? Effect.void : task.pipe(Effect.asVoid))),
          }),
          capacity === undefined
            ? ServerSettings.layerTest({ spareWorktrees: Number(perRepo) })
            : Layer.effect(
                ServerSettings.ServerSettingsService,
                Effect.gen(function* () {
                  const base = yield* ServerSettings.ServerSettingsService;
                  return ServerSettings.ServerSettingsService.of({
                    ...base,
                    getSettings: base.getSettings.pipe(
                      Effect.map(({ spareWorktrees: _omitted, ...current }) => {
                        const setting = capacity.setting();
                        return setting === undefined
                          ? current
                          : { ...current, spareWorktrees: setting };
                      }),
                    ),
                  });
                }),
              ).pipe(Layer.provide(ServerSettings.layerTest({}))),
          NodeCrypto.layer,
        ),
      ),
      Effect.provideService(HostProcess.Environment, {
        ...env,
        ...startedWith,
        SHELL: "/bin/sh",
        T3CODE_WARM_WORKTREES_PER_REPO: capacity === undefined ? perRepo : capacity.env,
      }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
        ...spawner,
        spawn: (command) =>
          spawner
            .spawn(command)
            .pipe(
              Effect.tap((child) =>
                command._tag === "StandardCommand" && command.command === "nice" && onRefillSpawned
                  ? onRefillSpawned(child)
                  : Effect.void,
              ),
            ),
      }),
      Effect.map((pool) => ({
        ...pool,
        tick: pool.maintain,
        maintain: TestClock.adjust("90 seconds").pipe(Effect.andThen(pool.maintain)),
      })),
    );
  const userRequest = (
    name: string,
    overrides?: { cwd?: string; projectId?: ProjectId; ref?: string },
  ) => ({
    cwd: repo,
    ref: "HEAD",
    baseRef: "main",
    branch: name,
    threadId: ThreadId.make(name),
    projectId,
    onClaimed: () => {},
    ...overrides,
  });
  const cold = Effect.fnUntraced(function* (name: string) {
    const { worktree } = yield* git.createWorktree({
      cwd: repo,
      refName: "HEAD",
      newRefName: name,
      path: null,
      baseRefName: "main",
    });
    const status = yield* spawner.exitCode(
      ChildProcess.make(process.execPath, ["setup.mjs"], {
        cwd: worktree.path,
        extendEnv: true,
        env: { T3CODE_PROJECT_ROOT: repo, T3CODE_WORKTREE_SETUP_CACHE: "" },
      }),
    );
    assert.equal(status, 0);
    return yield* fs.realPath(worktree.path);
  });
  const workflow = (pool: WarmWorktreePool.WarmWorktreePool["Service"]) =>
    GitWorkflowService.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(GitManager.GitManager)({}),
          Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
            resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
          }),
          ServerSettings.layerTest(),
          Layer.succeed(WarmWorktreePool.WarmWorktreePool, pool),
        ),
      ),
    );
  return {
    fs,
    path,
    repo,
    poolRoot,
    git,
    runGit,
    write,
    read,
    commit,
    branch,
    slots,
    recordFile,
    registered,
    published,
    deleted,
    projects,
    makePool,
    userRequest,
    cold,
    workflow,
    init,
    setBusy: (host: boolean, setup: boolean) => {
      hostBusy = host;
      setupBusy = setup;
    },
    setFreeReadings: (readings: Array<number>) => {
      freeReadings = readings;
    },
    setFree: (bytes: number | null) => {
      freeBytes = bytes;
    },
  };
});

const layer = gitTestLayer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-warm-state-" })),
  Layer.provideMerge(NodeServices.layer),
);

for (const [platform, configured, expected] of [
  ["darwin", undefined, "2"],
  ["darwin", "1", "1"],
  ["linux", undefined, "1"],
] as const) {
  testOnly(
    `prepares a ${platform} spare using ${configured ?? "default"} checkout workers and keeps filters`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        if (configured) yield* f.runGit(f.repo, ["config", "checkout.workers", configured]);
        // A checkout filter sees Git's actual configuration, including command-line overrides.
        yield* f.runGit(f.repo, [
          "config",
          "filter.sample.smudge",
          "git config checkout.workers > ../workers && cat",
        ]);
        yield* f.write(f.repo, ".gitattributes", "README.md filter=sample\n");
        yield* f.runGit(f.repo, ["add", ".gitattributes"]);
        yield* f.runGit(f.repo, ["commit", "-qm", "checkout filter"]);
        const pool = yield* f
          .makePool()
          .pipe(Effect.provideService(HostProcess.Platform, platform));
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        const [slot] = yield* f.slots();
        assert.isDefined(slot);
        assert.equal(yield* f.read(slot!, "README.md"), "original");
        assert.equal(yield* f.read(f.path.dirname(slot!), "workers"), `${expected}\n`);
      }).pipe(Effect.provide(layer)),
  );
}

testOnly(
  "claims a clean checkout at the requested commit exactly once and preserves absolute dependency paths",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      // SSHCode has a relative Vite dispatcher and enables worktree config in the common repo.
      yield* f.runGit(f.repo, ["config", "core.hooksPath", ".vite-hooks/_"]);
      yield* f.runGit(f.repo, ["config", "extensions.worktreeConfig", "true"]);
      const pool = yield* f.makePool();
      assert.isNull(yield* pool.claim(f.userRequest("first")));
      const cold = yield* f.cold("first");
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [ready] = yield* f.slots();
      assert.isDefined(ready);
      assert.equal(f.path.dirname(ready!), f.path.dirname(cold));
      assert.equal(yield* f.branch(ready!), "");
      if ((yield* HostProcess.Platform) === "darwin") {
        const index = yield* f.runGit(ready!, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "index",
        ]);
        assert.include(Buffer.from(yield* f.fs.readFile(index)).toString("latin1"), "UNTR");
      }
      assert.notInclude(yield* f.git.listWorktreePaths(f.repo), ready);
      assert.isNull(yield* pool.claim(f.userRequest("first")));
      assert.deepEqual(yield* f.slots(), [ready]);

      // A spare someone changed is neither handed out nor wiped: it becomes an ordinary worktree.
      yield* f.write(ready!, "README.md", "dirty");
      yield* f.runGit(ready!, ["add", "README.md"]);
      yield* f.write(ready!, "configured", "ignored stale setup artifact");
      yield* f.write(ready!, "stray", "untracked");
      assert.deepEqual(
        yield* Effect.all(
          [pool.claim(f.userRequest("dirty-a")), pool.claim(f.userRequest("dirty-b"))],
          { concurrency: 2 },
        ),
        [null, null],
      );
      assert.deepEqual(yield* f.slots(), []);
      assert.equal(yield* f.read(ready!, "README.md"), "dirty");
      assert.equal(yield* f.read(ready!, "configured"), "ignored stale setup artifact");
      assert.equal(yield* f.read(ready!, "stray"), "untracked");
      assert.include(yield* f.git.listWorktreePaths(f.repo), ready);

      yield* pool.maintain;
      const [next] = yield* f.slots();
      assert.isDefined(next);
      assert.notEqual(next, ready);
      yield* f.write(f.repo, "README.md", "updated");
      yield* f.runGit(f.repo, ["commit", "-qam", "code change only"]);
      const commit = yield* f.commit(f.repo);

      const leases = yield* Effect.all(
        [
          pool.claim(f.userRequest("second", { ref: "main" })),
          pool.claim(f.userRequest("third", { ref: commit })),
        ],
        { concurrency: 2 },
      );
      const lease = leases.find((lease) => lease !== null);
      assert.isNotNull(lease);
      assert.lengthOf(leases.filter(Boolean), 1);
      assert.equal(lease!.path, next);
      assert.isTrue(lease!.setupReady);
      assert.notInclude(yield* f.git.listWorktreePaths(f.repo), next);
      assert.equal(yield* f.commit(lease!.path), commit);
      assert.equal(yield* f.branch(lease!.path), leases[0] ? "second" : "third");
      assert.equal(yield* f.runGit(lease!.path, ["status", "--porcelain=v1"]), "");
      assert.equal(yield* f.read(lease!.path, "README.md"), "updated");
      assert.equal(yield* f.read(lease!.path, "node_modules/absolute-launcher"), "v1");
      assert.equal(yield* f.read(lease!.path, "configured"), "local fixture");
      assert.equal(yield* f.read(f.repo, "installs"), "cold\nprepare\nprepare\n");
      assert.sameMembers(yield* f.fs.readDirectory(lease!.path), yield* f.fs.readDirectory(cold));
      assert.equal(
        yield* f.runGit(f.repo, [
          "config",
          "--get",
          `branch.${yield* f.branch(lease!.path)}.gh-merge-base`,
        ]),
        "main",
      );

      yield* lease!.publish;
      assert.include(yield* f.git.listWorktreePaths(f.repo), next);
      assert.lengthOf(yield* f.slots(), 0);
      yield* pool.maintain;
      assert.notInclude(yield* f.slots(), next);
      assert.equal(yield* f.read(lease!.path, "node_modules/absolute-launcher"), "v1");
    }).pipe(Effect.provide(layer)),
);

testOnly("subagents started in one step ask Git once which repository they start from", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let identified = 0;
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) =>
        Effect.suspend(() => {
          if (input.args.includes("--git-common-dir")) identified += 1;
          return f.git.execute(input);
        }),
    });
    const pool = yield* f
      .makePool("1")
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    const sixty = Array.from({ length: 60 }, (_, index) => index);
    const claims = yield* Effect.forEach(
      sixty,
      (index) => pool.claim(f.userRequest(`child-${index}`)),
      { concurrency: "unbounded" },
    );
    assert.isTrue(claims.every((claim) => claim === null));
    assert.equal(identified, 1);
    yield* Effect.forEach(sixty, () => pool.noteWorktreeStart({ cwd: f.repo, projectId }), {
      concurrency: "unbounded",
      discard: true,
    });
    // One read for the source folder, then one for the project's own folder.
    assert.equal(identified, 3);

    // The demand they noted still earns a spare, for this repository.
    yield* pool.maintain;
    assert.equal((yield* f.slots()).length, 1);
    const claim = yield* pool.claim(f.userRequest("next"));
    assert.isNotNull(claim);
    yield* claim!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("refills the spare after its installed dependencies go missing", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    assert.isNull(yield* pool.claim(f.userRequest("first")));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    yield* f.fs.remove(f.path.join(slot!, "node_modules"), { recursive: true });
    assert.isNull(yield* pool.claim(f.userRequest("missing-deps")));
    // A refused spare is no longer the pool's: kept as an ordinary worktree, never retired.
    assert.notInclude(yield* f.slots(), slot);
    yield* pool.maintain;
    assert.isTrue(yield* f.fs.exists(slot!));
    const claim = yield* pool.claim(f.userRequest("rebuilt"));
    assert.isNotNull(claim);
    assert.equal(yield* f.read(claim!.path, "node_modules/absolute-launcher"), "v1");
    yield* claim!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("compares the same two commits once when several spares share a base", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let comparisons = 0;
    const git = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) => {
        if (input.args[0] === "diff") comparisons++;
        return f.git.execute(input);
      },
    });
    const pool = yield* f.makePool("2").pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 2);
    yield* f.write(f.repo, "README.md", "new version");
    yield* f.runGit(f.repo, ["commit", "-qam", "source only"]);
    comparisons = 0;
    yield* pool.maintain;
    const maintenance = comparisons;
    comparisons = 0;
    const lease = yield* pool.claim(f.userRequest("source-update"));
    assert.isTrue(lease?.setupReady);
    assert.equal(yield* f.read(lease!.path, "README.md"), "new version");
    yield* lease!.publish;
    assert.deepEqual({ maintenance, claim: comparisons }, { maintenance: 1, claim: 1 });
  }).pipe(Effect.provide(layer)),
);

for (const scenario of ["source", "lockfile", "project file", "refused reuse"] as const) {
  testOnly(`a spare checks setup inputs after the parent's edits are committed (${scenario})`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const claim = yield* pool.claim({ ...f.userRequest("with-edits"), requiresSetup: true });
      assert.isDefined(claim?.reuseAfterSnapshot);
      const slot = claim!.path;
      assert.isFalse(claim!.setupReady);
      assert.isFalse(yield* f.fs.exists(f.path.join(slot, "configured")));
      yield* f.write(f.repo, "README.md", "edited");
      if (scenario === "lockfile") yield* f.write(f.repo, "pnpm-lock.yaml", "edited lock");
      if (scenario === "project file") yield* f.write(f.repo, "t3.json", "{}");
      if (scenario === "refused reuse") yield* f.write(f.repo, "reject-reuse", "");
      const snapshot = yield* Effect.acquireRelease(
        f.git.captureParentEdits(f.repo),
        ({ directory }) =>
          f.fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      );
      const commit = yield* f.git.applyParentEdits(snapshot.directory, slot);
      const ready = yield* claim!.reuseAfterSnapshot!(commit);
      assert.equal(ready, scenario === "source");
      assert.equal(yield* f.fs.exists(f.path.join(slot, "configured")), ready);
      assert.equal(yield* f.commit(slot), commit);
      assert.equal(yield* f.read(slot, "README.md"), "edited");
      yield* claim!.publish;
    }).pipe(Effect.provide(layer)),
  );
}

testOnly(
  "keeps dependencies across source changes and requests foreground setup for changed inputs",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);
      const unchanged = f.path.join(slot!, "UNCHANGED.txt");
      yield* f.fs.utimes(unchanged, 100, 100);
      yield* f.write(f.repo, "README.md", "new version");
      yield* f.runGit(f.repo, ["commit", "-qam", "source only"]);
      yield* pool.maintain;
      assert.equal(yield* f.read(slot!, "README.md"), "original");
      assert.equal(yield* f.read(f.repo, "installs"), "prepare\n");

      yield* f.write(f.repo, "pnpm-lock.yaml", "v2");
      yield* f.runGit(f.repo, ["commit", "-qam", "lockfile changed"]);
      const claimed = yield* pool.claim(f.userRequest("new-deps"));
      assert.equal(claimed?.path, slot);
      assert.isFalse(claimed?.setupReady);
      assert.equal(yield* f.read(slot!, "pnpm-lock.yaml"), "v2");
      assert.equal(yield* f.read(slot!, "node_modules/absolute-launcher"), "v1");
      assert.equal(Option.getOrThrow((yield* f.fs.stat(unchanged)).mtime).getTime(), 100_000);
      yield* claimed!.publish;
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [replacement] = yield* f.slots();
      assert.isDefined(replacement);
      assert.notEqual(replacement, slot);
      assert.equal(yield* f.read(replacement!, "node_modules/absolute-launcher"), "v2");
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "retires a spare whose install inputs differ from current HEAD and prepares a fresh one",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      yield* f.write(f.repo, "pnpm-lock.yaml", "v2");
      yield* f.runGit(f.repo, ["commit", "-qam", "lockfile changed"]);
      yield* pool.maintain;
      const [fresh] = yield* f.slots();
      assert.isFalse(yield* f.fs.exists(slot!));
      assert.notEqual(fresh, slot);
      assert.equal(yield* f.read(fresh!, "node_modules/absolute-launcher"), "v2");
      const claim = yield* pool.claim(f.userRequest("refreshed"));
      assert.isTrue(claim?.setupReady);
      yield* claim!.publish;
    }).pipe(Effect.provide(layer)),
);

testOnly("retires a spare based on a commit left behind by a rewound branch", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    const base = yield* f.commit(f.repo);
    yield* f.write(f.repo, "README.md", "abandoned");
    yield* f.runGit(f.repo, ["commit", "-qam", "source only"]);
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    yield* f.runGit(f.repo, ["reset", "--hard", base]);
    yield* pool.maintain;
    assert.isFalse(yield* f.fs.exists(slot!));
    const claim = yield* pool.claim({ ...f.userRequest("after-rewind"), baseRef: base });
    assert.isTrue(claim?.setupReady);
    assert.equal(yield* f.commit(claim!.path), base);
    // No branch to name as the base: the commit it began at is kept instead.
    assert.equal(
      yield* f.runGit(f.repo, ["config", "--get", "branch.after-rewind.sshcode-start-commit"]),
      base,
    );
    yield* claim!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("allows tracked dependency fixtures but rejects tracked root dependencies", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const fixturePath = "fixtures/node_modules/fixture.cjs";
    yield* f.fs.makeDirectory(f.path.dirname(f.path.join(f.repo, fixturePath)), {
      recursive: true,
    });
    yield* f.write(f.repo, fixturePath, "module.exports = 42;");
    yield* f.runGit(f.repo, ["add", "-f", fixturePath]);
    yield* f.runGit(f.repo, ["commit", "-qm", "track dependency test fixture"]);
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const lease = yield* pool.claim(f.userRequest("with-fixture"));
    assert.isTrue(lease?.setupReady);
    assert.equal(yield* f.read(lease!.path, fixturePath), "module.exports = 42;");
    yield* lease!.publish;

    yield* f.fs.makeDirectory(f.path.join(f.repo, "node_modules"));
    yield* f.write(f.repo, "node_modules/tracked.cjs", "module.exports = 42;");
    yield* f.runGit(f.repo, ["add", "-f", "node_modules/tracked.cjs"]);
    yield* f.runGit(f.repo, ["commit", "-qm", "track root dependencies"]);
    yield* pool.maintain;
    assert.isNull(yield* pool.claim(f.userRequest("with-tracked-root")));
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("retires a spare when the repository is no longer eligible for setup reuse", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    const unrelated = yield* f.cold("ordinary-worktree");
    yield* f.write(f.repo, ".gitmodules", "");
    yield* f.runGit(f.repo, ["add", ".gitmodules"]);
    yield* f.runGit(f.repo, ["commit", "-qm", "add submodule configuration"]);
    yield* pool.maintain;
    assert.isFalse(yield* f.fs.exists(slot!));
    assert.deepEqual(yield* f.slots(), []);
    assert.include(yield* f.git.listWorktreePaths(f.repo), unrelated);
  }).pipe(Effect.provide(layer)),
);

const watchSignals = useWatchedSignals();

// The group of process 1 is every process of this user.
testAlone("a foreground start signals nobody for a refill whose pid is 1", () =>
  Effect.gen(function* () {
    const signalled = watchSignals();
    const f = yield* fixture;
    yield* f.write(f.repo, "hold-prepare", "");
    const installing = yield* Deferred.make<void>();
    const pool = yield* f.makePool("1", (child) =>
      Effect.sync(() => {
        const { pid } = child;
        let first = true;
        Object.defineProperty(child, "pid", {
          get: () => {
            if (!first) Deferred.doneUnsafe(installing, Effect.void);
            const read = first ? 1 : pid;
            first = false;
            return read;
          },
        });
      }),
    );
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    const filling = yield* pool.maintain.pipe(Effect.forkChild);
    yield* Deferred.await(installing);
    yield* pool.reserveForegroundSetup.pipe(Effect.scoped);
    assert.deepEqual(
      signalled.filter((pid) => Math.abs(pid) <= 1),
      [],
    );
    yield* Fiber.interrupt(filling);
  }).pipe(Effect.provide(layer)),
);

testOnly("refills five seconds from a foreground release or claim", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* TestClock.adjust("4 seconds");
    yield* pool.tick;
    assert.deepEqual(yield* f.slots(), []);
    yield* Effect.gen(function* () {
      yield* pool.reserveForegroundSetup;
      yield* TestClock.adjust("2 minutes");
      yield* pool.tick;
      assert.deepEqual(yield* f.slots(), []);
    }).pipe(Effect.scoped);
    yield* TestClock.adjust("4 seconds");
    yield* pool.tick;
    assert.deepEqual(yield* f.slots(), []);
    yield* TestClock.adjust("1 second");
    yield* pool.tick;
    const claim = yield* pool.claim(f.userRequest("claim-after-quiet"));
    assert.isTrue(claim?.setupReady);
    yield* claim!.publish;
    yield* TestClock.adjust("4 seconds");
    yield* pool.tick;
    assert.deepEqual(yield* f.slots(), []);
    yield* TestClock.adjust("1 second");
    yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 1);
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "aborts an in-flight refill at foreground admission and rebuilds after the quiet period",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      // The installer's descendant connects here once setup is really running, and its
      // connection closes only when that process is gone.
      const platform = yield* HostProcess.Platform;
      const socketDir = yield* f.fs.makeTempDirectoryScoped({
        ...(platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "t3-warm-",
      });
      const socketPath = f.path.join(socketDir, "d.sock");
      const connected = yield* Deferred.make<void>();
      const disconnected = yield* Deferred.make<void>();
      yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer((socket) => {
            Deferred.doneUnsafe(connected, Effect.void);
            socket.on("close", () => Deferred.doneUnsafe(disconnected, Effect.void));
            socket.on("error", () => {});
          });
          server.once("error", (error) => resume(Effect.die(error)));
          server.listen(socketPath, () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      );
      yield* f.write(f.repo, "hold-prepare", socketPath);
      const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
      const pool = yield* f.makePool("1", (child) =>
        Deferred.succeed(spawned, child).pipe(Effect.asVoid),
      );
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* TestClock.adjust("90 seconds");
      const filling = yield* pool.tick.pipe(Effect.forkChild);
      const child = yield* Deferred.await(spawned);
      yield* Deferred.await(connected);
      const [partial] = yield* f.slots();
      assert.isDefined(partial);
      yield* Effect.gen(function* () {
        yield* pool.reserveForegroundSetup;
        yield* Deferred.await(disconnected);
        yield* Fiber.join(filling);
        const code = yield* child.exitCode.pipe(Effect.option);
        assert.isFalse(Option.isSome(code) && code.value === 0);
        yield* TestClock.adjust("2 minutes");
        yield* pool.tick;
        assert.isNull(yield* pool.claim(f.userRequest("unready-refill")));
        assert.deepEqual(yield* f.slots(), [partial]);
      }).pipe(Effect.scoped);
      yield* f.fs.remove(f.path.join(f.repo, "hold-prepare"));
      yield* TestClock.adjust("4 seconds");
      yield* pool.tick;
      assert.deepEqual(yield* f.slots(), [partial]);
      yield* TestClock.adjust("1 second");
      yield* pool.tick;
      assert.isFalse(yield* f.fs.exists(partial!));
      const claim = yield* pool.claim(f.userRequest("after-abort"));
      assert.isTrue(claim?.setupReady);
      yield* claim!.publish;
    }).pipe(Effect.provide(layer)),
);

for (const externalModules of [false, true]) {
  testOnly(
    externalModules
      ? "preserves node_modules added before an interrupted refill ran setup"
      : "retires a checkout interrupted by foreground admission without leaving a worktree",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const checkoutStarted = yield* Deferred.make<string>();
        const finishCheckout = yield* Deferred.make<void>();
        let setting = 1;
        const wrappedGit = GitVcsDriver.GitVcsDriver.of({
          ...f.git,
          execute: (input) => {
            const index = input.args.indexOf("worktree");
            const slot = input.args.at(-2);
            if (index < 0 || input.args[index + 1] !== "add" || slot === undefined) {
              return f.git.execute(input);
            }
            return Effect.gen(function* () {
              // Git has registered the detached worktree and written some files, but
              // has yet to finish the checkout and write the index.
              const result = yield* f.git.execute({
                ...input,
                args: [
                  ...input.args.slice(0, index + 2),
                  "--no-checkout",
                  ...input.args.slice(index + 2),
                ],
              });
              yield* f.write(slot, "README.md", "original").pipe(Effect.orDie);
              yield* Deferred.succeed(checkoutStarted, slot);
              yield* Deferred.await(finishCheckout);
              yield* f.runGit(slot, ["reset", "--hard", "HEAD"]).pipe(Effect.orDie);
              return result;
            });
          },
        });
        const pool = yield* f
          .makePool("1", undefined, { setting: () => setting, env: undefined })
          .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* TestClock.adjust("5 seconds");
        const refill = yield* pool.tick.pipe(Effect.forkChild);
        const slot = yield* Deferred.await(checkoutStarted);

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* pool.reserveForegroundSetup;
            if (externalModules) {
              yield* f.fs.makeDirectory(f.path.join(slot, "node_modules"));
              yield* f.write(slot, "node_modules/draft", "external draft");
            }
            yield* Deferred.succeed(finishCheckout, undefined);
            yield* Fiber.join(refill);
            assert.isFalse(yield* f.fs.exists(f.path.join(f.repo, "installs")));
            assert.isNull(yield* pool.claim(f.userRequest("before-retirement")));
          }),
        );
        setting = 0;
        yield* pool.maintain;
        assert.deepEqual(
          {
            directory: yield* f.fs.exists(slot),
            registration: (yield* f.registered(f.repo)).includes(slot),
            record: (yield* f.slots()).includes(slot),
          },
          { directory: externalModules, registration: externalModules, record: false },
        );
        if (externalModules) {
          assert.equal(yield* f.read(slot, "node_modules/draft"), "external draft");
        }
      }).pipe(Effect.provide(layer)),
  );
}

testOnly("finishes retirement of a prepared spare when a foreground start arrives", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const removalStarted = yield* Deferred.make<void>();
    const finishRemoval = yield* Deferred.make<void>();
    let setting = 1;
    let slot: string | undefined;
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) => {
        const retiring = slot;
        if (
          retiring === undefined ||
          !input.args.includes("remove") ||
          input.args.at(-1) !== retiring
        ) {
          return f.git.execute(input);
        }
        return Effect.gen(function* () {
          // Git has started deleting the worktree. Once its command is allowed
          // to finish, it also removes the registration.
          const link = yield* f.read(retiring, ".git").pipe(Effect.orDie);
          yield* f.fs.remove(f.path.join(retiring, ".git")).pipe(Effect.orDie);
          yield* Deferred.succeed(removalStarted, undefined);
          yield* Deferred.await(finishRemoval);
          yield* f.write(retiring, ".git", link).pipe(Effect.orDie);
          return yield* f.git.execute(input);
        });
      },
    });
    const pool = yield* f
      .makePool("1", undefined, { setting: () => setting, env: undefined })
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [prepared] = yield* f.slots();
    assert.isDefined(prepared);
    slot = prepared;
    setting = 0;
    const removal = yield* pool.tick.pipe(Effect.forkChild);
    yield* Deferred.await(removalStarted);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* pool.reserveForegroundSetup;
        const claim = yield* pool.claim(f.userRequest("during-retirement"));
        yield* Deferred.succeed(finishRemoval, undefined);
        yield* Fiber.join(removal);
        assert.isNull(claim);
      }),
    );
    yield* pool.maintain;
    assert.isFalse(yield* f.fs.exists(prepared!));
    assert.notInclude(yield* f.registered(f.repo), prepared!);
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("disk pressure can still stop a spare checkout in progress", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const checkoutStarted = yield* Deferred.make<void>();
    const checkoutStopped = yield* Deferred.make<void>();
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) =>
        input.args.includes("worktree") && input.args.includes("add")
          ? Deferred.succeed(checkoutStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(checkoutStopped, undefined).pipe(Effect.asVoid),
              ),
            )
          : f.git.execute(input),
    });
    const pool = yield* f
      .makePool()
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* TestClock.adjust("5 seconds");
    const refill = yield* pool.tick.pipe(Effect.forkChild);
    yield* Deferred.await(checkoutStarted);
    f.setFree(19_999_999_999);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(refill);
    assert.isTrue(yield* Deferred.isDone(checkoutStopped));
  }).pipe(Effect.provide(layer)),
);

testOnly("finishes cleaning setup output when foreground admission interrupts a refill", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.write(
      f.repo,
      "setup.mjs",
      setupScript + '\nif (phase === "prepare") fs.writeFileSync("configured", "setup output");\n',
    );
    yield* f.runGit(f.repo, ["commit", "-qam", "generate ignored output during preparation"]);
    const cleanStarted = yield* Deferred.make<string>();
    const finishClean = yield* Deferred.make<void>();
    let setting = 1;
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) =>
        input.args[0] === "clean"
          ? Deferred.succeed(cleanStarted, input.cwd).pipe(
              Effect.andThen(Deferred.await(finishClean)),
              Effect.andThen(f.git.execute(input)),
            )
          : f.git.execute(input),
    });
    const pool = yield* f
      .makePool("1", undefined, { setting: () => setting, env: undefined })
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* TestClock.adjust("5 seconds");
    const refill = yield* pool.tick.pipe(Effect.forkChild);
    const slot = yield* Deferred.await(cleanStarted);
    const output = yield* f.read(slot, "configured").pipe(Effect.option);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* pool.reserveForegroundSetup;
        const claim = yield* pool.claim(f.userRequest("during-setup-cleanup"));
        yield* Deferred.succeed(finishClean, undefined);
        yield* Fiber.join(refill);
        assert.isNull(claim);
      }),
    );
    assert.deepEqual(output, Option.some("setup output"));
    setting = 0;
    yield* pool.maintain;
    assert.isFalse(yield* f.fs.exists(slot));
    assert.notInclude(yield* f.registered(f.repo), slot);
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("caps each repository and defers preparation for foreground setups and low disk", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool("2");
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.reserveForegroundSetup.pipe(Effect.andThen(pool.maintain), Effect.scoped);
    assert.lengthOf(yield* f.slots(), 0);
    f.setBusy(true, false);
    yield* pool.maintain;
    f.setBusy(false, true);
    yield* pool.maintain;
    f.setBusy(false, false);
    f.setFree(19_999_999_999);
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 0);

    f.setFree(20_000_000_000);
    yield* pool.maintain;
    yield* pool.maintain;
    yield* pool.maintain;
    const initialSlots = yield* f.slots();
    assert.lengthOf(initialSlots, 2);

    yield* pool.maintain;
    assert.deepEqual((yield* f.slots()).toSorted(), initialSlots.toSorted());

    yield* TestClock.adjust("24 hours");
    assert.isNull(yield* pool.claim(f.userRequest("expired")));
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 0);
    for (const slot of initialSlots) assert.isFalse(yield* f.fs.exists(slot));
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "falls back cleanly when the reuse phase fails, leaving no branch and retiring the checkout later",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool();
      assert.isNull(yield* pool.claim(f.userRequest("first")));
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);
      yield* f.write(f.repo, "reject-reuse", "");
      assert.isNull(yield* pool.claim(f.userRequest("retry-cold")));
      assert.notInclude(yield* f.git.listLocalBranchNames(f.repo), "retry-cold");
      // The start path only detaches the spare; maintenance removes it off the start path.
      assert.isNull(yield* pool.claim(f.userRequest("not-again")));
      const cold = yield* f.cold("retry-cold");
      assert.equal(yield* f.branch(cold), "retry-cold");
      assert.equal(yield* f.read(cold, "configured"), "local fixture");
      yield* pool.maintain;
      assert.notInclude(yield* f.registered(f.repo), slot);
      assert.isFalse(yield* f.fs.exists(slot!));
    }).pipe(Effect.provide(layer)),
);

testOnly("a slow reuse phase under load still claims the prepared spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    // The setup process connects once it is in reuse and waits for the test to release it.
    const socketDir = yield* f.fs.makeTempDirectoryScoped({
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Socket paths need a short folder on this computer.
      ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
      prefix: "t3-warm-",
    });
    const socketPath = f.path.join(socketDir, "reuse.sock");
    const started = yield* Deferred.make<NodeNet.Socket>();
    yield* Effect.acquireRelease(
      Effect.callback<NodeNet.Server>((resume) => {
        const server = NodeNet.createServer((socket) => {
          socket.on("error", () => {});
          Deferred.doneUnsafe(started, Effect.succeed(socket));
        });
        server.once("error", (error) => resume(Effect.die(error)));
        server.listen(socketPath, () => resume(Effect.succeed(server)));
      }),
      (server) => Effect.sync(() => server.close()),
    );
    yield* f.write(f.repo, "slow-reuse", socketPath);
    const claiming = yield* pool.claim(f.userRequest("slow")).pipe(Effect.forkChild);
    const socket = yield* Deferred.await(started);
    yield* TestClock.adjust("6 seconds");
    socket.end();
    const lease = yield* Fiber.join(claiming);
    assert.equal(lease?.path, slot);
    assert.isTrue(lease?.setupReady);
    assert.equal(yield* f.branch(slot!), "slow");
    yield* lease!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("cancellation after the workspace write leaves the chat on its own branch", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const request = f.userRequest("bound");
    const lease = yield* pool.claim(request);
    assert.isNotNull(lease);
    // The metadata command committed before its caller heard back.
    f.published.set(request.threadId, lease!.path);
    yield* f.write(lease!.path, "README.md", "work in progress");
    yield* lease!.abandon;
    yield* pool.maintain;
    assert.equal(yield* f.branch(lease!.path), request.branch);
    assert.equal(yield* f.read(lease!.path, "README.md"), "work in progress");
    assert.notInclude(yield* f.slots(), lease!.path);
  }).pipe(Effect.provide(layer)),
);

testOnly("recovers interrupted fills and claims while honoring a durable thread workspace", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const gitDir = yield* f.fs.realPath(f.path.join(f.repo, ".git"));
    const { abandoned, committed } = yield* Effect.gen(function* () {
      const pool = yield* f.makePool("2");
      assert.isNull(yield* pool.claim(f.userRequest("first")));
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      yield* pool.maintain;
      const abandoned = yield* pool.claim(f.userRequest("abandoned"));
      const committed = yield* pool.claim(f.userRequest("committed"));
      assert.isNotNull(abandoned);
      assert.isNotNull(committed);
      f.published.set(ThreadId.make("committed"), committed!.path);
      // Both claims are on disk. Simulate abrupt loss of their in-memory leases.
      return { abandoned: abandoned!.path, committed: committed!.path };
    }).pipe(Effect.scoped);
    const worktreesDir = f.path.dirname(f.poolRoot);
    const filling = f.path.join(
      worktreesDir,
      f.path.basename(f.repo),
      "t3-11111111-1111-4111-8111-111111111111",
    );
    yield* f.write(
      f.poolRoot,
      recycledWorktreeRecordName(filling, worktreesDir, f.path)!,
      JSON.stringify({ gitDir }),
    );
    yield* f.runGit(f.repo, ["worktree", "add", "--detach", filling, "HEAD"]);
    yield* f.write(filling, "incomplete", "");
    const restarted = yield* f.makePool();
    yield* restarted.maintain;

    // Git refuses to remove the fill's untracked file, so it is kept as an ordinary worktree.
    assert.equal(yield* f.read(filling, "incomplete"), "");
    assert.include(yield* f.git.listWorktreePaths(f.repo), filling);
    assert.notInclude(yield* f.slots(), filling);
    // The abandoned claim's reuse step left setup output, so it is not exactly as the pool left
    // it: the checkout and its branch stay, as an ordinary worktree.
    assert.isTrue(yield* f.fs.exists(abandoned));
    assert.notInclude(yield* f.slots(), abandoned);
    assert.include(yield* f.git.listLocalBranchNames(f.repo), "abandoned");
    assert.include(yield* f.git.listWorktreePaths(f.repo), committed);
    assert.equal(yield* f.branch(committed), "committed");
    assert.equal(yield* f.read(committed, "configured"), "local fixture");
  }).pipe(Effect.provide(layer)),
);

testOnly("normal removal preserves saved work and never contributes a checkout to the pool", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    const workflow = yield* f.workflow(pool);
    const checkout = yield* f.cold("finished");
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* f.write(checkout, "README.md", "finished work");
    yield* f.runGit(checkout, ["commit", "-qam", "keep that commit"]);
    const finished = yield* f.commit(checkout);
    yield* f.write(checkout, "stray.txt", "discard");

    const ownerId = ThreadId.make("saved-owner");
    f.published.set(ownerId, checkout);
    const release = workflow.removeWorktree({ cwd: f.repo, path: checkout, force: true });
    assert.include((yield* release.pipe(Effect.flip)).detail, "still uses this worktree");
    assert.equal(yield* f.branch(checkout), "finished");
    f.published.delete(ownerId);
    yield* release;
    assert.isFalse(yield* f.fs.exists(checkout));
    assert.deepEqual(yield* f.slots(), []);
    assert.equal(yield* f.runGit(f.repo, ["rev-parse", "refs/heads/finished"]), finished);

    yield* pool.maintain;
    const warm = yield* pool.claim(f.userRequest("warm"));
    assert.isNotNull(warm);
    assert.notEqual(warm?.path, checkout);
    assert.isFalse(yield* f.fs.exists(f.path.join(warm!.path, "stray.txt")));
    yield* warm!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("startup refills only repositories with recorded demand and adopts prepared spares", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.maintain;
      assert.deepEqual(yield* f.slots(), []);
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    }).pipe(Effect.scoped);

    const prepared = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);
      return slot;
    }).pipe(Effect.scoped);
    const pool = yield* f.makePool();
    yield* pool.maintain;
    const warm = yield* pool.claim(f.userRequest("after-restart"));
    assert.equal(warm?.path, prepared);
    assert.isTrue(warm?.setupReady);
    yield* warm!.publish;
    assert.equal(yield* f.read(f.repo, "installs"), "prepare\n");
  }).pipe(Effect.provide(layer)),
);

testOnly("without a setting the pool keeps one spare, and the environment is only a fallback", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const spares = Effect.fnUntraced(function* (
      setting: number | undefined,
      envValue: string | undefined,
    ) {
      const count = yield* Effect.gen(function* () {
        const pool = yield* f.makePool("1", undefined, { setting: () => setting, env: envValue });
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        for (let pass = 0; pass < 3; pass++) yield* pool.maintain;
        return (yield* f.slots()).length;
      }).pipe(Effect.scoped);
      // Retire everything before the next case; one pool owns the folder at a time.
      yield* Effect.gen(function* () {
        const off = yield* f.makePool("0");
        yield* off.maintain;
        assert.deepEqual(yield* f.slots(), []);
      }).pipe(Effect.scoped);
      return count;
    });
    assert.equal(yield* spares(undefined, undefined), 1, "default");
    assert.equal(yield* spares(undefined, "2"), 2, "environment fallback");
    assert.equal(yield* spares(1, "2"), 1, "the setting wins over the environment");
    assert.equal(yield* spares(0, "2"), 0, "a zero setting wins over the environment");
  }).pipe(Effect.provide(layer)),
);

testOnly("switching the setting to zero at run time stops claims and retires the spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let setting: number | undefined = 1;
    const pool = yield* f.makePool("1", undefined, { setting: () => setting, env: undefined });
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    setting = 0;
    assert.isNull(yield* pool.claim(f.userRequest("after-switch-off")));
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
    assert.isFalse(yield* f.fs.exists(slot!));
    setting = undefined;
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 1, "removing the setting restores the default");
  }).pipe(Effect.provide(layer)),
);

testOnly("setting zero prevents filling and claiming a previous spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const prepared = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      return slot;
    }).pipe(Effect.scoped);
    const pool = yield* f.makePool("0");
    assert.isNull(yield* pool.claim(f.userRequest("disabled")));
    yield* pool.maintain;
    assert.isFalse(yield* f.fs.exists(prepared!));
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("retires ready spares oldest first while free space is under ten gigabytes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool("2");
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [oldest] = yield* f.slots();
    yield* pool.maintain;
    const both = yield* f.slots();
    assert.lengthOf(both, 2);
    const newest = both.find((slot) => slot !== oldest);

    // One retirement brings free space back over the floor.
    f.setFreeReadings([9_500_000_000, 10_500_000_000]);
    f.setFree(10_500_000_000);
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), [newest]);
    assert.isFalse(yield* f.fs.exists(oldest!));

    // Between the two floors a ready spare stays, and no new one is prepared.
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), [newest]);

    f.setFree(9_000_000_000);
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
    assert.isFalse(yield* f.fs.exists(newest!));
  }).pipe(Effect.provide(layer)),
);

testOnly("opts a clone-backed repository into two spares and preserves the low-disk reserve", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const gib = 1024 ** 3;
    yield* f.write(
      f.repo,
      "t3.json",
      JSON.stringify({
        worktreeSetupCache: { inputs: ["**/pnpm-lock.yaml", "setup.mjs"], copyOnWrite: true },
        scripts: [{ name: "Setup", command: nodeCommand, runOnWorktreeCreate: true }],
      }),
    );
    yield* f.write(
      f.repo,
      "setup.mjs",
      setupScript +
        '\nfs.appendFileSync(path.join(root, "clone-only"), process.env.T3CODE_WORKTREE_SETUP_CLONE_ONLY ?? "no");\n',
    );
    yield* f.runGit(f.repo, ["commit", "-qam", "allow clone-only preparation"]);
    const pool = yield* f
      .makePool("1", undefined, { setting: () => undefined, env: undefined })
      .pipe(Effect.provideService(HostProcess.Platform, "darwin"));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    f.setFree(8 * gib - 1);
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
    f.setFree(8 * gib);
    yield* pool.maintain;
    yield* pool.maintain;
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 2);
    assert.equal(yield* f.read(f.repo, "clone-only"), "11");
    f.setFree(7 * gib - 1);
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("clone-backed spares expand after staggered starts go quiet and persist the cap", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.write(
      f.repo,
      "t3.json",
      JSON.stringify({
        worktreeSetupCache: { inputs: ["**/pnpm-lock.yaml", "setup.mjs"], copyOnWrite: true },
        scripts: [{ name: "Setup", command: nodeCommand, runOnWorktreeCreate: true }],
      }),
    );
    yield* f.runGit(f.repo, ["commit", "-qam", "allow clone-backed preparation"]);
    let setting: number | undefined;
    const makePool = f
      .makePool("1", undefined, { setting: () => setting, env: undefined })
      .pipe(Effect.provideService(HostProcess.Platform, "darwin"));
    yield* Effect.gen(function* () {
      const pool = yield* makePool;
      const misses = yield* Effect.forEach(
        [0, 19_100, 52_600, 20_000, 20_000, 1_000, 1_000, 1_000],
        (gap, index) =>
          TestClock.adjust(`${gap} millis`).pipe(
            Effect.andThen(pool.claim(f.userRequest(`burst-${index}`))),
          ),
      );
      assert.isTrue(misses.every((lease) => lease === null));
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    }).pipe(Effect.scoped);

    const pool = yield* makePool;
    f.setFree(8 * 1024 ** 3 - 1);
    yield* TestClock.adjust("5 seconds");
    yield* pool.tick;
    assert.deepEqual(yield* f.slots(), []);
    f.setFree(20 * 1024 ** 3);
    for (let pass = 0; pass < 7; pass++) yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 2);

    yield* TestClock.adjust("49 seconds");
    yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 2);

    yield* TestClock.adjust("1 second");
    for (let pass = 0; pass < 7; pass++) yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 6);

    // A new wave can use the spares prepared during the quiet interval.
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 6);

    yield* TestClock.adjust("30 minutes");
    yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 2);

    setting = 1;
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 1);
  }).pipe(Effect.provide(layer)),
);

testOnly("a linked project file is not mistaken for a checkout without setup", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.runGit(f.repo, ["mv", "t3.json", "project.json"]);
    yield* f.fs.symlink("project.json", f.path.join(f.repo, "t3.json"));
    yield* f.runGit(f.repo, ["add", "t3.json"]);
    yield* f.runGit(f.repo, ["commit", "-qm", "link project setup file"]);
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    assert.isNull(yield* pool.claim(f.userRequest("linked-config")));
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("does not offer a spare while its retirement is in progress", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const removeStarted = yield* Deferred.make<void>();
    const finishRemove = yield* Deferred.make<void>();
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) => {
        if (input.args.includes("worktree") && input.args.includes("remove")) {
          const targetSlot = input.args.at(-1)!;
          return f.fs
            .remove(f.path.join(targetSlot, "node_modules", "pkg", "version"))
            .pipe(
              Effect.orDie,
              Effect.andThen(Deferred.succeed(removeStarted, undefined)),
              Effect.andThen(Deferred.await(finishRemove)),
              Effect.andThen(f.git.execute(input)),
            );
        }
        return f.git.execute(input);
      },
    });
    const pool = yield* f
      .makePool()
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    f.setFree(9_000_000_000);
    yield* TestClock.adjust("90 seconds");
    const retiring = yield* pool.tick.pipe(Effect.forkChild);
    yield* Deferred.await(removeStarted);

    yield* Effect.gen(function* () {
      yield* pool.reserveForegroundSetup;
      const partial = yield* f.fs.exists(f.path.join(slot!, "node_modules", "pkg", "version"));
      const lease = yield* pool.claim(f.userRequest("after-interrupted-retire"));
      yield* Deferred.succeed(finishRemove, undefined);
      yield* Fiber.join(retiring);
      assert.isFalse(partial);
      if (lease !== null) {
        yield* lease.abandon;
      }
      assert.isFalse(
        lease?.setupReady === true,
        "retirement in progress must not leave a half-deleted spare claimable as setupReady",
      );
    }).pipe(Effect.scoped);
  }).pipe(Effect.provide(layer)),
);

testOnly("does not force-remove a claimed worktree that another thread still references", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const claimedPath = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const lease = yield* pool.claim(f.userRequest("owner-a"));
      assert.isNotNull(lease);
      yield* f.write(lease!.path, "unsaved.txt", "keep");
      // Simulate crash before publish: the claim record remains on disk.
      return lease!.path;
    }).pipe(Effect.scoped);

    // Original claimant thread is gone, while a sibling/subagent thread still uses the checkout.
    f.published.set(ThreadId.make("shared-child"), claimedPath);
    const restarted = yield* f.makePool();
    yield* restarted.maintain;
    assert.isTrue(
      yield* f.fs.exists(claimedPath),
      "recover must check active references before force-removing a claimed worktree",
    );
    assert.equal(yield* f.read(claimedPath, "unsaved.txt"), "keep");
  }).pipe(Effect.provide(layer)),
);

testOnly("keeps a spare's folder and forgets it after its source repository is removed", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const doomedParent = yield* f.fs.realPath(
      yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-doomed-parent-" }),
    );
    const doomed = f.path.join(doomedParent, "doomed-repo");
    yield* f.fs.makeDirectory(doomed, { recursive: true });
    const doomedId = ProjectId.make("warm-doomed");
    f.projects.set(doomedId, doomed);
    yield* f.init(doomed);

    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: doomed, projectId: doomedId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    f.projects.delete(doomedId);
    yield* f.fs.remove(doomed, { recursive: true });
    yield* TestClock.adjust("24 hours");
    yield* pool.maintain;

    // Only Git may remove a checkout, and its repository is gone: the folder stays.
    assert.deepEqual(yield* f.slots(), []);
    assert.isTrue(yield* f.fs.exists(f.path.join(slot!, "node_modules")));
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "retires spares of removed projects while free space is between ten and twenty gigabytes",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);

      f.setFree(15_000_000_000);
      f.projects.delete(projectId);
      yield* pool.maintain;

      assert.deepEqual(yield* f.slots(), []);
      assert.isFalse(yield* f.fs.exists(slot!));
    }).pipe(Effect.provide(layer)),
);

testOnly("resolves one shared chat path once per ownership check", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const shared = f.path.join(f.repo, "shared");
    f.published.set(ThreadId.make("parent"), shared);
    f.published.set(ThreadId.make("child"), shared);
    let resolutions = 0;
    const pool = yield* f.makePool().pipe(
      Effect.provideService(Path.Path, {
        ...f.path,
        resolve: (...parts) => {
          if (parts.length === 1 && parts[0] === shared) resolutions++;
          return f.path.resolve(...parts);
        },
      }),
    );
    assert.equal(yield* pool.recycle({ cwd: f.repo, path: f.repo }), "in-use");
    assert.equal(resolutions, 1);
    assert.equal(yield* pool.recycle({ cwd: f.repo, path: f.repo }), "in-use");
    assert.equal(resolutions, 2);
  }).pipe(Effect.provide(layer)),
);

testOnly("reports the last disk check separately from the claim outcome", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    f.setFree(19_999_999_999);
    yield* pool.maintain;
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "WarmWorktreePool.claim") spans.push(span);
        return span;
      },
    });
    const request = f.userRequest("observed");
    assert.isNull(yield* pool.claim(request).pipe(Effect.withTracer(tracer)));
    assert.equal(spans[0]?.attributes.get("orchestration_v2.thread_id"), request.threadId);
    assert.equal(spans[0]?.attributes.get("worktree.claim"), "pool-empty");
    assert.equal(spans[0]?.attributes.get("worktree.last_refill_check"), "disk-floor");
    f.setFree(20_000_000_000);
    yield* pool.maintain;
    const lease = yield* pool.claim(request).pipe(Effect.withTracer(tracer));
    assert.isTrue(lease?.setupReady);
    assert.equal(spans[1]?.attributes.get("worktree.claim"), "hit");
    yield* lease!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("rechecks capacity after preparing a spare without waiting for the minute poll", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool("2");
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.awaitDemand;
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 1);
    const next = yield* pool.awaitDemand.pipe(Effect.forkChild);
    yield* TestClock.adjust("1 millis");
    // A blocked awaitDemand would still be waiting on the test clock.
    assert.isDefined(next.pollUnsafe());
    yield* Fiber.join(next);
    yield* pool.tick;
    assert.lengthOf(yield* f.slots(), 2);
  }).pipe(Effect.provide(layer)),
);

testOnly("two concurrent starts claim both ready spares when spareWorktrees is two", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let activeConfigWrites = 0;
    let maxConcurrentConfigWrites = 0;
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) => {
        const isConfigWrite =
          input.args[0] === "config" &&
          !input.args.includes("--get") &&
          !input.args.includes("--get-regexp");
        if (!isConfigWrite) return f.git.execute(input);
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            activeConfigWrites += 1;
            maxConcurrentConfigWrites = Math.max(maxConcurrentConfigWrites, activeConfigWrites);
          }),
          () => f.git.execute(input),
          () =>
            Effect.sync(() => {
              activeConfigWrites -= 1;
            }),
        );
      },
    });
    const pool = yield* f
      .makePool("2")
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 2);

    // Concurrent claims on the same repository serialize their own Git config writes,
    // so they never collide on .git/config.lock or wait on backoff timers.
    const [first, second] = yield* Effect.all(
      [pool.claim(f.userRequest("concurrent-a")), pool.claim(f.userRequest("concurrent-b"))],
      { concurrency: 2 },
    );
    if (first !== null) yield* first.publish;
    if (second !== null) yield* second.publish;
    assert.isNotNull(first);
    assert.isNotNull(second);
    assert.notEqual(first!.path, second!.path);
    assert.equal(maxConcurrentConfigWrites, 1);
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "does not leave the requested branch behind when claim rollback cannot remove the spare directory",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      let blockRemove = false;
      const wrappedGit = GitVcsDriver.GitVcsDriver.of({
        ...f.git,
        execute: (input) => {
          if (blockRemove && input.args.includes("worktree") && input.args.includes("remove")) {
            return Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(1),
              stdout: "",
              stderr: "busy",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return f.git.execute(input);
        },
      });
      const pool = yield* f
        .makePool()
        .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      assert.lengthOf(yield* f.slots(), 1);

      yield* f.write(f.repo, "reject-reuse", "");
      blockRemove = true;
      assert.isNull(yield* pool.claim(f.userRequest("branch-leak")));
      assert.notInclude(
        yield* f.git.listLocalBranchNames(f.repo),
        "branch-leak",
        "cold fallback fails if the failed claim leaves the branch registered",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "falls back to cold checkout when core.hooksPath uses tilde expansion with a post-checkout hook",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const fakeHome = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-home-" }),
      );
      const hooksDir = f.path.join(fakeHome, "myhooks");
      yield* f.fs.makeDirectory(hooksDir, { recursive: true });
      const hookFile = f.path.join(hooksDir, "post-checkout");
      yield* f.fs.writeFileString(hookFile, '#!/bin/sh\necho "$1" > .hook-old-head\n');
      yield* f.fs.chmod(hookFile, 0o755);
      yield* f.runGit(f.repo, ["config", "core.hooksPath", "~/myhooks"]);

      const wrappedGit = GitVcsDriver.GitVcsDriver.of({
        ...f.git,
        execute: (input) =>
          f.git.execute({
            ...input,
            env: { ...input.env, HOME: fakeHome },
          }),
      });
      const pool = yield* f
        .makePool()
        .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const lease = yield* pool.claim(f.userRequest("tilde-hook", { ref: "main" }));
      if (lease !== null) {
        const oldHead = (yield* f.read(lease.path, ".hook-old-head")).trim();
        yield* lease.publish;
        assert.equal(
          oldHead,
          "0".repeat(40),
          "claimed spare invoked tilde-expanded post-checkout with a non-zero old HEAD instead of falling back to cold",
        );
      }
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "acquires pool ownership when worktreesDir does not exist yet under a symlinked parent",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const realParent = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-real-parent-" }),
      );
      const linkParent = yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-link-parent-" });
      const symlinkBase = f.path.join(linkParent, "linked-home");
      yield* f.fs.symlink(realParent, symlinkBase);
      const missingWorktreesDir = f.path.join(symlinkBase, "worktrees");

      const baseConfig = yield* ServerConfig.ServerConfig;
      const pool = yield* f.makePool().pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...baseConfig,
          worktreesDir: missingWorktreesDir,
        }),
      );
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const lease = yield* pool.claim(f.userRequest("symlink-boot"));
      if (lease !== null) yield* lease.publish;
      assert.isNotNull(lease);
    }).pipe(Effect.provide(layer)),
);

testOnly("keeps and forgets a spare whose Git removal stopped after .git was unlinked", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    // A checkout left by an earlier server or a machine shutdown may already
    // have lost its Git link while its retirement record is still on disk.
    const worktreesDir = f.path.dirname(f.poolRoot);
    const record = recycledWorktreeRecordName(slot!, worktreesDir, f.path)!;
    yield* f.write(
      f.poolRoot,
      record,
      JSON.stringify({ ...JSON.parse(yield* f.read(f.poolRoot, record)), removing: 1 }),
    );
    yield* f.fs.remove(f.path.join(slot!, ".git"));
    assert.isFalse(yield* f.fs.exists(f.path.join(slot!, ".git")));
    assert.isTrue(yield* f.fs.exists(f.path.join(slot!, "node_modules")));

    // The next pass cannot remove it through Git (no `.git`), so it keeps the folder for the
    // user and forgets the record rather than deleting files itself.
    f.setFree(9_000_000_000);
    yield* pool.maintain;
    yield* pool.maintain;
    assert.isTrue(yield* f.fs.exists(f.path.join(slot!, "node_modules")));
    assert.notInclude(yield* f.slots(), slot, "the record must not stay in .warm-worktrees");
  }).pipe(Effect.provide(layer)),
);

testOnly("does not delete a concurrently created branch when claim fails before creating it", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let raceBranch: string | null = null;
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) => {
        const bIndex = input.args.indexOf("-b");
        const attachesBranch =
          input.args.includes("update-ref") &&
          input.stdin?.includes(`create refs/heads/${raceBranch} `) === true;
        const checksOutBranch =
          input.args.includes("checkout") && bIndex >= 0 && input.args[bIndex + 1] === raceBranch;
        if (raceBranch !== null && (attachesBranch || checksOutBranch)) {
          const branchName = raceBranch;
          raceBranch = null;
          // Simulate another caller creating the branch after show-ref.
          return f.git
            .execute({
              operation: "WarmWorktreePool.test.raceBranch",
              cwd: f.repo,
              args: ["branch", branchName, "HEAD"],
            })
            .pipe(Effect.andThen(f.git.execute(input)));
        }
        return f.git.execute(input);
      },
    });
    const pool = yield* f
      .makePool()
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 1);

    raceBranch = "concurrent-branch";
    assert.isNull(yield* pool.claim(f.userRequest("concurrent-branch")));
    assert.include(
      yield* f.git.listLocalBranchNames(f.repo),
      "concurrent-branch",
      "rollback must not delete a branch that this claim never created",
    );
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "does not delete a directory whose .git file uses .. to point outside the removed repository",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool("0");
      const worktreesDir = f.path.dirname(f.poolRoot);
      const victim = f.path.join(worktreesDir, "repo", "victim");
      yield* f.fs.makeDirectory(victim, { recursive: true });
      yield* f.write(victim, "keep.txt", "keep");
      const goneParent = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-gone-" }),
      );
      const goneGitDir = f.path.join(goneParent, "deleted-repo", ".git");
      const realGitDir = yield* f.fs.realPath(f.path.join(f.repo, ".git"));
      // A lying .git file whose raw prefix matches <goneGitDir>/worktrees/ but traverses out via ..
      yield* f.write(
        victim,
        ".git",
        `gitdir: ${f.path.join(goneGitDir, "worktrees")}/../../../../..${realGitDir}/worktrees/other\n`,
      );
      const recordFile = f.path.join(
        f.poolRoot,
        recycledWorktreeRecordName(victim, worktreesDir, f.path)!,
      );
      yield* f.fs.writeFileString(recordFile, JSON.stringify({ gitDir: goneGitDir }));

      yield* pool.maintain;
      assert.isTrue(
        yield* f.fs.exists(victim),
        "orphanedCheckout must reject a .git file with .. traversal outside gitDir/worktrees",
      );
      assert.equal(yield* f.read(victim, "keep.txt"), "keep");
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "forgets a spare promptly, keeping its folder, when its project and repository are deleted",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const doomedParent = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-doomed-now-" }),
      );
      const doomed = f.path.join(doomedParent, "doomed-now");
      yield* f.fs.makeDirectory(doomed, { recursive: true });
      const doomedId = ProjectId.make("warm-doomed-now");
      f.projects.set(doomedId, doomed);
      yield* f.init(doomed);

      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: doomed, projectId: doomedId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);

      f.projects.delete(doomedId);
      yield* f.fs.remove(doomed, { recursive: true });
      yield* pool.maintain;

      assert.deepEqual(yield* f.slots(), []);
      assert.isTrue(yield* f.fs.exists(f.path.join(slot!, "node_modules")));
    }).pipe(Effect.provide(layer)),
);

testOnly("retires a spare whose record carries both removing and ready", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    const worktreesDir = f.path.dirname(f.poolRoot);
    const recordFile = f.path.join(
      f.poolRoot,
      recycledWorktreeRecordName(slot!, worktreesDir, f.path)!,
    );
    const parsed = JSON.parse(yield* f.fs.readFileString(recordFile)) as Record<string, unknown>;
    yield* f.fs.writeFileString(recordFile, JSON.stringify({ ...parsed, removing: 1 }));

    assert.isNull(yield* pool.claim(f.userRequest("not-removing-ready")));
    yield* pool.maintain;
    assert.isFalse(
      yield* f.fs.exists(slot!),
      "maintain must retire a slot marked removing even when a ready field is also present",
    );
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "does not force-remove a spare pinned by an execution resource under a symlinked path",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const realParent = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-pin-real-" }),
      );
      const linkParent = yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-pin-link-" });
      const symlinkBase = f.path.join(linkParent, "linked-home");
      yield* f.fs.symlink(realParent, symlinkBase);
      const linkedWorktreesDir = f.path.join(symlinkBase, "worktrees");
      const realWorktreesDir = f.path.join(realParent, "worktrees");
      const baseConfig = yield* ServerConfig.ServerConfig;

      const slot = yield* Effect.gen(function* () {
        const pool = yield* f.makePool("1").pipe(
          Effect.provideService(ServerConfig.ServerConfig, {
            ...baseConfig,
            worktreesDir: linkedWorktreesDir,
          }),
        );
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        const poolDir = f.path.join(realWorktreesDir, WARM_WORKTREES_DIRECTORY);
        const entries = yield* f.fs.readDirectory(poolDir);
        const record = entries.find(
          (entry) => entry.startsWith("recycled-") && entry.endsWith(".pool.json"),
        )!;
        return f.path.join(realWorktreesDir, decodeURIComponent(record.slice(9, -10)));
      }).pipe(Effect.scoped);

      const aliasedSlot = f.path.join(linkedWorktreesDir, f.path.relative(realWorktreesDir, slot));
      const ownership = yield* ExecutionResources.ExecutionResources.pipe(
        Effect.provide(ExecutionResources.layer),
      );
      yield* ownership.register("monitor", {
        query: () =>
          Effect.succeed([
            {
              id: "pin-1",
              owner: { threadId: ThreadId.make("pin-thread"), taskId: "pin-task" },
              workspace: { type: "local", cwd: aliasedSlot },
              state: "running",
              cleanupPin: true,
              stop: { type: "monitor", monitorId: "pin-1" },
            },
          ]),
        stop: () => Effect.void,
      });

      const retiringPool = yield* f.makePool("0").pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...baseConfig,
          worktreesDir: linkedWorktreesDir,
        }),
        Effect.provideService(ExecutionResources.ExecutionResources, ownership),
      );
      yield* retiringPool.maintain;
      assert.isTrue(
        yield* f.fs.exists(slot),
        "pool must not force-remove a worktree pinned by an execution resource under a symlinked path",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly("the next pass settles a removal interrupted at any step without deleting files", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const gitDir = yield* f.fs.realPath(f.path.join(f.repo, ".git"));
    const worktreesDir = f.path.dirname(f.poolRoot);
    const recordOf = (slot: string) =>
      f.path.join(f.poolRoot, recycledWorktreeRecordName(slot, worktreesDir, f.path)!);
    // Each state is what an interruption after one retirement step leaves on disk, and whether
    // the folder is still there afterwards. Only Git removes a checkout; what it cannot remove
    // stays, and a registration whose folder is gone is left for Git to prune.
    const states: ReadonlyArray<
      readonly [
        string,
        (slot: string) => Effect.Effect<void>,
        { folder: boolean; registered: boolean },
      ]
    > = [
      ["receipt dropped, checkout intact", () => Effect.void, { folder: false, registered: false }],
      [
        "Git removal stopped after .git",
        (slot) => f.fs.remove(f.path.join(slot, ".git")).pipe(Effect.orDie),
        { folder: true, registered: true },
      ],
      [
        "directory gone, worktree still registered",
        (slot) => f.fs.remove(slot, { recursive: true }).pipe(Effect.orDie),
        { folder: false, registered: true },
      ],
    ];
    for (const [name, interrupt, after] of states) {
      const slot = yield* Effect.gen(function* () {
        const pool = yield* f.makePool();
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        const [prepared] = yield* f.slots();
        return prepared!;
      }).pipe(Effect.scoped);
      const commit = yield* f.commit(slot);
      yield* f.fs.writeFileString(
        recordOf(slot),
        JSON.stringify({ gitDir, commit, setup: true, removing: 1 }),
      );
      yield* interrupt(slot);
      yield* Effect.gen(function* () {
        const pool = yield* f.makePool("0");
        yield* pool.maintain;
      }).pipe(Effect.scoped);
      assert.equal(yield* f.fs.exists(slot), after.folder, name);
      assert.isFalse(yield* f.fs.exists(recordOf(slot)), name);
      assert.equal((yield* f.registered(f.repo)).includes(slot), after.registered, name);
    }
  }).pipe(Effect.provide(layer)),
);

testOnly("switching the active repository retires the old spares before preparing new ones", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [old] = yield* f.slots();
    assert.isDefined(old);
    const other = yield* f.fs.realPath(
      yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-next-" }),
    );
    const otherId = ProjectId.make("warm-next");
    f.projects.set(otherId, other);
    yield* f.init(other);

    // A live install group on the old record keeps it on disk for now.
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const live = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const worktreesDir = f.path.dirname(f.poolRoot);
    const oldRecord = f.path.join(
      f.poolRoot,
      recycledWorktreeRecordName(old!, worktreesDir, f.path)!,
    );
    const gitDir = yield* f.fs.realPath(f.path.join(f.repo, ".git"));
    const oldCommit = yield* f.commit(old!);
    yield* f.fs.writeFileString(
      oldRecord,
      JSON.stringify({ gitDir, commit: oldCommit, setup: true, setupPid: live.pid }),
    );
    yield* TestClock.adjust("1 second");
    yield* pool.noteWorktreeStart({ cwd: other, projectId: otherId });
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), [old], "no new spare while another repository's remains");

    yield* live.kill();
    yield* live.exitCode.pipe(Effect.ignore);
    yield* pool.maintain;
    const [next] = yield* f.slots();
    assert.isFalse(yield* f.fs.exists(old!));
    assert.equal(f.path.basename(f.path.dirname(next!)), f.path.basename(other));
  }).pipe(Effect.provide(layer)),
);

testOnly("never deletes a symlinked, nested or outside slot path even with a record", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const worktreesDir = f.path.dirname(f.poolRoot);
    yield* f.fs.makeDirectory(f.poolRoot, { recursive: true });
    const gitDir = yield* f.fs.realPath(f.path.join(f.repo, ".git"));
    const elsewhere = yield* f.fs.realPath(
      yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-elsewhere-" }),
    );
    yield* f.write(elsewhere, "keep.txt", "keep");
    const uuid = "t3-22222222-2222-4222-8222-222222222222";
    const linked = f.path.join(worktreesDir, "repo", uuid);
    yield* f.fs.makeDirectory(f.path.dirname(linked), { recursive: true });
    yield* f.fs.symlink(elsewhere, linked);
    const nested = f.path.join(worktreesDir, "repo", "deeper", uuid);
    yield* f.fs.makeDirectory(nested, { recursive: true });
    yield* f.write(nested, "keep.txt", "keep");
    const record = JSON.stringify({ gitDir, removing: 1 });
    for (const slot of [linked, nested]) {
      yield* f.fs.writeFileString(
        f.path.join(f.poolRoot, recycledWorktreeRecordName(slot, worktreesDir, f.path)!),
        record,
      );
    }
    // A record naming a path outside the managed root is not a slot at all.
    const outsideRecord = f.path.join(
      f.poolRoot,
      `recycled-${encodeURIComponent(f.path.relative(worktreesDir, elsewhere))}.pool.json`,
    );
    yield* f.fs.writeFileString(outsideRecord, record);

    const pool = yield* f.makePool("0");
    yield* pool.maintain;
    assert.equal(yield* f.read(elsewhere, "keep.txt"), "keep");
    assert.equal(yield* f.read(nested, "keep.txt"), "keep");
    assert.isTrue(yield* f.fs.exists(linked));
    assert.isTrue(yield* f.fs.exists(outsideRecord));
  }).pipe(Effect.provide(layer)),
);

testOnly("a record a power cut emptied keeps its folder and makes room for a new spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [damaged] = yield* f.slots();
    const record = (yield* f.fs.readDirectory(f.poolRoot)).find((name) =>
      name.endsWith(".pool.json"),
    );
    yield* f.write(f.poolRoot, record!, "");
    yield* f.write(damaged!, "mine", "kept");

    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;

    const [spare, ...others] = yield* f.slots();
    assert.isDefined(spare);
    assert.notEqual(spare, damaged);
    assert.deepEqual(others, []);
    assert.equal(yield* f.read(damaged!, "mine"), "kept");
    assert.isNotNull(yield* pool.claim(f.userRequest("next")));
  }).pipe(Effect.provide(layer)),
);

testOnly("a repository whose record name cannot fit gets no spare and breaks nothing", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const parent = yield* f.fs.realPath(
      yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-long-parent-" }),
    );
    const longRepo = f.path.join(parent, "r".repeat(180));
    yield* f.fs.makeDirectory(longRepo, { recursive: true });
    yield* f.init(longRepo);
    const longId = ProjectId.make("warm-long");
    f.projects.set(longId, longRepo);
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: longRepo, projectId: longId });
    yield* pool.maintain;
    assert.deepEqual(yield* f.slots(), []);
    yield* TestClock.adjust("1 second");
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const lease = yield* pool.claim(f.userRequest("after-long-repo"));
    assert.isNotNull(lease);
    yield* lease!.publish;
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement preserves a different checkout that has replaced the recorded spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const slot = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);
      return slot!;
    }).pipe(Effect.scoped);
    yield* f.runGit(f.repo, ["worktree", "remove", "--force", slot]);
    const replacement = yield* f.git.createWorktree({
      cwd: f.repo,
      path: slot,
      refName: "HEAD",
      newRefName: "replacement-checkout",
    });
    assert.equal(replacement.worktree.path, slot);
    yield* f.write(slot, "unsaved.txt", "only copy");

    const restarted = yield* f.makePool("0");
    yield* restarted.maintain;
    assert.isTrue(
      yield* f.fs.exists(f.path.join(slot, "unsaved.txt")),
      "the old spare's receipt must not authorize removal of the replacement checkout",
    );
    assert.equal(yield* f.branch(slot), "replacement-checkout");
  }).pipe(Effect.provide(layer)),
);

testOnly("claim preserves a detached spare already used as another thread's workspace", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    assert.equal(yield* f.branch(slot!), "");
    yield* f.write(slot!, "unsaved.txt", "another thread's work");
    f.published.set(ThreadId.make("already-using-detached-worktree"), slot!);

    const lease = yield* pool.claim(f.userRequest("later-thread"));
    assert.isTrue(
      yield* f.fs.exists(f.path.join(slot!, "unsaved.txt")),
      "claim must not clean another thread's checkout",
    );
    assert.isNull(lease);
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement preserves a referenced checkout on a case-insensitive volume", (context) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    const parent = f.path.dirname(slot!);
    const alias = f.path.join(
      f.path.dirname(parent),
      f.path.basename(parent).toUpperCase(),
      f.path.basename(slot!),
    );
    assert.notEqual(alias, slot);
    if (!(yield* f.fs.exists(alias))) return context.skip("Requires a case-insensitive filesystem");
    yield* f.write(slot!, "unsaved.txt", "same directory, different spelling");
    assert.equal(yield* f.read(alias, "unsaved.txt"), "same directory, different spelling");
    f.published.set(ThreadId.make("alternate-case"), alias);
    f.setFree(9_000_000_000);

    yield* pool.maintain;
    assert.isTrue(yield* f.fs.exists(f.path.join(slot!, "unsaved.txt")));
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement never rewrites the target of a symlinked spare receipt", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool("0");
    const worktreesDir = f.path.dirname(f.poolRoot);
    const slot = f.path.join(worktreesDir, "repo", "t3-33333333-3333-4333-8333-333333333333");
    const receipt = f.path.join(
      f.poolRoot,
      recycledWorktreeRecordName(slot, worktreesDir, f.path)!,
    );
    const otherFile = f.path.join(f.repo, "other-state.json");
    const otherContents = JSON.stringify({
      gitDir: f.path.join(f.repo, ".git"),
      userData: "leave this intact",
    });
    yield* f.fs.writeFileString(otherFile, otherContents);
    yield* f.fs.symlink(otherFile, receipt);

    yield* pool.maintain;
    assert.equal(yield* f.fs.readFileString(otherFile), otherContents);
  }).pipe(Effect.provide(layer)),
);

testOnly("rollback preserves a branch advanced between its ownership check and deletion", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let branchAdvanced = false;
    const isBranchDelete = (args: readonly string[], branchName: string) =>
      (args.includes("branch") && args.includes("-D") && args.includes(branchName)) ||
      (args.includes("update-ref") &&
        args.includes("-d") &&
        args.includes(`refs/heads/${branchName}`));
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) =>
        !branchAdvanced && isBranchDelete(input.args, "advanced-during-rollback")
          ? f.runGit(f.repo, ["update-ref", "refs/heads/advanced-during-rollback", "main"]).pipe(
              Effect.tap(() => Effect.sync(() => (branchAdvanced = true))),
              Effect.andThen(f.git.execute(input)),
            )
          : f.git.execute(input),
    });
    const pool = yield* f
      .makePool()
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    const original = yield* f.commit(f.repo);
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    yield* f.runGit(f.repo, ["commit", "--allow-empty", "-qm", "later branch tip"]);
    const later = yield* f.commit(f.repo);
    assert.notEqual(later, original);
    yield* f.write(f.repo, "reject-reuse", "");

    assert.isNull(yield* pool.claim(f.userRequest("advanced-during-rollback", { ref: original })));
    assert.isTrue(branchAdvanced, "the competing update ran before branch deletion");
    const actual = yield* f
      .runGit(f.repo, ["rev-parse", "refs/heads/advanced-during-rollback"])
      .pipe(Effect.orElseSucceed(() => null));
    assert.equal(actual, later);
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "retirement preserves a crashed claim branch advanced between its check and deletion",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const original = yield* f.commit(f.repo);
      const claimed = yield* Effect.gen(function* () {
        const pool = yield* f.makePool();
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        // Requiring setup skips the reuse step, so the crashed claim is exactly as the pool left it.
        const lease = yield* pool.claim({
          ...f.userRequest("advanced-during-retire", { ref: original }),
          requiresSetup: true,
        });
        assert.isNotNull(lease);
        // Simulate crash before publish: claim journal with ownsBranch: true stays on disk.
        return lease!.path;
      }).pipe(Effect.scoped);
      assert.isTrue(yield* f.fs.exists(claimed));
      yield* f.runGit(f.repo, ["commit", "--allow-empty", "-qm", "later branch tip"]);
      const later = yield* f.commit(f.repo);
      assert.notEqual(later, original);

      let branchAdvanced = false;
      const isBranchDelete = (args: readonly string[], branchName: string) =>
        (args.includes("branch") && args.includes("-D") && args.includes(branchName)) ||
        (args.includes("update-ref") &&
          args.includes("-d") &&
          args.includes(`refs/heads/${branchName}`));
      const wrappedGit = GitVcsDriver.GitVcsDriver.of({
        ...f.git,
        execute: (input) =>
          !branchAdvanced && isBranchDelete(input.args, "advanced-during-retire")
            ? f.runGit(f.repo, ["update-ref", "refs/heads/advanced-during-retire", later]).pipe(
                Effect.tap(() => Effect.sync(() => (branchAdvanced = true))),
                Effect.andThen(f.git.execute(input)),
              )
            : f.git.execute(input),
      });
      const restarted = yield* f
        .makePool("0")
        .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
      yield* restarted.maintain;
      assert.isTrue(branchAdvanced, "the competing update ran before branch deletion");
      const actual = yield* f
        .runGit(f.repo, ["rev-parse", "refs/heads/advanced-during-retire"])
        .pipe(Effect.orElseSucceed(() => null));
      assert.equal(actual, later);
    }).pipe(Effect.provide(layer)),
);

testOnly("cold fallback works if the branch was created but writing its claim receipt failed", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let rejectedReceipt = false;
    const wrappedFs: FileSystem.FileSystem = {
      ...f.fs,
      writeFileString: (file, contents, options) => {
        if (!rejectedReceipt && contents.includes('"ownsBranch":true')) {
          rejectedReceipt = true;
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "writeFileString",
              description: "simulated failed claim receipt write",
              pathOrDescriptor: file,
            }),
          );
        }
        return f.fs.writeFileString(file, contents, options);
      },
    };
    const pool = yield* f.makePool().pipe(Effect.provideService(FileSystem.FileSystem, wrappedFs));
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    assert.lengthOf(yield* f.slots(), 1);

    assert.isNull(yield* pool.claim(f.userRequest("try-cold-after-receipt-error")));
    assert.isTrue(rejectedReceipt);
    const cold = yield* f.cold("try-cold-after-receipt-error").pipe(Effect.exit);
    assert.equal(
      cold._tag,
      "Success",
      "the failed warm claim must leave the branch name available",
    );
  }).pipe(Effect.provide(layer)),
);

testOnly("claim does not run a post-checkout hook installed only in the spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.runGit(f.repo, ["config", "extensions.worktreeConfig", "true"]);
    const hooks = f.path.join(f.repo, "fixture-hooks");
    yield* f.fs.makeDirectory(hooks);
    const hook = f.path.join(hooks, "post-checkout");
    yield* f.fs.writeFileString(hook, "#!/bin/sh\nprintf 'ran' > hook-ran\n");
    yield* f.fs.chmod(hook, 0o755);
    yield* f.write(
      f.repo,
      "setup.mjs",
      setupScript +
        `
        if (phase === "prepare") {
          const { execFileSync } = await import("node:child_process");
          execFileSync("git", ["config", "--worktree", "core.hooksPath", path.join(root, "fixture-hooks")]);
        }
      `,
    );
    yield* f.runGit(f.repo, ["commit", "-qam", "configure worktree-local hooks during prepare"]);
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    assert.equal(yield* f.runGit(slot!, ["config", "--worktree", "core.hooksPath"]), hooks);
    const coldPath = yield* f.cold("cold-hook-control");
    assert.isFalse(yield* f.fs.exists(f.path.join(coldPath, "hook-ran")));

    const lease = yield* pool.claim(f.userRequest("warm-hook-comparison"));
    // Declining this slot and doing a cold checkout would also preserve parity.
    if (lease === null) return;
    yield* lease.publish;
    assert.isFalse(yield* f.fs.exists(f.path.join(lease.path, "hook-ran")));
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement keeps a crashed claim's checkout that a deleted chat kept", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const claimed = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const lease = yield* pool.claim(f.userRequest("deleted-but-kept"));
      assert.isNotNull(lease);
      // The chat committed this path, then the server stopped before the lease was published.
      return lease!.path;
    }).pipe(Effect.scoped);
    yield* f.write(claimed, "work.txt", "the chat's work");
    f.deleted.set(ThreadId.make("deleted-but-kept"), claimed);

    const restarted = yield* f.makePool("0");
    yield* restarted.maintain;
    assert.isTrue(yield* f.fs.exists(f.path.join(claimed, "work.txt")));
    assert.equal(yield* f.branch(claimed), "deleted-but-kept");
    // Removal on the deleted chat's behalf is not blocked by its own reference.
    assert.equal(yield* restarted.recycle({ cwd: f.repo, path: claimed }), "unavailable");
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement preserves another repository's checkout at a spare's path", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const slot = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);
      return slot!;
    }).pipe(Effect.scoped);
    yield* f.runGit(f.repo, ["worktree", "remove", "--force", slot]);
    const other = yield* f.fs.realPath(
      yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-other-" }),
    );
    yield* f.init(other);
    yield* f.runGit(other, ["worktree", "add", "--detach", "--quiet", slot, "HEAD"]);
    yield* f.write(slot, "unsaved.txt", "only copy");

    const restarted = yield* f.makePool("0");
    yield* restarted.maintain;
    assert.isTrue(yield* f.fs.exists(f.path.join(slot, "unsaved.txt")));
    assert.lengthOf(yield* f.slots(), 0);
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "RuntimeLayer.layerWarmWorktreePool receives ExecutionResources in server.ts layer order",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const worktreesDir = f.path.dirname(f.poolRoot);
      const checkout = f.path.join(worktreesDir, "repo", "t3-44444444-4444-4444-8444-444444444444");
      yield* f.fs.makeDirectory(checkout, { recursive: true });
      let terminalOpen = false;
      const fakeTerminalLayer = Layer.mock(TerminalManager.TerminalManager)({
        hasOpenInWorkspace: () => Effect.sync(() => terminalOpen),
      });

      // Mirrors apps/server/src/server.ts:762-775:
      // - layerTerminal sits below layerVcs (line 775)
      // - layerVcs builds layerGitWorkflow -> RuntimeLayer.layerWarmWorktreePool (lines 474, 774)
      // - layerOrchestrationApplication provides ExecutionResources ABOVE layerVcs (line 762)
      const serverOrderLayer = Layer.merge(
        ExecutionResources.layer,
        RuntimeLayer.layerWarmWorktreePool,
      ).pipe(
        Layer.provideMerge(RuntimeLayer.layerWarmWorktreePool),
        Layer.provideMerge(fakeTerminalLayer),
        Layer.provide(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerSettings.layerTest({ spareWorktrees: 1 }),
            NodeCrypto.layer,
            WorkspacePaths.layer,
            Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const pool = yield* WarmWorktreePool.WarmWorktreePool;
        const ownership = yield* ExecutionResources.ExecutionResources;

        // First verify TerminalManager below layerVcs does reach the pool.
        terminalOpen = true;
        assert.equal(yield* pool.recycle({ cwd: f.repo, path: checkout }), "in-use");
        terminalOpen = false;

        // Now register a pinned execution resource on the shared ExecutionResources layer.
        yield* ownership.register("monitor", {
          query: () =>
            Effect.succeed([
              {
                id: "server-wiring-pin",
                owner: { threadId: ThreadId.make("pin-thread"), taskId: "pin-task" },
                workspace: { type: "local", cwd: checkout },
                state: "running",
                cleanupPin: true,
                stop: { type: "monitor", monitorId: "server-wiring-pin" },
              },
            ]),
          stop: () => Effect.void,
        });

        assert.equal(
          yield* pool.recycle({ cwd: f.repo, path: checkout }),
          "in-use",
          "RuntimeLayer.layerWarmWorktreePool must see ExecutionResources pins in server.ts wiring",
        );
      }).pipe(Effect.provide(serverOrderLayer));
    }).pipe(Effect.provide(layer)),
);

// Replaces review 4's "retirement preserves a replacement checkout when repo directory casing
// differs on disk": spares are compared by on-disk names, so such a folder never gets a spare.
testOnly(
  "a repository whose worktree folder exists in another letter case gets no spare",
  (context) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const worktreesDir = f.path.dirname(f.poolRoot);
      const repoName = f.path.basename(f.repo);
      const upperRepoDir = f.path.join(worktreesDir, repoName.toUpperCase());
      const lowerRepoDir = f.path.join(worktreesDir, repoName);
      assert.notEqual(upperRepoDir, lowerRepoDir);
      yield* f.fs.makeDirectory(upperRepoDir, { recursive: true });
      if (!(yield* f.fs.exists(lowerRepoDir)))
        return context.skip("Requires a case-insensitive filesystem");
      yield* f.write(upperRepoDir, "user-file", "keep");

      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      assert.deepEqual(yield* f.slots(), []);
      assert.isNull(yield* pool.claim(f.userRequest("no-spare-for-other-case")));
      assert.equal(yield* f.read(upperRepoDir, "user-file"), "keep");
    }).pipe(Effect.provide(layer)),
);

// Replaces review 4's "retirement preserves a checkout when git rev-parse fails transiently while
// .git exists": retirement no longer asks rev-parse; any Git refusal or error keeps the folder.
testOnly("retirement keeps the folder and forgets the record when git worktree remove fails", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const slot = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [prepared] = yield* f.slots();
      assert.isDefined(prepared);
      return prepared!;
    }).pipe(Effect.scoped);

    let refused = false;
    const wrappedGit = GitVcsDriver.GitVcsDriver.of({
      ...f.git,
      execute: (input) =>
        input.args.includes("worktree") && input.args.includes("remove")
          ? Effect.sync(() => {
              refused = true;
              return {
                exitCode: ChildProcessSpawner.ExitCode(128),
                stdout: "",
                stderr: "fatal: detected dubious ownership in repository",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            })
          : f.git.execute(input),
    });
    const restarted = yield* f
      .makePool("0")
      .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit));
    yield* restarted.maintain;
    assert.isTrue(refused);
    assert.isTrue(yield* f.fs.exists(f.path.join(slot, "node_modules")));
    assert.deepEqual(yield* f.slots(), []);
    assert.include(yield* f.git.listWorktreePaths(f.repo), slot);
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "retirement preserves a spare pinned by an execution resource in a removed subdirectory under a symlink",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const realParent = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-sub-real-" }),
      );
      const linkParent = yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-sub-link-" });
      const symlinkBase = f.path.join(linkParent, "linked-home");
      yield* f.fs.symlink(realParent, symlinkBase);
      const linkedWorktreesDir = f.path.join(symlinkBase, "worktrees");
      const realWorktreesDir = f.path.join(realParent, "worktrees");
      const baseConfig = yield* ServerConfig.ServerConfig;

      const slot = yield* Effect.gen(function* () {
        const pool = yield* f.makePool("1").pipe(
          Effect.provideService(ServerConfig.ServerConfig, {
            ...baseConfig,
            worktreesDir: linkedWorktreesDir,
          }),
        );
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        const poolDir = f.path.join(realWorktreesDir, WARM_WORKTREES_DIRECTORY);
        const entries = yield* f.fs.readDirectory(poolDir);
        const record = entries.find(
          (entry) => entry.startsWith("recycled-") && entry.endsWith(".pool.json"),
        )!;
        return f.path.join(realWorktreesDir, decodeURIComponent(record.slice(9, -10)));
      }).pipe(Effect.scoped);

      const aliasedDeletedSubdir = f.path.join(
        linkedWorktreesDir,
        f.path.relative(realWorktreesDir, slot),
        "removed-subdir",
      );
      const ownership = yield* ExecutionResources.ExecutionResources.pipe(
        Effect.provide(ExecutionResources.layer),
      );
      yield* ownership.register("monitor", {
        query: () =>
          Effect.succeed([
            {
              id: "pin-removed-subdir",
              owner: { threadId: ThreadId.make("pin-thread"), taskId: "pin-task" },
              workspace: { type: "local", cwd: aliasedDeletedSubdir },
              state: "running",
              cleanupPin: true,
              stop: { type: "monitor", monitorId: "pin-removed-subdir" },
            },
          ]),
        stop: () => Effect.void,
      });

      const retiringPool = yield* f.makePool("0").pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...baseConfig,
          worktreesDir: linkedWorktreesDir,
        }),
        Effect.provideService(ExecutionResources.ExecutionResources, ownership),
      );
      yield* retiringPool.maintain;
      assert.isTrue(
        yield* f.fs.exists(slot),
        "canonical() must resolve deepest existing ancestor so a symlinked missing subdir still pins the slot",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "retirement preserves a crashed claim's branch when the slot dir is gone and a thread holds a symlinked spelling",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const realParent = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-gone-real-" }),
      );
      const linkParent = yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-gone-link-" });
      const symlinkBase = f.path.join(linkParent, "linked-home");
      yield* f.fs.symlink(realParent, symlinkBase);
      const linkedWorktreesDir = f.path.join(symlinkBase, "worktrees");
      const realWorktreesDir = f.path.join(realParent, "worktrees");
      const baseConfig = yield* ServerConfig.ServerConfig;

      const claimed = yield* Effect.gen(function* () {
        const pool = yield* f.makePool("1").pipe(
          Effect.provideService(ServerConfig.ServerConfig, {
            ...baseConfig,
            worktreesDir: linkedWorktreesDir,
          }),
        );
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        const lease = yield* pool.claim(f.userRequest("branch-with-symlink-thread"));
        assert.isNotNull(lease);
        // Simulate crash before publish; claim journal with ownsBranch: true remains on disk.
        return lease!.path;
      }).pipe(Effect.scoped);

      const aliasedClaimed = f.path.join(
        linkedWorktreesDir,
        f.path.relative(realWorktreesDir, claimed),
      );
      f.published.set(ThreadId.make("branch-with-symlink-thread"), aliasedClaimed);
      // Remove the checkout directory while the thread and its branch still exist.
      yield* f.fs.remove(claimed, { recursive: true });

      const restarted = yield* f.makePool("0").pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...baseConfig,
          worktreesDir: linkedWorktreesDir,
        }),
      );
      yield* restarted.maintain;
      assert.include(
        yield* f.git.listLocalBranchNames(f.repo),
        "branch-with-symlink-thread",
        "retireSlot must keep a branch referenced by a thread under a symlinked path even after the slot dir is gone",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "retirement preserves user edits and detached commits made directly in a spare checkout",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);

      // Simulate a user who opened the spare in an editor/shell, committed on detached HEAD,
      // and left an unsaved untracked file.
      yield* f.write(slot!, "editor-committed.txt", "detached commit work");
      yield* f.runGit(slot!, ["add", "editor-committed.txt"]);
      yield* f.runGit(slot!, ["commit", "-qm", "user work on detached head"]);
      yield* f.write(slot!, "editor-unsaved.txt", "unsaved draft");
      f.setFree(9_000_000_000);

      yield* pool.maintain;
      assert.isTrue(
        yield* f.fs.exists(f.path.join(slot!, "editor-committed.txt")),
        "retireSlot must not force-delete a spare containing user commits on detached HEAD",
      );
      assert.isTrue(
        yield* f.fs.exists(f.path.join(slot!, "editor-unsaved.txt")),
        "retireSlot must not force-delete a spare containing unsaved user files",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "recycle blocks force-removing an active thread's worktree stored outside default worktreesDir",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const otherVolumeDir = yield* f.fs.realPath(
        yield* f.fs.makeTempDirectoryScoped({ prefix: "t3-warm-other-vol-" }),
      );
      const externalWorktree = f.path.join(otherVolumeDir, "repo", "active-external");
      yield* f.git.createWorktree({
        cwd: f.repo,
        path: externalWorktree,
        refName: "HEAD",
        newRefName: "active-external",
      });
      yield* f.write(externalWorktree, "work.txt", "live work on another volume");
      f.published.set(ThreadId.make("active-external-thread"), externalWorktree);

      const pool = yield* f.makePool();
      assert.equal(
        yield* pool.recycle({ cwd: f.repo, path: externalWorktree, force: true }),
        "in-use",
        "recycle must check active references even when the worktree lives in a custom worktreesDirectory / other volume",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly("retirement keeps a spare whose detached HEAD holds a commit no branch has", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    // A clean tree: Git alone would remove it and lose the commit.
    yield* f.write(slot!, "work.txt", "committed only here");
    yield* f.runGit(slot!, ["add", "work.txt"]);
    yield* f.runGit(slot!, ["commit", "-qm", "work on the spare's detached HEAD"]);
    const work = yield* f.commit(slot!);
    f.setFree(9_000_000_000);

    yield* pool.maintain;
    assert.equal(yield* f.commit(slot!), work);
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("claim leaves a spare whose HEAD moved and starts cold", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    yield* f.write(slot!, "work.txt", "committed only here");
    yield* f.runGit(slot!, ["add", "work.txt"]);
    yield* f.runGit(slot!, ["commit", "-qm", "work on the spare's detached HEAD"]);
    const work = yield* f.commit(slot!);

    assert.isNull(yield* pool.claim(f.userRequest("after-spare-commit")));
    assert.equal(yield* f.commit(slot!), work);
    assert.equal(yield* f.branch(slot!), "");
    assert.deepEqual(yield* f.slots(), []);
    yield* f.cold("after-spare-commit");
  }).pipe(Effect.provide(layer)),
);

testOnly("a pool missing its terminal or pin lookup touches no spare and blocks removals", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const slot = yield* Effect.gen(function* () {
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [prepared] = yield* f.slots();
      assert.isDefined(prepared);
      return prepared!;
    }).pipe(Effect.scoped);
    const cold = yield* f.cold("cold-while-blind");
    for (const omit of ["terminals", "pins"] as const) {
      yield* Effect.gen(function* () {
        // Setting zero would retire every spare on this pass, if anything could be checked.
        const retiring = yield* f.makePool("0", undefined, undefined, omit);
        yield* retiring.maintain;
        assert.equal(yield* retiring.recycle({ cwd: f.repo, path: cold, force: true }), "in-use");
      }).pipe(Effect.scoped);
      yield* Effect.gen(function* () {
        const claiming = yield* f.makePool("1", undefined, undefined, omit);
        assert.isNull(yield* claiming.claim(f.userRequest(`blind-${omit}`)));
      }).pipe(Effect.scoped);
      assert.deepEqual(yield* f.slots(), [slot], omit);
      assert.isTrue(yield* f.fs.exists(f.path.join(slot, "node_modules")), omit);
    }
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement preserves gitignored user files and nested ignored folders in a spare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.write(f.repo, ".gitignore", "node_modules/\nconfigured\n.env\nignored-notes/\n");
    yield* f.runGit(f.repo, ["commit", "-qam", "add ignored paths to gitignore"]);

    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    yield* f.write(slot!, ".env", "API_SECRET=keep-me\n");
    yield* f.fs.makeDirectory(f.path.join(slot!, "ignored-notes"), { recursive: true });
    yield* f.write(slot!, "ignored-notes/plan.md", "my local notes\n");
    f.setFree(9_000_000_000);

    yield* pool.maintain;
    assert.isTrue(
      yield* f.fs.exists(f.path.join(slot!, ".env")),
      "retireSlot must not delete gitignored user files like .env via plain git worktree remove",
    );
    assert.isTrue(
      yield* f.fs.exists(f.path.join(slot!, "ignored-notes/plan.md")),
      "retireSlot must not delete nested gitignored folders via plain git worktree remove",
    );
  }).pipe(Effect.provide(layer)),
);

testOnly("retirement preserves a spare where the user checked out a branch", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.write(f.repo, ".gitignore", "node_modules/\nconfigured\n.env\n");
    yield* f.runGit(f.repo, ["commit", "-qam", "ignore .env"]);

    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);

    yield* f.runGit(slot!, ["checkout", "-qb", "user-feature"]);
    yield* f.write(slot!, "feature.txt", "committed on branch\n");
    yield* f.runGit(slot!, ["add", "feature.txt"]);
    yield* f.runGit(slot!, ["commit", "-qm", "user branch work"]);
    yield* f.write(slot!, ".env", "LOCAL=1\n");

    // Claim refuses the attached-branch spare but leaves the pool record intact.
    assert.isNull(yield* pool.claim(f.userRequest("other-start")));
    f.setFree(9_000_000_000);
    yield* pool.maintain;

    assert.isTrue(
      yield* f.fs.exists(slot!),
      "retireSlot must not remove a spare where the user checked out a branch",
    );
    assert.isTrue(
      yield* f.fs.exists(f.path.join(slot!, ".env")),
      "retireSlot must preserve ignored files in a user-branched checkout",
    );
  }).pipe(Effect.provide(layer)),
);

testOnly("post-prepare clean preserves files when a terminal and pin attach during prepare", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.write(f.repo, ".gitignore", "node_modules/\nconfigured\n.env\n");
    yield* f.runGit(f.repo, ["commit", "-qam", "ignore .env"]);

    let terminalOpen = false;
    let preparedSlot: string | undefined;
    const terminalLayer = Layer.mock(TerminalManager.TerminalManager)({
      hasOpenInWorkspace: () => Effect.sync(() => terminalOpen),
    });
    const ownership = yield* ExecutionResources.ExecutionResources.pipe(
      Effect.provide(ExecutionResources.layer),
    );
    yield* ownership.register("monitor", {
      query: () =>
        Effect.sync(() =>
          preparedSlot && terminalOpen
            ? [
                {
                  id: "pin-during-prepare",
                  owner: { threadId: ThreadId.make("pin-thread"), taskId: "pin-task" },
                  workspace: { type: "local", cwd: preparedSlot },
                  state: "running",
                  cleanupPin: true,
                  stop: { type: "monitor", monitorId: "pin-during-prepare" },
                },
              ]
            : [],
        ),
      stop: () => Effect.void,
    });

    const pool = yield* f
      .makePool("1", () =>
        Effect.gen(function* () {
          const [slot] = yield* f.slots();
          preparedSlot = slot;
          if (!slot) return;
          terminalOpen = true;
          yield* f.write(slot, "user-draft.txt", "created while prepare ran\n");
          yield* f.write(slot, ".env", "SECRET=during-prepare\n");
        }).pipe(Effect.orDie),
      )
      .pipe(
        Effect.provide(terminalLayer),
        Effect.provideService(ExecutionResources.ExecutionResources, ownership),
      );

    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    assert.isDefined(preparedSlot);
    assert.isTrue(
      yield* f.fs.exists(f.path.join(preparedSlot!, "user-draft.txt")),
      "post-prepare git clean -qffdx must not wipe files once a terminal/pin holds the checkout",
    );
    assert.isTrue(
      yield* f.fs.exists(f.path.join(preparedSlot!, ".env")),
      "post-prepare git clean -qffdx must not wipe .env once a terminal/pin holds the checkout",
    );
  }).pipe(Effect.provide(layer)),
);

testOnly(
  "refresh clean preserves files when a terminal opens between pristine check and clean",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      let terminalOpen = false;
      let targetSlot: string | undefined;
      let injected = false;
      const terminalLayer = Layer.mock(TerminalManager.TerminalManager)({
        hasOpenInWorkspace: () => Effect.sync(() => terminalOpen),
      });
      const wrappedGit = GitVcsDriver.GitVcsDriver.of({
        ...f.git,
        execute: (input) =>
          f.git.execute(input).pipe(
            Effect.tap(() =>
              targetSlot !== undefined &&
              !injected &&
              input.cwd === targetSlot &&
              input.args[0] === "status" &&
              input.args.some((arg) => arg.startsWith("--ignored"))
                ? Effect.gen(function* () {
                    injected = true;
                    terminalOpen = true;
                    yield* f.write(
                      targetSlot!,
                      "raced-draft.txt",
                      "created after pristine check\n",
                    );
                  }).pipe(Effect.orDie)
                : Effect.void,
            ),
          ),
      });

      const pool = yield* f
        .makePool()
        .pipe(
          Effect.provide(terminalLayer),
          Effect.provideService(GitVcsDriver.GitVcsDriver, wrappedGit),
        );
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);

      // Force a refresh on the existing spare by changing a declared setup input.
      yield* f.write(f.repo, "pnpm-lock.yaml", "v2");
      yield* f.runGit(f.repo, ["commit", "-qam", "bump lockfile"]);
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      targetSlot = slot;

      yield* pool.maintain;
      assert.isTrue(injected);
      assert.isTrue(
        yield* f.fs.exists(f.path.join(slot!, "raced-draft.txt")),
        "refresh git clean -qffdx must not wipe files created after pristine() once a terminal holds the checkout",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly(
  "refresh preserves user-created node_modules in a no-setup repo that never installed dependencies",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      // Remove t3.json so setupPlan.command is null (pool never installs node_modules).
      yield* f.fs.remove(f.path.join(f.repo, "t3.json"));
      yield* f.runGit(f.repo, ["add", "-A"]);
      yield* f.runGit(f.repo, ["commit", "-qm", "remove setup script"]);

      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      assert.isDefined(slot);
      assert.isFalse(yield* f.fs.exists(f.path.join(slot!, "node_modules")));

      // User creates an ignored node_modules folder inside a no-setup spare.
      yield* f.fs.makeDirectory(f.path.join(slot!, "node_modules"), { recursive: true });
      yield* f.write(slot!, "node_modules/user-file.txt", "pool never created this\n");

      // Trigger a refresh via .gitattributes change (!sameInputs).
      yield* f.write(f.repo, ".gitattributes", "* text=auto\n");
      yield* f.runGit(f.repo, ["add", ".gitattributes"]);
      yield* f.runGit(f.repo, ["commit", "-qm", "add gitattributes"]);
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });

      yield* pool.maintain;
      assert.isTrue(
        yield* f.fs.exists(f.path.join(slot!, "node_modules/user-file.txt")),
        "pristine() must not treat user-created node_modules as pool-owned when the repo has no setup script",
      );
    }).pipe(Effect.provide(layer)),
);

testOnly("a failed install's setup output is cleaned so its spare can still be retired", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.write(
      f.repo,
      "setup.mjs",
      `
        import * as fs from "node:fs";
        fs.mkdirSync("node_modules/pkg", { recursive: true });
        fs.writeFileSync("configured", "partial setup output");
        process.exit(1);
      `,
    );
    yield* f.runGit(f.repo, ["commit", "-qam", "setup that fails after writing output"]);
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    assert.isDefined(slot);
    assert.isFalse(yield* f.fs.exists(f.path.join(slot!, "configured")));

    yield* pool.maintain;
    assert.isFalse(yield* f.fs.exists(slot!));
    assert.deepEqual(yield* f.slots(), []);
  }).pipe(Effect.provide(layer)),
);

testOnly("backs off idle awaitDemand polling to 10 minutes while still waking on new demand", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool("1");
    // Drain initial refill quiet period and run an empty maintenance pass.
    yield* TestClock.adjust("95 seconds");
    yield* pool.maintain;

    const waiting = yield* pool.awaitDemand.pipe(Effect.forkChild);
    yield* TestClock.adjust("5 minutes");
    assert.isUndefined(waiting.pollUnsafe());

    // New worktree demand wakes the idle wait immediately.
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* TestClock.adjust("1 millis");
    assert.isDefined(waiting.pollUnsafe());
    yield* Fiber.join(waiting);

    // Without new demand, idle awaitDemand still wakes at the 10-minute mark.
    yield* TestClock.adjust("95 seconds");
    yield* pool.maintain;
    const periodic = yield* pool.awaitDemand.pipe(Effect.forkChild);
    yield* TestClock.adjust("9 minutes");
    assert.isUndefined(periodic.pollUnsafe());
    yield* TestClock.adjust("1 minute");
    assert.isDefined(periodic.pollUnsafe());
    yield* Fiber.join(periodic);
  }).pipe(Effect.provide(layer)),
);

for (const [what, last, start] of [
  ["succeeds", "", ""],
  ["fails", "process.exit(1);", ""],
  ["never runs because Git shows the new checkout as changed", "", "crlf"],
] as const)
  testOnly(`leaves no checkout behind when a setup that changes a tracked file ${what}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.write(
        f.repo,
        "setup.mjs",
        `
          import * as fs from "node:fs";
          fs.mkdirSync("node_modules/pkg", { recursive: true });
          fs.writeFileSync("pnpm-lock.yaml", "rewritten by the installer");
          ${last}
        `,
      );
      if (start === "crlf") {
        yield* f.write(f.repo, "windows.txt", "one\r\ntwo\r\n");
        yield* f.runGit(f.repo, ["add", "."]);
        yield* f.runGit(f.repo, ["commit", "-qm", "windows line endings"]);
        yield* f.write(f.repo, ".gitattributes", "*.txt text eol=crlf\n");
        yield* f.runGit(f.repo, ["add", ".gitattributes"]);
      }
      yield* f.runGit(f.repo, ["commit", "-qam", "setup that rewrites the lockfile"]);
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      for (let pass = 0; pass < 3; pass++) yield* pool.maintain;
      assert.isNull(yield* pool.claim(f.userRequest("not-from-this-spare")));
      assert.deepEqual(yield* f.slots(), []);
      assert.deepEqual(yield* f.git.listWorktreePaths(f.repo), [f.repo]);
    }).pipe(Effect.provide(layer)),
  );

testAlone("a chat on a network folder that never answers does not hold up a start elsewhere", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const pool = yield* f.makePool();
    yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
    yield* pool.maintain;
    const [slot] = yield* f.slots();
    f.published.set(ThreadId.make("on-a-share"), "/unreachable-share/checkout");
    const asked = yield* Deferred.make<void>();
    const { realpath } = fsPromises;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        fsPromises.realpath = ((target: string, ...rest: []) => {
          if (!target.startsWith("/unreachable-share")) return realpath(target, ...rest);
          Deferred.doneUnsafe(asked, Effect.void);
          return new Promise<string>(() => {});
        }) as typeof realpath;
        NodeModule.syncBuiltinESMExports();
      }),
      () =>
        Effect.sync(() => {
          fsPromises.realpath = realpath;
          NodeModule.syncBuiltinESMExports();
        }),
    );
    const claiming = yield* pool.claim(f.userRequest("elsewhere")).pipe(Effect.forkChild);
    yield* Deferred.await(asked);
    yield* TestClock.adjust("5 seconds");
    assert.isNull(yield* Fiber.join(claiming));

    // The spare stays one, for the first start after the share is back.
    f.published.clear();
    const lease = yield* pool.claim(f.userRequest("share-is-back"));
    assert.equal(lease?.path, slot);
    yield* lease!.publish;
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

for (const [name, addEdit] of [
  ["tracked", "README.md"],
  ["untracked", "new.txt"],
  ["ignored", ".env"],
] as const)
  testOnly(`keeps a later ${name} edit when retiring a cancelled start after restart`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.write(f.repo, ".gitignore", "node_modules/\nconfigured\n.env\n");
      yield* f.runGit(f.repo, ["commit", "-qam", "ignore local settings"]);
      const slot = yield* Effect.gen(function* () {
        const pool = yield* f.makePool();
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        const lease = yield* pool.claim(f.userRequest("cancelled"));
        assert.isNotNull(lease);
        yield* f.write(lease!.path, "README.md", "from parent");
        yield* f.write(lease!.path, "new.txt", "from parent");
        yield* lease!.abandon;
        return lease!.path;
      }).pipe(Effect.scoped);
      yield* f.write(slot, addEdit, "someone kept working");
      const restarted = yield* f.makePool("0");
      yield* restarted.maintain;
      assert.isTrue(yield* f.fs.exists(slot));
      assert.equal(yield* f.read(slot, addEdit), "someone kept working");
      assert.notInclude(yield* f.slots(), slot);
      assert.include(yield* f.git.listWorktreePaths(f.repo), slot);
    }).pipe(Effect.provide(layer)),
  );

for (const why of ["its reuse step fails halfway", "the start is cancelled"] as const)
  testOnly(`removes a spare that a start had already changed when ${why}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      if (why === "its reuse step fails halfway") {
        yield* f.write(
          f.repo,
          "setup.mjs",
          `${setupScript}\nif (phase === "reuse") process.exit(1);`,
        );
        yield* f.runGit(f.repo, ["commit", "-qam", "a reuse step that fails after its work"]);
      }
      const pool = yield* f.makePool();
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      const [slot] = yield* f.slots();
      const lease = yield* pool.claim(f.userRequest("undone"));
      if (why === "the start is cancelled") {
        assert.equal(lease?.path, slot);
        assert.equal(yield* f.read(slot!, "configured"), "local fixture");
        // A subagent's worktree starts with the uncommitted work of its lead.
        yield* f.write(slot!, "README.md", "copied from the lead");
        yield* f.write(slot!, "new.txt", "copied from the lead");
        yield* lease!.abandon;
      } else assert.isNull(lease);
      assert.notInclude(yield* f.git.listLocalBranchNames(f.repo), "undone");
      yield* pool.maintain;
      assert.isFalse(yield* f.fs.exists(slot!));
      assert.notInclude(yield* f.registered(f.repo), slot!);

      // Commits are never the pool's to throw away.
      const other = yield* pool.claim(f.userRequest("with-a-commit"));
      if (other === null) return;
      yield* f.write(other.path, "README.md", "work");
      yield* f.runGit(other.path, ["commit", "-qam", "work"]);
      yield* other.abandon;
      yield* pool.maintain;
      assert.isTrue(yield* f.fs.exists(other.path));
    }).pipe(Effect.provide(layer)),
  );

testOnly(
  "gives a spare's setup command the login environment without the server's own settings",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const names =
        "T3CODE_HOME|T3CODE_PORT|T3CODE_DEV_AUTH_TOKEN|T3_SERVICE_LAUNCHER_CONTEXT|OWN_SETTING";
      yield* f.write(
        f.repo,
        "setup.mjs",
        `${setupScript}
      const seen = Object.keys(process.env).filter((name) => /^(${names})$/.test(name)).sort();
      fs.writeFileSync(path.join(root, "seen-" + phase), seen.join(","));`,
      );
      yield* f.runGit(f.repo, ["commit", "-qam", "setup shows what it was started with"]);
      const pool = yield* f.makePool("1", undefined, undefined, undefined, {
        T3CODE_HOME: "/the/servers/own/data",
        T3CODE_PORT: "3773",
        T3CODE_DEV_AUTH_TOKEN: "made-up-token",
        T3_SERVICE_LAUNCHER_CONTEXT: "made-up",
        OWN_SETTING: "kept",
      });
      yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
      yield* pool.maintain;
      assert.equal(yield* f.read(f.repo, "seen-prepare"), "OWN_SETTING");
    }).pipe(Effect.provide(layer)),
);

for (const fromOtherRepository of [true, false]) {
  testOnly(
    `prepares ${fromOtherRepository ? "no" : "a"} spare on a branch that ${fromOtherRepository ? "came with a pull request from another repository" : "is the owner's own"}`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        // The branch leaves the setup command alone and changes a file.
        yield* f.runGit(f.repo, ["checkout", "-qb", "t3code/pr-7/fix"]);
        yield* f.write(f.repo, "README.md", "changed");
        yield* f.runGit(f.repo, ["commit", "-qam", "helpful change"]);
        if (fromOtherRepository)
          yield* f.runGit(f.repo, [
            "config",
            `branch.t3code/pr-7/fix.${OTHER_REPOSITORY_SETTING}`,
            "stranger/project",
          ]);
        const pool = yield* f.makePool();
        yield* pool.noteWorktreeStart({ cwd: f.repo, projectId });
        yield* pool.maintain;
        assert.lengthOf(yield* f.slots(), fromOtherRepository ? 0 : 1);
      }).pipe(Effect.provide(layer)),
  );
}
