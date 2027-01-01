import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderGoal,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import {
  sessionUpdateIsReplay,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { followLogLines } from "./followLog.ts";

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

const decodeSearchInput = Schema.decodeUnknownOption(Schema.Struct({ pattern: Schema.String }));
const decodeEditInput = Schema.decodeUnknownOption(
  Schema.Struct({ path: Schema.String, old_string: Schema.String, new_string: Schema.String }),
);

/**
 * Kimi Code files its searches under reading, with the folder as the file. It shows an edit's
 * change only while the edit runs: the end brings one sentence instead of it.
 */
export function normalizeKimiToolCall(tool: AcpToolCallState): AcpToolCallState {
  if (/^(?:Glob$|Grep$|Searching )/u.test(String(tool.data.title)))
    return {
      ...tool,
      kind: "search",
      title: "Searched files",
      ...Option.match(decodeSearchInput(tool.data.rawInput), {
        onNone: () => ({}),
        onSome: ({ pattern }) => ({ searchPattern: pattern }),
      }),
      data: { ...tool.data, locations: undefined },
    };
  if (tool.kind !== "edit" || tool.status !== "completed") return tool;
  return Option.match(decodeEditInput(tool.data.rawInput), {
    onNone: () => tool,
    onSome: ({ path, old_string: oldText, new_string: newText }) => ({
      ...tool,
      data: { ...tool.data, content: [{ type: "diff", path, oldText, newText }] },
    }),
  });
}

/**
 * Kimi Code (2.11) lets commands and subagents run on after its reply and answers their end in a
 * turn of its own. It does not say that such a turn began, only sends its output, and
 * `usage_update` follows the end of every turn. Since 2.12 a compaction sends a reading too.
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function toolContentText(
  content:
    | ReadonlyArray<
        Extract<AcpSchema.SessionUpdate, { sessionUpdate: "tool_call" }>["content"] extends
          | ReadonlyArray<infer E>
          | null
          | undefined
          ? E
          : never
      >
    | null
    | undefined,
): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: Array<string> = [];
  for (const entry of content) {
    if (entry.type === "content" && entry.content.type === "text") parts.push(entry.content.text);
  }
  const joined = parts.join("").trim();
  return joined.length > 0 ? joined : undefined;
}

function mapKimiGoalStatus(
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

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function parseKimiGoalObject(
  raw: unknown,
  fallbackObjective?: string,
): OrchestrationV2ProviderGoal | null | undefined {
  const obj = record(raw);
  if (obj === undefined) return undefined;
  const status = mapKimiGoalStatus(obj.status);
  if (status === undefined) return undefined;
  if (status === null) return null;
  const objective =
    (typeof obj.objective === "string" ? obj.objective.trim() : "") ||
    fallbackObjective?.trim() ||
    "";
  if (objective.length === 0) return undefined;
  const tokensUsed = nonNegInt(obj.tokensUsed);
  const tokenBudget = nonNegInt(record(obj.budget)?.tokens ?? obj.tokenBudget);
  const wallClockMs = nonNegInt(obj.wallClockMs);
  return {
    objective,
    status,
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(wallClockMs === undefined ? {} : { timeUsedSeconds: Math.floor(wallClockMs / 1000) }),
  };
}

function parseKimiGoalFromOutput(
  text: string | undefined,
  fallback: { readonly objective: string | undefined; readonly status: string | undefined },
): OrchestrationV2ProviderGoal | null | undefined {
  if (text !== undefined) {
    try {
      const parsed = record(JSON.parse(text));
      const fromJson = parseKimiGoalObject(parsed?.goal ?? parsed, fallback.objective);
      if (fromJson !== undefined) return fromJson;
    } catch {
      // UpdateGoal returns plain prose ("Goal completed successfully...").
    }
  }
  const status = mapKimiGoalStatus(fallback.status);
  if (status === undefined) return undefined;
  if (status === null) return null;
  const objective = fallback.objective?.trim() ?? "";
  return objective.length > 0 ? { objective, status } : undefined;
}

const MAX_KIMI_WIRE_MESSAGE_CHARS = 512;

function capKimiWireMessage(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_KIMI_WIRE_MESSAGE_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_KIMI_WIRE_MESSAGE_CHARS - 1)}…`;
}

const decodeKimiWireLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Parses new lines from Kimi Code's session `wire.jsonl` for own-turn failures and goal pauses that
 * Kimi's ACP `onTurnEnded` drops (`agentStartedTurnIds` only emits `usage_update` on ACP).
 */
export function parseKimiWireOutcome(
  lines: ReadonlyArray<string>,
  currentGoal: OrchestrationV2ProviderGoal | null,
  failureAlreadyReported = false,
): {
  readonly ended: boolean;
  readonly failure?: OrchestrationV2ProviderFailure;
  readonly goal?: OrchestrationV2ProviderGoal | null;
} {
  let failure: OrchestrationV2ProviderFailure | undefined;
  let goal: OrchestrationV2ProviderGoal | null | undefined;
  let latestGoal = currentGoal;
  let ended = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.includes('"turn.ended"') && !trimmed.includes('"goal.update"')) continue;
    const entry = Option.getOrUndefined(decodeKimiWireLine(trimmed));
    if (entry === undefined) continue;
    if (entry.type === "turn.ended") {
      ended = true;
      if (entry.reason !== "failed") continue;
      const error = record(entry.error);
      const rawMessage =
        typeof error?.message === "string" && error.message.trim().length > 0
          ? capKimiWireMessage(error.message)
          : "Kimi Code failed while working on the goal.";
      failure = makeProviderFailure({
        message: rawMessage,
        ...(typeof error?.code === "string" ? { code: error.code } : {}),
        class: "provider_error",
      });
    } else if (entry.type === "goal.update") {
      const status = mapKimiGoalStatus(entry.status);
      const reason =
        typeof entry.reason === "string" && entry.reason.trim().length > 0
          ? capKimiWireMessage(entry.reason)
          : undefined;
      if (status === null) {
        latestGoal = null;
        goal = null;
      } else if (status !== undefined && latestGoal !== null) {
        latestGoal = { ...latestGoal, status };
        goal = latestGoal;
      }
      if (
        status === "paused" &&
        !failureAlreadyReported &&
        reason !== undefined &&
        !/^Paused after agent (?:closed|resume)/u.test(reason) &&
        failure === undefined
      ) {
        failure = makeProviderFailure({ message: reason, class: "provider_error" });
      }
    }
  }
  return {
    ended,
    ...(failure === undefined ? {} : { failure }),
    ...(goal === undefined ? {} : { goal }),
  };
}

