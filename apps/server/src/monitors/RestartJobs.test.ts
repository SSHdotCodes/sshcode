// @effect-diagnostics nodeBuiltinImport:off -- Kill only a child we just forked and wait for its exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { OrchestrationV2MessageDispatchCommand } from "@t3tools/contracts";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  bootServer,
  createProject,
  createThread,
  makeFaultFolder,
} from "../orchestration-v2/testkit/FaultHarness.ts";
import * as Jobs from "./DurableJobProcess.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const jobs = yield* Jobs.DurableJobProcess;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "job-restart-" });
  const saved = fs
    .readFileString(`${base}/child`)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Jobs.DurableJob))));
  yield* Effect.addFinalizer(() => saved.pipe(Effect.flatMap(jobs.stop), Effect.ignoreCause));
  yield* Effect.try(() => NodeChildProcess.execFileSync("mkfifo", [`${base}/finish`]));
  const server = (phase: string, enabled = true) =>
    Effect.callback<void>((resume) => {
      const child = NodeChildProcess.fork(
        NodePath.join(import.meta.dirname, "testkit/RestartJobs.fixture.ts"),
        [base, phase],
        {
          execArgv: [],
          env: {
            PATH: process.env.PATH,
            SHELL: "/bin/sh",
            HOME: base,
            TMPDIR: base,
            T3CODE_RESTART_JOBS: enabled ? "1" : "0",
          },
        },
      );
      let reached = false;
      child.once("message", (message) => {
        reached = message === phase;
        child.kill("SIGKILL");
      });
      child.once("error", (error) => resume(Effect.die(error)));
      child.once("exit", (code, signal) => {
        const ok =
          phase === "retry" || phase === "stopped" ? code === 0 : reached && signal === "SIGKILL";
        resume(ok ? Effect.void : Effect.die(new Error(`${phase} exited ${code} / ${signal}`)));
      });
      return Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
    });
  return { base, fs, jobs, saved, server };
});
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(Jobs.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
const test = it.live.skipIf(HostProcess.Platform.defaultValue() === "win32");

test("a kill before the launch journal cannot release a command", () =>
  provide(
    Effect.gen(function* () {
      for (const phase of ["reserved", "spawned"]) {
        const { base, fs, server } = yield* fixture;
        yield* server(phase);
        yield* server("retry");
        expect(yield* fs.exists(`${base}/launches`)).toBe(false);
      }
    }),
  ));

test("repeated server kills keep one process, one launch and a stable result through switch-off", () =>
  provide(
    Effect.gen(function* () {
      const { base, fs, jobs, saved, server } = yield* fixture;
      yield* server("saved");
      const job = yield* saved;
      expect(yield* fs.exists(job.gatePath)).toBe(false);
      yield* server("released");
      yield* server("running");
      yield* server("running", false);
      expect(yield* jobs.alive(job)).toBe(true);
      yield* fs.writeFileString(`${base}/finish`, "finish\n");
      yield* server("exited");
      yield* server("reaped");
      expect(yield* jobs.alive(job)).toBe(false);
      yield* server("dispatch");
      yield* server("acknowledged", false);
      yield* server("retry", false);
      const messages = (yield* fs.readFileString(`${base}/messages`)).trim().split("\n");
      expect(messages).toHaveLength(2);
      expect(messages[0]).toBe(messages[1]);
      const decode = Schema.decodeUnknownEffect(
        Schema.fromJsonString(OrchestrationV2MessageDispatchCommand),
      );
      const first = yield* decode(messages[0]!);
      expect(first).toMatchObject({
        type: "message.dispatch",
        notification: {
          outcome: "failed",
          summary: "Build: exited with code 7",
          detail: expect.stringContaining("ready\nresult"),
        },
      });
      expect(yield* fs.readFileString(`${base}/launches`)).toBe("start\n");

      // Replay the two observed dispatches on opposite sides of a SQLite restart.
      for (const alreadyHeard of [false, true]) {
        yield* Effect.gen(function* () {
          const options = { folder: yield* makeFaultFolder, jobs: {} };
          const original = yield* bootServer(options);
          yield* createProject(original);
          yield* original.dispatch(createThread(first.threadId));
          yield* original.dispatch(first);
          if (alreadyHeard) yield* original.settle(5);
          expect(original.world.state.prompts).toHaveLength(alreadyHeard ? 1 : 0);
          const next = yield* bootServer({ ...options, from: yield* original.kill });
          yield* next.dispatch(yield* decode(messages[1]!));
          yield* next.settle(5);
          const records = yield* next.projections.getThreadRecords(first.threadId, ["messages"]);
          expect(records.messages.filter((message) => message.id === first.messageId)).toHaveLength(
            1,
          );
          expect(
            next.world.state.prompts.filter((prompt) => prompt.text.includes("exited with code 7")),
          ).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));
      }
    }),
  ));

test("a dead process group produces a failure and no replacement", () =>
  provide(
    Effect.gen(function* () {
      const { base, fs, jobs, saved, server } = yield* fixture;
      yield* server("running");
      const job = yield* saved;
      expect(yield* jobs.alive(job)).toBe(true);
      signalProcessGroup(job.pid, "SIGKILL");
      yield* server("acknowledged");
      yield* server("retry");
      expect(yield* fs.readFileString(`${base}/messages`)).toContain(
        "disappeared without an exit receipt",
      );
      expect(yield* fs.readFileString(`${base}/launches`)).toBe("start\n");
    }),
  ));

test("a kill while stopping a live job cannot bring it back", () =>
  provide(
    Effect.gen(function* () {
      const { jobs, saved, server } = yield* fixture;
      yield* server("running");
      yield* server("stopping");
      yield* server("stopped", false);
      expect(yield* jobs.alive(yield* saved)).toBe(false);
    }),
  ));
