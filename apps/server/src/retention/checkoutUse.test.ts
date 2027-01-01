// @effect-diagnostics nodeBuiltinImport:off -- Exercises real links and the mounts this computer has.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { scanFolderUse } from "./checkoutUse.ts";

const platform = HostProcess.Platform.defaultValue();
const io = <A>(run: () => Promise<A>) => Effect.promise(run);
const folder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "checkout-use-" }));
});

// `/dev` always has other file systems mounted in it. Only ever measured here, never removed.
it.effect.skipIf(platform !== "linux")("never enters a folder something is mounted in", () =>
  Effect.gen(function* () {
    expect(yield* scanFolderUse([{ directories: ["/dev"] }])).toEqual([
      "another folder is mounted in it",
    ]);
  }),
);

/** Runs programs with these arguments, one started after the other, until the scope closes. */
const start = (
  programs: ReadonlyArray<{ args: ReadonlyArray<string>; cwd: string; code?: string }>,
) =>
  Effect.forEach(
    programs,
    ({ args, cwd, code = "" }) =>
      Effect.acquireRelease(
        io(
          () =>
            new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
              const child = NodeChildProcess.spawn(
                process.execPath,
                ["-e", `${code}; console.log('ready'); setInterval(() => {}, 1000)`, "--", ...args],
                { cwd, stdio: ["ignore", "pipe", "inherit"] },
              );
              child.stdout!.once("data", () => resolve(child));
              child.once("error", reject);
            }),
        ),
        (child) => Effect.sync(() => child.kill("SIGKILL")),
      ),
    { discard: true },
  );