export const registerKimiTurns = (
  context: AcpAdapterV2ExtensionContext,
  host?: {
    readonly environment: NodeJS.ProcessEnv;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  },
) => {
  let reported: "running" | "idle" = "idle";
  let turnId: string | undefined;
  let compacted: { sessionId: string; tokens: number; continued: boolean } | undefined;
  let currentGoal: OrchestrationV2ProviderGoal | null = null;
  const goalCalls = new Map<string, { objective?: string; status?: string }>();
  let wire:
    | {
        sessionId: string;
        read: Effect.Effect<ReadonlyArray<string>>;
        failureAlreadyReported?: boolean;
      }
    | undefined;
  let pendingEnd: Effect.Effect<void> | undefined;

  // The workspace name is not part of ACP. Look up the file only for goals
  // and to disambiguate a usage reading after compaction.
  const startWire = Effect.fnUntraced(function* (sessionId: string, includeTail = false) {
    if (!host || !sessionId || sessionId === "." || sessionId === ".." || /[\\/]/u.test(sessionId))
      return;
    const { fileSystem: fs, path, environment } = host;
    const explicit = environment.KIMI_CODE_HOME?.trim();
    const home =
      explicit || (environment.HOME ? path.join(environment.HOME, ".kimi-code") : undefined);
    if (!home || !path.isAbsolute(home)) return;
    const root = path.join(home, "sessions");
    const dirs = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    for (const dir of dirs) {
      const folder = path.join(root, dir, sessionId);
      if (!(yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)))) continue;
      const file = path.join(folder, "agents", "main", "wire.jsonl");
      const follow = yield* followLogLines(fs, Effect.succeed(file), includeTail);
      return { sessionId, read: follow.pipe(Effect.orElseSucceed(() => [])) };
    }
    return undefined;
  });

  // Kimi can flush the journal a little after ACP usage. Never sleep on its text stream.
  const afterFlush = Effect.fnUntraced(function* (work: Effect.Effect<void>) {
    const retry = yield* Effect.cached(work);
    pendingEnd = retry;
    yield* context.runtime.forkInRuntime(Effect.andThen(Effect.sleep("150 millis"), retry));
  });

  return context.runtime.handleSessionUpdate((notification) =>
    Effect.gen(function* () {
      const replay = sessionUpdateIsReplay(notification);
      const { sessionId, update } = notification;
      // Kimi 2.12 assigns local_ ids to its own messages, including slash-command
      // output. The reading after a successful compaction can land mid-answer.
      if (
        !replay &&
        update.sessionUpdate === "agent_message_chunk" &&
        update.messageId?.startsWith("local_")
      ) {
        const tokens = kimiCompactionReport(update)?.afterTokens;
        if (tokens !== undefined && reported === "running")
          compacted = { sessionId, tokens, continued: false };
        return;
      }
      // If the next turn beats a late flush, finish the previous round now. The
      // cached effect and the timer can race, but only one of them reads or reports.
      if (
        !replay &&
        pendingEnd &&
        (update.sessionUpdate === "usage_update" ||
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update" ||
          update.sessionUpdate === "agent_message_chunk" ||
          update.sessionUpdate === "agent_thought_chunk")
      ) {
        yield* pendingEnd;
        pendingEnd = undefined;
      }
      if (
        !replay &&
        (update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "agent_message_chunk" ||
          update.sessionUpdate === "agent_thought_chunk")
      ) {
        if (compacted?.sessionId === sessionId) compacted.continued = true;
        turnId =
          update.sessionUpdate === "tool_call"
            ? /^(\d+):/u.exec(update.toolCallId)?.[1]
            : /^(?:msg|thought)_(\d+)_/u.exec(update.messageId ?? "")?.[1];
      }
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const title = typeof update.title === "string" ? update.title : "";
        const rawInput = record(update.rawInput);
        const isCreate = title === "CreateGoal" || title === "Creating a goal";
        const isUpdate = title === "UpdateGoal" || title.startsWith("Setting goal status:");
        if (isCreate || isUpdate || goalCalls.has(update.toolCallId)) {
          const tracked = goalCalls.get(update.toolCallId) ?? {};
          if (typeof rawInput?.objective === "string" && rawInput.objective.trim()) {
            tracked.objective = rawInput.objective.trim();
          }
          if (typeof rawInput?.status === "string" && rawInput.status.trim()) {
            tracked.status = rawInput.status.trim();
          } else if (title.startsWith("Setting goal status:")) {
            tracked.status = title.slice("Setting goal status:".length).trim();
          }
          if (isCreate && tracked.status === undefined) tracked.status = "active";
          goalCalls.set(update.toolCallId, tracked);

          if (update.status === "completed") {
            goalCalls.delete(update.toolCallId);
            const rawOutputText =
              typeof update.rawOutput === "string"
                ? update.rawOutput
                : toolContentText(update.content);
            const parsed = parseKimiGoalFromOutput(rawOutputText, {
              objective: tracked.objective ?? currentGoal?.objective,
              status: tracked.status,
            });
            if (parsed !== undefined) {
              if (parsed?.status !== "active") wire = undefined;
              else if (
                wire?.sessionId !== sessionId ||
                currentGoal?.status !== "active" ||
                currentGoal.objective !== parsed.objective ||
                isCreate
              )
                wire = yield* startWire(sessionId);
              currentGoal = parsed;
              if (!replay) yield* context.reportGoal({ sessionId, goal: parsed });
            }
          } else if (update.status === "failed") {
            goalCalls.delete(update.toolCallId);
          }
        }
      }

      // Recover the active goal on load without replaying its old turns or cards.
      if (replay) return;
      const state =
        update.sessionUpdate === "usage_update"
          ? "idle"
          : update.sessionUpdate === "tool_call" ||
              ((update.sessionUpdate === "agent_message_chunk" ||
                update.sessionUpdate === "agent_thought_chunk") &&
                update.messageId != null)
            ? "running"
            : reported;

      if (update.sessionUpdate === "usage_update") {
        const wasRunning = reported === "running";
        const source = wire?.sessionId === sessionId ? wire : undefined;
        const parse = (lines: ReadonlyArray<string>) =>
          parseKimiWireOutcome(lines, currentGoal, source?.failureAlreadyReported);
        const finish = Effect.fnUntraced(function* ({
          ended,
          failure,
          goal,
        }: ReturnType<typeof parse>) {
          if (source) {
            if (wire !== source) return;
            // A pause arriving after the grace period must not fail the next prompt.
            if (failure) source.failureAlreadyReported = true;
            // A later round that ended well leaves nothing of the old failure to come.
            else if (ended || goal !== undefined) source.failureAlreadyReported = false;
          }
          if (goal !== undefined) {
            currentGoal = goal;
            if (goal?.status !== "active") wire = undefined;
            yield* context.reportGoal({ sessionId, goal });
          }
          if (wasRunning || failure) {
            yield* context.reportForegroundWork({
              sessionId,
              state: "idle",
              ownTurn: true,
              ...(failure === undefined ? {} : { failure }),
            });
          }
        });
        if (compacted?.sessionId === sessionId) {
          const { continued, tokens } = compacted;
          compacted = undefined;
          if (update.used === tokens) {
            // Compaction and turn end send indistinguishable readings, and either
            // can be omitted. Check this turn, independently of the goal reader.
            const id = turnId;
            const journal = id === undefined ? undefined : yield* startWire(sessionId, true);
            const ended = (lines: readonly string[]) =>
              lines.some((line) => {
                if (!line.includes('"turn.ended"')) return false;
                const entry = Option.getOrUndefined(decodeKimiWireLine(line));
                return entry?.type === "turn.ended" && String(entry.turnId) === id;
              });
            const lines = journal && (yield* journal.read);
            if (journal && lines?.length) {
              if (!ended(lines))
                return yield* afterFlush(
                  Effect.gen(function* () {
                    if (!ended(yield* journal.read)) return;
                    reported = "idle";
                    yield* finish(source ? parse(yield* source.read) : { ended: true });
                  }),
                );
            } else if (!continued) return;
          }
        }
        reported = "idle";
        if (!source) return yield* finish({ ended: false });
        const lines = yield* source.read;
        const outcome = parse(lines);
        if (
          outcome.ended &&
          (!outcome.failure || (outcome.goal !== undefined && outcome.goal?.status !== "active"))
        )
          return yield* finish(outcome);
        return yield* afterFlush(
          Effect.gen(function* () {
            if (wire !== source) return;
            const extra = yield* source.read;
            yield* finish(extra.length ? parse([...lines, ...extra]) : outcome);
          }),
        );
      }

      if (state === reported) return;
      reported = state;
      yield* context.reportForegroundWork({ sessionId, state, ownTurn: true });
    }),
  );
};

const tokens = (text: string, label: string) => {
  const count = new RegExp(`^- Tokens ${label}: ([\\d,]+)$`, "mu").exec(text)?.[1];
  return count === undefined ? undefined : Number(count.replaceAll(",", ""));
};

/** Kimi Code wrote these reports without an id before 2.12. */
export const kimiCompactionReport: NonNullable<AcpAdapterV2Flavor["compactionReport"]> = (
  update,
) => {
  if (
    update.sessionUpdate !== "agent_message_chunk" ||
    (update.messageId != null && !update.messageId.startsWith("local_")) ||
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
 * Older Kimi Code refuses prompts while a turn of its own runs, and answers
 * `/compact` before compaction ends. Kimi 2.12 waits for both itself.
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
          if (
            notification.update.sessionUpdate !== "agent_message_chunk" ||
            notification.update.messageId != null
          )
            return;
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
