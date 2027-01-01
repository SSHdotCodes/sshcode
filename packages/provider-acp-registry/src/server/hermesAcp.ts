import {
  type OrchestrationV2ProviderFailure,
  type ProviderApprovalOption,
} from "@t3tools/contracts";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { acpRequestErrorMessage } from "@t3tools/provider-acp/server/failure";
import {
  sessionUpdateIsReplay,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import type * as Acp from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { isHermesAcpInstance } from "../settings.ts";
import { followLogLines } from "./followLog.ts";
import { ownToolTitle } from "./ownToolTitles.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const entry = record(content[0]);
  const block = record(entry?.content);
  return entry?.type === "content" && block?.type === "text" && typeof block.text === "string"
    ? block.text
    : undefined;
}

function wireToolName(tool: AcpToolCallState): string | undefined {
  if (typeof tool.data.name === "string") return tool.data.name;
  const title = tool.data.title;
  return typeof title === "string" ? /^([a-z_][a-z_0-9]*)(?::|$)/u.exec(title)?.[1] : undefined;
}

/** Older Hermes versions explain a failed turn only in the reply. */
function hermesTurnFailureMessage(replyText: string | undefined) {
  const reason =
    /^(?:Provider said|Details): *(\S.*)$/mu.exec(replyText ?? "")?.[1] ??
    /^.*\bHTTP [45]\d{2}: *\S.*$/mu.exec(replyText ?? "")?.[0];
  return (
    reason?.trim() ??
    (replyText?.trim()
      ? "Hermes could not finish this turn. Its last message says why."
      : "Hermes could not finish this turn, so try again.")
  );
}

export function hermesTurnFailure(
  request: EffectAcpErrors.AcpRequestError,
  replyText: string | undefined,
  observedAtMs: number | undefined,
) {
  const surface = record(record(request.data)?.error_surface);
  const code = String(request.code);
  const usageWindow = surface?.layer === "billing" && surface.code === "usage_window";
  const limited = usageWindow || (surface?.layer === "provider" && surface.code === "rate_limit");
  // Hermes clears the reset time when a tool may already have acted. Parsing
  // the reply again could schedule a second run on reset or reconnect.
  if (surface?.tools_may_have_run === true) {
    const message = limited
      ? "Hermes reached a limit. The reset time is not known. Check what ran before trying again."
      : "Hermes may have used tools. Check what ran before trying again.";
    return makeProviderFailure({
      code,
      class: limited ? "usage_limit" : "provider_error",
      message,
      summary: message,
      retryable: false,
    });
  }
  if (limited) {
    // Hermes reports epoch seconds, including fractions. Reject a millisecond
    // timestamp rather than putting the chat to sleep for thousands of years.
    const seconds = surface.resets_at;
    const resetAt =
      surface.retryable === true &&
      typeof seconds === "number" &&
      seconds < 10_000_000_000 &&
      seconds * 1_000 > (observedAtMs ?? 0)
        ? DateTime.formatIso(DateTime.makeUnsafe(seconds * 1_000))
        : null;
    const limit = usageWindow ? "Hermes reached its plan limit." : "Hermes reached a rate limit.";
    const message = resetAt === null ? `${limit} The reset time is not known.` : limit;
    return makeProviderFailure({
      code,
      class: "usage_limit",
      message,
      summary: message,
      resetAt,
    });
  }
  if (surface?.layer === "billing" && surface.code === "billing")
    return makeProviderFailure({
      code,
      class: "billing_error",
      message: "The provider reported a billing problem to Hermes.",
    });
  return makeProviderFailure({
    cause: request,
    code,
    class: "provider_error",
    message: hermesTurnFailureMessage(replyText),
  });
}

const HERMES_WAIT_REPORT_MILLIS = 5 * 60_000;
const MAX_HERMES_LOG_MESSAGE_CHARS = 512;
const HERMES_ERROR_LOG_LINE =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:[.,]\d+)? (WARNING|ERROR) \[([^\]\r\n]+)\] [\w.-]+: (.*)$/u;

