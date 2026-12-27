import type { ProviderDriverKind, ServerProviderModel } from "@t3tools/contracts";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import type * as AcpSchema from "effect-acp/compat";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type {
  AcpAdapterV2Flavor,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

/**
 * Devin serves its SWE models' Lightning variants (Cerebras, billed per token, recorded as
 * `swe-2-1-low-lightning` and the like) as the model's Speed "fast" choice, not as models of their
 * own, so the picker names that choice the way Devin's own picker names the model.
 */
export function withDevinLightningSpeed(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  return models.map((model) => {
    const descriptors = model.capabilities?.optionDescriptors;
    if (!model.slug.startsWith("swe-") || model.capabilities == null || descriptors === undefined)
      return model;
    let changed = false;
    const optionDescriptors = descriptors.map((descriptor) => {
      if (descriptor.id !== "speed" || descriptor.type !== "select") return descriptor;
      return {
        ...descriptor,
        options: descriptor.options.map((option) => {
          if (option.id !== "fast" || option.label === "Lightning") return option;
          changed = true;
          return {
            ...option,
            label: "Lightning",
            description: "About 10× faster on Cerebras. Billed per token.",
          };
        }),
      };
    });
    return changed
      ? { ...model, capabilities: { ...model.capabilities, optionDescriptors } }
      : model;
  });
}

const EFFORT_NAME_SUFFIX = /\s+(?:Low|Medium|High|XHigh|Max)$/i;

/** Devin's selectable effort already names the level independently of the model. */
export function withoutDevinEffortSuffix(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const candidates = models.map((model) => {
    if (
      !model.capabilities?.optionDescriptors?.some(
        (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
      )
    ) {
      return model;
    }
    const name = model.name.replace(EFFORT_NAME_SUFFIX, "");
    const shortName = model.shortName?.replace(EFFORT_NAME_SUFFIX, "");
    return name === model.name && shortName === model.shortName
      ? model
      : { ...model, name, ...(shortName === undefined ? {} : { shortName }) };
  });

  const names = new Map<string, Set<number>>();
  for (const [index, original] of models.entries()) {
    const candidate = candidates[index]!;
    for (const name of [original.name, original.shortName, candidate.name, candidate.shortName]) {
      if (name === undefined) continue;
      const key = name.toLowerCase();
      const owners = names.get(key) ?? new Set<number>();
      owners.add(index);
      names.set(key, owners);
    }
  }
  return candidates.map((candidate, index) => {
    const original = models[index]!;
    const collides = (name: string) => (names.get(name.toLowerCase())?.size ?? 0) > 1;
    return (candidate.name !== original.name && collides(candidate.name)) ||
      (candidate.shortName !== undefined &&
        candidate.shortName !== original.shortName &&
        collides(candidate.shortName))
      ? original
      : candidate;
  });
}

// How long a steer watches for the turn ending under it before calling it delivered.
const STEER_SETTLE = "1500 millis";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Devin's typed extension metadata, captured from its native ACP stream. */
export function normalizeDevinSessionUpdate(
  notification: AcpSchema.SessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;
  const meta = record("_meta" in update ? update._meta : undefined);
  const parentAgentId = record(meta?.["cognition.ai/subagent_context"])?.parentAgentId;
  const routed =
    typeof parentAgentId === "string" && parentAgentId !== "root"
      ? { ...notification, sessionId: parentAgentId }
      : notification;
  const messageId = meta?.["cognition.ai/streamingMessageId"];
  if (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    typeof messageId === "string"
  ) {
    return { ...routed, update: { ...update, messageId } };
  }
  return routed;
}

/** Devin sends a usage sample twice. The tagged copy identifies the agent that incurred it. */
export const devinStepUsage: NonNullable<AcpAdapterV2Flavor["extractStepUsage"]> = (update) => {
  const meta = update._meta;
  if (record(meta?.["cognition.ai/subagent_context"])?.parentAgentId !== "root") return undefined;
  const count = (key: string) => {
    const n = meta?.[key];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const inputTokens = count("cognition.ai/inputTokens");
  const outputTokens = count("cognition.ai/outputTokens");
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedReadTokens = count("cognition.ai/cachedReadTokens");
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
  };
};

export function normalizeDevinToolCall(tool: AcpToolCallState): AcpToolCallState {
  const meta = record(tool.data.meta);
  const name = meta?.["cognition.ai/inferenceToolName"];
  // The terminal exit precedes Devin's final content update, which replaces the metadata.
  const code = record(meta?.terminal_exit)?.exit_code ?? tool.data.exitCode;
  const exitCode = typeof code === "number" && Number.isInteger(code) ? code : undefined;
  const named = typeof name === "string" && name.trim().length > 0;
  if (!named && exitCode === undefined) return tool;
  return {
    ...tool,
    ...(named && (!tool.title || tool.title === "Tool") ? { title: name } : {}),
    ...(exitCode !== undefined && exitCode !== 0 && tool.status === "completed"
      ? { status: "failed" }
      : {}),
    data: {
      ...tool.data,
      ...(named ? { name } : {}),
      ...(exitCode === undefined ? {} : { exitCode }),
    },
  };
}

export function extractDevinSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterV2SubagentUpdate | undefined {
  const meta = record(tool.data.meta);
  const completed = record(meta?.["cognition.ai/subagent_completed"]);
  const started = record(meta?.["cognition.ai/subagent_started"]);
  const data = completed ?? started;
  if (typeof data?.agentId !== "string") return undefined;
  return {
    nativeTaskId: data.agentId,
    childSessionId: data.agentId,
    prompt: typeof started?.task === "string" ? started.task : "",
    title: typeof started?.title === "string" ? started.title : null,
    model: typeof started?.model === "string" ? started.model : null,
    status: completed ? (completed.success === false ? "failed" : "completed") : "running",
    result: typeof completed?.summary === "string" ? completed.summary : null,
  };
}

type DevinSteerInput = Parameters<NonNullable<AcpAdapterV2Flavor["steer"]>>[0] & {
  readonly driver: ProviderDriverKind;
};

/**
 * Devin folds a `session/prompt` sent during a turn into that turn
 * (`cognition.ai/midTurnPrompts`): it reads the new message at its next step and carries on,
 * and both calls return together when the turn ends. When the turn ends just before Devin
 * reads it, Devin starts a turn of its own that no SSHCode turn would show: that one is
 * cancelled and the message goes back to the host to send next, like any other agent's.
 */
export const steerDevinTurn = Effect.fn("steerDevinTurn")(function* (input: DevinSteerInput) {
  const unsupported = new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
    driver: input.driver,
    providerThreadId: input.providerThreadId,
  });
  if (yield* input.turnOver.isDone) return yield* unsupported;
  const answered = yield* Deferred.make<boolean>();
  yield* input.runtime
    .request("session/prompt", {
      sessionId: input.sessionId,
      prompt: [{ type: "text", text: input.text }],
    })
    .pipe(
      Effect.exit,
      Effect.flatMap((exit) => Deferred.succeed(answered, Exit.isSuccess(exit))),
      Effect.forkDetach,
    );
  const first = yield* Effect.raceFirst(
    Deferred.await(answered).pipe(Effect.map((ok) => (ok ? "answered" : "refused"))),
    input.turnOver.await.pipe(Effect.as("ended" as const)),
  ).pipe(Effect.timeoutOption(STEER_SETTLE));
  // Still running: Devin has it.
  if (Option.isNone(first) || first.value === "answered") return;
  if (first.value === "refused") return yield* unsupported;
  // The turn ended: a prompt Devin folded in returns with it; one it did not is a new turn.
  const late = yield* Deferred.await(answered).pipe(Effect.timeoutOption(STEER_SETTLE));
  if (Option.isSome(late)) {
    if (late.value) return;
    return yield* unsupported;
  }
  yield* input.runtime.cancel.pipe(Effect.ignore);
  return yield* unsupported;
});

