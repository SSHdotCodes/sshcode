import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as AcpSchema from "effect-acp/compat";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

/**
 * Qwen Code's "Background shell … completed." lines, sent as agent text: when the work ends, and
 * again when Qwen's own turn about it begins. Its reply there has a source of its own.
 */
const BackgroundNotice = Schema.Struct({
  source: Schema.Literals(["background_task_completed", "background_notification"]),
  backgroundTask: Schema.Struct({
    status: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.String),
    toolUseId: Schema.optionalKey(Schema.String),
  }),
});
const decodeBackgroundNotice = Schema.decodeUnknownOption(BackgroundNotice);

const OwnTurn = Schema.Struct({ sessionId: Schema.String });

/** Both launches: `is_background`, and a command Qwen moved out of the way of a message. */
const COMMAND_LAUNCHED = /^Background shell started\b|\bwas moved to the background as \S/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);

const ANSWER_FILE = /^output_file: (.+?) \(for review /mu;
const ANSWER_READ_BYTES = 256 * 1024;
const AnswerLine = Schema.Struct({
  type: Schema.Literal("assistant"),
  message: Schema.Struct({
    parts: Schema.Array(
      Schema.Struct({
        text: Schema.optional(Schema.String),
        thought: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
});
const decodeAnswerLine = Schema.decodeUnknownOption(Schema.fromJsonString(AnswerLine));

/**
 * A background subagent's answer: the last message in its own session file, which Qwen names at
 * launch. Its end is reported without it.
 */
const readAnswer = (fileSystem: FileSystem.FileSystem, file: string) =>
  Effect.gen(function* () {
    const { size } = yield* fileSystem.stat(file);
    const end = yield* fileSystem
      .stream(file, { offset: Math.max(0, Number(size) - ANSWER_READ_BYTES) })
      .pipe(Stream.decodeText(), Stream.mkString);
    const answer = Option.firstSomeOf(
      end
        .split("\n")
        .toReversed()
        .values()
        .map((line) => decodeAnswerLine(line)),
    );
    return Option.isNone(answer)
      ? null
      : answer.value.message.parts
          .flatMap((part) => (part.thought === true ? [] : [part.text ?? ""]))
          .join("")
          .trim() || null;
  }).pipe(Effect.orElseSucceed(() => null));

const childSessionId = (toolCallId: string) => `qwen-agent:${toolCallId}`;

const isAgentTool = (tool: AcpToolCallState) => record(tool.data.meta)?.toolName === "agent";

/** Qwen's `agent` tool. One in the background ends its tool call at launch. */
function extractQwenSubagentUpdate(tool: AcpToolCallState): AcpAdapterV2SubagentUpdate | undefined {
  const input = record(tool.data.rawInput);
  const prompt = text(input?.prompt);
  if (!isAgentTool(tool) || prompt === undefined) return undefined;
  const output = record(tool.data.rawOutput);
  const nativeType = text(input?.subagent_type);
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: childSessionId(tool.toolCallId),
    prompt,
    title: text(input?.description) ?? null,
    model: text(input?.model) ?? null,
    ...(nativeType === undefined ? {} : { nativeType }),
    status:
      tool.status === "failed"
        ? "failed"
        : tool.status === "completed" && output?.status !== "background"
          ? "completed"
          : "running",
    result: text(output?.result) ?? null,
  };
}

const Compression = Schema.Struct({
  contextCompression: Schema.Struct({
    phase: Schema.Literals(["progress", "done", "noop"]),
    originalTokenCount: Schema.optional(Schema.NullOr(Schema.Number)),
    newTokenCount: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
});
const decodeCompression = Schema.decodeUnknownOption(Compression);

/** Qwen Code writes about a compaction as reply text: `/compress` with data, its own without. */
const qwenCompactionReport: NonNullable<AcpAdapterV2Flavor["compactionReport"]> = (update) => {
  if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text")
    return undefined;
  const command = Option.getOrUndefined(decodeCompression(update._meta))?.contextCompression;
  if (command?.phase === "progress") return { status: "running" };
  const [own, before, after] =
    /^IMPORTANT: This conversation [\s\S]*\(compressed from: ~?(\d+|unknown) to ~?(\d+|unknown) tokens\)/u.exec(
      update.content.text,
    ) ?? [];
  if (command === undefined && own === undefined) return undefined;
  const beforeTokens = command?.originalTokenCount ?? Number(before);
  const afterTokens = command?.newTokenCount ?? Number(after);
  return {
    status: "completed",
    ...(Number.isFinite(beforeTokens) ? { beforeTokens } : {}),
    ...(Number.isFinite(afterTokens) ? { afterTokens } : {}),
  };
};

/** Qwen Code asks for a review of its plan in every mode. A refusal ends its turn. */
const extractQwenPlanReview: NonNullable<AcpAdapterV2Flavor["extractPlanReview"]> = ({
  options,
  toolCall,
}) => {
  const plan =
    record(toolCall._meta)?.toolName === "exit_plan_mode"
      ? text(record(toolCall.rawInput)?.plan)
      : undefined;
  const answer = options.find((option) => option.kind === "reject_once");
  return plan === undefined || answer === undefined
    ? undefined
    : { markdown: plan, optionId: answer.optionId };
};

/**
 * Qwen Code (0.31) lets subagents and commands run on after its reply. It reports their end as
 * a notice, and then answers it in a turn of its own, between `_qwencode/start_turn` and
 * `_qwencode/end_turn`.
 */
export function makeQwenBackgroundWork(fileSystem: FileSystem.FileSystem) {
  const commands = new Set<string>();
  const answerFiles = new Map<string, string>();

  /** A launched command stays open until its real end, and the notices stay out of replies. */
  const normalizeSessionUpdate = (
    notification: AcpSchema.SessionNotification,
  ): AcpSchema.SessionNotification => {
    const { update } = notification;
    if (update.sessionUpdate === "tool_call_update" && update.status === "completed") {
      const launched = update.content?.some(
        (entry) =>
          entry.type === "content" &&
          entry.content.type === "text" &&
          COMMAND_LAUNCHED.test(entry.content.text),
      );
      if (record(update._meta)?.toolName === "agent") {
        const [first] = update.content ?? [];
        const file =
          first?.type === "content" && first.content.type === "text"
            ? ANSWER_FILE.exec(first.content.text)?.[1]
            : undefined;
        if (file !== undefined) answerFiles.set(update.toolCallId, file);
      }
      if (!launched) return notification;
      commands.add(update.toolCallId);
      return { ...notification, update: { ...update, status: "in_progress" } };
    }
    if (update.sessionUpdate !== "agent_message_chunk") return notification;
    const notice = Option.getOrUndefined(decodeBackgroundNotice(update._meta));
    if (notice === undefined) return notification;
    const { status, toolUseId } = notice.backgroundTask;
    if (
      notice.source === "background_task_completed" &&
      toolUseId !== undefined &&
      commands.delete(toolUseId)
    ) {
      return {
        ...notification,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: toolUseId,
          status: status === "completed" ? "completed" : "failed",
        },
      };
    }
    return { ...notification, update: { ...update, content: { type: "text", text: "" } } };
  };

  const registerExtensions = (context: AcpAdapterV2ExtensionContext) => {
    const ownTurn = (state: "running" | "idle") => (turn: typeof OwnTurn.Type) =>
      context.reportForegroundWork({ sessionId: turn.sessionId, state, ownTurn: true });
    return Effect.all(
      [
        context.runtime.handleSessionUpdate(({ sessionId, update }) => {
          if (update.sessionUpdate !== "agent_message_chunk") return Effect.void;
          const notice = Option.getOrUndefined(decodeBackgroundNotice(update._meta));
          const { kind, status, toolUseId } = notice?.backgroundTask ?? {};
          return notice?.source === "background_task_completed" &&
            kind === "agent" &&
            toolUseId !== undefined
            ? Effect.gen(function* () {
                const file = answerFiles.get(toolUseId);
                answerFiles.delete(toolUseId);
                yield* context.finishSubagent({
                  sessionId,
                  childSessionId: childSessionId(toolUseId),
                  status:
                    status === "completed" || status === "cancelled" ? status : ("failed" as const),
                  result:
                    status === "completed" && file !== undefined
                      ? yield* readAnswer(fileSystem, file)
                      : null,
                });
              })
            : Effect.void;
        }),
        // Work that ended asks first, a goal only tells.
        context.runtime.handleExtRequest("_qwencode/start_turn", OwnTurn, (turn) =>
          Effect.as(ownTurn("running")(turn), {}),
        ),
        context.runtime.handleExtNotification("_qwencode/start_turn", OwnTurn, ownTurn("running")),
        context.runtime.handleExtNotification("_qwencode/end_turn", OwnTurn, ownTurn("idle")),
      ],
      { discard: true },
    );
  };

  return {
    registerExtensions,
    flavor: {
      enablePostSettleContinuation: true,
      announcesOwnTurns: true,
      wakeOnDetachedRequest: true,
      normalizeSessionUpdate,
      extractSubagentUpdate: extractQwenSubagentUpdate,
      extractPlanReview: extractQwenPlanReview,
      compactionReport: qwenCompactionReport,
      // A call Qwen still prepares. Through `tool_call` it names the real tool only once it runs.
      omitToolCall: (tool) =>
        tool.status === "pending" &&
        (record(tool.data.meta)?.toolName === "tool_call" ||
          (isAgentTool(tool) && !record(tool.data.rawInput)?.prompt)),
      isBackgroundCommand: (tool) => commands.has(tool.toolCallId),
    } satisfies Partial<AcpAdapterV2Flavor>,
  };
}
