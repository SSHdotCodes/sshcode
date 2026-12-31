import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useWatchedSignals } from "@t3tools/shared/testing/watchedSignals";
import { MonitorError } from "@t3tools/contracts";
import { linuxGroupStartTime } from "../process/processGroup.ts";
import * as DurableJobProcess from "./DurableJobProcess.ts";

import {
  completeUtf8Length,
  darwinDurableJobStartTime,
  parseDarwinDurableJobIdentity,
  resolveSpawnStartTime,
} from "./DurableJobProcess.ts";

it("rejects a reused macOS group id with the same start second", () => {
  const started = "Sat Dec  5 14:36:13 2026";
  const gate = "/tmp/home with spaces/jobs/monitor-one/start";
  const status = ` 174 Ss ${started}`;
  expect(
    darwinDurableJobStartTime(
      `${status} /bin/sh -c ... t3-durable-job ${gate} /tmp/exit\n`,
      174,
      gate,
    ),
  ).toBe(started);
  expect(
    darwinDurableJobStartTime(
      `${status} /bin/sh -c ... t3-durable-job /tmp/other/start /tmp/exit\n`,
      174,
      gate,
    ),
  ).toBeUndefined();
});

it("stops a log read before a UTF-8 character that isn't all written yet", () => {
  const text = Buffer.from("ok 🎉 ✓");
  // Every cut inside the emoji or the check mark backs up to the character's start.
  for (let cut = 0; cut <= text.length; cut++) {
    const kept = completeUtf8Length(text, cut);
    expect(text.subarray(0, kept).toString("utf8")).not.toContain("�");
    expect(cut - kept).toBeLessThan(4);
  }
  expect(completeUtf8Length(text, text.length)).toBe(text.length);
  expect(completeUtf8Length(Buffer.from("plain"), 5)).toBe(5);
  // "ok " + the emoji's first two bytes: only "ok " is whole.
  expect(completeUtf8Length(text, 5)).toBe(3);
});