function capHermesLogMessage(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_HERMES_LOG_MESSAGE_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_HERMES_LOG_MESSAGE_CHARS - 1)}…`;
}

function parseHermesErrorLogLine(
  line: string,
  sessionId: string,
): { readonly level: "WARNING" | "ERROR"; readonly body: string } | undefined {
  const match = HERMES_ERROR_LOG_LINE.exec(line);
  if (match === null || match[2] !== sessionId) return undefined;
  return { level: match[1] as "WARNING" | "ERROR", body: match[3]! };
}

function hermesErrorLogPath(environment: NodeJS.ProcessEnv, path: Path.Path): string | undefined {
  const explicit = environment.HERMES_HOME?.trim();
  const home = explicit || (environment.HOME ? path.join(environment.HOME, ".hermes") : undefined);
  return home !== undefined && path.isAbsolute(home)
    ? path.join(home, "logs", "errors.log")
    : undefined;
}

/**
 * Hermes (1.1) tells an ACP client nothing about a failed model request: not that it tries again
 * for minutes, and not that it waits up to six hours for the network. It writes both to
 * `logs/errors.log` in its home, one line each, tagged with the session.
 */
export function makeHermesRetryWatcher(input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}): NonNullable<AcpAdapterV2Flavor["watchProviderRetries"]> {
  const { environment, fileSystem: fs, path } = input;
  const file = hermesErrorLogPath(environment, path);
  if (file === undefined) return () => Effect.succeed(Effect.undefined);

  return Effect.fnUntraced(function* (sessionId: string) {
    const newLines = yield* followLogLines(fs, Effect.succeed(file));
    let attempt = 0;
    let reason = "Connection error.";
    let waitReportedAt: number | undefined;

    return Effect.gen(function* () {
      let retryDelayMs: number | undefined;
      let retried = false;
      for (const line of yield* newLines) {
        const entry = parseHermesErrorLogLine(line, sessionId);
        if (entry === undefined || entry.level !== "WARNING") continue;
        const failed = /^API call failed \(attempt .*? summary=(.+)$/u.exec(entry.body)?.[1];
        const delay =
          /^(?:Retrying API call in|Provider unavailable .*? retrying in) ([\d.]+)s\b/u.exec(
            entry.body,
          );
        const waits = /^Network unreachable .*? waiting for connectivity\b/u.test(entry.body);
        if (failed !== undefined) reason = capHermesLogMessage(failed);
        if (failed !== undefined || delay !== null) waitReportedAt = undefined;
        if (delay === null && !waits) continue;
        retried = true;
        attempt += 1;
        retryDelayMs = delay === null ? undefined : Math.round(Number(delay[1]) * 1000);
        if (waits) waitReportedAt = 0;
      }

      const now = yield* Clock.currentTimeMillis;
      if (waitReportedAt !== undefined) {
        if (!retried && now - waitReportedAt < HERMES_WAIT_REPORT_MILLIS) return undefined;
        waitReportedAt = now;
      } else if (!retried) return undefined;
      return {
        attempt,
        ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
        failure:
          waitReportedAt === undefined
            ? makeProviderFailure({ message: reason, class: "provider_error", retryable: true })
            : makeProviderFailure({
                message:
                  "No connection to the provider. Hermes continues by itself when it is back.",
                class: "transport_error",
                retryable: true,
              }),
      };
    }).pipe(Effect.orElseSucceed(() => undefined));
  });
}

/** Older Hermes releases encode shell results as a single ACP text block. */
function hermesTerminalResult(text: string) {
  const header = /^(?:terminal result|✅ terminal completed)\r?\n/u.exec(text);
  if (!header) return undefined;
  const body = text.slice(header[0].length);
  // Only consume the footer at the end. Stdout can itself contain Markdown fields.
  const footer =
    /(?:^|\r?\n)- \*\*(?:exit_code|returncode):\*\* (-?\d+)(?:\r?\n- \*\*(?:approval|session_id|pid):\*\* [^\r\n]*)*\s*$/u.exec(
      body,
    );
  const output = body.slice(0, footer?.index).replace(/^- \*\*output:\*\* ?/u, "");
  if (!body.startsWith("- **output:**") && output.length > 0) return undefined;
  const exitCode = footer ? Number(footer[1]) : undefined;
  return { output, ...(Number.isSafeInteger(exitCode) ? { exitCode } : {}) };
}

function normalizeCommand(tool: AcpToolCallState, text?: string): AcpToolCallState {
  const input = record(tool.data.rawInput);
  const output = record(tool.data.rawOutput);
  const preview =
    (tool.status === "pending" || tool.status === "inProgress") && text?.startsWith("$ ")
      ? text.slice(2).trim()
      : undefined;
  const command =
    (typeof input?.command === "string" ? input.command.trim() : undefined) ||
    preview ||
    tool.command ||
    (typeof output?.command === "string" ? output.command.trim() : undefined);
  const result = text === undefined ? undefined : hermesTerminalResult(text);
  const exitCode = result?.exitCode ?? output?.exit_code ?? output?.exitCode ?? output?.returncode;
  const status =
    tool.status === "completed" && typeof exitCode === "number" && exitCode !== 0
      ? "failed"
      : tool.status;
  return {
    ...tool,
    ...(status === undefined ? {} : { status }),
    title: "Ran command",
    ...(command ? { command } : {}),
    data: {
      ...tool.data,
      // The start block is a command preview. Leave the output empty until Hermes returns it.
      ...(preview ? { rawOutput: undefined, content: undefined } : {}),
      ...(result !== undefined ? { rawOutput: result } : {}),
      ...(typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
    },
  };
}

function diffs(content: unknown): ReadonlyArray<unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  const patches = content.filter((entry) => record(entry)?.type === "diff");
  return patches.length > 0 ? patches : undefined;
}

function editConfirmation(text: string | undefined): boolean {
  return text !== undefined && /^✅ (?:write_file|patch) completed\b/u.test(text);
}

function normalizeEdit(tool: AcpToolCallState, text?: string): AcpToolCallState {
  const reportedDiffs = diffs(tool.data.content);
  if (
    tool.status === "completed" &&
    reportedDiffs === undefined &&
    (editConfirmation(text) || (text === undefined && tool.data.rawOutput === undefined))
  ) {
    return {
      ...tool,
      data: { ...tool.data, content: tool.data.hermesProposedDiff, rawOutput: undefined },
    };
  }
  if (tool.status === "pending" || tool.status === "inProgress") {
    return {
      ...tool,
      data: {
        ...tool.data,
        ...(reportedDiffs === undefined
          ? { content: undefined }
          : { hermesProposedDiff: reportedDiffs }),
      },
    };
  }
  return tool;
}

function captureEditProposal(
  request: Acp.RequestPermissionRequest,
  tools: ReadonlyMap<string, AcpToolCallState>,
): AcpToolCallState | undefined {
  const proposal = request.toolCall;
  if (!/^edit-approval-\d+$/u.test(proposal.toolCallId) || proposal.kind !== "edit")
    return undefined;
  const args = record(record(proposal.rawInput)?.arguments);
  // Hermes uses the newText slot for the patch instructions in this mode.
  // A completed call can still report the actual applied diff.
  if (args?.mode === "patch") return undefined;
  const content = diffs(proposal.content);
  const path = args?.path ?? record(content?.[0])?.path;
  if (typeof path !== "string" || content === undefined) return undefined;
  let match: AcpToolCallState | undefined;
  for (const tool of tools.values()) {
    if (tool.kind !== "edit" || (tool.status !== "pending" && tool.status !== "inProgress"))
      continue;
    const locations = tool.data.locations;
    if (
      record(tool.data.rawInput)?.path !== path &&
      !(Array.isArray(locations) && locations.some((location) => record(location)?.path === path))
    )
      continue;
    // Parallel edits to the same file cannot be correlated from the permission id.
    if (match !== undefined) return undefined;
    match = tool;
  }
  return match === undefined
    ? undefined
    : {
        ...match,
        data: { ...match.data, hermesProposedDiff: content },
      };
}

function stripReadLineNumbers(text: string): string {
  const prefix = /^[ \t]*\d+\|/u;
  const lines = text.split("\n");
  if (
    !lines.every((line, index) => prefix.test(line) || (index === lines.length - 1 && line === ""))
  ) {
    return text;
  }
  return lines.map((line) => line.replace(prefix, "")).join("\n");
}

function normalizeRead(tool: AcpToolCallState, text: string | undefined): AcpToolCallState {
  const input = record(tool.data.rawInput);
  const [filePath] = collectToolFilePaths({ locations: tool.data.locations });
  const output = record(tool.data.rawOutput);
  const fenced = text?.match(/^Read [^\r\n]+\r?\n\r?\n(`{3,})\r?\n([\s\S]*?)\r?\n\1(?=\r?\n|$)/u);
  const plain =
    typeof output?.content === "string"
      ? stripReadLineNumbers(output.content)
      : fenced?.[2] !== undefined
        ? stripReadLineNumbers(fenced[2]) + (text?.slice(fenced[0].length) ?? "")
        : text;
  return {
    ...tool,
    data: {
      ...tool.data,
      ...(filePath !== undefined && collectToolFilePaths(input).length === 0
        ? { rawInput: { ...input, file_path: filePath } }
        : {}),
      ...(plain === undefined || typeof tool.data.rawOutput === "string"
        ? {}
        : { rawOutput: plain }),
    },
  };
}

