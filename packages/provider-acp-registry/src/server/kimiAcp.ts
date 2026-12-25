import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isBusy = Schema.is(Schema.Struct({ code: Schema.Literal("turn.agent_busy") }));
const refusedAsBusy = (error: EffectAcpErrors.AcpError) =>
  isAcpRequestError(error) && isBusy(error.data);

const decodeToolInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const decodeAgentInput = Schema.decodeUnknownOption(
  Schema.Struct({ prompt: Schema.String, description: Schema.optional(Schema.String) }),
);

/**
 * Kimi Code sends a tool's input as the tool's text, growing while the model writes it, and names
 * the input itself only once the tool runs. As text it would show as output, and a command that
 * waits for approval would have no command.
 */
export function kimiToolInput(
  notification: AcpSchema.SessionNotification,
): AcpSchema.SessionNotification {
  const { update } = notification;
  if (
    (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") ||
    (update.status !== "pending" && update.status !== "in_progress") ||
    !update.content?.length
  )
    return notification;
  const { content, ...rest } = update;
  const text = content
    .flatMap((entry) =>
      entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : [],
    )
    .join("");
  // Only the complete text can end the object.
  const input =
    update.rawInput === undefined && text.trimEnd().endsWith("}")
      ? Option.getOrUndefined(decodeToolInput(text))
      : undefined;
  const shown = content.filter((entry) => entry.type !== "content");
  return {
    ...notification,
    update: {
      ...rest,
      ...(shown.length === 0 ? {} : { content: shown }),
      ...(input === undefined ? {} : { rawInput: input }),
    },
  };
}

/**
 * Kimi Code (2.11) lets commands and subagents run on after its reply and answers their end in a
 * turn of its own. It does not say that such a turn began, only sends its output, and
 * `usage_update` follows the end of every turn. Lines that belong to no turn have no message id.
 */
export const kimiBackgroundWork = {
  enablePostSettleContinuation: true,
  wakeOnDetachedRequest: true,
  subagentsIdleOnTurnCompletion: true,
} satisfies Partial<AcpAdapterV2Flavor>;

const agentLaunch = /^Launching (?:background )?(\S+) agent: /u;
const agentResult = /^\[summary\]\n([\s\S]*?)\n\nresume_hint: /mu;
const agentError = /^subagent error: (.+)$/mu;

/**
 * Kimi Code's `Agent` tool, named only in the title, with the answer between lines meant for the
 * model. One in the background never gets an end here, so the end of the turn idles it.
 */
export const extractKimiSubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  tool,
) => {
  const nativeType = agentLaunch.exec(tool.title ?? "")?.[1];
  const { prompt, description } = Option.getOrElse(decodeAgentInput(tool.data.rawInput), () => ({
    prompt: undefined,
    description: undefined,
  }));
  if (nativeType === undefined || prompt === undefined) return undefined;
  const { rawOutput } = tool.data;
  const output = typeof rawOutput === "string" ? rawOutput : "";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt,
    title: description ?? null,
    model: null,
    nativeType,
    status:
      tool.status === "failed" ? "failed" : tool.status === "completed" ? "completed" : "running",
    result: (agentResult.exec(output) ?? agentError.exec(output))?.[1] ?? null,
  };
};

/** The same call while the model still writes it, before Kimi names what it launches. */
export const isUnfinishedKimiAgentCall: NonNullable<AcpAdapterV2Flavor["omitToolCall"]> = (tool) =>
  tool.title === "Agent" && (tool.status === "pending" || tool.status === "inProgress");

/** Kimi Code asks for a review of its plan in every mode. This answer ends its turn. */
export const extractKimiPlanReview: NonNullable<AcpAdapterV2Flavor["extractPlanReview"]> = ({
  options,
  toolCall,
}) => {
  const answer = options.find((option) => option.optionId === "plan_reject_and_exit");
  const text = toolCall.content?.find(
    (entry) => entry.type === "content" && entry.content.type === "text",
  );
  if (answer === undefined || text?.type !== "content" || text.content.type !== "text")
    return undefined;
  const markdown = text.content.text.replace(/^Plan saved to: [^\n]*\n+/u, "").trim();
  return markdown === "" ? undefined : { markdown, optionId: answer.optionId };
};

