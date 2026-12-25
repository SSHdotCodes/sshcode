import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@t3tools/contracts";
import { isModelUnusable } from "@t3tools/provider-core/server/failure";
import { isDiskFullMessage } from "@t3tools/shared/diskFull";
import { modelRankingFamily } from "@t3tools/shared/modelRankings";
import * as DateTime from "effect/DateTime";
import { readDelegatedFailureHandoff } from "../orchestration-v2/NotificationMailbox.ts";
import { inferTaskKind, type RunRecord } from "./records.ts";

/**
 * Failures from the provider account or the network (sign-in, subscription,
 * quota, rate limits, an unreachable host) say nothing about how the model
 * works, so those runs stay out of the rankings.
 */
export function isAccountFailure(failure: OrchestrationV2ProviderFailure): boolean {
  if (
    failure.class === "usage_limit" ||
    failure.class === "permission_error" ||
    failure.class === "billing_error" ||
    failure.class === "subscription_error" ||
    failure.class === "authentication_error" ||
    failure.class === "transport_error" ||
    isModelUnusable(failure.message)
  )
    return true;
  // Status codes count only where they read as one: a short code field, or
  // "status 429" / "API Error: 403" / "HTTP/1.1 401", not "position 403".
  if (/^\D{0,12}(?:401|402|403|429)(?![0-9])/u.test(failure.code ?? "")) return true;
  return /sign[ _-]?in|log[ _-]?in|logged[ _-]?in|authenticat|unauthori[sz]ed|forbidden|api[ _-]?key|credential|subscription|upgrade your plan|quota|rate[ _-]?limit|too many requests|credit|balance|billing|payment|insufficient[ _-]?fund|usage[ _-]?limit|\b(?:status(?:[ _]?code)?|http(?:\/\d(?:\.\d)?)?|code)"?\s*[:=]?\s*(?:401|402|403|429)(?![0-9])|\berror"?\s*[:=]\s*(?:401|402|403|429)(?![0-9])|^\s*(?:401|402|403|429)\b|econn(?:reset|refused|aborted)|enotfound|etimedout|ehost(?:down|unreach)|enetunreach|eai_again|socket hang up|connection (?:reset|refused|closed|error|lost)|network (?:error|is unreachable)|fetch failed|getaddrinfo/iu.test(
    `${failure.code ?? ""} ${failure.message}`,
  );
}

/** Codes SSHCode itself gives a turn that the computer or the app ended. */
const APP_FAILURE_CODES = new Set([
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  "oom_kill",
  "ANTIGRAVITY_MEDIA_LIMIT_STRANDED",
  "unread_steer_restore_failed",
]);

/**
 * Failures outside the model and its account: the provider's own filter refusing the prompt,
 * a workspace SSHCode could not prepare, a computer out of memory or disk space, a program that is missing,
 * too old or killed, or a harness that crashed or went quiet before the model said anything.
 */
export function isInfrastructureFailure(
  failure: OrchestrationV2ProviderFailure,
  hasAssistantOutput: boolean | undefined,
): boolean {
  if (failure.code !== null && APP_FAILURE_CODES.has(failure.code)) return true;
  const text = `${failure.code ?? ""} ${failure.message}`;
  if (
    isDiskFullMessage(text) ||
    /flagged as potentially violating|violat\w* (?:our |the )?usage polic|blocked by content safety filters|\bout of memory\b|\bkilled by signal\b|\bstopped unexpectedly after signal\b|\bserver stopped before it finished\b|\bcould not read what the agent.s program sent\b|^\s*could not start .* check that it is installed|^\s*this version of .* is too old\b/iu.test(
      text,
    )
  )
    return true;
  // Before the model answered, a crash, a silent provider, or a turn SSHCode could not
  // start is not the model's work. Once it has answered, the same end may be its own doing.
  return (
    hasAssistantOutput === false &&
    (failure.code === "-32603" ||
      failure.class === "validation_error" ||
      // A checkout that could not be restored carries its error's own name.
      (failure.class === "unknown" && /^\w+Error$/u.test(failure.code ?? "")) ||
      /exited unexpectedly|stopped unexpectedly|\bprocess exited\b|stopped sending responses|did not answer|\bsent nothing for\b|event stream was lost/iu.test(
        text,
      ))
  );
}

