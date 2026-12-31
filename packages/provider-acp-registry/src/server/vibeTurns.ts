import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderGoal,
} from "@t3tools/contracts";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { sessionUpdateIsReplay } from "@t3tools/provider-acp/server/runtimeModel";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

/**
 * Mistral Vibe (3.2) works on by itself after a prompt: the next round of a goal, a scheduled
 * prompt. It only sends the output of such a turn.
 */
export const vibeOwnTurns = {
  // Starting in 3.2 Vibe subtracts the counters at prompt start. Older replies include prior turns.
  reportsPerTurnPromptUsage: (agent) =>
    agent?.name === "@mistralai/mistral-vibe" && satisfiesSemverRange(agent.version, "^3.2.0"),
  enablePostSettleContinuation: true,
  wakeOnDetachedRequest: true,
  wakeOnProviderRetry: true,
} satisfies Partial<AcpAdapterV2Flavor>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function mapVibeGoalStatus(
  status: unknown,
): OrchestrationV2ProviderGoal["status"] | null | undefined {
  switch (status) {
    case "active":
      return "active";
    case "complete":
    case "completed":
      return "complete";
    case "paused":
      return "paused";
    case "blocked":
      return "blocked";
    case "budget_limited":
      return "budget_limited";
    case "usage_limited":
      return "usage_limited";
    case "cancelled":
    case "cleared":
      return null;
    default:
      return undefined;
  }
}

/** Parses Vibe's `vibe.create_goal` / `vibe.update_goal` result into a provider goal card. */
export function parseVibeGoalResult(
  input: unknown,
): { readonly goal: OrchestrationV2ProviderGoal | null; readonly notice?: string } | undefined {
  let parsed: Record<string, unknown> | undefined;
  if (typeof input === "string") {
    if (!input.trim()) return undefined;
    try {
      parsed = record(JSON.parse(input));
    } catch {
      return undefined;
    }
  } else {
    const obj = record(input);
    parsed = record(obj?.structured_content) ?? obj;
  }
  const raw = record(parsed?.goal ?? parsed);
  if (raw === undefined) return undefined;
  const status = mapVibeGoalStatus(raw.status);
  if (status === undefined) return undefined;
  if (status === null) return { goal: null };
  const objective = typeof raw.objective === "string" ? raw.objective.trim() : "";
  if (objective.length === 0) return undefined;
  const tokensUsed = nonNegInt(raw.tokens_used);
  const tokenBudget = nonNegInt(raw.token_budget);
  const timeUsedSeconds = nonNegInt(raw.time_used_seconds);
  const reason = typeof raw.status_reason === "string" ? raw.status_reason.trim() : "";
  const notice =
    (status === "paused" || status === "blocked") &&
    reason.length > 0 &&
    reason !== "model" &&
    reason !== "user"
      ? reason
      : undefined;
  return {
    goal: {
      objective,
      status,
      ...(tokensUsed === undefined ? {} : { tokensUsed }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      ...(timeUsedSeconds === undefined ? {} : { timeUsedSeconds }),
    },
    ...(notice === undefined ? {} : { notice }),
  };
}

/**
 * The counts of the last step come once more, right after them, when the turn ends. They also come
 * again with each retry of a model request, so `registerRetries` tells of those first.
 */
export const registerVibeTurns = (
  context: AcpAdapterV2ExtensionContext,
  registerRetries: (context: AcpAdapterV2ExtensionContext) => Effect.Effect<void>,
) => {
  let running = false;
  let counts: unknown;
  let unanswered: OrchestrationV2ProviderFailure | undefined;
  const goalToolCalls = new Set<string>();
  const report = (sessionId: string, state: "running" | "idle") => {
    running = state === "running";
    return context.reportForegroundWork({
      sessionId,
      state,
      ownTurn: true,
      ...(running || unanswered === undefined ? {} : { failure: unanswered }),
    });
  };
  const handleRetries = registerRetries({
    ...context,
    reportProviderRetry: (retry) => {
      counts = undefined;
      unanswered = retry.failure;
      // A failed first model call can be the only sign this turn started.
      return Effect.andThen(
        running ? Effect.void : report(retry.sessionId, "running"),
        context.reportProviderRetry(retry),
      );
    },
  });
  const handleUpdates = context.runtime.handleSessionUpdate((notification) =>
    Effect.gen(function* () {
      if (sessionUpdateIsReplay(notification)) return;
      const { sessionId, update } = notification;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const toolName = record(update._meta)?.tool_name;
        if (toolName === "vibe.create_goal" || toolName === "vibe.update_goal") {
          goalToolCalls.add(update.toolCallId);
        }
        if (goalToolCalls.has(update.toolCallId)) {
          if (update.status === "completed") {
            goalToolCalls.delete(update.toolCallId);
            let parsed = parseVibeGoalResult(update.rawOutput);
            if (parsed === undefined && Array.isArray(update.content)) {
              for (const entry of update.content) {
                if (entry.type === "content" && entry.content.type === "text") {
                  parsed = parseVibeGoalResult(entry.content.text);
                  if (parsed !== undefined) break;
                }
              }
            }
            if (parsed !== undefined) {
              yield* context.reportGoal({ sessionId, goal: parsed.goal });
              if (parsed.notice !== undefined) {
                yield* context.reportNotice({ sessionId, message: parsed.notice });
              }
            }
          } else if (update.status === "failed") {
            goalToolCalls.delete(update.toolCallId);
          }
        }
      }
      if (update.sessionUpdate === "usage_update") {
        const ended = Equal.equals(update, counts);
        counts = update;
        if (ended && running) yield* report(sessionId, "idle");
        return;
      }
      counts = undefined;
      unanswered = undefined;
      if (
        !running &&
        (update.sessionUpdate === "tool_call" ||
          ((update.sessionUpdate === "agent_message_chunk" ||
            update.sessionUpdate === "agent_thought_chunk") &&
            update.messageId != null))
      ) {
        yield* report(sessionId, "running");
      }
    }),
  );
  return Effect.andThen(handleRetries, handleUpdates);
};
