// @effect-diagnostics nodeBuiltinImport:off -- A parent test kills this server at filesystem milestones.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as Jobs from "../DurableJobProcess.ts";
import * as Monitors from "../MonitorService.ts";

const [base, phase] = process.argv.slice(2);
if (!base || !phase || !process.send) throw new Error("Run from RestartJobs.test.ts");
const threadId = ThreadId.make("job-test");
const request = {
  threadId,
  requestNamespace: `session:${process.pid}`,
  cwd: base,
  description: "Build",
  clientRequestId: "build-1",
  durable: true,
  command:
    'echo "start$T3CODE_RESTART_JOBS" >> launches; echo ready; read x < finish; echo result >&2; exit 7',
};

const cut = (at: string) =>
  Effect.suspend(() => {
    if (phase !== at) return Effect.void;
    process.send!(at);
    return Effect.never;
  });

// Observe real processes and receipts. The production path needs no test hooks.
const jobs = Layer.effect(
  Jobs.DurableJobProcess,
  Effect.gen(function* () {
    const real = yield* Jobs.DurableJobProcess;
    return Jobs.DurableJobProcess.of({
      ...real,
      start: (input) => {
        if (NodeFS.existsSync(`${base}/child`)) return Effect.die("Unexpected second spawn");
        return cut("reserved").pipe(
          Effect.andThen(real.start(input)),
          Effect.tap((job) => {
            NodeFS.writeFileSync(`${base}/child`, JSON.stringify(job));
            return cut("spawned");
          }),
        );
      },
      release: (job) =>
        cut("saved").pipe(
          Effect.andThen(real.release(job)),
          Effect.tap(() => cut("released")),
        ),
      read: (job) =>
        real
          .read(job)
          .pipe(
            Effect.tap((result) =>
              result.exitCode !== undefined
                ? cut("exited")
                : result.output.includes("ready")
                  ? cut("running")
                  : Effect.void,
            ),
          ),
      stop: (job) =>
        cut("stopping").pipe(
          Effect.andThen(real.stop(job)),
          Effect.tap(() => cut("reaped")),
        ),
    });
  }),
).pipe(Layer.provide(Jobs.layer));

await Effect.runPromise(
  Effect.gen(function* () {
    const monitors = yield* Monitors.MonitorService;
    if (phase === "retry") {
      const prior = yield* monitors.start(request);
      if (!prior.untracked || monitors.hasOpenWork(threadId))
        throw new Error("Retry launched another job");
      return;
    }
    if (phase === "dispatch" || phase === "acknowledged") {
      const Delivery = yield* Effect.promise(() => import("../MonitorDelivery.ts"));
      const Orchestrator = yield* Effect.promise(
        () => import("../../orchestration-v2/Orchestrator.ts"),
      );
      const { liveThreadShell } = yield* Effect.promise(
        () => import("../../mcp/McpToolAccess.testkit.ts"),
      );
      return yield* Effect.never.pipe(
        Effect.provide(
          Delivery.layer.pipe(
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
                dispatch: (command) => {
                  NodeFS.appendFileSync(`${base}/messages`, JSON.stringify(command) + "\n");
                  return cut("dispatch").pipe(Effect.as({ sequence: 1, storedEvents: [] }));
                },
              }),
            ),
            Layer.provide(
              Layer.succeed(Monitors.MonitorService, {
                ...monitors,
                acknowledge: (event) =>
                  monitors.acknowledge(event).pipe(Effect.andThen(cut("acknowledged"))),
              }),
            ),
          ),
        ),
      );
    }
    yield* monitors.recover(() => Effect.succeed("ok"));
    if (phase === "stopped") {
      if (monitors.hasOpenWork(threadId)) throw new Error("Adopted a stopped job");
      return;
    }
    if (phase === "stopping") yield* monitors.stopThread(threadId);
    else yield* monitors.start(request);
    return yield* Effect.never;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Monitors.layerWithJobs.pipe(
        Layer.provide(jobs),
        Layer.provide(ServerConfig.layerTest(base, base)),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
