import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Statement from "effect/sql/Statement";
import * as ScheduledTasks from "./ScheduledTaskService.ts";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as ScheduledTaskState from "./ScheduledTaskState.ts";
export const layer = ScheduledTaskState.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "scheduled-task-state-test-" })),
  Layer.provide(NodeServices.layer),
);

/** Wait for the dispatch that claims each due occurrence, including its reservation cleanup. */
export const runTick = (poll: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const due = yield* ScheduledTasks.listDueTasks(yield* DateTime.now);
    const ids = new Set<string>(due.map((task) => task.id));
    const dispatches = yield* Queue.unbounded<Fiber.Fiber<unknown, unknown>>();
    // Each worker first re-reads its task or advances a missed occurrence.
    yield* poll.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement, _sql, fiber) => {
        const [query, params] = statement.compile();
        if (
          /scheduled_tasks\s+(?:SET|WHERE task_id =)/.test(query) &&
          params.some((value) => typeof value === "string" && ids.delete(value))
        ) {
          return Queue.offer(dispatches, fiber).pipe(Effect.as(statement));
        }
        return Effect.succeed(statement);
      }),
    );
    for (const _ of due) yield* Fiber.await(yield* Queue.take(dispatches));
  });