// Devin offers to switch to its bypass mode next to the other ways to allow a plan or a tool, in no
// promised order. T3 never answers with it.
const BYPASS_OPTIONS = new Set(["plan_bypass", "switch_bypass"]);
const PLAN_APPROVAL_OPTIONS = new Set(["plan_normal", "plan_accept_edits", "plan_bypass"]);

export function devinAnswerablePermissionOptions(
  request: AcpSchema.RequestPermissionRequest,
): ReadonlyArray<AcpSchema.PermissionOption> {
  return request.options.filter((option) => !BYPASS_OPTIONS.has(option.optionId.trim()));
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isDevinExitPlanRequest(request: AcpSchema.RequestPermissionRequest): boolean {
  const meta = record(request.toolCall._meta);
  return (
    meta?.["cognition.ai/isExitPlan"] === true ||
    meta?.["cognition.ai/inferenceToolName"] === "exit_plan_mode" ||
    ((request.toolCall.kind === "switch_mode" ||
      nonEmptyText(record(request.toolCall.rawInput)?.plan) !== undefined) &&
      request.options.some((option) => PLAN_APPROVAL_OPTIONS.has(option.optionId.trim())))
  );
}

/**
 * Devin asks to exit Plan mode with `exit_plan_mode`, carrying the plan in `rawInput.plan` (or text
 * content blocks). Capture it as a plan card and answer `reject_once` so Devin stays in Plan mode
 * even under Full access until the user chooses Implement or Change it.
 */
export const extractDevinPlanReview: NonNullable<AcpAdapterV2Flavor["extractPlanReview"]> = (
  request,
  turn,
) => {
  if (!isDevinExitPlanRequest(request)) return undefined;
  const answer = request.options.find((option) => option.kind === "reject_once");
  const optionId = answer?.optionId ?? null;
  const fromInput = nonEmptyText(record(request.toolCall.rawInput)?.plan);
  const fromContent = nonEmptyText(
    request.toolCall.content
      ?.flatMap((entry) =>
        entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : [],
      )
      .join("\n\n"),
  );
  const markdown = fromInput ?? fromContent ?? turn?.previous;
  if (markdown !== undefined) return { markdown, optionId };
  // An approval cannot be answered by the lead. Leave the human fallback to ordinary chats.
  return turn?.delegated
    ? { failure: "Devin requested approval but sent no plan.", optionId }
    : undefined;
};

/** Never auto-approve Devin's exit_plan_mode request even if inline plan text was absent. */
export const devinPermissionDisposition: NonNullable<
  AcpAdapterV2Flavor["permissionDisposition"]
> = (policy, request) =>
  isDevinExitPlanRequest(request) ? "ask" : acpPermissionDisposition(policy, request);

/** Devin marks edits to its plan file with `cognition.ai/isPlanFileEdit`. */
export const devinPlanFile: NonNullable<AcpAdapterV2Flavor["planFile"]> = (tool) => {
  const meta = record(tool.data.meta);
  if (meta?.["cognition.ai/isPlanFileEdit"] !== true) return undefined;
  const input = record(tool.data.rawInput);
  const content = Array.isArray(tool.data.content) ? tool.data.content : [];
  let diffNewText: string | undefined;
  for (const entry of content) {
    const item = record(entry);
    if (item?.type === "diff") {
      diffNewText = nonEmptyText(item.newText);
      if (diffNewText !== undefined) break;
    }
  }
  const markdown = diffNewText ?? nonEmptyText(input?.content);
  return markdown === undefined ? {} : { markdown };
};

/** Devin marks backgrounded `exec` calls with `cognition.ai/background` and `backgroundShellId`. */
export const isDevinBackgroundCommand: NonNullable<AcpAdapterV2Flavor["isBackgroundCommand"]> = (
  tool,
) => {
  if (tool.status === "completed" || tool.status === "failed") return false;
  const meta = record(tool.data.meta);
  return (
    meta?.["cognition.ai/background"] === true ||
    typeof meta?.["cognition.ai/backgroundShellId"] === "string"
  );
};

// Devin invokes skills as `/name`; T3 composers insert `$name`.
export function rewriteDevinSkillMentions(text: string, skillNames: ReadonlySet<string>): string {
  return text.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
    skillNames.has(name) ? `${prefix}/${name}` : match,
  );
}
