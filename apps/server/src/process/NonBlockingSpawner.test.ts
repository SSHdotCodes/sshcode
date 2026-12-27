// @effect-diagnostics nodeBuiltinImport:off - the spawner's checks are node:fs/promises calls, which the test spies on.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

vi.mock("node:fs/promises", { spy: true });

const hostPath = process.env.PATH;

const wrapped = NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** What a caller sees of a command: its output, or the error of a spawn that failed. */
const outcome = (command: ChildProcess.Command) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.string(command)).pipe(
    Effect.match({
      onSuccess: (output) => ({ output }),
      onFailure: (error) => ({ reason: error.reason._tag, message: error.message }),
    }),
  );

// The wrapper is on only where `/usr/bin/env -C` works: Linux with GNU coreutils, recent macOS.
const wrapping = HostProcess.Platform.defaultValue() !== "win32" && (await supportsEnvChdir());

describe.skipIf(!wrapping)("NonBlockingSpawner", () => {
  it.live("gives callers what the native spawner gives them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      for (const [file, mode] of [
        ["stale/tool", 0o644],
        ["fresh/tool", 0o755],
        ["target/bin/tool", 0o755],
        // GNU env reads a lone `-` as -i and `NAME=value` as an assignment, even after `--`.
        ["fresh/-", 0o755],
        ["fresh/launch=stable", 0o755],
      ] as const) {
        yield* fileSystem.makeDirectory(`${root}/${file.slice(0, file.lastIndexOf("/"))}`, {
          recursive: true,
        });
        yield* fileSystem.writeFileString(`${root}/${file}`, `#!/bin/sh\necho ${file} "$@"\n`);
        yield* fileSystem.chmod(`${root}/${file}`, mode);
      }
      yield* fileSystem.makeDirectory(`${root}/target/subdir`);
      yield* fileSystem.symlink(`${root}/target/subdir`, `${root}/link`);
      const PATH = `${root}/stale:${root}/fresh`;

      const commands = {
        "enters the cwd": ChildProcess.make("pwd", ["-P"], { cwd: root }),
        "keeps argv": ChildProcess.make(
          "printf",
          ["%s\\n", "-n", "--", "a b", `it's "quoted"`, "$HOME", "; exit 3", "", "A=b"],
          { cwd: root },
        ),
        // dash would drop the exported function and add PWD and OLDPWD.
        "keeps the environment": ChildProcess.make("env", [], {
          cwd: root,
          env: { PATH: hostPath, A: "1", "BASH_FUNC_x%%": "() {  echo exported\n}" },
        }),
        "skips a non-executable PATH entry": ChildProcess.make("tool", [], { env: { PATH } }),
        "resolves `..` in PATH after a symlink": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/link/../bin` },
        }),
        "searches PATH relative to the cwd": ChildProcess.make("tool", [], {
          cwd: root,
          env: { PATH: "fresh" },
        }),
        "a command named -": ChildProcess.make("-", [], { cwd: root, env: { PATH } }),
        "a command containing =": ChildProcess.make("launch=stable", [], { env: { PATH } }),
        "shell mode": ChildProcess.make('pwd -P; echo "$0" "a  b"', [], { cwd: root, shell: true }),
        "a pipeline": ChildProcess.make("printf", ["a\\nb\\n"], { cwd: root }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("tail", ["-n", "1"])),
        ),
        "a missing command": ChildProcess.make("t3code-missing-command", ["--version"]),
        "a missing command in a cwd": ChildProcess.make("t3code-missing-command", [], {
          cwd: root,
        }),
        "a non-executable command": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/stale` },
        }),
        "a missing explicit path": ChildProcess.make("./missing", [], { cwd: root }),
        "a non-executable explicit path": ChildProcess.make(`${root}/stale/tool`, []),
        "a missing cwd": ChildProcess.make("true", [], { cwd: `${root}/missing` }),
        // The native check sees `missing`, although the path resolves to an existing directory.
        "a cwd through a missing directory": ChildProcess.make("true", [], {
          cwd: `${root}/missing/..`,
        }),
      };
      for (const [name, command] of Object.entries(commands)) {
        const native = yield* outcome(command).pipe(Effect.provide(NodeServices.layer));
        expect(yield* outcome(command).pipe(Effect.provide(wrapped)), name).toEqual(native);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("hands the native spawner only `env`, never a cwd or a command to look up", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const received: Array<ChildProcess.StandardCommand> = [];
      const record = (command: ChildProcess.Command): void => {
        if (command._tag === "StandardCommand") received.push(command);
        else [command.left, command.right].forEach(record);
      };
      const recording = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (native) =>
          ChildProcessSpawner.make((command) => {
            record(command);
            return native.spawn(command);
          }),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const commands = [
        ChildProcess.make("true", [], { cwd: directory }),
        ChildProcess.make("true", []),
        // An absolute path that exists on Linux and macOS alike.
        ChildProcess.make("/bin/sh", ["-c", ":"]),
        ChildProcess.make("t3code-missing-command", []),
        ChildProcess.make("true", [], { cwd: directory, shell: true }),
        ChildProcess.make("printf", ["a"], { cwd: directory }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("cat", [], { cwd: directory })),
        ),
      ];
      yield* Effect.forEach(commands, (command) =>
        ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.exitCode(command)).pipe(
          Effect.exit,
        ),
      ).pipe(Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provide(recording))));

      expect(received.map((command) => [command.command, command.options.cwd])).toEqual(
        Array.from({ length: 6 }, () => ["/usr/bin/env", undefined]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // A Mac without Apple's developer tools: `/usr/bin/git` only opens an install dialog and fails.
  it.live("never starts the git that only asks to install developer tools", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${root}/git`, "#!/bin/sh\necho own git\n");
      yield* fileSystem.chmod(`${root}/git`, 0o755);
      // A shell that points at an Xcode of its own would answer the question.
      vi.stubEnv("DEVELOPER_DIR", undefined);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const tools = "/Library/Developer/CommandLineTools";
      let installed = false;
      using _access = vi.spyOn(NodeFSP, "access").mockImplementation(async (path) => {
        const file = String(path);
        if (/xcode_select_link|Xcode\.app|CommandLineTools/.test(file)) {
          if (installed && file === tools) return;
        } else if (file === "/usr/bin/git" || NodeFS.existsSync(file)) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
      const started: Array<string> = [];
      const recording = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (native) =>
          ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") started.push(command.args.join(" "));
            return native.spawn(ChildProcess.make("true"));
          }),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const env = { PATH: "/usr/bin:/bin" };
      const git = [
        ChildProcess.make("git", ["config", "user.name"], { env }),
        ChildProcess.make("nice", ["-n", "15", "git", "status"], { env }),
        ChildProcess.make("/usr/bin/git", ["--version"]),
      ];
      yield* Effect.gen(function* () {
        for (const command of git)
          expect(yield* outcome(command)).toMatchObject({ reason: "NotFound" });
        expect(started).toEqual([]);

        const own = { env: { PATH: `${root}:/usr/bin:/bin` } };
        expect(yield* outcome(ChildProcess.make("git", ["--version"], own))).toEqual({
          output: "",
        });
        expect(started).toEqual(["-- git --version"]);

        // Installing the tools needs no restart.
        installed = true;
        for (const command of git) expect(yield* outcome(command)).toEqual({ output: "" });
        expect(started).toHaveLength(4);
      }).pipe(
        Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provide(recording))),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("checks at most two paths at once, however many directories hang", () =>
    Effect.gen(function* () {
      const allArrived = yield* Deferred.make<void>();
      let arrivals = 0;
      // Each spawn resolves its cwd, then starts its check within microtasks.
      const arrivalPath = Layer.effect(
        Path.Path,
        Effect.map(Path.Path, (path) => ({
          ...path,
          resolve: (...segments: ReadonlyArray<string>) => {
            if (++arrivals === 3) setImmediate(() => Deferred.doneUnsafe(allArrived, Effect.void));
            return path.resolve(...segments);
          },
        })),
      );
      const hung: Array<() => void> = [];
      let releasing = false;
      let running = 0;
      let mostRunning = 0;
      using _access = vi.spyOn(NodeFSP, "access").mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            mostRunning = Math.max(mostRunning, ++running);
            const fail = () => {
              running--;
              reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
            };
            if (releasing) fail();
            else hung.push(fail);
          }),
      );
      const spawns = yield* Effect.forEach(
        ["a", "b", "c"],
        (name) =>
          ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
            spawner.exitCode(ChildProcess.make("true", [], { cwd: `/t3code-hung/${name}` })),
          ).pipe(Effect.flip),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.provide(
          NonBlockingSpawner.layer.pipe(
            Layer.provide(arrivalPath),
            Layer.provide(NodeServices.layer),
          ),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(allArrived);
      expect(mostRunning).toBe(2);
      releasing = true;
      for (const fail of hung.splice(0)) fail();
      yield* Fiber.join(spawns);
      expect(mostRunning).toBe(2);
    }),
  );

  it.live("looks for a program first where it was last found", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spawn-found-" });
      const [first, second, third] = ["1", "2", "3"].map((name) => path.join(directory, name));
      for (const folder of [first!, second!, third!]) yield* fs.makeDirectory(folder);
      const install = (folder: string) =>
        fs
          .writeFileString(
            path.join(folder, "t3-hello"),
            `#!/bin/sh\necho ${path.basename(folder)}\n`,
          )
          .pipe(Effect.andThen(fs.chmod(path.join(folder, "t3-hello"), 0o755)));
      yield* install(third!);
      const run = Effect.suspend(() => {
        const looked = vi.mocked(NodeFSP.access).mock.calls.length;
        return outcome(
          ChildProcess.make("t3-hello", [], { env: { PATH: `${first}:${second}:${third}` } }),
        ).pipe(
          Effect.map((result) => ({
            ...result,
            looks: vi.mocked(NodeFSP.access).mock.calls.length - looked,
          })),
        );
      });

      expect(yield* run).toEqual({ output: "3\n", looks: 3 });
      expect(yield* run).toEqual({ output: "3\n", looks: 1 });
      // The child searches the PATH itself, so one that comes earlier runs from its first start on.
      yield* install(first!);
      expect(yield* run).toMatchObject({ output: "1\n" });
      yield* fs.remove(path.join(third!, "t3-hello"));
      expect(yield* run).toMatchObject({ output: "1\n" });
      yield* fs.remove(path.join(first!, "t3-hello"));
      expect(yield* run).toMatchObject({ reason: "NotFound" });
    }).pipe(Effect.scoped, Effect.provide(wrapped)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "starts programs in the same folder without a file thread, and still says what is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-spawn-again-" }),
        );
        const cwd = `${directory}/project`;
        yield* fs.makeDirectory(cwd);
        const command = ChildProcess.make("pwd", [], { cwd });
        const threadLooks = () => vi.mocked(NodeFSP.access).mock.calls.length;
        for (let before = -1; before !== threadLooks();) {
          before = threadLooks();
          expect(yield* outcome(command)).toEqual({ output: `${cwd}\n` });
        }
        // Many at once take no turns either.
        const before = threadLooks();
        const outcomes = yield* Effect.all(
          Array.from({ length: 8 }, () => outcome(command)),
          { concurrency: "unbounded" },
        );
        expect(outcomes).toEqual(Array.from({ length: 8 }, () => ({ output: `${cwd}\n` })));
        expect(threadLooks()).toBe(before);

        yield* fs.remove(cwd, { recursive: true });
        const native = yield* outcome(command).pipe(Effect.provide(NodeServices.layer));
        expect(yield* outcome(command)).toEqual(native);
        expect(native).toMatchObject({ reason: "NotFound" });
      }).pipe(Effect.scoped, Effect.provide(wrapped)),
  );
});
