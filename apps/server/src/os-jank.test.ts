import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { installedStateDir } from "@t3tools/shared/browserPeer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandAvailability, WindowsShellEnvironment } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Observe the existing synchronous shell probe without launching the user's login shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import { assert, it, vi } from "vite-plus/test";

import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import {
  loginShellEnvironmentCache,
  makeLoginShellEnvironmentCache,
  fixPath,
  hydratePosixHome,
  resolveBaseDir,
} from "./os-jank.ts";

vi.mock("node:child_process", { spy: true });

it("hydrates HOME for minimal service environments from the user account", () => {
  const env: NodeJS.ProcessEnv = {};

  hydratePosixHome(env);

  assert.equal(env.HOME, NodeOS.userInfo().homedir);
});

it("hydrates HOME independently of a blank process HOME", () => {
  const originalHome = process.env.HOME;
  const env: NodeJS.ProcessEnv = { HOME: " " };

  try {
    process.env.HOME = " ";
    hydratePosixHome(env);
  } finally {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
  }

  assert.equal(env.HOME, NodeOS.userInfo().homedir);
});

it("preserves an explicitly configured HOME", () => {
  const env: NodeJS.ProcessEnv = { HOME: "/custom/home" };

  hydratePosixHome(env, () => {
    throw new Error("HOME lookup should not run");
  });

  assert.equal(env.HOME, "/custom/home");
});

effectIt.effect.each(["darwin", "linux"] as const)(
  "keeps the prepared PATH and still hydrates HOME on %s",
  (platform) =>
    Effect.acquireUseRelease(
      Effect.sync(() => vi.spyOn(NodeChildProcess, "execFileSync")),
      (probe) =>
        Effect.gen(function* () {
          probe.mockImplementation(() => {
            throw new Error("The prepared environment must not launch another shell");
          });
          const env: NodeJS.ProcessEnv = { PATH: "/prepared/bin:/usr/bin" };

          yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.Environment, env),
            Effect.provide(NodeServices.layer),
          );

          assert.equal(probe.mock.calls.length, 0);
          assert.equal(env.PATH, "/prepared/bin:/usr/bin");
          assert.equal(env.HOME, NodeOS.userInfo().homedir);
        }),
      (probe) => Effect.sync(() => probe.mockRestore()),
    ),
);

effectIt.effect("hydrates PATH when the desktop handoff is absent", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi
        .spyOn(NodeChildProcess, "execFileSync")
        .mockReturnValue("__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n"),
    ),
    (probe) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(probe.mock.calls.length, 1);
        assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect("keeps mise's PATH record with the login shell PATH", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi
        .spyOn(NodeChildProcess, "execFileSync")
        .mockReturnValue(
          [
            "__T3CODE_ENV_PATH_START__",
            "/home/me/.local/bin:/mise/installs/claude/latest:/mise/shims",
            "__T3CODE_ENV_PATH_END__",
            "__T3CODE_ENV___MISE_DIFF_START__",
            "mise-diff",
            "__T3CODE_ENV___MISE_DIFF_END__",
          ].join("\n"),
        ),
    ),
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(env.__MISE_DIFF, "mise-diff");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect("repairs Windows PATH even when the desktop marks it prepared", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
    const commands: string[] = [];

    yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () => ({ PATH: "C:\\Tools" })),
      Effect.provideService(CommandAvailability, (command) =>
        Effect.sync(() => {
          commands.push(command);
          return true;
        }),
      ),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(commands, ["node"]);
    assert.equal(env.PATH, "C:\\Tools;C:\\Windows");
  }),
);

effectIt.effect("shares login-shell reads and retries only stale misses", () =>
  Effect.gen(function* () {
    let reads = 0;
    const lookup = yield* makeLoginShellEnvironmentCache(
      Effect.sync((): Record<string, string> =>
        ++reads === 1 ? { A: "fixture" } : { A: "fixture", B: "new" },
      ),
    );
    yield* Effect.all([lookup(["A"]), lookup(["B"])], { concurrency: "unbounded" });
    assert.equal(reads, 1);
    yield* TestClock.adjust("9 minutes");
    yield* lookup(["B"]);
    assert.equal(reads, 1);
    yield* TestClock.adjust("2 minutes");
    yield* lookup(["A"]);
    assert.equal(reads, 1);
    assert.equal((yield* lookup(["B"])).B, "new");
    assert.equal(reads, 2);
  }),
);

effectIt.effect("captures only exports from a fixture shell, preserving multiline values", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fixture-login-" });
    const shell = `${dir}/shell`;
    yield* fs.writeFileString(
      shell,
      [
        "#!/bin/sh",
        "printf 'BEFORE=fixture banner\\n'",
        "/usr/bin/env -i FIRST='with=equals' MULTI='line one\nline two' /bin/sh -c \"$2\"",
        "printf 'AFTER=fixture exit\\n'",
      ].join("\n"),
      { mode: 0o700 },
    );
    const read = yield* loginShellEnvironmentCache;
    const exports = yield* read(["FIRST", "MULTI"]).pipe(
      Effect.provideService(HostProcess.Environment, { SHELL: shell }),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
    assert.equal(exports.FIRST, "with=equals");
    assert.equal(exports.MULTI, "line one\nline two");
    assert.notProperty(exports, "BEFORE");
    assert.notProperty(exports, "AFTER");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("commands that open the credential store look where the app keeps its data", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    assert.equal(installedStateDir(home), path.join(yield* resolveBaseDir(undefined), "userdata"));
  }).pipe(Effect.provide(NodeServices.layer)),
);