export const registerKimiTurns = (context: AcpAdapterV2ExtensionContext) => {
  let reported: "running" | "idle" = "idle";
  return context.runtime.handleSessionUpdate(({ sessionId, update }) => {
    const state =
      update.sessionUpdate === "usage_update"
        ? "idle"
        : update.sessionUpdate === "tool_call" ||
            ((update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk") &&
              update.messageId != null)
          ? "running"
          : reported;
    if (state === reported) return Effect.void;
    reported = state;
    return context.reportForegroundWork({ sessionId, state, ownTurn: true });
  });
};

const tokens = (text: string, label: string) => {
  const count = new RegExp(`^- Tokens ${label}: ([\\d,]+)$`, "mu").exec(text)?.[1];
  return count === undefined ? undefined : Number(count.replaceAll(",", ""));
};

/** Kimi Code writes about a compaction as text that, unlike its replies, has no message id. */
export const kimiCompactionReport: NonNullable<AcpAdapterV2Flavor["compactionReport"]> = (
  update,
) => {
  if (
    update.sessionUpdate !== "agent_message_chunk" ||
    update.messageId != null ||
    update.content.type !== "text"
  )
    return undefined;
  const { text } = update.content;
  if (
    /^(?:Context compaction (?:started|scheduled) — |Compacting conversation context)/u.test(text)
  )
    return { status: "running" };
  if (text.startsWith("Compaction completed.\n")) {
    const beforeTokens = tokens(text, "before");
    const afterTokens = tokens(text, "after");
    return {
      status: "completed",
      ...(beforeTokens === undefined ? {} : { beforeTokens }),
      ...(afterTokens === undefined ? {} : { afterTokens }),
    };
  }
  return /^Compaction (?:cancelled\.$|failed: )/u.test(text)
    ? { status: "failed", error: text }
    : undefined;
};

/**
 * While a turn of its own runs, Kimi Code refuses every prompt. Send it again until it is free.
 * `/compact` only starts the compaction, so its turn lasts until Kimi reports the end.
 */
export const waitForKimiTurn = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
  const waiting = new Set<Deferred.Deferred<void>>();
  let compacting: Deferred.Deferred<void> | undefined;
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) =>
        Effect.gen(function* () {
          yield* handler(notification);
          const status = kimiCompactionReport(notification.update)?.status;
          if (status === "running") compacting ??= yield* Deferred.make<void>();
          else if (status !== undefined && compacting !== undefined) {
            yield* Deferred.succeed(compacting, undefined);
            compacting = undefined;
          }
        }),
      ),
    prompt: (payload, options) =>
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        waiting.add(cancelled);
        const attempt: ReturnType<typeof runtime.prompt> = runtime
          .prompt(payload, options)
          .pipe(
            Effect.catchIf(refusedAsBusy, () =>
              Effect.raceFirst(
                Effect.as(Deferred.await(cancelled), true),
                Effect.as(Effect.sleep("500 millis"), false),
              ).pipe(
                Effect.flatMap((stop) =>
                  stop ? Effect.succeed({ stopReason: "cancelled" as const }) : attempt,
                ),
              ),
            ),
          );
        return yield* attempt.pipe(
          Effect.tap(() =>
            compacting === undefined
              ? Effect.void
              : Effect.raceFirst(Deferred.await(compacting), Deferred.await(cancelled)),
          ),
          Effect.ensuring(Effect.sync(() => waiting.delete(cancelled))),
        );
      }),
    cancel: Effect.suspend(() =>
      Effect.andThen(
        Effect.forEach(waiting, (cancelled) => Deferred.succeed(cancelled, undefined), {
          discard: true,
        }),
        runtime.cancel,
      ),
    ),
  };
};
