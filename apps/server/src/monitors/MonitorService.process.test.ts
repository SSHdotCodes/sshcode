import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { processEnds } from "@t3tools/shared/testing/processEnds";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as MonitorService from "./MonitorService.ts";

const threadId = ThreadId.make("thread:monitor-process-test");

describe("monitor process groups", () => {
  it.live("reports an exit signal", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const service = yield* MonitorService.MonitorService;
      yield* service.start({
        threadId,
        cwd: process.cwd(),
        requestNamespace: "test",
        command: "kill -TERM $$",
        description: "Signal test",
      });
      const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
      expect(event?.notification).toMatchObject({
        outcome: "failed",
        summary: "Signal test: exited on signal SIGTERM",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  );

  it.live("kills descendants that ignore SIGTERM", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const service = yield* MonitorService.MonitorService;
      const { monitorId } = yield* service.start({
        threadId,
        cwd: process.cwd(),
        requestNamespace: "test",
        command: "sh -c 'trap \"\" TERM; echo descendant:$$; while :; do sleep 60; done' & wait",
        description: "Process group test",
      });
      const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
      const pid = Number(/descendant:(\d+)/.exec(event?.notification.detail ?? "")?.[1]);
      expect(pid).toBeGreaterThan(1);
      expect(yield* service.stop(threadId, monitorId)).toBe(true);
      // This PID came from the child we spawned, never from matching other processes.
      expect(yield* Effect.promise(() => processEnds(pid))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  );

  it.live("delivers buffered output and stderr with the exit status", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const service = yield* MonitorService.MonitorService;
      yield* service.start({
        threadId,
        cwd: process.cwd(),
        requestNamespace: "test",
        command: "printf 'one\\ntwo'; printf 'problem' >&2; exit 4",
        description: "Exit test",
      });
      const events = yield* service.events.pipe(
        Stream.takeUntil((event) => event.notification.outcome === "failed"),
        Stream.runCollect,
      );
      // Output still batched at exit rides with the exit status: one wake.
      expect(events.map((event) => event.notification.detail)).toEqual([
        "one\ntwo\nStderr tail:\nproblem",
      ]);
      expect(events.at(-1)?.notification.summary).toBe("Exit test: exited with code 4");
    }).pipe(
      Effect.scoped,
      Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  );

  // As a terminal and an agent's own shell: one of these names the running server's data folder.
  it.live("starts a command without the settings and credentials of the server", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const service = yield* MonitorService.MonitorService;
      yield* service.start({
        threadId,
        cwd: process.cwd(),
        requestNamespace: "test",
        command:
          "env | grep -E '^(T3CODE_(HOME|PORT|DEV_AUTH_TOKEN|OTLP_HEADERS)|OWN_SETTING)='; exit 4",
        description: "Environment test",
      });
      const events = yield* service.events.pipe(
        Stream.takeUntil((event) => event.notification.outcome === "failed"),
        Stream.runCollect,
      );
      expect(events.map((event) => event.notification.detail)).toEqual(["OWN_SETTING=kept"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/bin:/usr/bin",
        HOME: process.cwd(),
        SHELL: "/bin/sh",
        // Off, as for the other tests here: this one is about the command's environment.
        T3CODE_RESTART_JOBS: "0",
        OWN_SETTING: "kept",
        T3CODE_HOME: "/made-up/live",
        T3CODE_PORT: "1",
        T3CODE_DEV_AUTH_TOKEN: "made-up",
        T3CODE_OTLP_HEADERS: "authorization=made-up",
      }),
    ),
  );

  it.live("reports the line a progress bar ends as, not each time it was redrawn", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const service = yield* MonitorService.MonitorService;
      const bar = `i=0; while [ $i -lt 200 ]; do printf '\\r%3d/200 [##########          ] 12.3 it/s, training' $i; i=$((i+1)); done`;
      yield* service.start({
        threadId,
        cwd: process.cwd(),
        requestNamespace: "test",
        command: `${bar}; echo ' step 100 loss 0.31'; ${bar}`,
        description: "Bar test",
      });
      const events = yield* service.events.pipe(
        Stream.takeUntil((event) => event.notification.outcome === "completed"),
        Stream.runCollect,
      );
      expect(events.map((event) => event.notification.detail).join("\n")).toBe(
        [
          "199/200 [##########          ] 12.3 it/s, training step 100 loss 0.31",
          "199/200 [##########          ] 12.3 it/s, training",
        ].join("\n"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  );

  it.live("shows the text behind the zero bytes of a log that was emptied", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const service = yield* MonitorService.MonitorService;
      yield* service.start({
        threadId,
        cwd: process.cwd(),
        requestNamespace: "test",
        command:
          "head -c 9000 /dev/zero; echo step 5; head -c 9000 /dev/zero >&2; echo oops >&2; exit 4",
        description: "Emptied log test",
      });
      const events = yield* service.events.pipe(
        Stream.takeUntil((event) => event.notification.outcome === "failed"),
        Stream.runCollect,
      );
      expect(events.map((event) => event.notification.detail).join("\n")).toBe(
        "step 5\nStderr tail:\noops\n",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  );
});