function normalizeHermesToolCall(tool: AcpToolCallState): AcpToolCallState {
  const text = contentText(tool.data.content);
  const name = wireToolName(tool);
  const wireTitle = typeof tool.data.title === "string" ? tool.data.title : name;
  // Hermes files its own tools under reading, editing and commands too. The input comes along for
  // some of them only, a preview of it stands behind the name in every title.
  const ownTitle =
    name &&
    ownToolTitle(name, tool.data.rawInput, wireTitle?.slice(name.length).replace(/^: /u, ""));
  if (name?.startsWith("browser_")) {
    return {
      ...tool,
      kind: "other",
      toolSurface: "browser",
      title: ownTitle ?? wireTitle ?? name,
      data: { ...tool.data, name },
    };
  }
  if (name === "delegate_task") return { ...tool, kind: "other", data: { ...tool.data, name } };
  if (name && ownTitle) {
    return { ...tool, kind: "other", title: ownTitle, data: { ...tool.data, name } };
  }
  if (tool.kind === "execute") {
    return normalizeCommand(tool, text);
  }
  if (tool.kind === "read") {
    return normalizeRead(tool, text);
  }
  if (tool.kind === "edit") return normalizeEdit(tool, text);
  if (name === "search_files") {
    const input = record(tool.data.rawInput);
    const pattern =
      typeof input?.pattern === "string"
        ? input.pattern
        : text?.match(/^Searching for '([\s\S]+)' \((?:content|files)\)/u)?.[1];
    const [path] = collectToolFilePaths(tool.data);
    return pattern === undefined
      ? tool
      : {
          ...tool,
          searchPattern: pattern,
          data: {
            ...tool.data,
            rawInput: { ...input, pattern, ...(path === undefined ? {} : { path }) },
          },
        };
  }
  if (name === "web_search") {
    const query = text?.match(/^Searching the web for: (.+)$/u)?.[1];
    const input = record(tool.data.rawInput);
    return {
      ...tool,
      kind: "search",
      data: {
        ...tool.data,
        name,
        title: "Web search",
        rawInput: { ...input, variant: "web_search", ...(query === undefined ? {} : { query }) },
      },
    };
  }
  if (name === "web_extract") {
    const input = record(tool.data.rawInput);
    const url =
      input?.url ??
      (Array.isArray(input?.urls) ? input.urls[0] : undefined) ??
      (typeof tool.data.title === "string"
        ? tool.data.title.slice("web_extract: ".length)
        : undefined);
    return {
      ...tool,
      kind: "fetch",
      title: "Web fetch",
      data: {
        ...tool.data,
        ...(typeof url === "string" && /^https?:\/\/[^\s…]+$/u.test(url)
          ? { rawInput: { ...input, url } }
          : {}),
      },
    };
  }
  return tool;
}