/** A provider outage before any assistant output is not a model result. */
function isProviderOutage(failure: OrchestrationV2ProviderFailure): boolean {
  if (/^\D{0,12}5\d{2}(?![0-9])/u.test(failure.code ?? "")) return true;
  return /api[ _-]?error|(?:retry[ _-]?exhausted|retries exhausted|exhausted retries|retry limit|maximum retries|max retries)|overloaded|\b(?:at|out of) capacity\b|internal server error|service (?:is )?(?:temporarily )?unavailable|bad gateway|gateway time-?out|\b(?:status(?:[ _]?code)?|http(?:\/\d(?:\.\d)?)?|code)"?\s*[:=]?\s*5\d{2}(?![0-9])|\berror"?\s*[:=]\s*5\d{2}(?![0-9])|^\s*5\d{2}\b/iu.test(
    `${failure.code ?? ""} ${failure.message}`,
  );
}

/**
 * A task on the other computer keeps its error in that computer's records. Its card here holds
 * only the text for the lead, which starts with the reason.
 */
function remoteFailure(task: OrchestrationV2Subagent): {
  readonly failure?: OrchestrationV2ProviderFailure;
  readonly hasAssistantOutput?: boolean;
} {
  const handoff =
    task.remote === undefined || task.status !== "failed" || task.result === null
      ? undefined
      : readDelegatedFailureHandoff(task.result);
  if (handoff === undefined) return {};
  return {
    failure: { class: "unknown", message: handoff.failure, code: null, retryable: null },
    hasAssistantOutput: handoff.hasPartialWork,
  };
}

/** Titles, workspace isolation and workflow labels are metadata; prompts never enter rankings. */
export function terminalRunRecord(
  task: OrchestrationV2Subagent,
  metadata: {
    readonly title?: string;
    readonly isolated: boolean;
    readonly fixRounds: number;
    readonly hasAssistantOutput?: boolean;
    readonly provider?: ServerProvider;
    /** Provider failure from this task's result run. */
    readonly providerFailure?: OrchestrationV2ProviderFailure;
  },
): RunRecord | undefined {
  const { failure, hasAssistantOutput } =
    metadata.providerFailure === undefined
      ? remoteFailure(task)
      : { failure: metadata.providerFailure, hasAssistantOutput: metadata.hasAssistantOutput };
  if (
    task.origin !== "app_owned" ||
    task.title?.startsWith("Council: ") ||
    metadata.title?.startsWith("Council: ") ||
    (task.status === "failed" &&
      failure !== undefined &&
      (isAccountFailure(failure) ||
        isInfrastructureFailure(failure, hasAssistantOutput) ||
        (hasAssistantOutput === false && isProviderOutage(failure)))) ||
    (task.status !== "completed" &&
      task.status !== "failed" &&
      task.status !== "cancelled" &&
      task.status !== "interrupted")
  )
    return;
  const model = task.modelSelection?.model ?? task.model;
  if (!model) return;
  const finishedAt = DateTime.toEpochMillis(task.completedAt ?? task.updatedAt);
  // The role is data on the task. Tasks from before 2026-11-10 carry it as an app-written first
  // line of the brief instead; only that exact wrapper counts, never other prompt text.
  const role =
    task.role ??
    /^Act as the (implementation|research|review|design|test) sub-agent for this task\.\n\n/.exec(
      task.prompt.slice(0, 100),
    )?.[1];
  const roleKind =
    role === "design"
      ? "ui"
      : role === "implementation" || role === "test"
        ? "code"
        : role === "review" || role === "research"
          ? role
          : undefined;
  const catalogModel = metadata.provider?.models.find((candidate) => candidate.slug === model);
  const instanceId = task.modelSelection?.instanceId ?? task.providerInstanceId;
  return {
    taskId: task.id,
    instanceId,
    model,
    family: modelRankingFamily(
      catalogModel ?? { slug: model },
      metadata.provider ?? { driver: task.driver, instanceId },
    ),
    kind:
      roleKind ??
      inferTaskKind(
        `${task.title ?? ""} ${metadata.title ?? ""} ${task.workflow?.name ?? ""}`,
        metadata.isolated,
      ),
    ...(task.autoModel?.domain === undefined ? {} : { domain: task.autoModel.domain }),
    outcome: task.status,
    elapsedMs:
      task.startedAt === null
        ? 0
        : Math.max(0, finishedAt - DateTime.toEpochMillis(task.startedAt)),
    fixRounds: metadata.fixRounds,
    finishedAt,
  };
}