it.live("names read and adoption failures instead of reporting a start failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-errors-" });
    const regularFile = `${directory}/file`;
    yield* fs.writeFileString(regularFile, "");
    const jobs = yield* DurableJobProcess.DurableJobProcess;
    const job = {
      pid: 2,
      startTime: "not-a-process",
      logPath: `${regularFile}/log`,
      exitPath: `${directory}/missing`,
      gatePath: `${regularFile}/start`,
      offset: 0,
      partial: "",
    };
    expect((yield* jobs.read(job).pipe(Effect.flip)).reason).toBe("read");
    expect((yield* jobs.tail(job).pipe(Effect.flip)).reason).toBe("read");
    expect((yield* jobs.release(job).pipe(Effect.flip)).reason).toBe("adopt");
  }).pipe(
    Effect.scoped,
    Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("a log's tail never starts inside a character", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-tail-" });
    const jobs = yield* DurableJobProcess.DurableJobProcess;
    const logPath = `${directory}/output.log`;
    const job = {
      pid: 2,
      startTime: "not-a-process",
      logPath,
      exitPath: `${directory}/exit`,
      gatePath: `${directory}/start`,
      offset: 0,
      partial: "",
    };
    for (const end of ["", "x", "xx", "xxx"]) {
      yield* fs.writeFileString(logPath, "🎉".repeat(1_000) + end);
      const tail = yield* jobs.tail(job);
      expect(tail).not.toContain("�");
      expect(tail.endsWith(`🎉${end}`)).toBe(true);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("goes on reading a log that was emptied while its job runs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-emptied-" });
    const jobs = yield* DurableJobProcess.DurableJobProcess;
    const logPath = `${directory}/output.log`;
    const job = {
      pid: 2,
      startTime: "not-a-process",
      logPath,
      exitPath: `${directory}/exit`,
      gatePath: `${directory}/start`,
      offset: 0,
      partial: "",
    };
    yield* fs.writeFileString(logPath, "step 1\nstep 2\nste");
    const { offset } = yield* jobs.read(job);
    yield* fs.writeFileString(logPath, "p 3\nstep 4\n");
    // What came before the cut ends there, so it is no part of the first new line.
    const read = yield* jobs.read({ ...job, offset, partial: "ste" });
    expect(read).toMatchObject({ output: "\np 3\nstep 4\n", offset: 11 });
    // A program that keeps its own place in the file leaves zero bytes up to it.
    yield* fs.writeFileString(logPath, `${"\0".repeat(20_000)}step 5\n`);
    expect((yield* jobs.read({ ...job, offset: 11 })).output).toBe("step 5\n");
    expect(yield* jobs.tail(job)).toBe("step 5\n");
  }).pipe(
    Effect.scoped,
    Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("names a process shutdown failure as stop", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-stop-error-" });
    const jobs = yield* DurableJobProcess.DurableJobProcess;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ready = `${directory}/ready`;
    expect(Number(yield* spawner.exitCode(ChildProcess.make("mkfifo", [ready])))).toBe(0);
    const job = yield* jobs.start({ directory, cwd: directory, command: "printf ready > ready" });
    yield* Effect.addFinalizer(() => jobs.stop(job).pipe(Effect.ignoreCause));
    yield* jobs.release(job);
    // The child command runs after the leader installs its TERM trap. Until then
    // stopping can succeed without reading the intentionally invalid receipt.
    expect(yield* fs.readFileString(ready)).toBe("ready");
    expect((yield* jobs.stop({ ...job, exitPath: directory }).pipe(Effect.flip)).reason).toBe(
      "stop",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("a temporary failure publishing the exit status retries only the receipt", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "job-exit-" });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    expect(Number(yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${base}/idle`])))).toBe(0);
    // Fail the first rename. Signal when the supervisor considers its work complete.
    yield* fs.writeFileString(
      `${base}/mv`,
      [
        "#!/bin/sh",
        "if [ ! -e refused ]; then touch refused; exit 1; fi",
        'exec /bin/mv "$@"',
      ].join("\n"),
      { mode: 0o700 },
    );
    yield* fs.writeFileString(
      `${base}/sleep`,
      ["#!/bin/sh", 'if [ "$1" = 3600 ]; then echo idle > idle; fi', 'exec /bin/sleep "$@"'].join(
        "\n",
      ),
      { mode: 0o700 },
    );
    yield* Effect.gen(function* () {
      const jobs = yield* DurableJobProcess.DurableJobProcess;
      const job = yield* jobs.start({
        directory: base,
        cwd: base,
        command: "echo once >> launches; exit 17",
      });
      yield* Effect.addFinalizer(() => jobs.stop(job).pipe(Effect.ignoreCause));
      yield* jobs.release(job);
      expect(yield* fs.readFileString(`${base}/idle`)).toBe("idle\n");
      expect(yield* fs.exists(`${base}/refused`)).toBe(true);
      expect((yield* jobs.read(job)).exitCode).toBe(17);
      expect(yield* fs.readFileString(`${base}/launches`)).toBe("once\n");
    }).pipe(
      Effect.provide(DurableJobProcess.layer),
      Effect.provideService(HostProcess.Environment, {
        PATH: `${base}:/bin:/usr/bin`,
        HOME: base,
        SHELL: "/bin/sh",
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a job ends when its folder, or everything above it, was deleted meanwhile", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "job-gone-" });
    // The supervisor's waits, shortened.
    yield* fs.writeFileString(`${base}/sleep`, "#!/bin/sh\nexec /bin/sleep 0.05\n", {
      mode: 0o700,
    });
    yield* Effect.gen(function* () {
      const jobs = yield* DurableJobProcess.DurableJobProcess;
      const round = Effect.fnUntraced(function* (deleted: string, exitCode: number | undefined) {
        const directory = `${base}/state/jobs/one`;
        yield* fs.remove(`${base}/go`, { force: true });
        const job = yield* jobs.start({
          directory,
          cwd: base,
          command: "echo once >> launches; while [ ! -e go ]; do sleep 1; done; exit 17",
        });
        yield* Effect.addFinalizer(() => jobs.stop(job).pipe(Effect.ignoreCause));
        yield* jobs.release(job);
        yield* jobs
          .read(job)
          .pipe(
            Effect.andThen(fs.exists(`${base}/launches`)),
            Effect.repeat({ until: (started) => started, schedule: Schedule.spaced("20 millis") }),
          );
        yield* fs.remove(`${base}/launches`);
        yield* fs.remove(`${base}/${deleted}`, { recursive: true });
        yield* fs.writeFileString(`${base}/go`, "");
        // What the monitor service waits for.
        const ended = yield* Effect.all({ read: jobs.read(job), alive: jobs.alive(job) }).pipe(
          Effect.repeat({
            until: ({ read, alive }) => read.exitCode !== undefined || !alive,
            schedule: Schedule.spaced("20 millis"),
          }),
        );
        expect(ended.read).toMatchObject({ end: true, exitCode });
        expect(yield* fs.exists(directory)).toBe(exitCode !== undefined);
        expect(yield* fs.exists(`${base}/launches`)).toBe(false);
      }, Effect.scoped);
      yield* round("state/jobs/one", 17);
      yield* round("state", undefined);
    }).pipe(
      Effect.provide(DurableJobProcess.layer),
      Effect.provideService(HostProcess.Environment, {
        PATH: `${base}:/bin:/usr/bin`,
        HOME: base,
        SHELL: "/bin/sh",
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// The terminal and every agent's shell are started without these too. One names the data folder
// of the running server: a command that starts a server of its own must not land on it.
it.live("a job runs without the settings and credentials of the server that started it", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "job-env-" });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    expect(Number(yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${base}/done`])))).toBe(0);
    yield* Effect.gen(function* () {
      const jobs = yield* DurableJobProcess.DurableJobProcess;
      const job = yield* jobs.start({
        directory: `${base}/job`,
        cwd: base,
        command: "env > seen; echo done > done",
      });
      yield* Effect.addFinalizer(() => jobs.stop(job).pipe(Effect.ignoreCause));
      yield* jobs.release(job);
      expect(yield* fs.readFileString(`${base}/done`)).toBe("done\n");
      const seen = (yield* fs.readFileString(`${base}/seen`)).split("\n");
      expect(seen.filter((line) => /^(?:T3CODE_|T3_|OWN_)/.test(line)).toSorted()).toEqual([
        "OWN_SETTING=kept",
      ]);
    }).pipe(
      Effect.provide(DurableJobProcess.layer),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/bin:/usr/bin",
        HOME: base,
        SHELL: "/bin/sh",
        OWN_SETTING: "kept",
        T3CODE_HOME: `${base}/live`,
        T3CODE_PORT: "1",
        T3CODE_DEV_AUTH_TOKEN: "made-up",
        T3CODE_OTLP_HEADERS: "authorization=made-up",
        T3_SERVICE_LAUNCHER_CONTEXT: "service",
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const watchSignals = useWatchedSignals();

// The group of process 1 is `kill(-1)`: every process of this user.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ends nothing for a job that names process 1",
  () =>
    Effect.gen(function* () {
      const signalled = watchSignals();
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-stop-first-" });
      const exitPath = `${directory}/exit`;
      yield* fs.writeFileString(exitPath, "0\n");
      const jobs = yield* DurableJobProcess.DurableJobProcess;
      const startTime = yield* Effect.promise(() => linuxGroupStartTime(1));
      yield* jobs
        .stop({
          pid: 1,
          startTime: startTime ?? "",
          logPath: `${directory}/output.log`,
          exitPath,
          gatePath: `${directory}/start`,
          offset: 0,
          partial: "",
        })
        .pipe(Effect.ignore);
      expect(signalled).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.each([
  ["read", "Could not read the monitor output or process state."],
  ["stop", "Could not stop the monitor command."],
  ["adopt", "Could not adopt the durable monitor command."],
  ["storage", "Could not save the monitor state."],
] as const)("reports the %s operation in the surfaced error", (reason, message) => {
  expect(new MonitorError({ reason }).message).toBe(message);
});

it("classifies transient macOS mid-exec ps output separately from missing processes", () => {
  const started = "Tue Dec 22 10:09:23 2026";
  const gate = "/tmp/jobs/monitor-one/start";
  expect(parseDarwinDurableJobIdentity(`63767 Rs   ${started}     (sh)\n`, 63767, gate)).toEqual({
    status: "transient",
  });
  expect(parseDarwinDurableJobIdentity(`63767 Rs   ${started}     (bash)\n`, 63767, gate)).toEqual({
    status: "transient",
  });
  expect(parseDarwinDurableJobIdentity(`63767 Zs   ${started}     (sh)\n`, 63767, gate)).toEqual({
    status: "missing",
  });
  expect(
    parseDarwinDurableJobIdentity(
      `63767 Ss   ${started} /bin/sh -c ... t3-durable-job ${gate} /tmp/exit\n`,
      63767,
      gate,
    ),
  ).toEqual({
    status: "matched",
    startTime: started,
  });
});

it.effect("retries transient spawn probes until argv appears and kills orphans on failure", () =>
  Effect.gen(function* () {
    let attempts = 0;
    let killed = 0;
    const startTime = yield* resolveSpawnStartTime(
      Effect.sync(() => {
        attempts += 1;
        return attempts < 3
          ? ({ status: "transient" } as const)
          : ({ status: "matched", startTime: "Tue Dec 22 10:09:23 2026" } as const);
      }),
      Effect.sync(() => {
        killed += 1;
      }),
      { maxAttempts: 5, retryDelay: "0 millis" },
    );
    expect(startTime).toBe("Tue Dec 22 10:09:23 2026");
    expect(attempts).toBe(3);
    expect(killed).toBe(0);

    // Exhausting transient retries kills the spawned orphan and fails with spawn.
    let exhaustedAttempts = 0;
    let exhaustedKills = 0;
    const exhaustedError = yield* resolveSpawnStartTime(
      Effect.sync(() => {
        exhaustedAttempts += 1;
        return { status: "transient" } as const;
      }),
      Effect.sync(() => {
        exhaustedKills += 1;
      }),
      { maxAttempts: 3, retryDelay: "0 millis" },
    ).pipe(Effect.flip);
    expect(exhaustedError.reason).toBe("spawn");
    expect(exhaustedAttempts).toBe(3);
    expect(exhaustedKills).toBe(1);

    // A missing process stops immediately without retrying and still cleans up.
    let missingAttempts = 0;
    let missingKills = 0;
    const missingError = yield* resolveSpawnStartTime(
      Effect.sync(() => {
        missingAttempts += 1;
        return { status: "missing" } as const;
      }),
      Effect.sync(() => {
        missingKills += 1;
      }),
      { maxAttempts: 5, retryDelay: "0 millis" },
    ).pipe(Effect.flip);
    expect(missingError.reason).toBe("spawn");
    expect(missingAttempts).toBe(1);
    expect(missingKills).toBe(1);
  }),
);

it.live("starts concurrent durable jobs reliably while macOS nice execs sh", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-concurrent-start-" });
    const jobs = yield* DurableJobProcess.DurableJobProcess;
    const started = yield* Effect.forEach(
      Array.from({ length: 12 }, (_, index) => index),
      (index) =>
        Effect.gen(function* () {
          const directory = `${baseDir}/job-${index}`;
          const job = yield* jobs.start({ directory, cwd: baseDir, command: "true" });
          yield* Effect.addFinalizer(() => jobs.stop(job).pipe(Effect.ignoreCause));
          return job;
        }),
      { concurrency: "unbounded" },
    );
    expect(started).toHaveLength(12);
    for (const job of started) {
      expect(yield* jobs.alive(job)).toBe(true);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