function approvalOptions(
  request: Acp.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (id: string, kind: Acp.PermissionOption["kind"]) =>
    request.options.some((option) => option.optionId === id && option.kind === kind);
  return [
    { decision: "cancel", label: "Cancel" },
    ...(has("deny", "reject_once") ? [{ decision: "decline", label: "Decline" } as const] : []),
    ...(has("allow_session", "allow_always")
      ? [{ decision: "acceptForSession", label: "Allow for session" } as const]
      : []),
    ...(has("allow_once", "allow_once") ? [{ decision: "accept", label: "Approve" } as const] : []),
  ];
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const lostTurns = (error: EffectAcpErrors.AcpError) => {
  const message = isAcpRequestError(error) ? acpRequestErrorMessage(error) : "";
  return message.includes("(nothing was submitted)")
    ? [...message.matchAll(/`(\/discard \w+)`/gu)].map((lost) => lost[1]!)
    : [];
};

const decodeDispatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ status: Schema.Literal("dispatched"), goals: Schema.Array(Schema.String) }),
  ),
);

/**
 * Hermes' own `delegate_task`, one call for one or more tasks. They always run in the background:
 * the call ends at launch, and Hermes gives the answers in a turn of its own.
 */
const extractHermesSubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  tool,
) => {
  if (wireToolName(tool) !== "delegate_task") return undefined;
  const text = contentText(tool.data.content) ?? "";
  const dispatch = Option.getOrUndefined(decodeDispatch(text));
  const goals =
    dispatch?.goals ??
    [...text.matchAll(/^(?:\d+\. |Delegating task:\n)(.+)$/gmu)].map((goal) => goal[1]!);
  const failure = /^Delegation failed: ([\s\S]+)$/u.exec(text)?.[1];
  const titled = /^delegate_task: (?:\d+ tasks: )?(.+)$/u.exec(String(tool.data.title))?.[1];
  const prompt =
    goals.length > 1
      ? goals.map((goal, index) => `${index + 1}. ${goal}`).join("\n")
      : (goals[0] ?? (failure === undefined ? undefined : titled));
  if (prompt === undefined) return undefined;
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt,
    title: goals.length > 1 ? `${goals.length} tasks` : null,
    model: null,
    status: failure === undefined && tool.status !== "failed" ? "running" : "failed",
    result: failure ?? null,
  };
};

