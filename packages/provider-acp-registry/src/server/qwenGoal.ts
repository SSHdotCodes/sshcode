import type { OrchestrationV2ProviderGoal } from "@t3tools/contracts";
import { describeGoal } from "@t3tools/provider-core/server/goalCommand";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";

/** Around each turn Qwen starts by itself. */
export const QWEN_START_TURN = "_qwencode/start_turn";
export const QWEN_END_TURN = "_qwencode/end_turn";

const NativeGoal = Schema.Struct({
  objective: Schema.String,
  status: Schema.Literals(["active", "paused", "blocked", "usage_limited", "complete"]),
  tokensUsed: Schema.optional(Schema.Number),
  tokenBudget: Schema.optional(Schema.Number),
  activeTimeMs: Schema.optional(Schema.Number),
  limitKind: Schema.optional(Schema.String),
  lastReason: Schema.optional(Schema.String),
});
const GoalUpdate = Schema.Struct({
  goalState: Schema.Struct({
    activity: Schema.optional(Schema.String),
    goal: Schema.NullOr(NativeGoal),
  }),
  // What just happened to the goal. An answer to a bare `/goal` has none.
  goalStatus: Schema.optional(Schema.Unknown),
});
const decodeGoalUpdate = Schema.decodeUnknownOption(GoalUpdate);

/** Reasons that only repeat what the person just did. */
const OWN_PAUSE = /^(?:Paused with \/goal pause\.|Interrupted by the user\.)/u;

const count = (value: number | undefined) =>
  value === undefined || !Number.isFinite(value) || value < 0 ? undefined : Math.floor(value);

/**
 * Qwen Code (0.32) sends its goal along with an empty reply chunk. Undefined for any other update,
 * a null goal once it is cleared. `working`: a goal turn runs or starts now. `notice` is what Qwen
 * writes nowhere else: why it gave up on the goal, and the answer to a bare `/goal`.
 */
export function qwenGoalReport(update: AcpSchema.SessionNotification["update"]):
  | {
      readonly goal: OrchestrationV2ProviderGoal | null;
      readonly working: boolean;
      readonly notice?: string;
    }
  | undefined {
  if (update.sessionUpdate !== "agent_message_chunk") return undefined;
  const decoded = Option.getOrUndefined(decodeGoalUpdate(update._meta));
  if (decoded === undefined) return undefined;
  const { goal: native, activity = "idle" } = decoded.goalState;
  const goal = native === null ? null : qwenGoal(native);
  if (goal === undefined) return undefined;
  const reason = native?.lastReason?.trim() ?? "";
  const notice =
    goal?.status === "active" || activity !== "idle"
      ? undefined
      : decoded.goalStatus === undefined
        ? describeGoal(goal)
        : goal === null || goal.status === "complete" || OWN_PAUSE.test(reason)
          ? undefined
          : reason || undefined;
  return { goal, working: activity !== "idle", ...(notice === undefined ? {} : { notice }) };
}

function qwenGoal(native: typeof NativeGoal.Type): OrchestrationV2ProviderGoal | undefined {
  const objective = native.objective.trim();
  if (!objective) return undefined;
  const tokensUsed = count(native.tokensUsed);
  const tokenBudget = count(native.tokenBudget);
  const activeTimeMs = count(native.activeTimeMs);
  return {
    objective,
    status:
      native.status === "usage_limited" && native.limitKind === "token_budget"
        ? "budget_limited"
        : native.status,
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(activeTimeMs === undefined ? {} : { timeUsedSeconds: Math.floor(activeTimeMs / 1000) }),
  };
}

/**
 * Qwen Code answers a prompt at once and then works on its goal in turns of its own, one right
 * after the other. The prompt lasts until the goal stops, so that the chat shows it as one run.
 * A goal that waits for a command in the background lets the prompt end.
 */
export const holdPromptForQwenGoal = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
  type State = {
    readonly goal: "none" | "waiting" | "working";
    readonly turnRunning: boolean;
    readonly stops: number;
    readonly changed: Deferred.Deferred<void>;
  };
  let state: State = {
    goal: "none",
    turnRunning: false,
    stops: 0,
    changed: Deferred.makeUnsafe(),
  };
  const change = (next: Partial<State>) =>
    Effect.suspend(() => {
      const { changed } = state;
      state = { ...state, ...next, changed: Deferred.makeUnsafe() };
      return Deferred.succeed(changed, undefined);
    });
  const goalWorkEnds = (stopped: () => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const { changed, goal, turnRunning } = state;
        if (!turnRunning && (goal === "none" || stopped())) return;
        const next = Deferred.await(changed);
        // Qwen says that it works on before a turn ends, and starts the next within milliseconds.
        const moved = yield* turnRunning && !stopped()
          ? Effect.asSome(next)
          : Effect.timeoutOption(
              next,
              turnRunning || goal === "working" ? "10 seconds" : "1 second",
            );
        if (Option.isNone(moved)) {
          // Stop and the held prompt can both time out waiting for the same missing end.
          if (stopped() && state.changed === changed)
            yield* change({ goal: "none", turnRunning: false });
          return;
        }
      }
    });
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) =>
        Effect.gen(function* () {
          yield* handler(notification);
          const report = qwenGoalReport(notification.update);
          if (report === undefined) return;
          const goal =
            report.goal?.status !== "active" ? "none" : report.working ? "working" : "waiting";
          if (goal !== state.goal) yield* change({ goal });
        }),
      ),
    handleExtNotification: (method, payload, handler) =>
      runtime.handleExtNotification(method, payload, (notification) =>
        Effect.gen(function* () {
          yield* handler(notification);
          if (method === QWEN_START_TURN) yield* change({ turnRunning: true });
          if (method === QWEN_END_TURN) yield* change({ turnRunning: false });
        }),
      ),
    prompt: (payload, options) =>
      Effect.suspend(() => {
        const { stops } = state;
        const stopped = () => state.stops !== stops;
        return runtime
          .prompt(payload, options)
          .pipe(
            Effect.flatMap((response) =>
              state.turnRunning || state.goal !== "none"
                ? goalWorkEnds(stopped).pipe(
                    Effect.map(() =>
                      stopped() ? { ...response, stopReason: "cancelled" as const } : response,
                    ),
                  )
                : Effect.succeed(response),
            ),
          );
      }),
    cancel: Effect.suspend(() =>
      change({ stops: state.stops + 1 }).pipe(
        Effect.andThen(runtime.cancel),
        Effect.andThen(goalWorkEnds(() => true)),
      ),
    ),
  };
};
