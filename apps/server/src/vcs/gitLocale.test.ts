import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as VcsProcess from "./VcsProcess.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

const characterSets: Array<string | undefined> = [];

/** A Git that speaks German unless it is asked for the messages of the "C" locale. */
const germanGit = ChildProcessSpawner.make((command) =>
  Effect.gen(function* () {
    if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("expected Git");
    const env = { ...(command.options.extendEnv ? process.env : {}), ...command.options.env };
    const messages = env.LC_ALL || env.LC_MESSAGES || env.LANG;
    characterSets.push(env.LC_ALL || env.LC_CTYPE || env.LANG);
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.encodeText(
        Stream.make(
          messages === "C"
            ? "fatal: a branch named 'neu' already exists"
            : "Schwerwiegend: Ein Branch namens 'neu' existiert bereits.",
        ),
      ),
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
  }),
);

it.effect.each(["LANG", "LC_MESSAGES", "LC_ALL"])(
  "explains why Git refused on a computer whose %s is German",
  (variable) =>
    Effect.gen(function* () {
      for (const name of ["LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LANG"]) vi.stubEnv(name, undefined);
      vi.stubEnv("LANG", "de_DE.UTF-8");
      vi.stubEnv(variable, "de_DE.UTF-8");
      characterSets.length = 0;
      const command = { operation: "test", cwd: process.cwd(), args: ["branch", "neu"] };

      const driver = yield* makeGitVcsDriverCore();
      const refused = yield* driver.execute(command).pipe(Effect.flip);
      assert.equal(refused.detail, "A branch with this name already exists.");

      const processes = yield* VcsProcess.make;
      const result = yield* processes.run({ ...command, command: "git", allowNonZeroExit: true });
      assert.include(result.stderr, "already exists");
      // File names and what hooks print keep the user's character set.
      assert.deepEqual(characterSets, ["de_DE.UTF-8", "de_DE.UTF-8"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProcessRunner.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-locale-test-" }),
        ).pipe(
          Layer.provideMerge(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, germanGit)),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