/** Recognizes Hermes's own error reply text on a failed background answer turn. */
export function hermesBackgroundFailureMessage(replyText: string | undefined): string | undefined {
  const text = replyText?.trim();
  if (!text) return undefined;
  const isErrorReply =
    text.includes("Your request was not processed.") ||
    (/\bhermes doctor\b/u.test(text) && /^(?:Provider said|Details):/mu.test(text));
  if (!isErrorReply) return undefined;
  return hermesTurnFailureMessage(text);
}

/**
 * Parses a batch of lines from Hermes's `logs/errors.log` for one session, reporting both
 * in-flight retries (including auto-recovery cycles) and non-retryable/exhausted failures.
 */
export function parseHermesErrorLogBatch(
  lines: ReadonlyArray<string>,
  sessionId: string,
  state: { attempt: number; reason: string; waitReportedAt: number | undefined },
): {
  readonly retry?: {
    readonly attempt: number;
    readonly retryDelayMs?: number;
    readonly failure: OrchestrationV2ProviderFailure;
  };
  readonly terminalFailure?: OrchestrationV2ProviderFailure;
} {
  let retryDelayMs: number | undefined;
  let retried = false;
  let terminalFailure: OrchestrationV2ProviderFailure | undefined;

  for (const line of lines) {
    const entry = parseHermesErrorLogLine(line, sessionId);
    if (entry === undefined) continue;
    const failed = /^API call failed \(attempt .*? summary=(.+)$/u.exec(entry.body)?.[1];
    const delay =
      /^(?:Retrying API call in|Provider unavailable .*? retrying in) ([\d.]+)s\b/u.exec(
        entry.body,
      );
    const waits = /^Network unreachable .*? waiting for connectivity\b/u.test(entry.body);
    const nonRetryable = /^Non-retryable client error: (.+)$/u.exec(entry.body)?.[1];
    if (failed !== undefined) state.reason = capHermesLogMessage(failed);
    if (failed !== undefined || delay !== null) state.waitReportedAt = undefined;
    if (nonRetryable !== undefined) {
      terminalFailure = makeProviderFailure({
        message: capHermesLogMessage(state.reason || nonRetryable),
        class: "provider_error",
      });
      continue;
    }
    if (delay === null && !waits) continue;
    retried = true;
    state.attempt += 1;
    retryDelayMs = delay === null ? undefined : Math.round(Number(delay[1]) * 1000);
    if (waits) state.waitReportedAt = 0;
  }

  return {
    ...(retried
      ? {
          retry: {
            attempt: state.attempt,
            ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
            failure:
              state.waitReportedAt === undefined
                ? makeProviderFailure({
                    message: state.reason || "Connection error.",
                    class: "provider_error",
                    retryable: true,
                  })
                : makeProviderFailure({
                    message:
                      "No connection to the provider. Hermes continues by itself when it is back.",
                    class: "transport_error",
                    retryable: true,
                  }),
          },
        }
      : {}),
    ...(terminalFailure === undefined ? {} : { terminalFailure }),
  };
}

type HermesContext = Pick<
  AcpAdapterV2ExtensionContext,
  "runtime" | "reportForegroundWork" | "reportProviderRetry"
>;

/**
 * Hermes answers the end of its background work in a turn of its own and never says when that turn
 * is over. Its last word is text, so a short silence after text ends the turn. When a background
 * answer retries or fails silently on ACP, Hermes still logs every attempt to `logs/errors.log`.
 */
const registerHermesTurns = (
  context: HermesContext,
  host: Parameters<typeof makeHermesRetryWatcher>[0],
) => {
  const { forkInRuntime, isPromptActive, promptGeneration } = context.runtime;
  let turn:
    | {
        sessionId: string;
        generation: number | undefined;
        quietSeconds: number;
        spoke: boolean;
        text: string;
        failure?: OrchestrationV2ProviderFailure | undefined;
      }
    | undefined;
  const newLogState = () => ({
    attempt: 0,
    reason: "",
    waitReportedAt: undefined as number | undefined,
  });
  let watching:
    | { sessionId: string; pending: Set<string>; logState: ReturnType<typeof newLogState> }
    | undefined;
  const { environment, fileSystem: fs, path } = host;
  const errorLogFile = hermesErrorLogPath(environment, path);

  // Hermes gives no task id with its answer. One answer consumes one launch.
  const resetTurn = () => {
    turn = undefined;
    if (watching) {
      watching.pending.delete(watching.pending.values().next().value!);
      if (!watching.pending.size) watching = undefined;
      else watching.logState = newLogState();
    }
  };

  const superseded = () => turn && turn.generation !== promptGeneration?.();
  const startOwnTurn = Effect.fnUntraced(function* (sessionId: string) {
    if (turn) return turn;
    turn = { sessionId, generation: promptGeneration?.(), quietSeconds: 0, spoke: false, text: "" };
    const own = turn;
    yield* context.reportForegroundWork({ sessionId, state: "running", ownTurn: true });
    const waitForEnd = Effect.gen(function* () {
      while (own.quietSeconds < (own.spoke ? 3 : 120)) {
        yield* Effect.sleep("1 second");
        if (turn !== own) return;
        if ((yield* isPromptActive) || superseded()) return resetTurn();
        own.quietSeconds++;
      }
      const message = hermesBackgroundFailureMessage(own.text);
      const failure =
        own.failure ??
        (message === undefined
          ? undefined
          : makeProviderFailure({ message, class: "provider_error" }));
      resetTurn();
      yield* context.reportForegroundWork({
        sessionId,
        state: "idle",
        ownTurn: true,
        ...(failure === undefined ? {} : { failure }),
      });
    });
    yield* forkInRuntime(waitForEnd);
    return own;
  });

  const ensureErrorLogWatcher = (sessionId: string, id: string) =>
    Effect.gen(function* () {
      if (errorLogFile === undefined) return;
      if (watching) {
        watching.pending.add(id);
        return;
      }
      watching = { sessionId, pending: new Set([id]), logState: newLogState() };
      const watch = watching;
      const newLines = yield* followLogLines(fs, Effect.succeed(errorLogFile));
      const poll = Effect.gen(function* () {
        while (watch.pending.size > 0) {
          yield* Effect.sleep("2 seconds");
          if (watching !== watch) return;
          const lines = yield* newLines.pipe(Effect.orElseSucceed(() => []));
          if (watching !== watch) return;
          const active = yield* isPromptActive;
          if (turn && (active || superseded())) resetTurn();
          if (watching !== watch || lines.length === 0 || active) continue;
          const parsed = parseHermesErrorLogBatch(lines, sessionId, watch.logState);
          if (parsed.retry !== undefined) {
            const own = yield* startOwnTurn(sessionId);
            own.quietSeconds = 0;
            own.failure = parsed.retry.failure;
            yield* context.reportProviderRetry({ sessionId, ...parsed.retry });
          }
          if (parsed.terminalFailure && watching === watch) {
            resetTurn();
            yield* context.reportForegroundWork({
              sessionId,
              state: "idle",
              ownTurn: true,
              failure: parsed.terminalFailure,
            });
          }
        }
      });
      yield* forkInRuntime(poll);
    });

  return context.runtime.handleSessionUpdate((notification) =>
    Effect.gen(function* () {
      const { sessionId, update } = notification;
      if (watching && watching.sessionId !== sessionId) watching = undefined;
      if (turn && turn.sessionId !== sessionId) turn = undefined;
      if (sessionUpdateIsReplay(notification)) return;
      const active = yield* isPromptActive;
      if (turn && (active || superseded())) resetTurn();
      if (
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
        update.status === "completed"
      ) {
        const text = contentText(update.content);
        if (
          text?.includes("notify_on_complete:** True") ||
          (text?.includes("Background process started") &&
            !text.includes("notify_on_complete:** False")) ||
          (text?.startsWith("{") && Option.isSome(decodeDispatch(text))) ||
          (typeof update.title === "string" &&
            update.title.startsWith("delegate_task") &&
            !text?.startsWith("Delegation failed:"))
        ) {
          yield* ensureErrorLogWatcher(sessionId, update.toolCallId);
        }
      }
      const isText = update.sessionUpdate === "agent_message_chunk";
      if (isText || update.sessionUpdate === "agent_thought_chunk") {
        // Hermes' notices about the session have no message id.
        if (update.messageId == null) return;
      } else if (
        update.sessionUpdate !== "tool_call" &&
        update.sessionUpdate !== "tool_call_update"
      )
        return;
      if (active) return;
      const own = yield* startOwnTurn(sessionId);
      if (update.sessionUpdate !== "tool_call_update") own.spoke = isText;
      own.quietSeconds = 0;
      if (isText && update.content.type === "text") {
        own.text += update.content.text;
        own.failure = undefined;
      }
    }),
  );
};

/**
 * A turn cut off with Hermes itself, as in a power cut, blocks its chat: Hermes refuses every
 * prompt until `/discard <id>` lets go of that turn. SSHCode has already shown it as failed, so it
 * does that and sends the prompt again, which Hermes says it has not taken.
 */
export const discardLostHermesTurns = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
  let receipts = 0;
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => {
        const { update } = notification;
        if (
          receipts > 0 &&
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text" &&
          update.content.text.startsWith("Discarded the lost turn.")
        ) {
          receipts -= 1;
          return Effect.void;
        }
        return handler(notification);
      }),
    prompt: (payload, options) =>
      runtime.prompt(payload, options).pipe(
        Effect.catchIf(
          (error) => lostTurns(error).length > 0,
          (error) =>
            Effect.forEach(lostTurns(error), (command) => {
              receipts += 1;
              return runtime.prompt({ prompt: [{ type: "text", text: command }] });
            }).pipe(Effect.andThen(runtime.prompt(payload, options))),
        ),
      ),
  };
};