const IN_USE = "a running process uses it";
it.effect.skipIf(platform === "win32")(
  "sees a program that only its arguments lead to a folder",
  () =>
    Effect.gen(function* () {
      /** One case with folders of its own, so that one scan answers for all of them at once. */
      const place = Effect.gen(function* () {
        const base = yield* folder;
        const at = (name: string) => NodePath.join(base, name);
        const [ws, moved, other] = [1, 2, 3].map(() => `ws-${NodeCrypto.randomUUID()}`) as [
          string,
          string,
          string,
        ];
        yield* io(async () => {
          for (const name of [ws, other, "with", "sub"]) await NodeFSP.mkdir(at(name));
          await NodeFSP.symlink(at(ws), at("link"));
          await NodeFSP.symlink("link", at("again"));
          await NodeFSP.symlink(`../${ws}`, at("sub/link"));
        });
        return { base, at, ws, moved, other };
      });
      type Place = Effect.Success<typeof place>;
      type Programs = (place: Place) => Parameters<typeof start>[0];
      const cases: ReadonlyArray<readonly [name: string, programs: Programs]> = [
        ["a link", ({ at }) => [{ args: [at("link")], cwd: "/" }]],
        [
          "below a link to a link",
          ({ at }) => [{ args: [`${at("again")}/src/index.ts`], cwd: "/" }],
        ],
        ["a flag with a value", ({ at }) => [{ args: [`--root=${at("link")}`], cwd: "/" }]],
        ["a flag in one word", ({ at }) => [{ args: [`-I${at("link")}/include`], cwd: "/" }]],
        ["the same from its own folder", ({ base }) => [{ args: ["-I./link"], cwd: base }]],
        ["and without a dot", ({ base }) => [{ args: ["-Ilink"], cwd: base }]],
        ["a word in its own folder", ({ base }) => [{ args: ["link"], cwd: base }]],
        ["beside its own folder", ({ at }) => [{ args: ["../link/src"], cwd: at("with") }]],
        ["a line for a shell", ({ at }) => [{ args: [`cd ${at("link")} && sleep 60`], cwd: "/" }]],
        ["the same in quotes", ({ at }) => [{ args: [`cd '${at("link")}'; sleep 60`], cwd: "/" }]],
        [
          "JSON in JSON",
          ({ at }) => [{ args: [JSON.stringify([JSON.stringify({ cwd: at("link") })])], cwd: "/" }],
        ],
        [
          "the folder itself in it",
          ({ at, ws }) => [{ args: [JSON.stringify([JSON.stringify([at(ws)])])], cwd: "/" }],
        ],
        [
          "a folder it has left since",
          ({ base, ws }) => [{ args: [`${ws}/server.js`], cwd: base, code: "process.chdir('/')" }],
        ],
        [
          "up again from a folder that is not there",
          ({ base }) => [{ args: [`${base}/no/../sub/link`], cwd: "/" }],
        ],
        [
          "up again behind a link",
          ({ base }) => [{ args: [`${base}/sub/link/../link`], cwd: "/" }],
        ],
        // What one program names must not decide what is known about the next one's.
        [
          "after another that names a missing folder",
          ({ base, at }) => [
            { args: [`${base}/no/../sub/x`], cwd: "/" },
            { args: [at("sub/link")], cwd: "/" },
          ],
        ],
        [
          "before another that names a missing folder",
          ({ base, at }) => [
            { args: [at("sub/link")], cwd: "/" },
            { args: [`${base}/no/../sub/x`, `${base}/sub/link/../x`], cwd: "/" },
          ],
        ],
        // macOS finds it under any letter case.
        ...(platform === "darwin"
          ? [
              [
                "other letters",
                ({ at }: Place) => [{ args: [at("link").toUpperCase()], cwd: "/" }],
              ] as const,
            ]
          : []),
      ];
      const names = [...cases.map(([name]) => name), "nothing in it"];
      const places = yield* Effect.forEach(names, () => place);
      const programs = [
        ...cases.map(([, make]) => make),
        ({ base, at }: Place) => [
          { args: [at("with"), "--flag", "text / with // slashes", at("no")], cwd: base },
        ],
      ];
      // Arguments using the same working directory can be checked with a single program.
      const absolute: string[] = [];
      const relative = places.flatMap((own, index) =>
        programs[index]!(own).filter((program) => {
          if (program.cwd !== "/") return true;
          absolute.push(...program.args);
          return false;
        }),
      );
      const looks = Effect.scoped(
        start([{ args: absolute, cwd: "/" }, ...relative]).pipe(
          Effect.andThen(
            scanFolderUse(
              places.flatMap(({ at, ws, moved, other }) => [
                { directories: [at(ws), at(moved)] },
                { directories: [at(other)] },
              ]),
            ),
          ),
          Effect.map((uses) =>
            names.map((name, index) => [name, uses[index * 2], uses[index * 2 + 1]]),
          ),
        ),
      );
      const expected = [
        ...cases.map(([name]) => [name, IN_USE, null]),
        ["nothing in it", null, null],
      ];
      expect(yield* looks).toEqual(expected);
      // The folder was moved away for the last look, so the links lead nowhere now.
      yield* io(async () => {
        for (const { at, ws, moved } of places) await NodeFSP.rename(at(ws), at(moved));
      });
      expect(yield* looks).toEqual(expected);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const uid = process.getuid?.() ?? 0;
// Made up, since a real one would keep every checkout of this computer in place meanwhile.
it.effect.skipIf(platform !== "linux" || uid === 0)(
  "takes what it cannot look into as in use",
  () =>
    Effect.gen(function* () {
      const base = yield* folder;
      const ws = `ws-${NodeCrypto.randomUUID()}`;
      const closed = NodePath.join(base, "closed");
      const loop = NodePath.join(base, "loop");
      yield* Effect.acquireRelease(
        io(async () => {
          await NodeFSP.symlink(loop, loop);
          await NodeFSP.mkdir(closed, { mode: 0o000 });
        }),
        () => io(() => NodeFSP.chmod(closed, 0o700)),
      );
      interface Made {
        readonly name?: string;
        readonly args?: ReadonlyArray<string>;
        readonly cwd?: string;
        readonly user?: number;
        readonly hidden?: boolean;
        readonly hiddenStatus?: boolean;
        readonly ended?: boolean;
        readonly mounts?: string;
        readonly exe?: string;
      }
      const answer = Effect.fnUntraced(function* (made: Made, index: number) {
        const proc = NodePath.join(base, `proc-${index}`);
        const own = NodePath.join(proc, "7");
        const fds = NodePath.join(own, "fd");
        yield* Effect.acquireRelease(
          io(async () => {
            await NodeFSP.mkdir(fds, { recursive: true });
            const user = made.user ?? uid;
            const files = {
              "../stat": "cpu 1\nbtime 1\n",
              status: `Name:\t${made.name ?? "tool"}\nUid:\t${user}\t${user}\t${user}\t${user}\n${made.ended ? "" : "VmSize:\t9 kB\n"}Threads:\t1\n`,
              cmdline: (made.args ?? ["tool"]).join("\0"),
              stat: "7 (tool) S 1",
              maps: "",
              mountinfo: made.mounts ?? "",
            };
            for (const [name, text] of Object.entries(files))
              await NodeFSP.writeFile(NodePath.join(own, name), text);
            await NodeFSP.symlink(made.cwd ?? "/", NodePath.join(own, "cwd"));
            if (made.exe) await NodeFSP.symlink(made.exe, NodePath.join(own, "exe"));
            await NodeFSP.mkdir(NodePath.join(proc, "8"));
            await NodeFSP.writeFile(
              NodePath.join(proc, "8/status"),
              `Name:\tserver\nUid:\t${uid}\nVmSize:\t9 kB\nThreads:\t1\n`,
            );
            if (made.hidden) await NodeFSP.chmod(fds, 0o000);
            if (made.hiddenStatus) await NodeFSP.chmod(NodePath.join(own, "status"), 0o000);
          }),
          () => io(() => NodeFSP.chmod(fds, 0o700)),
        );
        const query = { directories: [NodePath.join(base, ws)] };
        return (yield* scanFolderUse([query], proc))[0];
      });
      const cases: ReadonlyArray<readonly [Made, string | null]> = [
        [{}, null],
        [{ hidden: true }, "a running process cannot be looked into (tool)"],
        [{ hiddenStatus: true }, "a running process cannot be looked into (unknown)"],
        [
          { hidden: true, args: ["tool", "--type=worker"] },
          "a running process cannot be looked into (tool)",
        ],
        // These hide on every computer, for as long as it runs.
        [{ hidden: true, name: "ssh-agent" }, null],
        [{ hidden: true, name: "electron", args: ["/x/electron --type=renderer --lang=en"] }, null],
        [{ hidden: true, name: "headless_shell", args: ["/x/headless_shell --type=zygote"] }, null],
        [{ hidden: true, user: uid + 1 }, null],
        [{ hidden: true, ended: true }, null],
        [{ args: ["run", `${closed}/link`] }, "a running process cannot be looked into (run)"],
        [{ args: ["run", `${loop}/x`] }, "a running process cannot be looked into (run)"],
        [{ args: [], cwd: NodePath.join(base, ws, "src") }, IN_USE],
        // As in a box that has the folder under a name of its own.
        [{ cwd: "/w", mounts: `9 8 0:1 ${base}/${ws} /w rw - ext4 /dev/x rw\n` }, IN_USE],
      ];
      expect(
        yield* Effect.forEach(cases, ([made], index) => answer(made, index), {
          concurrency: 2,
        }),
      ).toEqual(cases.map(([, expected]) => expected));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** What Electron's own `node:fs` does with a path to an archive that is not there. */
const ELECTRON_FS = `
const fs = require("node:fs");
const refuse = (original) => (file, ...rest) => {
  if (!process.noAsar && /\\.asar(?:\\/|$)/.test(String(file))) throw new Error("Invalid package " + file);
  return original(file, ...rest);
};
const native = refuse(fs.realpathSync.native);
fs.realpathSync = Object.assign(refuse(fs.realpathSync), { native });
fs.lstatSync = refuse(fs.lstatSync);
fs.readlinkSync = refuse(fs.readlinkSync);
`;
const scanWithPreload = (script: string) =>
  Effect.gen(function* () {
    const root = yield* folder;
    const module = new URL("./checkoutUse.ts", import.meta.url).href;
    const answer = yield* io(async () => {
      const preload = NodePath.join(root, "scan.cjs");
      await NodeFSP.writeFile(preload, script);
      const code = `Promise.all([import("effect/Effect"), import(${JSON.stringify(module)})]).then(([Effect, { scanFolderUse }]) =>
        Effect.runPromise(scanFolderUse([{ directories: ["/" + crypto.randomUUID()] }]))).then((answer) => console.log(JSON.stringify(answer)));`;
      return await new Promise<string>((resolve, reject) =>
        NodeChildProcess.execFile(
          process.execPath,
          [
            "--require",
            preload,
            "-e",
            code,
            "--",
            "--app-path=/Applications/Example.app/Contents/Resources/app.asar",
          ],
          { cwd: import.meta.dirname, encoding: "utf8" },
          (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
        ),
      );
    });
    return JSON.parse(answer) as ReadonlyArray<string | null>;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.skipIf(platform === "win32")("looks into programs that name an app archive", () =>
  Effect.gen(function* () {
    expect(yield* scanWithPreload(ELECTRON_FS)).toEqual([null]);
  }),
);

it.effect.skipIf(platform !== "darwin")(
  "a command that exits between ps and lsof does not block cleanup, but an unreadable live one does",
  () =>
    Effect.gen(function* () {
      const scan = (alive: boolean) =>
        scanWithPreload(`
const cp = require("node:child_process");
const run = cp.execFileSync;
process.kill = () => { throw new Error("Unexpected signal"); };
cp.execFileSync = (file, args, ...rest) => {
  const self = process.pid;
  const uid = process.getuid();
  if (file === "/bin/ps") {
    if (args.includes("pid=")) return self + "\\n" + (${alive} ? "4194300\\n" : "");
    return self + " " + uid + " S server\\n4194300 " + uid + " S job\\n";
  }
  if (file === "/usr/sbin/lsof") return "p" + self + "\\nfcwd\\nn/\\nftxt\\nn/usr/bin/node\\n";
  return run(file, args, ...rest);
};
`);
      expect(yield* scan(false)).toEqual([null]);
      expect(yield* scan(true)).toEqual(["a running process cannot be looked into (job)"]);
    }),
);
