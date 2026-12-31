// @effect-diagnostics nodeBuiltinImport:off -- real process and filesystem milestones verify restart survival.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it as one } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { processEnds } from "@t3tools/shared/testing/processEnds";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { linuxGroupStartTime } from "../process/processGroup.ts";
import * as DurableJobProcess from "./DurableJobProcess.ts";
import * as MonitorService from "./MonitorService.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";

const it = sideBySide(one);

const threadId = ThreadId.make("thread:durable-test");
const input = {
  threadId,
  cwd: process.cwd(),
  requestNamespace: "durable-test",
  description: "Build",
  durable: true,
};
const decodeJob = Schema.decodeUnknownEffect(DurableJobProcess.DurableJob);
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const serverRun = <A, E>(
  base: string,
  body: (service: MonitorService.MonitorService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(MonitorService.MonitorService, body).pipe(
    Effect.scoped,
    Effect.provide(
      MonitorService.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), base)),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
/** Gives the app's limits of ten seconds and more far longer: a busy computer can stall a test that long. */
const patiently = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Clock.clockWith(Effect.succeed), (clock) =>
    Effect.provideService(
      effect,
      Clock.Clock,
      Object.assign(Object.create(clock) as Clock.Clock, {
        sleep: (duration: Duration.Duration) =>
          clock.sleep(Duration.toSeconds(duration) < 10 ? duration : Duration.times(duration, 10)),
      }),
    ),
  );
const nextEvent = (service: MonitorService.MonitorService["Service"]) =>
  service.events.pipe(
    Stream.take(1),
    Stream.runCollect,
    Effect.map((events) => events[0]!),
  );
const fileExists = (path: string) =>
  Effect.promise(() =>
    NodeFSP.access(path).then(
      () => true,
      () => false,
    ),
  );
const watchFile = (path: string) =>
  Effect.callback<void>((resume) => {
    let closed = false;
    const check = () => {
      void NodeFSP.access(path).then(
        () => {
          if (!closed) resume(Effect.void);
        },
        () => undefined,
      );
    };
    const watcher = NodeFS.watch(NodePath.dirname(path), check);
    check();
    return Effect.sync(() => {
      closed = true;
      watcher.close();
    });
  });
// The watch alone hung this file for its whole two minutes when macOS delivered the event
// late or not at all (a loaded fseventsd), so the file is also looked for directly.
const waitFile = (path: string) =>
  Effect.raceFirst(
    watchFile(path),
    fileExists(path).pipe(
      Effect.repeat({ until: (exists) => exists, schedule: Schedule.spaced("100 millis") }),
      Effect.asVoid,
    ),
  );
/**
 * A job that notes a TERM and then does `afterwards` again and again. No shell: the Mac's loses
 * about one TERM in 5,000 that comes while it starts a program, and the test would wait for good.
 */