// After a cut stream Hermes asks the model to continue. Each part ends with
// usage, then Hermes sends their newline-joined text as a last chunk on the
// same message. Only that exact recap is a replacement.
function makeHermesUpdates() {
  let messageId: string | undefined;
  let current = "";
  const parts: string[] = [];
  return (notification: Acp.SessionNotification): Acp.SessionNotification => {
    if (sessionUpdateIsReplay(notification)) return notification;
    const { update } = notification;
    if (update.sessionUpdate === "usage_update" && current) {
      parts.push(current);
      current = "";
    }
    if (
      update.sessionUpdate !== "agent_message_chunk" ||
      update.content.type !== "text" ||
      !update.messageId
    )
      return notification;
    if (messageId !== update.messageId) {
      messageId = update.messageId;
      current = "";
      parts.length = 0;
    }
    const text = update.content.text;
    if (
      !current &&
      parts.length > 1 &&
      text.startsWith("\n\n") &&
      text.slice(2) === parts.join("\n").replace(/^\n\n/, "")
    ) {
      parts.length = 0;
      return {
        ...notification,
        update: { ...update, sessionUpdate: "agent_message", messageId, content: [update.content] },
      };
    }
    current += text;
    return notification;
  };
}

export function hermesAcpPresentation(
  settings: Parameters<typeof isHermesAcpInstance>[0],
  host: Parameters<typeof makeHermesRetryWatcher>[0],
) {
  if (!isHermesAcpInstance(settings)) return {};
  return {
    makeTurnUpdateNormalizer: makeHermesUpdates,
    normalizeToolCall: normalizeHermesToolCall,
    watchProviderRetries: makeHermesRetryWatcher(host),
    captureToolPermissionDetails: captureEditProposal,
    approvalOptions,
    approvalPrompt: ({ toolCall }) =>
      toolCall.kind === "edit" ? toolCall.title?.trim() || undefined : undefined,
    omitToolCall: (tool) =>
      /^(?:edit-approval|perm-check)-\d+$/u.test(tool.toolCallId) ||
      (/^todo(?:_list)?$/u.test(wireToolName(tool) ?? "") && tool.status !== "failed"),
    trimAssistantLeadingBlankLines: true,
    enablePostSettleContinuation: true,
    wakeOnDetachedRequest: true,
    wakeOnProviderRetry: true,
    extractSubagentUpdate: extractHermesSubagentUpdate,
    subagentsIdleOnTurnCompletion: true,
    registerExtensions: (context: HermesContext) => registerHermesTurns(context, host),
    toolAbandonedOnCancel: (tool) =>
      tool.status === "failed" &&
      contentText(tool.data.content) ===
        "This tool call ended without a result (blocked, denied, or interrupted).",
  } satisfies Partial<AcpAdapterV2Flavor>;
}
