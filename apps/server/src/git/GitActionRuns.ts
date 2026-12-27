import {
  type GitActionProgressEvent,
  GitManagerError,
  type GitManagerServiceError,
  type GitRunStackedActionInput,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/**
 * How long an action goes on with no window following it. Long enough for slow hooks and a big
 * push, and an end for one that hangs, which would otherwise keep its folder waiting for good.
 */
const UNFOLLOWED_LIMIT = "15 minutes";
/** How long a finished action still answers a window that comes back for its result. */
const FINISHED_TTL = "1 hour";

interface Follower {
  readonly actionId: string;
  readonly queue: Queue.Queue<GitActionProgressEvent, GitManagerServiceError | Cause.Done>;
}

interface ActionRun {
  /** Each window reconnects under the id it first sent, even when it joined another's action. */
  readonly actionIds: Set<string>;
  /** The request without its action id, which is all that tells two windows' requests apart. */
  readonly request: GitRunStackedActionInput;
  /** What a window that joins late is shown. Of a hook's output only the newest line is kept. */
  readonly events: Array<GitActionProgressEvent>;
  readonly followers: Set<Follower>;
  readonly ended: Deferred.Deferred<void>;
  exit: Exit.Exit<unknown, GitManagerServiceError> | null;
  fiber: Fiber.Fiber<void> | null;
  stopTimer: Fiber.Fiber<void> | null;
}

type GitActionWork<R> = (
  publish: (event: GitActionProgressEvent) => Effect.Effect<void>,
) => Effect.Effect<unknown, GitManagerServiceError, R>;

/**
 * Commit, push and pull request actions, which belong to the server and not to the window that
 * started them: a reload, a dropped network or a phone put away must not leave a commit without
 * its push. A window that comes back asks again with the same action id and gets the progress so
 * far and the result. The same request from another window joins the running one, and a different
 * one in the same folder waits for it.
 */
export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const runs = new Set<ActionRun>();

  const publish = (run: ActionRun, event: GitActionProgressEvent) =>
    Effect.suspend(() => {
      if (event.kind === "hook_output" && run.events.at(-1)?.kind === "hook_output") {
        run.events.pop();
      }
      run.events.push(event);
      return Effect.forEach(
        run.followers,
        ({ queue, actionId }) => Queue.offer(queue, { ...event, actionId }),
        { discard: true },
      );
    });

  const close = (follower: Follower, exit: Exit.Exit<unknown, GitManagerServiceError>) =>
    Exit.isSuccess(exit) ? Queue.end(follower.queue) : Queue.failCause(follower.queue, exit.cause);

  const start = <R>(
    input: GitRunStackedActionInput,
    request: GitRunStackedActionInput,
    work: GitActionWork<R>,
  ) =>
    Effect.gen(function* () {
      const earlier = [...runs].filter(
        (other) => other.exit === null && other.request.cwd === input.cwd,
      );
      const run: ActionRun = {
        actionIds: new Set([input.actionId]),
        request,
        events: [],
        followers: new Set(),
        ended: yield* Deferred.make<void>(),
        exit: null,
        fiber: null,
        stopTimer: null,
      };
      runs.add(run);
      run.fiber = yield* Effect.forEach(earlier, (other) => Deferred.await(other.ended)).pipe(
        Effect.andThen(Effect.suspend(() => work((event) => publish(run, event)))),
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            run.exit = exit;
            return Effect.forEach(run.followers, (follower) => close(follower, exit)).pipe(
              Effect.andThen(Deferred.succeed(run.ended, undefined)),
            );
          }),
        ),
        Effect.exit,
        Effect.andThen(Effect.sleep(FINISHED_TTL)),
        Effect.ensuring(Effect.sync(() => runs.delete(run))),
        Effect.forkIn(scope),
      );
      return run;
    }).pipe(Effect.uninterruptible);

  const stopWhenForgotten = (run: ActionRun) =>
    Effect.sleep(UNFOLLOWED_LIMIT).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          run.exit === null && run.followers.size === 0 && run.fiber !== null
            ? Fiber.interrupt(run.fiber)
            : Effect.void,
        ),
      ),
      Effect.forkIn(scope),
      Effect.map((timer) => {
        run.stopTimer = timer;
      }),
    );

  return {
    /** Runs `work` for this action, or follows it where it is already running or just finished. */
    follow: <R>(input: GitRunStackedActionInput, work: GitActionWork<R>) =>
      Stream.callback<GitActionProgressEvent, GitManagerServiceError, R>((queue) => {
        const follower: Follower = { actionId: input.actionId, queue };
        return Effect.acquireRelease(
          Effect.gen(function* () {
            const recent = [...runs];
            const known = recent.find((other) => other.actionIds.has(input.actionId));
            if (input.resume === true && known === undefined) {
              return yield* new GitManagerError({
                operation: "resumeStackedAction",
                cwd: input.cwd,
                detail:
                  "The connection was lost and the server no longer knows this action. Check what was committed and pushed before you run it again.",
              });
            }
            const request = { ...input, actionId: "" };
            const run =
              known ??
              recent.find((other) => other.exit === null && Equal.equals(other.request, request)) ??
              (yield* start(input, request, work));
            run.actionIds.add(input.actionId);
            for (const event of run.events) {
              yield* Queue.offer(queue, { ...event, actionId: input.actionId });
            }
            if (run.exit === null) {
              run.followers.add(follower);
              // A later disconnect gets its own full grace period.
              const timer = run.stopTimer;
              run.stopTimer = null;
              if (timer !== null) yield* Fiber.interrupt(timer);
            } else yield* close(follower, run.exit);
            return run;
          }),
          (run) =>
            Effect.suspend(() => {
              run.followers.delete(follower);
              return run.exit === null && run.followers.size === 0
                ? stopWhenForgotten(run)
                : Effect.void;
            }),
        );
      }),
  };
});

export type GitActionRuns = Effect.Success<typeof make>;