const termJob = (...afterwards: ReadonlyArray<string>) =>
  [
    'import * as fs from "node:fs";',
    'process.on("SIGTERM", () => {',
    'fs.writeFileSync("term", "term");',
    `setInterval(() => { ${afterwards.join(" ")} }, 20);`,
    "});",
    "setInterval(() => {}, 1_000_000);",
    'fs.writeFileSync("ready", "ready");',
  ].join("\n");
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "durable-job-" });
  const processes = yield* DurableJobProcess.DurableJobProcess;
  const saved = Effect.gen(function* () {
    const journal = JSON.parse(yield* fs.readFileString(`${base}/userdata/monitors.json`)) as {
      monitors: Array<{ job: unknown }>;
    };
    return yield* decodeJob(journal.monitors[0]!.job);
  });
  // Even a failed assertion must not leave the test's own detached job running.
  yield* Effect.addFinalizer(() => saved.pipe(Effect.flatMap(processes.stop), Effect.ignoreCause));
  return { fs, base, saved, processes };
});
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    return yield* effect;
  }).pipe(
    Effect.scoped,
    Effect.provide(DurableJobProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );

describe("durable monitors", () => {
  it.live("retains old job logs when the durable journal cannot be decoded", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs } = yield* fixture;
        const directory = `${base}/userdata/jobs/monitor-00000000-0000-0000-0000-000000000000`;
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(`${directory}/output.log`, "recoverable output");
        yield* fs.writeFileString(`${directory}/exit`, "0\n");
        yield* fs.utimes(`${directory}/exit`, 0, 0);
        yield* fs.writeFileString(`${base}/userdata/monitors.json`, "unreadable journal");
        yield* serverRun(base, () =>
          Effect.gen(function* () {
            expect(yield* fs.readFileString(`${directory}/output.log`)).toBe("recoverable output");
          }),
        );
      }),
    ),
  );

  it.live(
    "starts new monitors after a journal that cannot be decoded, and keeps that journal",
    () =>
      provide(
        Effect.gen(function* () {
          const { base, fs } = yield* fixture;
          const userdata = `${base}/userdata`;
          yield* fs.makeDirectory(userdata, { recursive: true });
          yield* fs.writeFileString(`${userdata}/monitors.json`, "unreadable journal");
          yield* serverRun(base, (service) =>
            Effect.gen(function* () {
              yield* service.start({ ...input, command: "echo works" });
              const event = yield* nextEvent(service);
              expect(event.notification.outcome).toBe("completed");
              yield* service.acknowledge(event);
            }),
          );
          const kept = (yield* fs.readDirectory(userdata)).filter((name) =>
            name.startsWith("monitors.json.unreadable-"),
          );
          expect(kept).toHaveLength(1);
          expect(yield* fs.readFileString(`${userdata}/${kept[0]}`)).toBe("unreadable journal");
        }),
      ),
  );

  it.live("expires a delivered completed job after seven days when the server next opens", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs } = yield* fixture;
        let logPath = "";
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            const result = yield* service.start({ ...input, command: "echo completed" });
            logPath = result.logPath!;
            const event = yield* nextEvent(service);
            yield* service.acknowledge(event);
            const marker = NodePath.join(NodePath.dirname(logPath), ".delivered.json");
            expect(yield* fs.exists(marker)).toBe(true);
            yield* fs.writeFileString(marker, JSON.stringify({ version: 1, deliveredAt: 0 }));
            expect(yield* fs.readFileString(logPath)).toBe("completed\n");
          }),
        );
        yield* serverRun(base, () =>
          Effect.gen(function* () {
            expect(yield* fs.exists(NodePath.dirname(logPath))).toBe(false);
          }),
        );
      }),
    ),
  );

  // Only Linux names a process group it did not start itself.
  const onLinux = HostProcess.Platform.defaultValue() === "linux";
  describe.runIf(onLinux)("a command its agent started, taken on before a planned restart", () => {
    /** Claude Code's way: its own group, output and errors in one file. */
    const agentCommand = (base: string, command: string) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          await NodeFSP.mkdir(`${base}/agent`, { recursive: true });
          const output = `${base}/agent/task.output`;
          await NodeFSP.writeFile(output, "seen before\n");
          const file = await NodeFSP.open(output, "a");
          const child = NodeChildProcess.spawn("sh", ["-c", command], {
            cwd: base,
            detached: true,
            stdio: ["ignore", file.fd, file.fd],
          });
          await file.close();
          const group = NodeFS.existsSync("/proc/self/stat")
            ? await linuxGroupStartTime(child.pid!)
            : undefined;
          return { child, pid: child.pid!, output, startTime: Number(group?.split(":")[1] ?? 0) };
        }),
        ({ child }) =>
          Effect.promise(async () => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const ended = new Promise((resolve) => child.once("exit", resolve));
            child.kill("SIGKILL");
            await ended;
          }),
      );
    const adoptedBy = (
      base: string,
      { pid, output, startTime }: { pid: number; output: string; startTime: number },
    ) =>
      serverRun(base, (service) =>
        service.adopt!({
          threadId,
          command: "sh train.sh",
          description: "Train",
          cwd: base,
          startedAt: 1_000,
          pid,
          startTime,
          output,
          adoptedFrom: ["item"],
        }),
      );

    it.live(
      "is followed by the next server, even without the agent's file, and wakes at its end",
      () =>
        provide(
          Effect.gen(function* () {
            const { base, fs } = yield* fixture;
            const command = yield* agentCommand(
              base,
              "while [ ! -e go ]; do sleep 0.05; done; echo epoch 2; exit 3",
            );
            const monitorId = yield* adoptedBy(base, command);
            yield* fs.remove(`${base}/agent`, { recursive: true });
            yield* serverRun(base, (service) =>
              Effect.gen(function* () {
                yield* service.recover(() => Effect.succeed("ok"));
                expect(yield* service.list(threadId)).toMatchObject([
                  {
                    monitorId,
                    description: "Train",
                    startedAt: 1_000,
                    durable: true,
                    adoptedFrom: ["item"],
                  },
                ]);
                yield* fs.writeFileString(`${base}/go`, "");
                const event = yield* nextEvent(service);
                expect(event.notification).toMatchObject({
                  summary: "Train: ended (exit code unknown)",
                  outcome: "completed",
                });
                expect(event.notification.detail).toContain("epoch 2");
                yield* service.acknowledge(event);
                expect(yield* service.list(threadId)).toEqual([]);
              }),
            );
          }),
        ),
    );

    it.live.each(["stop", "stopThread", "denied"] as const)("ends with its chat (%s)", (how) =>
      provide(
        Effect.gen(function* () {
          const { base } = yield* fixture;
          const command = yield* agentCommand(base, "sleep 600 & wait");
          const ended = processEnds(command.pid);
          const monitorId = yield* adoptedBy(base, command);
          expect(command.child.exitCode).toBeNull();
          yield* serverRun(base, (service) =>
            Effect.gen(function* () {
              yield* service.recover(() => Effect.succeed(how === "denied" ? "denied" : "ok"));
              if (how === "stop") expect(yield* service.stop(threadId, monitorId)).toBe(true);
              if (how === "stopThread") yield* service.stopThread(threadId);
              yield* Effect.promise(() => ended);
            }),
          );
        }),
      ),
    );

    it.live.each([false, true])(
      "finishes a crash during adoption once, before the agent resumes (log removed: %s)",
      (removed) =>
        provide(
          Effect.gen(function* () {
            if ((yield* HostProcess.Platform) !== "linux") return;
            const { base, fs } = yield* fixture;
            const { pid, startTime, output } = yield* agentCommand(base, "exec sleep 600");
            if (removed) yield* fs.remove(output);
            const adoption = {
              pid,
              startTime,
              output,
              cwd: base,
              startedAt: 1_000,
              description: "Train",
              adoptedFrom: ["item"],
            };
            const open = serverRun(base, (service) => service.list(threadId)).pipe(
              Effect.provideService(AgentScope, {
                ...AgentScope.defaultValue(),
                left: Effect.succeed([{ threadId, adopting: [adoption] }]),
              }),
            );
            // The scope is durable already. A failed monitor journal write must not
            // tell the agent that nothing is running.
            const blocked = `${base}/userdata/monitors.json.partial`;
            yield* fs.makeDirectory(blocked, { recursive: true });
            expect(yield* open).toHaveLength(1);
            yield* fs.remove(blocked, { recursive: true });
            const recovered = yield* open;
            expect(recovered).toMatchObject([
              { description: "Train", adoptedFrom: ["item"], durable: true },
            ]);
            expect(yield* open).toEqual(recovered);
          }),
        ),
    );

    it.live(
      "keeps a recorded shell when the monitor journal cannot be written during shutdown",
      () =>
        provide(
          Effect.gen(function* () {
            if ((yield* HostProcess.Platform) !== "linux") return;
            const { base, fs } = yield* fixture;
            const { pid, startTime, output } = yield* agentCommand(base, "exec sleep 600");
            const adoption = {
              pid,
              startTime,
              output,
              cwd: base,
              startedAt: 1_000,
              description: "Train",
              adoptedFrom: ["item"],
            };
            let leaving = false;
            const scope = {
              ...AgentScope.defaultValue(),
              left: Effect.sync(() => (leaving ? [{ threadId, adopting: [adoption] }] : [])),
            };
            const blocked = `${base}/userdata/monitors.json.partial`;
            yield* fs.makeDirectory(blocked, { recursive: true });
            yield* serverRun(base, (service) =>
              Effect.gen(function* () {
                // The scope was saved after server startup, just before adoption.
                leaving = true;
                const id = yield* service.adopt!({ ...adoption, threadId, command: "sleep 600" });
                expect(yield* service.list(threadId)).toMatchObject([{ monitorId: id }]);
              }),
            ).pipe(Effect.provideService(AgentScope, scope));
            yield* fs.remove(blocked, { recursive: true });
            const reopened = yield* serverRun(base, (service) => service.list(threadId)).pipe(
              Effect.provideService(AgentScope, scope),
            );
            expect(reopened).toMatchObject([{ description: "Train", adoptedFrom: ["item"] }]);
          }),
        ),
    );

    it.live("can follow an agent's group without writing a supervisor gate", () =>
      provide(
        Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "linux") return;
          const { base, fs, saved } = yield* fixture;
          const command = yield* agentCommand(base, "exec sleep 600");
          yield* adoptedBy(base, command);
          // Losing the job directory must not strand a command in recovery.
          yield* fs.remove(NodePath.dirname((yield* saved).logPath), { recursive: true });
          yield* serverRun(base, (service) =>
            Effect.gen(function* () {
              yield* service.recover(() => Effect.succeed("ok"));
              const active = yield* service.list(threadId);
              expect(active).toHaveLength(1);
              expect(active[0]?.state).not.toBe("recovering");
            }),
          );
        }),
      ),
    );

    it.live("never takes on a different group that reused the pid during shutdown", () =>
      provide(
        Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "linux") return;
          const { base, fs } = yield* fixture;
          const command = yield* agentCommand(base, "exec sleep 600");
          const earlier = { ...command, startTime: command.startTime - 1 };
          expect((yield* Effect.flip(adoptedBy(base, earlier))).reason).toBe("adopt");
          expect(yield* fs.exists(`${base}/userdata/jobs`)).toBe(false);
          expect(command.child.exitCode).toBeNull();
        }),
      ),
    );

    it.live("Stop reaches a worker that ignores TERM after the adopted shell exits", () =>
      provide(
        Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "linux") return;
          const { base, fs } = yield* fixture;
          const command = yield* agentCommand(
            base,
            `(trap '' TERM; touch ready; exec sleep 120) & echo "$!" > child; wait`,
          );
          yield* waitFile(`${base}/ready`);
          const child = Number(yield* fs.readFileString(`${base}/child`));
          expect(child).toBeGreaterThan(1);
          const started = yield* Effect.promise(() => linuxGroupStartTime(child, command.pid));
          expect(started).toBeDefined();
          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              if (started && (await linuxGroupStartTime(child, command.pid)) === started)
                process.kill(child, "SIGKILL");
            }),
          );
          const id = yield* adoptedBy(base, command);
          yield* serverRun(base, (service) => service.stop(threadId, id));
          expect(yield* Effect.promise(() => processEnds(child))).toBe(true);
        }),
      ),
    );

    it.live("is refused once it has ended", () =>
      provide(
        Effect.gen(function* () {
          const { base, fs } = yield* fixture;
          const command = yield* agentCommand(base, "true");
          yield* Effect.promise(() => processEnds(command.pid));
          expect((yield* Effect.flip(adoptedBy(base, command))).reason).toBe("adopt");
          expect(yield* fs.exists(`${base}/userdata/jobs`)).toBe(false);
        }),
      ),
    );
  });

  it.live("keeps a finished job's full log after delivering its bounded result", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            const result = yield* service.start({
              ...input,
              command:
                "echo first-line; i=0; while [ $i -lt 1000 ]; do echo output-line-$i; i=$((i+1)); done; echo final-result",
            });
            const event = yield* nextEvent(service);
            expect(event.notification.outcome).toBe("completed");
            expect(event.notification.detail).toContain(`Log: ${result.logPath}`);
            expect(event.notification.detail).toContain("final-result");
            expect(event.notification.detail).not.toContain("first-line");
            expect(Buffer.byteLength(event.notification.detail!)).toBeLessThan(2_000);
            yield* service.acknowledge(event);
            expect(yield* service.list(threadId)).toEqual([]);
            const log = yield* fs.readFileString(result.logPath!);
            expect(log).toContain("first-line");
            expect(log).toContain("output-line-999");
            expect(log).toContain("final-result");
          }),
        );
      }),
    ),
  );

  it.live("appends stdout and stderr and wakes once on exit with a compact tail", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            const result = yield* service.start({
              ...input,
              command: "printf 'hello\\n'; printf 'problem\\n' >&2; exit 7",
            });
            expect(result.logPath).toContain("/jobs/monitor-");
            const event = yield* nextEvent(service);
            yield* service.acknowledge(event);
            expect(event.notification.summary).toBe("Build: exited with code 7");
            expect(event.notification.outcome).toBe("failed");
            expect(event.notification.detail).toContain("hello\nproblem");
            expect(yield* fs.readFileString(result.logPath!)).toBe("hello\nproblem\n");
            expect(yield* service.list(threadId)).toEqual([]);
            expect(
              JSON.parse(yield* fs.readFileString(`${base}/userdata/monitors.json`)).monitors,
            ).toEqual([]);
          }),
        );
      }),
    ),
  );

  it.live("filters wake lines and never stops a job for output volume", () =>
    provide(
      Effect.gen(function* () {
        const { base, saved, processes, fs } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            const result = yield* service.start({
              ...input,
              wakeOn: "^ready",
              command:
                "i=0; while [ $i -lt 20000 ]; do printf '%080d\\n' 0; i=$((i+1)); done; echo ready; echo ready-again; sleep 600",
            });
            const event = yield* nextEvent(service);
            expect(event.notification.summary).toBe("Build: output");
            expect(event.notification.detail).toBe("ready\nready-again");
            expect(yield* processes.alive(yield* saved)).toBe(true);
            expect(Number((yield* fs.stat(result.logPath!)).size)).toBeGreaterThan(1_048_576);
            expect(yield* service.stop(threadId, result.monitorId)).toBe(true);
            const stopped = yield* nextEvent(service);
            yield* service.acknowledge(stopped);
            expect(stopped.notification.outcome).toBe("cancelled");
            expect(stopped.notification.detail!.length).toBeLessThan(2_000);
          }),
        );
      }),
    ),
  );

  it.live.each([true, false])(
    "wakes for a coloured line, told without its colours (durable: %s)",
    (durable) =>
      provide(
        Effect.gen(function* () {
          const { base } = yield* fixture;
          yield* serverRun(base, (service) =>
            Effect.gen(function* () {
              const result = yield* service.start({
                ...input,
                durable,
                wakeOn: "^ERROR: 3 tests failed$",
                // The end is what `tput sgr0` prints.
                command:
                  "printf '\\033[31mERROR\\033[0m: \\033[1m3 tests failed\\033(B\\033[m\\n'; sleep 600",
              });
              const event = yield* nextEvent(service);
              expect(event.notification.detail).toBe("ERROR: 3 tests failed");
              yield* service.stop(threadId, result.monitorId);
              const stopped = yield* nextEvent(service);
              expect(stopped.notification.detail).toContain("ERROR: 3 tests failed\n");
              yield* service.acknowledge(stopped);
            }),
          );
        }),
      ),
  );

  it.live.each([
    { durable: true, to: "" },
    { durable: false, to: "" },
    { durable: false, to: " >&2" },
  ])("wakes for what stands at the end of a very long line ($durable$to)", ({ durable, to }) =>
    provide(
      Effect.gen(function* () {
        const { base } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            // An API's whole answer in one line, as curl prints it.
            const result = yield* service.start({
              ...input,
              durable,
              wakeOn: '"status":"completed"',
              command: `printf '{"jobs":"%030000d","status":"completed"}\\n' 7${to}; sleep 600`,
            });
            const event = yield* nextEvent(service);
            expect(event.notification.summary).toBe(`${input.description}: output`);
            // The line can come in two pieces: the second one is then short enough to show whole.
            expect(event.notification.detail).toMatch(/^…?0+7","status":"completed"\}$/);
            yield* service.stop(threadId, result.monitorId);
            yield* service.acknowledge(yield* nextEvent(service));
          }),
        );
      }),
    ),
  );

  it.live("wakes for a line printed behind a progress bar, and shows that line", () =>
    provide(
      Effect.gen(function* () {
        const { base } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            // Python's print writes behind the bar that tqdm keeps redrawing with \r.
            const bar = `i=0; while [ $i -lt 200 ]; do printf '\\r%3d/200 [##########          ] 12.3 it/s, training' $i; i=$((i+1)); done`;
            const result = yield* service.start({
              ...input,
              wakeOn: "step 100",
              command: `${bar}; echo ' step 100 loss 0.31'; ${bar}; sleep 600`,
            });
            const event = yield* nextEvent(service);
            expect(event.notification.detail).toBe(
              "199/200 [##########          ] 12.3 it/s, training step 100 loss 0.31",
            );
            yield* service.stop(threadId, result.monitorId);
            // The second bar alone is longer than the tail; its last state is all that counts.
            const stopped = yield* nextEvent(service);
            expect(stopped.notification.detail).toContain(
              "training step 100 loss 0.31\n199/200 [##########          ] 12.3 it/s, training",
            );
            yield* service.acknowledge(stopped);
          }),
        );
      }),
    ),
  );

  it.live(
    "shutdown leaves the group alive; adoption follows the same job without replay or relaunch",
    () =>
      provide(
        Effect.gen(function* () {
          const { base, saved, processes, fs } = yield* fixture;
          const fifo = `${base}/continue`;
          yield* Effect.promise(() => execFile("/usr/bin/mkfifo", [fifo]));
          const command = `echo launch >> '${base}/launches'; echo ready; read x < '${fifo}'; echo after; sleep 600`;
          const first = yield* serverRun(base, (service) =>
            Effect.gen(function* () {
              const result = yield* service.start({
                ...input,
                command,
                wakeOn: "ready|after",
                clientRequestId: "one",
              });
              const event = yield* nextEvent(service);
              expect(event.notification.detail).toBe("ready");
              yield* service.acknowledge(event);
              return result;
            }),
          );
          const job = yield* saved;
          expect(yield* processes.alive(job)).toBe(true);
          yield* serverRun(base, (service) =>
            Effect.gen(function* () {
              expect(service.hasOpenWork(threadId)).toBe(true);
              expect((yield* service.list(threadId))[0]?.monitorId).toBe(first.monitorId);
              yield* service.recover(() => Effect.succeed("ok"));
              yield* service.recover(() => Effect.succeed("ok"));
              expect((yield* service.list(threadId))[0]).toMatchObject({
                ...first,
                durable: true,
                timeoutMs: null,
              });
              expect(
                yield* service.start({
                  ...input,
                  command,
                  wakeOn: "ready|after",
                  clientRequestId: "one",
                }),
              ).toEqual(first);
              yield* Effect.promise(() => NodeFSP.writeFile(fifo, "continue\n"));
              const event = yield* nextEvent(service);
              expect(event.notification.detail).toBe("after");
              expect(yield* fs.readFileString(`${base}/launches`)).toBe("launch\n");
              expect((yield* saved).pid).toBe(job.pid);
              yield* service.stopThread(threadId);
              expect(yield* processes.alive(job)).toBe(false);
              expect(service.canDeliver(yield* nextEvent(service))).toBe(false);
            }),
          );
        }),
      ),
  );

  it.live("replays an unacknowledged match with its original sequence after adoption", () =>
    provide(
      Effect.gen(function* () {
        const { base } = yield* fixture;
        const fifo = `${base}/finish`;
        yield* Effect.promise(() => execFile("/usr/bin/mkfifo", [fifo]));
        const original = yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.start({
              ...input,
              command: `echo ready; read x < '${fifo}'; exit 0`,
              wakeOn: "^ready",
            });
            const event = yield* nextEvent(service);
            expect(event.notification.detail).toBe("ready");
            return event;
          }),
        );
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            // Let the process exit so the stream yields a result even if it lost the match.
            yield* Effect.promise(() => NodeFSP.writeFile(fifo, "finish\n"));
            const replayed = yield* nextEvent(service);
            expect(replayed).toEqual(original);
            yield* service.acknowledge(replayed);
            yield* service.acknowledge(yield* nextEvent(service));
          }),
        );
      }),
    ),
  );

  it.live("an exit while the server is down produces one exit wake and is never relaunched", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs, saved } = yield* fixture;
        const fifo = `${base}/continue`;
        yield* Effect.promise(() => execFile("/usr/bin/mkfifo", [fifo]));
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.start({
              ...input,
              wakeOn: "ready",
              command: `echo launch >> '${base}/launches'; echo ready; read x < '${fifo}'; echo finished; exit 3`,
            });
            yield* service.acknowledge(yield* nextEvent(service));
          }),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(fifo, "continue\n"));
        yield* waitFile((yield* saved).exitPath);
        // The exit receipt exists before the next server is constructed.
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            const event = yield* nextEvent(service);
            yield* service.acknowledge(event);
            expect(event.notification.summary).toBe("Build: exited with code 3");
            expect(event.notification.detail).toContain("finished");
            yield* service.recover(() => Effect.succeed("ok"));
            expect(yield* service.list(threadId)).toEqual([]);
            expect(yield* fs.readFileString(`${base}/launches`)).toBe("launch\n");
          }),
        );
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
      }),
    ),
  );

  it.live("a job that finished while the server was down is not called timed out", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs, saved } = yield* fixture;
        const fifo = `${base}/continue`;
        yield* Effect.promise(() => execFile("/usr/bin/mkfifo", [fifo]));
        yield* serverRun(base, (service) =>
          service.start({
            ...input,
            timeoutMs: 3_600_000,
            command: `read x < '${fifo}'; echo finished`,
          }),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(fifo, "continue\n"));
        yield* waitFile((yield* saved).exitPath);
        // The server stays away until after the job's time limit.
        const journal = `${base}/userdata/monitors.json`;
        yield* fs.writeFileString(
          journal,
          (yield* fs.readFileString(journal)).replace('"timeoutMs":3600000', '"timeoutMs":1'),
        );
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            const event = yield* nextEvent(service);
            expect(event.notification).toMatchObject({
              outcome: "completed",
              summary: "Build: exited with code 0",
            });
            expect(event.notification.detail).toContain("finished");
            yield* service.acknowledge(event);
          }),
        );
      }),
    ),
  );

  it.live("reuses an unacknowledged exit event id across recovery, then forgets it", () =>
    provide(
      Effect.gen(function* () {
        const { base } = yield* fixture;
        const first = yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.start({ ...input, command: "echo done" });
            return yield* nextEvent(service);
          }),
        );
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            const event = yield* nextEvent(service);
            expect(event).toEqual(first);
            yield* service.acknowledge(event);
          }),
        );
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
      }),
    ),
  );

  it.live("rejects a reused PID identity on adoption and stop", () =>
    provide(
      Effect.gen(function* () {
        const { base, saved, processes, fs } = yield* fixture;
        const first = yield* serverRun(base, (service) =>
          service.start({ ...input, command: "sleep 600" }),
        );
        const job = yield* saved;
        yield* Effect.addFinalizer(() => processes.stop(job).pipe(Effect.ignoreCause));
        const foreign = { ...job, startTime: "a different process start" };
        yield* processes.stop(foreign);
        expect(yield* processes.alive(job)).toBe(true);
        const path = `${base}/userdata/monitors.json`;
        const journal = JSON.parse(yield* fs.readFileString(path));
        journal.monitors[0].job = foreign;
        yield* fs.writeFileString(path, JSON.stringify(journal));
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            const event = yield* nextEvent(service);
            yield* service.acknowledge(event);
            expect(event.monitorId).toBe(first.monitorId);
            expect(event.notification.summary).toContain("disappeared without an exit receipt");
            expect(yield* processes.alive(job)).toBe(true);
            yield* processes.stop(job);
          }),
        );
      }),
    ),
  );

  it.live("stop lets a TERM handler finish its checkpoint before reaping the group", () =>
    provide(
      Effect.gen(function* () {
        const { base, saved, processes, fs } = yield* fixture;
        yield* fs.writeFileString(
          `${base}/job.mjs`,
          termJob(
            'if (!fs.existsSync("continue")) return;',
            'fs.writeFileSync("checkpoint", "checkpoint");',
            "process.exit(0);",
          ),
        );
        yield* patiently(
          serverRun(base, (service) =>
            Effect.gen(function* () {
              const result = yield* service.start({
                ...input,
                cwd: base,
                command: `exec '${process.execPath}' ./job.mjs`,
              });
              const job = yield* saved;
              yield* waitFile(`${base}/ready`);
              const stopping = yield* service
                .stop(threadId, result.monitorId)
                .pipe(Effect.forkChild);
              yield* waitFile(`${base}/term`);
              expect(stopping.pollUnsafe()).toBeUndefined();
              expect(yield* processes.alive(job)).toBe(true);
              yield* Effect.promise(() => NodeFSP.writeFile(`${base}/continue`, "finish\n"));
              expect(yield* Fiber.join(stopping)).toBe(true);
              expect(yield* fs.readFileString(`${base}/checkpoint`)).toBe("checkpoint");
              expect(yield* fs.readFileString(job.exitPath)).toBe("0\n");
              expect(yield* processes.alive(job)).toBe(false);
              yield* service.acknowledge(yield* nextEvent(service));
            }),
          ),
        );
      }),
    ),
  );

  it.live("stop escalates after ten seconds when the job handles TERM without exiting", () =>
    provide(
      Effect.gen(function* () {
        const { base, saved, processes, fs } = yield* fixture;
        yield* fs.writeFileString(`${base}/job.mjs`, termJob());
        yield* serverRun(base, (service) =>
          service.start({ ...input, cwd: base, command: `exec '${process.execPath}' ./job.mjs` }),
        );
        const job = yield* saved;
        yield* waitFile(`${base}/ready`);
        const started = yield* Clock.currentTimeMillis;
        const stopping = yield* processes.stop(job).pipe(Effect.forkChild);
        yield* waitFile(`${base}/term`);
        expect(stopping.pollUnsafe()).toBeUndefined();
        expect(yield* processes.alive(job)).toBe(true);
        yield* Fiber.join(stopping);
        expect((yield* Clock.currentTimeMillis) - started).toBeGreaterThanOrEqual(10_000);
        expect(yield* processes.alive(job)).toBe(false);
        expect(yield* fs.exists(job.exitPath)).toBe(false);
      }),
    ),
  );

  it.live("stop kills descendants that ignore TERM, including before recovery", () =>
    provide(
      Effect.gen(function* () {
        const { base, saved, processes } = yield* fixture;
        const result = yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            const result = yield* service.start({
              ...input,
              wakeOn: "^descendant:",
              command:
                "sh -c 'trap \"\" TERM; echo descendant:$$; while :; do sleep 60; done' & wait",
            });
            const event = yield* nextEvent(service);
            const pid = Number(/descendant:(\d+)/.exec(event.notification.detail!)?.[1]);
            expect(pid).toBeGreaterThan(1);
            return { ...result, pid };
          }),
        );
        const job = yield* saved;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            expect(yield* service.stop(threadId, result.monitorId)).toBe(true);
            yield* service.recover(() => Effect.succeed("ok"));
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
        expect(yield* processes.alive(job)).toBe(false);
        // This PID came from the command we spawned, never from process-name matching.
        expect(yield* Effect.promise(() => processEnds(result.pid))).toBe(true);
      }),
    ),
  );

  it.live("stop still kills the group when its log was removed", () =>
    provide(
      Effect.gen(function* () {
        const { base, fs, saved, processes } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            const result = yield* service.start({ ...input, command: "sleep 600" });
            const job = yield* saved;
            yield* fs.remove(result.logPath!);
            expect(yield* service.stop(threadId, result.monitorId)).toBe(true);
            expect(yield* processes.alive(job)).toBe(false);
            yield* service.acknowledge(yield* nextEvent(service));
          }),
        );
      }),
    ),
  );

  it.live("rejects invalid filters and incompatible restart options before launch", () =>
    provide(
      Effect.gen(function* () {
        const { base } = yield* fixture;
        yield* serverRun(base, (service) =>
          Effect.gen(function* () {
            for (const options of [{ wakeOn: "[" }, { restartable: true }, { silenceMs: 60_000 }]) {
              expect(
                (yield* service
                  .start({ ...input, command: "exit 0", ...options })
                  .pipe(Effect.flip)).reason,
              ).toBe("invalid-options");
            }
            expect(yield* service.list(threadId)).toEqual([]);
            yield* service.start({ ...input, command: "sleep 600", clientRequestId: "filter" });
            expect(
              (yield* service
                .start({ ...input, command: "sleep 600", clientRequestId: "filter", wakeOn: "" })
                .pipe(Effect.flip)).reason,
            ).toBe("invalid-request");
            yield* service.stopThread(threadId);
          }),
        );
      }),
    ),
  );
});
