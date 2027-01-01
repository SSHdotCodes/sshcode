// @effect-diagnostics nodeBuiltinImport:off -- Stands in for what a restart and another network change.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { clearUnfinishedCheckouts, makeTemporaryCheckout } from "./unfinishedCheckouts.ts";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:os", { spy: true });

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "unfinished-checkouts-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.live("removes the checkouts a killed server left, and nothing else", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const temp = yield* fs
      .makeTempDirectoryScoped({ prefix: "unfinished-checkouts-" })
      .pipe(Effect.flatMap(fs.realPath));
    const root = `${temp}/worktrees`;
    yield* fs.makeDirectory(root);
    const run = (cwd: string, ...args: string[]) =>
      git.execute({ operation: "test", cwd, args }).pipe(Effect.map(({ stdout }) => stdout));
    const repository = Effect.fn(function* (name: string) {
      const cwd = `${temp}/${name}`;
      yield* fs.makeDirectory(cwd);
      yield* run(cwd, "init", "-b", "main");
      yield* run(cwd, "config", "user.email", "test@example.test");
      yield* run(cwd, "config", "user.name", "Test");
      yield* run(cwd, "commit", "--allow-empty", "-m", "initial");
      return cwd;
    });
    const repo = yield* repository("repo");
    const head = (yield* run(repo, "rev-parse", "HEAD")).trim();
    const gone = yield* repository("gone");
    const old = (yield* Clock.currentTimeMillis) / 1_000 - 2 * 86_400;
    const leave = Effect.fn(function* (name: string, cwd = repo) {
      yield* fs.makeDirectory(`${root}/${name}`);
      yield* makeTemporaryCheckout(
        `${root}/${name}`,
        (yield* run(cwd, "rev-parse", "HEAD")).trim(),
      ).pipe(Effect.scoped);
      yield* run(cwd, "worktree", "add", "--detach", `${root}/${name}/checkout`);
      yield* fs.utimes(`${root}/${name}`, old, old);
      return `${root}/${name}`;
    });

    // The server can also be killed after it claims its directory and before Git starts.
    const empty = `${root}/review-guide-before`;
    yield* fs.makeDirectory(empty);
    yield* makeTemporaryCheckout(empty, head).pipe(Effect.scoped);
    yield* fs.utimes(empty, old, old);

    yield* leave("review-guide-abc123");
    // Cut off while it was made, as Git marks it.
    yield* run(
      repo,
      "worktree",
      "lock",
      "--reason",
      "initializing",
      `${yield* leave(".merge-task-locked")}/checkout`,
    );
    // After a project's setup, with a folder nobody may write in.
    const modules = `${yield* leave(".merge-task-module")}/checkout/node_modules`;
    yield* fs.makeDirectory(modules);
    yield* fs.writeFileString(`${modules}/go.mod`, "module\n");
    yield* fs.chmod(modules, 0o555);
    yield* Effect.addFinalizer(() => fs.chmod(modules, 0o755).pipe(Effect.ignore));
    yield* leave(".merge-task-norepo", gone);
    yield* fs.remove(gone, { recursive: true });

    const kept = [
      "review-guide-layout-notes",
      "feature",
      ".merge-task-filled",
      ".merge-task-inused",
      ".merge-task-recent",
      ".merge-task-linked",
    ];
    for (const name of kept.slice(0, 4)) yield* leave(name);
    yield* fs.writeFileString(`${root}/.merge-task-filled/notes.txt`, "mine\n");
    yield* fs.utimes(`${root}/.merge-task-filled`, old, old);
    yield* run(repo, "worktree", "add", "--detach", `${root}/.merge-task-recent/checkout`);
    yield* fs.symlink(`${root}/feature`, `${root}/.merge-task-linked`);

    // A second server can still be waiting for a guide or running checks a day later.
    const live = `${root}/review-guide-active`;
    yield* fs.makeDirectory(live);
    yield* makeTemporaryCheckout(live, head);
    yield* run(repo, "worktree", "add", "--detach", `${live}/checkout`);
    yield* fs.utimes(live, old, old);
    kept.push("review-guide-active");
    const replaced = yield* leave(".merge-task-change");
    yield* fs.rename(`${replaced}/checkout`, `${temp}/old`);
    yield* fs.makeDirectory(`${replaced}/checkout`);
    yield* fs.writeFileString(`${replaced}/checkout/draft`, "mine");
    yield* fs.utimes(replaced, old, old);
    kept.push(".merge-task-change");

    const edited = yield* leave(".merge-task-edited");
    yield* run(`${edited}/checkout`, "commit", "--allow-empty", "-m", "only copy");
    kept.push(".merge-task-edited");
    const locked = yield* leave(".merge-task-pinned");
    yield* run(repo, "worktree", "lock", "--reason", "keep", `${locked}/checkout`);
    kept.push(".merge-task-pinned");

    const clear = clearUnfinishedCheckouts([`${temp}/nowhere`, root], (folder) =>
      Effect.succeed(folder.endsWith("inused")),
    );
    expect(yield* clear).toBe(5);
    expect((yield* fs.readDirectory(root)).toSorted()).toEqual(kept.toSorted());
    const listed = yield* run(repo, "worktree", "list");
    for (const name of ["abc123", "locked", "module"])
      expect(listed).not.toContain(`-${name}/checkout`);
    expect(listed).toContain(".merge-task-pinned/checkout");
    expect(listed).toContain(".merge-task-edited/checkout");
    expect(listed).toContain("feature");
    expect(yield* clear).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live(
  "keeps a user's repository, locked checkout and external link despite matching names and dates",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "leftover-names-" })
        .pipe(Effect.flatMap(fs.realPath));
      const repo = `${root}/review-guide-source/checkout`;
      yield* fs.makeDirectory(repo, { recursive: true });
      const run = (...args: string[]) => git.execute({ operation: "test", cwd: repo, args });
      yield* run("init", "-b", "main");
      yield* run(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "local only",
      );
      const own = `${root}/.merge-task-manual/checkout`;
      yield* run("worktree", "add", "--detach", own);
      yield* run("worktree", "lock", "--reason", "mine", own);
      yield* fs.writeFileString(`${own}/draft`, "keep");
      const outside = `${root}/external`;
      yield* run("worktree", "add", "--detach", outside);
      yield* fs.writeFileString(`${outside}/draft`, "keep");
      yield* fs.makeDirectory(`${root}/review-guide-linked`);
      yield* fs.symlink(outside, `${root}/review-guide-linked/checkout`);
      for (const name of ["review-guide-source", ".merge-task-manual", "review-guide-linked"])
        yield* fs.utimes(`${root}/${name}`, 1, 1);
      const removed = yield* clearUnfinishedCheckouts([root], () => Effect.succeed(false));
      expect(
        yield* Effect.forEach([`${repo}/.git`, `${own}/draft`, `${outside}/draft`], fs.exists),
      ).toEqual([true, true, true]);
      expect(removed).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.each(["restart", "network", "Finder"] as const)(
  "still knows a checkout it left behind after a change of %s",
  (change) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "leftover-later-" })
        .pipe(Effect.flatMap(fs.realPath));
      const repo = `${root}/repo`;
      const run = (cwd: string, ...args: string[]) => git.execute({ operation: "test", cwd, args });
      yield* fs.makeDirectory(repo);
      yield* run(repo, "init", "-b", "main");
      const name = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
      yield* run(repo, ...name, "commit", "--allow-empty", "-m", "initial");
      const folder = `${root}/review-guide-abc123`;
      yield* fs.makeDirectory(folder);
      // The number of the disk and the name of the computer, as they were when the server stopped.
      if (change === "restart") {
        const { lstat } = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        vi.mocked(NodeFSP.lstat).mockImplementation((async (
          path: string,
          options?: { bigint: true },
        ) => {
          const info = await lstat(path, options);
          if (options?.bigint) Object.assign(info, { dev: BigInt(info.dev) + 1n });
          return info;
        }) as typeof lstat);
      }
      if (change === "network" && HostProcess.Platform.defaultValue() === "darwin")
        vi.mocked(NodeOS.hostname).mockReturnValue("name-in-another-network");
      yield* makeTemporaryCheckout(
        folder,
        (yield* run(repo, "rev-parse", "HEAD")).stdout.trim(),
      ).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => vi.resetAllMocks())));
      yield* run(repo, "worktree", "add", "--detach", `${folder}/checkout`);
      if (change === "Finder") yield* fs.writeFileString(`${folder}/.DS_Store`, "view");
      yield* fs.utimes(folder, 1, 1);
      expect(yield* clearUnfinishedCheckouts([root], () => Effect.succeed(false))).toBe(1);
      expect(yield* fs.exists(folder)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
