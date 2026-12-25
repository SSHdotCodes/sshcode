// @effect-diagnostics nodeBuiltinImport:off -- Runs and deletes real program files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProgramReplaced from "./programReplaced.ts";

const programIn = Effect.gen(function* () {
  const folder = NodePath.join(
    yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
    "version-1",
  );
  NodeFS.mkdirSync(folder);
  const program = NodePath.join(folder, "codex");
  NodeFS.copyFileSync("/bin/sh", program);
  NodeFS.chmodSync(program, 0o755);
  return { folder, program };
});

it.effect.each([
  { how: "itself", launch: (program: string) => [program, "-c", "echo up; read x"] },
  {
    // npm's launcher stays, and runs the program as its child.
    how: "through a launcher",
    launch: (program: string) => ["/bin/sh", "-c", '"$0" -c "echo up; read x"; true', program],
  },
])("notices a deleted and a replaced program started $how", ({ launch }) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    for (const change of ["delete", "replace"] as const) {
      const { folder, program } = yield* programIn;
      const [command = program, ...args] = launch(program);
      const handle = yield* spawner.spawn(ChildProcess.make(command, args));
      yield* handle.stdout.pipe(Stream.take(1), Stream.runDrain);
      const replaced = yield* ProgramReplaced.make(handle.pid, "codex", spawner);
      expect(yield* replaced).toBe(false);
      if (change === "delete") NodeFS.rmSync(folder, { recursive: true });
      else {
        NodeFS.copyFileSync(program, `${program}.new`);
        NodeFS.renameSync(`${program}.new`, program);
      }
      expect(yield* replaced).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("asks macOS once for the running file, then only looks at that file", () =>
  Effect.gen(function* () {
    const { program } = yield* programIn;
    let asked = 0;
    const spawner = {
      string: () =>
        Effect.sync(() => {
          asked++;
          const { ino } = NodeFS.statSync(program);
          return `p7\nftxt\ni5\nn/usr/lib/dyld\nftxt\ni${ino}\nn${program}\nftxt\ni6\nn/usr/lib/other\n`;
        }),
    } as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"];
    const replaced = yield* ProgramReplaced.make(7, "codex", spawner);
    expect(yield* replaced).toBe(false);
    NodeFS.copyFileSync(program, `${program}.new`);
    NodeFS.renameSync(`${program}.new`, program);
    expect(yield* replaced).toBe(true);
    NodeFS.rmSync(program);
    expect(yield* replaced).toBe(true);
    expect(asked).toBe(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.provideService(HostProcess.Platform, "darwin"),
  ),
);
