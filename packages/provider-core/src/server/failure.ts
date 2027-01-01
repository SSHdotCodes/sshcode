import { PROVIDER_DISPLAY_NAMES, PROVIDER_WAIT_CODE, TURN_STOPPED_CODE } from "@t3tools/contracts";
import type {
  NodeId,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderRetry,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { DISK_FULL_REASON, isDiskFullMessage } from "@t3tools/shared/diskFull";
import { formatWorkDuration } from "@t3tools/shared/orchestrationTiming";
import { isRefusedKey, REFUSED_KEY_REASON } from "@t3tools/shared/refusedKey";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Cause from "effect/Cause";

import * as IdAllocator from "./IdAllocator.ts";
import * as Schema from "effect/Schema";

/** Raised when portable history does not fit the target provider's context window. */
export class ContextHandoffBudgetError extends Schema.TaggedError<ContextHandoffBudgetError>()(
  "ContextHandoffBudgetError",
  {},
) {
  override get message() {
    return "This chat is too long for this model. Compact it, or pick a model with a larger context window. Your message was not cut short.";
  }
}

export class ProviderModelOptionError extends Schema.TaggedError<ProviderModelOptionError>()(
  "ProviderModelOptionError",
  { option: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return `The selected ${this.option} is unavailable for this model, so choose a supported value and try again.`;
  }
}

export const MAX_PROVIDER_FAILURE_MESSAGE_LENGTH = 4_096;
export const MAX_PROVIDER_FAILURE_CODE_LENGTH = 128;

const DEFAULT_PROVIDER_FAILURE_MESSAGE = "The agent could not finish this turn. Try again.";

// Codex 0.177+ checks access against managed `allowed_permission_profiles`.
const CODEX_PERMISSION_PROFILE_REJECTION =
  /managed requirements do not allow `(:?[A-Za-z][\w-]{0,63})`/u;

const MAX_DETAIL_LENGTH = 600;

/** For a program that is not where the provider's settings say, or cannot be run. */
export const cannotStart = (program: string) =>
  `Could not start ${program}. Check that it is installed and that its path in the provider settings is right.`;

/** For a program that does not know an option or command SSHCode starts it with. */
export const programTooOld = (program: string) =>
  `This version of ${program} is too old, so update it in Settings › Providers.`;

// Recorded from claude, codex, grok, devin, muse, agy, pi, step, qwen, kimi, vibe, hermes and
// opencode; the others are how argparse, click and Go's flag parsers say it.
const REJECTED_LAUNCH =
  /\b(?:unknown|unexpected|unrecognized) (?:option|argument|flag|command|subcommand)s?\b|\bis not a `[\w-]+` command\b|\binvalid choice: |\bno such (?:option|command)\b|\bflag provided but not defined\b/iu;

/**
 * Whether a program ended because it did not understand how it was started. Only for an exit
 * before the program answered: later, its error output can quote what its own commands said.
 */
export const isRejectedLaunch = (exitCode: unknown, errorOutput: unknown): boolean =>
  (exitCode === 1 || exitCode === 2) &&
  typeof errorOutput === "string" &&
  REJECTED_LAUNCH.test(errorOutput);

/** For a program whose message was cut or damaged, or is not in its protocol. */
export const UNREADABLE_OUTPUT =
  "SSHCode could not read what the agent's program sent, so the turn was stopped. Try again; if it happens again, update the program in Settings › Providers.";

/** Why a session was closed: its chat got another permission mode. */
export const RUNTIME_MODE_CHANGED = "Runtime mode changed.";
/** A person restarted or disconnected the agent. Apps send this reason with the command. */
export const CLIENT_REQUESTED = "client-requested";
/** Its chat goes on with another program, account or model. */
export const SELECTION_CHANGED = "Provider or model selection changed.";
/** A run fell behind the session's other readers and lost updates. */
export const PROVIDER_EVENT_QUEUE_FULL =
  "SSHCode's queue filled up before it could save all the agent's updates. Check what ran before trying again.";

/** The agent's side ended the stream without a word, perhaps while no turn was running. */
export const PROVIDER_EVENT_STREAM_ENDED = "Provider event stream ended unexpectedly.";

/** Whether the program took a request at its start and never answered it. */
export function isUnansweredStart(error: unknown): boolean {
  for (let depth = 0; depth < 16 && error != null; depth++) {
    const tag = field(error, "_tag");
    if (
      (tag === "AcpTransportError" &&
        / timed out waiting for RPC response/u.test(stringField(error, "detail") ?? "")) ||
      // Codex gives up its handshake after 30 seconds, but each of these after two minutes.
      (tag === "CodexAppServerUnresponsiveError" &&
        /^thread\/(?:start|resume)$/u.test(String(field(error, "method"))))
    )
      return true;
    error = field(error, "cause");
  }
  return false;
}

function detailText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replaceAll(/\s+/gu, " ").trim();
  return text.length === 0 ? undefined : text.slice(0, MAX_DETAIL_LENGTH);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * What the agent said went wrong. ACP agents that let an API error escape get
 * it wrapped as "Internal error" with the real text in `data.details`, or with
 * the API's own JSON error body as `data`.
 */
function requestErrorDetail(data: unknown): string | undefined {
  return (
    detailText(data) ??
    detailText(field(data, "details")) ??
    detailText(field(data, "detail")) ??
    detailText(field(data, "message")) ??
    detailText(field(data, "error")) ??
    detailText(field(field(data, "error"), "message")) ??
    // MiniMax's API.
    detailText(field(field(data, "base_resp"), "status_msg"))
  );
}

/** The text of a protocol error, with the agent's explanation when it sent one. */
export function acpRequestErrorMessage(cause: {
  readonly errorMessage: string;
  readonly data?: unknown;
}): string {
  const detail = requestErrorDetail(cause.data);
  // The JSON-RPC title for an uncaught error says nothing next to the reason.
  const title = cause.errorMessage.replace(/^\s*internal error:\s*(?=\S)/iu, "");
  if (/^\s*internal error[.!]?\s*$/iu.test(title)) {
    if (detail !== undefined) return detail;
    // A name such as "queue_paused" is no explanation, but more than the title alone.
    const name = detailText(field(cause.data, "reason")) ?? detailText(field(cause.data, "code"));
    return name === undefined ? title : `${title.trim()}: ${name}`;
  }
  return detail === undefined || title.includes(detail) ? title : `${title}: ${detail}`;
}

/** Upstream HTTP errors may be nested inside a JSON-RPC Internal error. */
function rpcHttpStatus(cause: Record<string, unknown>): number | undefined {
  const data = cause.data;
  const nested = field(data, "error");
  return [
    cause.code,
    field(data, "status"),
    field(data, "statusCode"),
    field(data, "code"),
    field(nested, "code"),
    field(nested, "statusCode"),
    field(nested, "status"),
  ]
    .map((status) => httpStatusCode(typeof status === "number" ? String(status) : status))
    .find((status) => status !== undefined);
}

/** Translate known categories without exposing arbitrary provider defect text. */
const CURSOR_ERROR_NAMES: ReadonlySet<string> = new Set([
  "AuthenticationError",
  "RateLimitError",
  "ConfigurationError",
  "NetworkError",
]);

/** The HTTP status a Cursor SDK error code stands for, when its words alone may not say it. */
export function cursorErrorStatus(code: string | undefined): number | undefined {
  if (code === undefined) return undefined;
  if (/RATE_LIMIT|USAGE_LIMIT|^RESOURCE_EXHAUSTED$/iu.test(code)) return 429;
  return /^(?:unavailable|deadline_exceeded|timeout|connection_stalled)$/iu.test(code)
    ? 503
    : undefined;
}

function causeDetails(
  cause: unknown,
  knownOnly = false,
): {
  readonly message: string | undefined;
  readonly statusCode?: number;
  readonly invalidSelection?: boolean;
  readonly code?: string;
} {
  const seen = new Set<unknown>();
  let message: string | undefined;
  let program = "the provider’s program";
  let opening = false;
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause !== "object") break;
      const record = cause as Record<string, unknown>;
      // Read from the fixed codes alone, 13 is SQLite's: the words around them can be private.
      if (
        (typeof record.code === "string" && isDiskFullMessage(record.code)) ||
        (typeof record.errcode === "number" && (record.errcode & 0xff) === 13)
      )
        return { message: DISK_FULL_REASON };
      // A wrapped socket error can be the only evidence of an outage. The error's
      // text may contain private data, so use only the system's fixed code.
      if (cause instanceof TypeError && cause.message === "fetch failed")
        return { message: "fetch failed" };
      if (typeof record.code === "string" && SOCKET_CODE.test(record.code))
        return { message: `Connection failed (${record.code}).` };
      // Every ACP registry agent shares one driver, so its name says nothing.
      if (typeof record.driver === "string" && record.driver !== "acpRegistry")
        program = PROVIDER_DISPLAY_NAMES[record.driver as ProviderDriverKind] ?? program;
      switch (record._tag) {
        case "ContextHandoffBudgetError":
          return { message: new ContextHandoffBudgetError().message };
        case "ProviderCompactionUnsupportedError":
        case "ClaudeBackgroundWorkBlocksQueryReplacementError":
        case "ClaudeMcpRegistrationTimeoutError":
          return { message: stringField(cause, "message") };
        case "AcpModelSelectionError":
        case "PiModelSelectionError":
        case "ProviderModelOptionError":
          return { message: stringField(cause, "message"), invalidSelection: true };
        case "CodexAppServerProcessExitedError":
          if (record.diagnosis === "rejected_launch" && record.code === 2)
            return { message: programTooOld("Codex") };
          if (record.diagnosis === "out_of_memory")
            return { message: "Codex stopped unexpectedly (out of memory)." };
          if (record.diagnosis === "sign_in_expired")
            return { message: "Codex stopped unexpectedly (sign-in expired)." };
          if (
            typeof record.signal === "number" &&
            Number.isSafeInteger(record.signal) &&
            record.signal > 0 &&
            record.signal < 128
          )
            return { message: `Codex was killed by signal ${record.signal}.` };
          return {
            message:
              typeof record.code === "number" &&
              Number.isSafeInteger(record.code) &&
              record.code !== 0
                ? `Codex exited unexpectedly with code ${record.code}.`
                : "Codex exited unexpectedly.",
          };
        case "ClaudeAgentSdkQueryRunnerError": {
          if (record.rejectedLaunch === true) return { message: programTooOld("Claude") };
          if (typeof record.startupFailure === "string") return { message: record.startupFailure };
          if (field(record.cause, "_tag") === "ClaudeCutMessageError")
            return { message: UNREADABLE_OUTPUT };
          // The SDK's own fixed text. What follows it is the program's private error output.
          const exit =
            /^Claude Code process (?:exited with code (\d{1,3})|terminated by signal (SIG[A-Z0-9]{1,8}))\b/u.exec(
              stringField(record.cause, "message") ?? "",
            );
          if (exit === null) break;
          if (exit[1] === "126" || exit[1] === "127") return { message: cannotStart("Claude") };
          return {
            message:
              exit[2] === undefined
                ? `Claude exited unexpectedly with code ${exit[1]}.`
                : `Claude was killed by signal ${exit[2]}.`,
          };
        }
        case "CursorAgentSdkRunnerError": {
          // Cursor words these for the person. Anything else it throws may hold private text.
          const thrown = record.cause;
          if (!CURSOR_ERROR_NAMES.has(String(field(thrown, "name")))) break;
          const statusCode = cursorErrorStatus(stringField(thrown, "code"));
          return {
            message: stringField(thrown, "message"),
            ...(statusCode === undefined ? {} : { statusCode }),
          };
        }
        case "CodexAppServerInputStreamEndedError":
          return { message: "Codex stopped sending responses." };
        case "CodexAppServerRequestError":
          if (record.operation === "receive-response") {
            const statusCode = rpcHttpStatus(record);
            const message = stringField(cause, "message");
            const profile = message && CODEX_PERMISSION_PROFILE_REJECTION.exec(message)?.[1];
            if (profile && statusCode === undefined) {
              return {
                message: `Codex policy blocks the ${profile} permission profile. Choose an access mode allowed by your organization.`,
                invalidSelection: true,
              };
            }
            return {
              message,
              ...(statusCode === undefined ? {} : { statusCode }),
            };
          }
          break;
        case "AcpRequestError": {
          if (typeof record.errorMessage === "string") {
            const detail = acpRequestErrorMessage({
              errorMessage: record.errorMessage,
              data: record.data,
            });
            const statusCode = rpcHttpStatus(record);
            if (statusCode !== undefined) return { message: detail, statusCode };
            // ACP has no dedicated code for an agent that refuses client MCP servers.
            if (
              (record.code === -32602 || record.code === -32603) &&
              typeof record.method === "string" &&
              /^session\/(?:new|load|resume|fork)$/u.test(record.method) &&
              /\bmcp ?servers(?: declarations)? (?:is|are) not supported\b|\bnot support(?: [\w-]+){0,3} mcp ?servers\b/iu.test(
                detail,
              )
            ) {
              return {
                message: "This agent cannot open a session with the MCP servers SSHCode sends.",
              };
            }
            if (classifyProviderFailure(detail, null) !== undefined) return { message: detail };
          }
          if (record.code === -32000)
            return {
              message:
                "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then try again.",
            };
          break;
        }
        case "CommandExecutionError": {
          const rejection = stringField(cause, "message");
          if (record.command === "goal" && rejection === "No paused goal to resume.") {
            return { message: "OpenCode has no paused goal to resume." };
          }
          if (
            record.command === "goal" &&
            rejection !== undefined &&
            /^A goal objective is limited to \d{1,6} characters \(got \d{1,9}\)\.$/u.test(rejection)
          ) {
            return {
              message: `OpenCode rejected the goal: ${rejection} Shorten it and send /goal again.`,
            };
          }
          break;
        }
        case "CodexAppServerUnresponsiveError":
        case "AcpTransportError": {
          if (!isUnansweredStart(cause)) break;
          return {
            message:
              "The agent did not answer in time. Try again; if it happens again, check it in Settings › Providers.",
          };
        }
        case "AcpProtocolParseError":
        case "CodexAppServerProtocolParseError":
          // One we could not write ourselves is not the program's doing.
          if (String(record.operation).startsWith("encode")) break;
          return { message: UNREADABLE_OUTPUT };
        case "AcpProcessExitedError": {
          // The env -C launcher can fail before the agent runs. Its output names the folder.
          if (
            opening &&
            record.code === 125 &&
            typeof record.stderr === "string" &&
            record.stderr.startsWith("env: cannot change directory to ")
          ) {
            return {
              message:
                "The agent could not open the project folder. Check that it exists and SSHCode can access it, then try again.",
            };
          }
          if (
            record.code === 126 ||
            record.code === 127 ||
            (record.code === 125 &&
              typeof record.stderr === "string" &&
              record.stderr.trimEnd().endsWith(": not an executable file"))
          )
            return { message: cannotStart("the provider’s program") };
          if (opening && isRejectedLaunch(record.code, record.stderr))
            return { message: programTooOld(program) };
          // One text for the session and for its turn: the chat shows a failure they share once.
          return {
            message: opening
              ? `The agent's program stopped while it was starting${processExitStatus(cause)}. Check it in Settings › Providers, then try again.`
              : `The agent's program stopped unexpectedly${processExitStatus(cause)}. Try again to go on.`,
          };
        }
        case "OpenCodeRuntimeError":
          if (
            record.operation === "startOpenCodeServerProcess" &&
            isRejectedLaunch(field(record.cause, "exitCode"), field(record.cause, "stderr"))
          )
            return { message: programTooOld("OpenCode") };
          // What it printed can be long and private; Error details and the logs hold it.
          if (
            record.operation === "startOpenCodeServerProcess" &&
            record.reason !== "databaseLocked" &&
            typeof record.cause === "object" &&
            record.cause !== null &&
            "exitCode" in record.cause
          )
            return {
              message:
                "OpenCode stopped while it was starting. Check it in Settings › Providers, then try again.",
            };
          break;
        case "PiRpcError":
          if (record.rejectedLaunch === true) return { message: programTooOld(program) };
          if (typeof record.brokenExtension === "string")
            return {
              message: `${program} could not start: ${record.brokenExtension}. Fix or remove it, then try again.`,
            };
          break;
        case "ContextHandoffDeliveryUncertainError":
          return {
            message:
              "The agent may not have received the chat's history. Try again to send it once more.",
          };
        case "ProviderAdapterTurnStartError":
          message =
            "The agent could not start this turn. Try again; if it keeps failing, check the agent in Settings › Providers.";
          break;
        case "ProviderAdapterEventStreamError":
          if (record.cause === RUNTIME_MODE_CHANGED)
            return {
              message:
                "The agent's permissions changed, so its turn was stopped. Send a message to go on.",
              code: TURN_STOPPED_CODE,
            };
          if (record.cause === CLIENT_REQUESTED)
            return {
              message: "The agent was stopped, and its turn with it. Send a message to go on.",
              code: TURN_STOPPED_CODE,
            };
          if (record.raisedByT3 === true && record.cause !== PROVIDER_EVENT_STREAM_ENDED) {
            // Release details can include private data. Translate only fixed reasons.
            switch (record.cause) {
              case PROVIDER_EVENT_QUEUE_FULL:
                return { message: PROVIDER_EVENT_QUEUE_FULL };
              case SELECTION_CHANGED:
              case "Selection change requires a provider session restart.":
                return {
                  message:
                    "SSHCode closed this session because the chat's agent, account or model changed.",
                };
              case "Provider sign-in changed.":
                return {
                  message:
                    "SSHCode closed this session because its account was signed out, changed or removed.",
                };
              case "Tools changed.":
                return {
                  message: "SSHCode closed this session because the agent's tools changed.",
                };
              case "Thread archived.":
                return { message: "SSHCode closed this session when the chat was archived." };
            }
            message =
              "SSHCode stopped receiving updates before the agent reported how this turn ended. Check what ran before trying again.";
          } else {
            message =
              "The connection to the agent ended unexpectedly. Try again; if it keeps failing, check the agent in Settings › Providers.";
          }
          break;
        case "ProviderAdapterOpenSessionError":
          opening = true;
          message =
            "The agent did not start. Check in Settings › Providers that it is installed and signed in, then try again.";
          break;
        case "ProviderAdapterResumeThreadError":
          message =
            "The agent could not go on with its earlier conversation. Try again; if it keeps failing, check the agent in Settings › Providers.";
          break;
      }
      cause = (cause as Record<string, unknown>).cause;
    } catch {
      break;
    }
  }
  return { message: knownOnly ? undefined : message };
}

/** Domain-authored text that must survive a provider startup wrapper. */
export function knownProviderFailureMessage(cause: unknown): string | undefined {
  return causeDetails(cause, true).message;
}

/**
 * The innermost error behind startup wrappers: its tag (or error name) as a short
 * kind and its own message. Pass both to `makeProviderFailure`, which bounds and
 * redacts them, so a run that fails before its provider turn keeps the real cause.
 */
export function providerFailureRootCause(cause: unknown): {
  readonly kind: string | null;
  readonly message: string | undefined;
} {
  const seen = new Set<unknown>();
  let kind: string | null = null;
  let message: string | undefined;
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause === "string") {
        if (cause.trim().length > 0) message = cause;
        break;
      }
      if (typeof cause !== "object") break;
      const record = cause as Record<string, unknown>;
      const tag = record._tag;
      if (typeof tag === "string" && tag.length > 0) kind = tag;
      // A bare `Error` says less than the tagged error that wrapped it.
      else if (cause instanceof Error && cause.name.length > 0 && cause.name !== "Error")
        kind = cause.name;
      // The agent's own explanation sits beside the title, and nothing deeper adds to it.
      if (tag === "AcpRequestError" && typeof record.errorMessage === "string") {
        message = acpRequestErrorMessage({ errorMessage: record.errorMessage, data: record.data });
        break;
      }
      const own = stringField(cause, "message");
      if (own !== undefined && own.trim().length > 0) message = own;
      cause = record.cause;
    } catch {
      break;
    }
  }
  const missing = /^spawn (\S[^\n]*) (?:ENOENT|EACCES)$/u.exec(message ?? "")?.[1];
  return { kind, message: missing === undefined ? message : cannotStart(missing) };
}

// Keep process output private while exposing the structured exit status.
function processExitStatus(exited: object): string {
  const { signal, code } = exited as Record<string, unknown>;
  if (typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(signal)) {
    return ` after signal ${signal}`;
  }
  return typeof code === "number" && Number.isSafeInteger(code) ? ` with code ${code}` : "";
}

function stringField(value: unknown, key: "message" | "code" | "detail"): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function redactUrl(match: string): string {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? "";
  const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

function replaceUnsafeControlCharacters(value: string): string {
  const sanitized: Array<string> = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized.push(
      codePoint <= 0x08 ||
        (codePoint >= 0x0b && codePoint <= 0x0c) ||
        (codePoint >= 0x0e && codePoint <= 0x1f) ||
        codePoint === 0x7f
        ? " "
        : character,
    );
  }
  return sanitized.join("");
}

/** Removes common credential forms before provider text crosses a transport boundary. */
function redactProviderFailureText(value: string): string {
  return sanitizeDiagnosticText(replaceUnsafeControlCharacters(value))
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 [REDACTED]")
    .replace(
      /(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu,
      "$1[REDACTED]$2",
    )
    .replace(
      /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED]")
    .trim();
}

function boundedText(value: string, maxLength: number): string {
  const redacted = redactProviderFailureText(value);
  if (redacted.length <= maxLength) return redacted;
  let end = Math.max(0, maxLength - 1);
  const finalCodeUnit = redacted.charCodeAt(end - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return `${redacted.slice(0, end)}…`;
}

const PROVIDER_BUSY =
  /resource (?:has been )?exhausted|try again later|overloaded|(?:over|at) capacity|temporarily unavailable|server (?:is )?busy|high (?:traffic|demand)/iu;
const OWN_ALLOWANCE =
  /usage limit|usageLimitExceeded|rate limit|too many requests|quota|per (?:minute|hour|day)|\b(?:daily|weekly|monthly|session|5 hour)\b|resets? (?:at|in|on)\b|\bupgrade\b|\bplan\b|\bcredits?\b|billing/iu;

function httpStatusCode(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(?:api_error_)?([45]\d{2})$/iu.exec(value);
  return match === null ? undefined : Number(match[1]);
}

function providerHttpStatus(message: string, code: string | null): number | undefined {
  return (
    httpStatusCode(code) ??
    httpStatusCode(message.trim()) ??
    httpStatusCode(
      /(?:\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?|API Error|upstream error|error (?:code|response))[: =]*|"(?:status(?:Code)?|code)"\s*:\s*"?)([45]\d{2})\b|^([45]\d{2})[ :]/iu
        .exec(message.trimStart())
        ?.slice(1)
        .find(Boolean),
    )
  );
}

const CONTEXT_LIMIT =
  /\b(?:contextWindowExceeded|contextOverflowError|context (?:window|length) exceeds|context(?: window| length)? (?:limit |length )?(?:exceeded|overflow)|(?:maximum|max) context length|(?:prompt|input|conversation) (?:is )?too long|prompt exceeds (?:the )?(?:model|maximum|context)|exceeds? (?:the )?(?:model'?s? )?(?:maximum |available )?context (?:window|limit|length))\b/iu;
/** A provider that will not answer this request, whoever sends it. MiniMax says "new_sensitive", Alibaba "data_inspection_failed". */
const REFUSED_REQUEST =
  /\b(?:safeguards flagged|flagged as potentially violating|violat\w* (?:our |the )?usage polic|model declined the request|stop reason: refusal|(?:in|out)put new sensitive|data inspection failed|content (?:filter|management policy)|cyberPolicy|safety policy)/iu;
// Without a network, every system and runtime has its own words for a name it cannot look up.
const SOCKET_CODE =
  /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETDOWN|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/u;
const NO_NETWORK =
  /\b(?:nodename nor servname provided|name or service not known|temporary failure in name resolution|failed to lookup address information|no such host|could not resolve host|network (?:is )?(?:unreachable|down)|no route to host|EHOSTUNREACH|ENETDOWN|TLS handshake timeout|network socket disconnected before secure TLS|internet connection appears to be offline|is the computer able to access the url)\b/iu;
const CONNECTION_FAILURE =
  /^\s*(?:\S+\s)?connection error\.?\s*$|\b(?:all connection attempts failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|socket (?:hang up|timed out)|connection (?:failed|closed|reset|refused|timed out|error, send a message to continue retrying)|upstream error: connection error|error sending request|network error|(?:unable to connect to|can[’']t reach) (?:the )?API|(?:sign[ -]?in|auth(?:entication)?[ _-]refresh)(?: request)?[ _-](?:timed[ _-]out|timeout)|sent nothing for \d+ minutes?|(?:SSL|TLS)[^\n]{0,48}(?:hostname|certificate)|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|self[ -]signed certificate|certificate (?:verification failed|has expired|hostname mismatch))\b/iu;
export function isProviderConnectionFailure(message: string, code: string | null): boolean {
  const text = `${code ?? ""} ${message}`;
  return (
    (code === "-32603" &&
      /^(?:Timed out connecting to the model provider \(ConnectTimeout\)|The model request failed \((?:Read|Write)Error\))\.$/u.test(
        message,
      )) ||
    CONNECTION_FAILURE.test(text) ||
    NO_NETWORK.test(text) ||
    /\b(?:httpConnectionFailed|waiting for network|APIConnectionError|network[ _-]?(?:request failed|error|failure)|ERR_INTERNET_DISCONNECTED|UND_ERR_CONNECT_TIMEOUT|DNS lookup failed|dial tcp[^\n]{0,160}i\/o timeout|failed to connect to|unable to connect\. Check your internet connection)\b/iu.test(
      text,
    ) ||
    /(?:^|: )(?:connection error(?: \(ConnectError\))?|connection lost|failed to fetch)\.?$/iu.test(
      message,
    )
  );
}

/**
 * How the harnesses word an answer that was cut off or fell silent once their own retries were
 * used up. The provider was reached, so this is retried a few times, not for hours like a lost
 * network.
 */
const ANSWER_CUT_OFF =
  /\bstream (?:closed|ended) (?:before|without)\b|\bidle timeout waiting for (?:SSE|websocket)\b|\bwebsocket closed by server before\b|\bstream idle timeout\b|\bUND_ERR_(?:BODY_TIMEOUT|HEADERS_TIMEOUT|SOCKET)\b|^(?:API Error: )?Request timed out\b|(?:^|upstream error: )terminated\b|\brequest timed out: (?:no response from the provider|the provider stream was idle)\b|\bsocket connection was closed unexpectedly\b|\bserver disconnected without sending a response\b|\bpeer closed connection without\b|\bnetwork connection (?:was )?lost\b|\berror decoding response body\b|\btransport error: timeout\b/iu;

// Vibe 3.2.10's stream guard fired after reaching the provider. Its ACP
// internal error carries the sentence but no StreamStalledError discriminator.
const VIBE_STREAM_STALL =
  /^The model (?:produced no output within \d+(?:\.\d+)? seconds|(?:stopped producing output|provider sent no data) for \d+(?:\.\d+)? seconds and the call was stopped)$/u;

/** A stream can end because either the provider or this computer went offline. */
export const isProviderAnswerCutOff = (message: string, code: string | null) =>
  ANSWER_CUT_OFF.test(message) ||
  (code === "-32603" &&
    (VIBE_STREAM_STALL.test(message) ||
      /^Model stream (?:from [^\r\n]{1,256} )?ended with the error finish reason\.$/u.test(
        message,
      ))) ||
  // Codex also uses this code for model capacity, limits and refused responses.
  (code === "responseStreamDisconnected" && /^Reconnecting\.{3}/u.test(message)) ||
  code === "STREAM_IDLE_TIMEOUT" ||
  /\b(?:response stream disconnected|stream disconnected before completion(?=[.!]?$)|websocket connection lost)\b/iu.test(
    message,
  );

const TECHNICAL_FAILURE =
  /[\r\n]|(?:^|[\s:])(?:\{\s*"|\[\s*\{|<(?:!doctype|html)\b)|^\s*(?:[\w.-]*(?:Error|Exception)\s*:|(?:HTTP|API|RPC|[45]\d{2})\b|(?:internal|unknown) error[.!]?\s*$|request (?:failed|rejected)[.!]?\s*$|[\w.-]+[.!]?\s*$)/iu;

/**
 * How SSHCode's own errors begin when they name a wire protocol, a step or an id. They reach a
 * failed turn only when nothing closer to the person explains it.
 */
const OWN_AGENT_FAILURE =
  /^\s*(?:Pi RPC \S+ failed\b|(?:The )?ACP \S|Codex App Server\b|Failed to (?:[^\n]*\bACP\b|spawn Codex\b|(?:generate|allocate|normalize|publish|open|close|look up|release|update|read|resume|ensure|roll back|fork|start|steer|interrupt|respond) [^\n]*\b(?:provider|orchestration|run|runtime request|App Server)\b)|Failed while streaming \S+ provider session\b|\S+ provider thread \S|Provider (?:session|runtime|adapter|thread) \S)/u;
/** What an adapter says went wrong, after the driver's name and its own label. */
const ADAPTER_FAILURE = /^[\w-]+ provider protocol error: ([\s\S]+?)\.*$/u;
/** Ids and steps in an adapter's words that only a maintainer can follow. */
const ADAPTER_INTERNALS =
  /^Cannot\b|\bACP\b|\b(?:provider (?:thread|turn|query)|session (?:id|has|\S*[\d_:]\S*)|protocol|host|identity|registered|registration|metadata|payload|uuid|attachment id|rollback|Pi fork|get_state)\b/iu;
/** Node's words for a file it could not open, read or write. */
const FILE_FAILURE = /^\s*E[A-Z]{3,}: [^\n]{1,80}, [a-z]+(?: '|$)/u;
const OWN_STORE_FAILURE =
  /^\s*(?:(?:SQL|Decode) error in |Project store operation |Failed to (?:load orchestration|capture checkpoint|prepare root checkpoint|ensure checkpoint)\b)/u;

/** Our own words for a program that ended or gave up. They name no next step, and no provider does. */
const PROGRAM_ENDED =
  /^[\w ]{1,24} (?:exited unexpectedly(?: with code \d+)?|was killed by signal \w+|stopped sending responses|stopped unexpectedly \((?:out of memory|sign-in expired)\)|gave up after repeated (?:API errors|malformed tool calls)|could not start the turn)\.$|^Claude stopped: the (?:model returned an error|turn's token budget was exhausted)\.$/u;

/** What a Pi command answered, without the name of the command. Empty when Pi itself broke. */
const piAnswer = (message: string) =>
  /^Pi RPC \S+ failed: (?!pi process |timed out after )([\s\S]+)$/u.exec(message)?.[1];

/**
 * Capacity wording alone can describe a transient outage. The HTTP status
 * and native limit codes take precedence when classifying a failure.
 */
export function isProviderBusyMessage(message: string): boolean {
  const text = message.replaceAll(/[_-]/gu, " ");
  return PROVIDER_BUSY.test(text) && !OWN_ALLOWANCE.test(text);
}

/** The title of a failed provider request. */
function providerFailureTitle(failure: OrchestrationV2ProviderFailure): string {
  if (failure.code === TURN_STOPPED_CODE) return "Turn stopped";
  return (
    providerAccountFailureReason(failure.class, failure) ??
    (failure.class === "usage_limit"
      ? "Usage limit reached"
      : failure.class === "provider_error" && isProviderBusyMessage(failure.message)
        ? "Provider busy. Try again in a moment."
        : "Provider error")
  );
}

const MODEL_UNUSABLE =
  /\bmodel\b[^\n]{0,200}\b(?:does not|doesn't|may not) exist,? or you (?:do not|don't|may not) have access\b/iu;

/**
 * OpenAI's and Claude's one answer for a model that is gone and for one the account may not use.
 * It says nothing about the account's other models, nor that the model is gone for everybody.
 */
export function isModelUnusable(message: string): boolean {
  return MODEL_UNUSABLE.test(message);
}

/**
 * Words that only an unpaid account gets. Some providers send them with HTTP 429, like a limit.
 * A bare "credits exhausted" is not one: a plan's monthly credits come back by themselves.
 */
const EMPTY_BALANCE =
  /\binsufficient (?:user )?(?:credits?|balance|funds)\b|\b(?:credits?|balance) (?:is|are|has been|have been) (?:exhausted|depleted|insufficient|too low)\b|\b(?:out of|no(?: remaining| available)?|not enough|used all (?:of )?(?:your |the )?(?:available |remaining )?|(?:doesn't|doesn’t|does not) have any(?: remaining)? ?) ?credits?\b|\barrear(?:s|age)\b/iu;
const ENDED_PLAN = /\b(?:plan|package|subscription|membership) (?:has |is )?(?:expired|ended)\b/iu;

/** Classifies provider API text at the adapter boundary, before generic fallbacks hide it. */
export function classifyProviderFailure(message: string, code: string | null, statusCode?: number) {
  const text = `${code ?? ""} ${message}`.replaceAll(/[_-]/gu, " ");
  const status = statusCode ?? providerHttpStatus(message, code);
  if (
    status === 429 ||
    /^429\b/u.test(message.trimStart()) ||
    /^(?:provider\.(?:rate-limit|go-limit|quota)|insufficient_quota|rate_limit_error|usageLimitExceeded|rateLimitExceeded|sessionBudgetExceeded)$/iu.test(
      code ?? "",
    ) ||
    /\brequires more credits,? or fewer max tokens\b/iu.test(text) ||
    (!/\b(?:disk|storage|filesystem) quota\b/iu.test(text) &&
      /\busage limit (?:has been |is )?(?:reached|exceeded|exhausted)\b|\b(?:hit|reached|exceeded) (?:your|the) (?:[a-z\d]+ ){0,2}usage limit\b|\bquota (?:has been |is )?(?:reached|exhausted|exceeded|depleted)\b|\b(?:exceeded|exhausted|depleted) (?:(?:your|its|the|current|daily|weekly|monthly|token|account) )*quota\b|\binsufficient (?:token )?quota\b|\bVibe budget exhausted\b/iu.test(
        text,
      ))
  )
    return "usage_limit" as const;
  // An entitlement may be reported as 401/403/402: prefer its explicit reason.
  if (
    /(?:model|access)[^\n]{0,120}(?:not (?:included|available|supported)|unavailable)[^\n]{0,80}(?:plan|subscription)|model[^\n]{0,120}not supported[^\n]{0,80}ChatGPT account|(?:plan|subscription)[^\n]{0,100}(?:does not|doesn't|doesn’t|not)[^\n]{0,60}(?:include|support|allow|access)|(?:subscription|upgrade|paid plan)[ _-]?(?:is )?required|not subscribed|model[ _-]not[ _-]in[ _-]plan/iu.test(
      text,
    )
  )
    return "subscription_error" as const;
  if (
    EMPTY_BALANCE.test(text) ||
    ENDED_PLAN.test(text) ||
    // OpenRouter's spending limit of one key.
    /\bkey limit exceeded\b/iu.test(text) ||
    (!/\b(?:token|context|reasoning|retry) budget\b/iu.test(text) &&
      /insufficient(?: user)?[ _-]?(?:quota|credits?|balance|funds)|exceeded your current quota|(?:credit(?:s| balance)?|balance|budget|spend(?:ing)? limit)[^\n]{0,80}(?:exhausted|exceeded|depleted|reached|insufficient|too low)|(?:exhausted|exceeded|depleted|reached)[^\n]{0,80}(?:credits?|budget|spend(?:ing)? limit)|(?:out of|no(?: remaining)?|not enough)[ _-](?:credits?|budget|funds)|billing[ _-](?:hard[ _-]limit|limit|error)|payment[ _-]required/iu.test(
        text,
      ))
  )
    return "billing_error" as const;
  if (
    isRefusedKey(message, code) ||
    /unauthenticated|not authenticated|unauthorized|(?:auth|authentication)[ _-]?(?:required|failed|error)|(?:failed to|could not|couldn't|unable to) authenticate\b|oauth[^\n]{0,40}(?:expired|revoked|could not be refreshed)|providerautherror|\bauth info not found\b|\blogin fail(?:ed)?\b|(?:signed|logged) out|no api[ _-]?key|not (?:logged|signed) in|(?:sign|log)[ -]?in (?:again|required)|(?:invalid|expired|revoked|missing|incorrect)[^\n]{0,40}(?:api[ _-]?key|token|credential)|(?:api[ _-]?key|token|credential)[^\n]{0,40}(?:invalid|expired|revoked|missing|incorrect)/iu.test(
      text,
    )
  )
    return "authentication_error" as const;
  if (
    !isModelUnusable(message) &&
    !/\b(?:tool|sandbox|file|directory|EACCES|EPERM)\b/iu.test(message) &&
    /permission[ _-]?(?:denied|error)|insufficient permissions?\b|access[ _-]?denied|forbidden|not authorized|(?:do(?:es)? not|don't|doesn't) have access/iu.test(
      text,
    )
  )
    return "permission_error" as const;
  if (status === 401) return "authentication_error" as const;
  if (status === 402) return "billing_error" as const;
  if (status === 403) return "permission_error" as const;
  if (isProviderBusyMessage(message)) return "provider_error" as const;
  if (
    /rate[ _-]?limit(?:ed| exceeded| reached|_error)?|too many requests|usageLimitExceeded/iu.test(
      text,
    )
  )
    return "usage_limit" as const;
  return undefined;
}

// A model id: quoted, or containing a digit, dot, slash or hyphen ("gemini-3.1-pro"), so
// "model provider not found" is not read as a missing model.
const MODEL_ID = String.raw`(?:\s*[:=]?\s*(?:["'\x60][^"'\x60\s]{1,120}["'\x60]|[\w.:@/-]*[\d./-][\w.:@/-]*))?`;
const MODEL_GONE = new RegExp(
  [
    String.raw`\bmodel\b${MODEL_ID}\s+(?:has been|is now|is|was|has)\s+(?:been\s+)?(?:deprecated|retired|decommissioned|discontinued|removed|sunset)\b`,
    String.raw`\bmodel\b${MODEL_ID}\s+is\s+no\s+longer\s+(?:available|supported|served|offered)\b`,
    String.raw`\bmodel\b${MODEL_ID}\s+(?:does not|doesn't)\s+exist\b`,
    String.raw`\bmodel\b${MODEL_ID}\s+not\s+found\b`,
    String.raw`\bmodel[_ ]not[_ ]found\b`,
    // Gemini's API
    String.raw`\bmodels/[\w.-]+ is not found\b`,
    String.raw`\b(?:unknown|nonexistent|non-existent|deprecated|retired|decommissioned)\s+model\b`,
  ].join("|"),
  "iu",
);

/**
 * A failed run whose provider says the model itself is gone (deprecated, retired,
 * decommissioned, no longer available, unknown or nonexistent). Limits, credit,
 * sign-in, plan and capacity failures never count, even when they name the model.
 */
export function isModelGoneFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "message" | "code">,
): boolean {
  if (
    failure.class !== "provider_error" &&
    failure.class !== "validation_error" &&
    failure.class !== "unknown"
  )
    return false;
  if (
    isModelUnusable(failure.message) ||
    classifyProviderFailure(failure.message, failure.code) !== undefined ||
    isProviderBusyMessage(failure.message)
  )
    return false;
  if (MODEL_GONE.test(`${failure.code ?? ""} ${failure.message}`)) return true;
  // Some ACP agents pass through a generic RPC code and the upstream JSON body.
  // Match the exact error discriminator. "Invalid model options" is a request
  // error, and a gateway outage must never retire an otherwise working ID.
  if (
    failure.code !== "invalid_model" &&
    !/"(?:type|code)"\s*:\s*"invalid_model"/u.test(failure.message)
  )
    return false;
  const status = providerHttpStatus(failure.message, failure.code);
  return status === undefined || status === 400 || status === 404 || status === 422;
}

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text));

/**
 * The provider's own sentence inside a JSON error body, whether the body is the
 * whole message or follows a prefix such as "unexpected status 400 Bad Request:".
 */
function jsonErrorSentence(message: string): string | undefined {
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  const body = Option.getOrUndefined(parseJson(message.slice(start, end + 1)));
  const error = field(body, "error");
  const sentence =
    detailText(field(error, "message")) ??
    detailText(error) ??
    detailText(field(body, "message")) ??
    detailText(field(body, "detail"));
  // Gateways pass the upstream's JSON on as their own message.
  return sentence === undefined ? undefined : (jsonErrorSentence(sentence) ?? sentence);
}

function providerFailureSummary(
  message: string,
  code: string | null,
  kind: OrchestrationV2ProviderFailureClass,
  status: number | undefined,
): string {
  const text = `${code ?? ""} ${message}`.replaceAll(/[_-]/gu, " ");
  switch (kind) {
    case "usage_limit":
      if (/\bavailable credits given your current in-flight requests\b/iu.test(message)) {
        return "Other requests are using the available credits. Try again after they finish, or add credits.";
      }
      if (EMPTY_BALANCE.test(text)) {
        return "The account is out of credit, so add credits or choose another provider.";
      }
      if (ENDED_PLAN.test(text)) {
        return "The plan of this account has ended, so renew it or choose another provider.";
      }
      if (
        /\b(?:quota|budget|sessionBudgetExceeded|provider.go.limit|daily|weekly|monthly)\b/iu.test(
          text,
        )
      ) {
        return "The provider’s quota is exhausted, so wait for it to reset or choose another provider.";
      }
      return "The provider’s rate limit was reached, so wait before you try again.";
    case "billing_error":
      return "The provider’s spending limit or credit balance blocked this turn, so add credits or raise the limit before you try again.";
    case "subscription_error":
      return "Your plan does not include access to this model, so choose another model or change your plan.";
    case "authentication_error":
      if (isRefusedKey(message, code)) {
        return "The provider refused the API key, so replace it and try again.";
      }
      if (message.startsWith("Claude could not authenticate.")) {
        return "Claude could not sign you in, so run `claude auth login` or check your API key before you try again.";
      }
      if (/\bexpir(?:ed|ation)\b|\brevoked\b|oauth.{0,60}could not be refreshed/iu.test(text)) {
        return "The provider’s sign-in expired, so sign in again, then try again.";
      }
      return "The provider could not sign you in, so sign in again or check your API key before you try again.";
    case "permission_error":
      return "The provider denied access to this request, so check your account permissions before you try again.";
  }
  if (isDiskFullMessage(text)) return DISK_FULL_REASON;
  if (PROGRAM_ENDED.test(message))
    return `${message} ${message.endsWith("(sign-in expired).") ? "Sign in again, then try again." : "Try again to go on."}`;
  if (CONTEXT_LIMIT.test(text)) {
    return "This conversation exceeds the model’s context limit, so shorten it or choose a model with a larger context window.";
  }
  if (isModelUnusable(message)) {
    return "This model does not exist or your account cannot use it, so choose another model and try again.";
  }
  if (isModelGoneFailure({ class: kind, message, code })) {
    return "The provider reported an unknown model, so choose another model and try again.";
  }
  if (REFUSED_REQUEST.test(text)) {
    return "The provider flagged this request under its usage policy, so change it before you try again.";
  }
  if (kind === "transport_error" && /\bcertificate hostname mismatch\b/iu.test(message)) {
    return "The certificate does not match the provider’s hostname. Check the provider URL and network connection.";
  }
  if (code === "-32603" && VIBE_STREAM_STALL.test(message)) return message;
  if (
    CONNECTION_FAILURE.test(text) ||
    isProviderConnectionFailure(message, code) ||
    isProviderAnswerCutOff(message, code) ||
    (kind === "transport_error" && TECHNICAL_FAILURE.test(message))
  ) {
    return "The connection to the provider was interrupted, so try again.";
  }
  if (
    kind === "provider_error" &&
    (status === 503 || status === 529 || isProviderBusyMessage(message))
  ) {
    return "The provider is temporarily unavailable, so try again in a moment.";
  }
  // An unrecognized failure that reads as a sentence is clearer in the provider's own words
  // than a generic line with the real cause folded away.
  const adapterSaid = ADAPTER_FAILURE.exec(message)?.[1];
  const own =
    piAnswer(message) ?? (adapterSaid === undefined ? message : `${adapterSaid.trimEnd()}.`);
  if (OWN_STORE_FAILURE.test(own))
    return "SSHCode could not read or save this chat. Check that the disk is not full, then try again.";
  if (FILE_FAILURE.test(own))
    return "A file this turn needs could not be read or saved. The error details say which one.";
  if (OWN_AGENT_FAILURE.test(own) || (adapterSaid !== undefined && ADAPTER_INTERNALS.test(own)))
    return "The agent’s program did not work as expected. Try again; if it keeps failing, check the agent in Settings › Providers.";
  // A mistake in the code itself. Its text names variables.
  if (/^(?:Type|Reference|Range|Syntax)Error$/u.test(code ?? ""))
    return "Something in SSHCode went wrong. Try again.";
  const sentence = jsonErrorSentence(own) ?? own;
  if (/^\s*(?:internal|unknown) error[.!]?\s*$/iu.test(sentence))
    return "The agent’s program failed and gave no reason. Try again; if it fails the same way, use another model or provider.";
  if (!TECHNICAL_FAILURE.test(sentence)) return sentence;
  return kind === "validation_error" || (status !== undefined && status < 500 && status !== 408)
    ? "The provider rejected this request, so check the error details before you try again."
    : "The provider could not complete this turn, so try again or open the error details.";
}

/** The action needed before an account can serve another run; `failure` tells a refused key apart. */
export function providerAccountFailureReason(
  kind: OrchestrationV2ProviderFailureClass,
  failure?: Pick<OrchestrationV2ProviderFailure, "message" | "code">,
) {
  switch (kind) {
    case "billing_error":
      return "Budget exhausted. Add credits or raise the spending limit.";
    case "subscription_error":
      return "Model not in plan. Change model or subscription.";
    case "authentication_error":
      return failure !== undefined && isRefusedKey(failure.message, failure.code)
        ? REFUSED_KEY_REASON
        : "Signed out. Sign in again.";
    case "permission_error":
      return "Permission denied. Check account access.";
    default:
      return undefined;
  }
}

/**
 * What a lead reads of a subagent's failed turn: the provider's words, then what to do. A lead
 * cannot sign in or pay, and without the second line it gives the next task to the same account.
 */
export function providerFailureReport(failure: OrchestrationV2ProviderFailure): string {
  const account = providerAccountFailureReason(failure.class, failure);
  const step =
    account !== undefined
      ? failure.class === "subscription_error"
        ? account
        : `${account} Until then this model fails here, follow-ups too: switch the subagent's model or use another provider.`
      : failure.class === "usage_limit" && failure.resetAt != null
        ? `The limit ends at ${failure.resetAt}. Use another provider until then.`
        : failure.summary;
  if (step === undefined) return failure.message;
  return step.startsWith(failure.message) ? step : `${failure.message}\n${step}`;
}

/** What a signed-out account needs, naming the command that signs it in again when one is known. */
export function signedOutReason(signInCommand: string | undefined): string {
  return signInCommand === undefined
    ? "Signed out. Sign in again."
    : `Signed out. Sign in again with \`${signInCommand}\`.`;
}

// Optional provider metadata must never prevent a caller from settling the turn.
const formatResetAt = Option.liftThrowable((resetAt: string) => {
  const zoned = resetAt.replace(/^(\d{4}-\d{2}-\d{2}) /u, "$1T").replace(/ UTC$/iu, "Z");
  const epoch = Date.parse(zoned);
  return DateTime.formatIso(DateTime.makeUnsafe(epoch));
});

export function makeProviderFailure(input: {
  readonly cause?: unknown;
  readonly message?: string | undefined;
  readonly summary?: string | undefined;
  readonly code?: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass;
  readonly retryable?: boolean | null;
  readonly resetAt?: string | null;
  readonly statusCode?: number | undefined;
}): OrchestrationV2ProviderFailure {
  const details = input.cause == null ? undefined : causeDetails(input.cause);
  const rawMessage = input.message ?? details?.message ?? DEFAULT_PROVIDER_FAILURE_MESSAGE;
  const message =
    boundedText(rawMessage, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH) ||
    DEFAULT_PROVIDER_FAILURE_MESSAGE;
  const rawCode = input.code ?? details?.code ?? stringField(input.cause, "code") ?? null;
  const code =
    rawCode === null ? null : boundedText(rawCode, MAX_PROVIDER_FAILURE_CODE_LENGTH) || null;
  // Only API failures are inferred. Validation, transport and local startup
  // failures retain their own categories; arbitrary cause text stays private.
  const status = input.statusCode ?? details?.statusCode ?? providerHttpStatus(rawMessage, code);
  const connection = isProviderConnectionFailure(message, code);
  let failureClass = input.class ?? "unknown";
  if (details?.invalidSelection) {
    failureClass = "validation_error";
  } else if (status === 429) {
    failureClass = "usage_limit";
  } else if (
    failureClass === "provider_error" ||
    (connection && (failureClass === "transport_error" || failureClass === "unknown")) ||
    providerAccountFailureReason(failureClass) !== undefined ||
    (failureClass === "unknown" && details?.statusCode !== undefined)
  ) {
    failureClass = classifyProviderFailure(rawMessage, code, status) ?? failureClass;
  }
  const interrupted = connection || isProviderAnswerCutOff(message, code);
  const rejected =
    /\b(?:invalid request|bad request|policy (?:block(?:ed)?|violation)|blocked by policy|request refused|refusal|content policy|content filter|safeguards flagged)\b/iu.test(
      `${code ?? ""} ${message}`.replaceAll(/[_-]/gu, " "),
    ) ||
    (interrupted && (MODEL_GONE.test(`${code ?? ""} ${message}`) || code === "invalid_model")) ||
    (status !== undefined && status >= 400 && status < 500 && status !== 408);
  // An adapter may supply an HTTP refusal separately from words like "connection
  // reset". Preserve it when the transient status code is no longer available.
  if (
    rejected &&
    interrupted &&
    (failureClass === "provider_error" || failureClass === "transport_error")
  )
    failureClass = "validation_error";
  const network =
    !rejected &&
    (failureClass === "provider_error" ||
      failureClass === "transport_error" ||
      failureClass === "unknown") &&
    connection;
  if (network) failureClass = "transport_error";
  const accountFailure = providerAccountFailureReason(failureClass) !== undefined;
  const usageLimit = failureClass === "usage_limit";
  // Only absolute, zoned timestamps identify a reset across server time zones.
  const resetAt =
    input.resetAt ??
    (usageLimit
      ? /\bresets? at\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC))\b/iu.exec(
          rawMessage,
        )?.[1]
      : undefined);

  const reset =
    (usageLimit || accountFailure) && resetAt != null ? formatResetAt(resetAt) : Option.none();

  const summary =
    input.summary === undefined
      ? providerFailureSummary(message, code, failureClass, status)
      : boundedText(input.summary, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  const contextLimit = CONTEXT_LIMIT.test(`${code ?? ""} ${rawMessage}`.replaceAll(/[_-]/gu, " "));
  const retryable =
    usageLimit ||
    accountFailure ||
    rejected ||
    contextLimit ||
    isModelUnusable(rawMessage) ||
    failureClass === "validation_error" ||
    status === 404 ||
    status === 501
      ? false
      : network
        ? true
        : (input.retryable ??
          (status === 408 ||
          (status !== undefined && status >= 500) ||
          ((failureClass === "provider_error" || failureClass === "transport_error") &&
            isProviderAnswerCutOff(message, code))
            ? true
            : null));
  return {
    class: failureClass,
    message,
    ...(summary.length > 0 && summary !== message ? { summary } : {}),
    code,
    retryable,
    ...(Option.isSome(reset) ? { resetAt: reset.value } : {}),
  };
}

export function makeProviderFailureTurnItem(input: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry?: OrchestrationV2ProviderRetry;
  readonly retryStartedAt?: DateTime.Utc;
  readonly occurredAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  return {
    id: IdAllocator.derive.turnItemFromProviderItem({
      driver: input.driver,
      nativeItemId: `terminal-failure:${input.providerTurnId}`,
    }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: "failed",
    title: providerFailureTitle(input.failure),
    startedAt: input.retryStartedAt ?? input.occurredAt,
    completedAt: input.occurredAt,
    updatedAt: input.occurredAt,
    type: "error",
    failure: input.failure,
    ...(input.retry === undefined ? {} : { retry: input.retry }),
  };
}

/**
 * Codex bounds the full retry window except for advancing capacity attempts.
 * Claude bounds silence since its latest attempt.
 */
export const PROVIDER_RETRY_BUDGET_MS = 10 * 60 * 1000;

export const AWAKE_TICK_MS = 30_000;
const ASLEEP_TICK_OVERRUN_MS = 15_000;

/**
 * Waits for `millis` the host was awake. macOS timers count system sleep, so a
 * plain sleep ends the moment the Mac wakes. A tick that ran far over was spent
 * asleep and counts for nothing, which also leaves time to read what piled up.
 */
export const sleepWhileAwake = Effect.fnUntraced(function* (millis: number) {
  let awake = 0;
  while (awake < millis) {
    const tick = Math.min(AWAKE_TICK_MS, millis - awake);
    const before = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(tick);
    if ((yield* Clock.currentTimeMillis) - before <= tick + ASLEEP_TICK_OVERRUN_MS) awake += tick;
  }
});

/**
 * Counts the milliseconds the host was awake since `start`, for a deadline that new events move.
 * Call `tick` at least every `AWAKE_TICK_MS`; `at` is right in between too, also right after a wake.
 */
export const makeAwakeTime = (start: number) => {
  let counted = 0;
  let since = start;
  const at = (now: number) =>
    now - since <= AWAKE_TICK_MS + ASLEEP_TICK_OVERRUN_MS ? counted + now - since : counted;
  const tick = (now: number) => {
    counted = at(now);
    since = now;
  };
  return { at, tick };
};

/** A program that waits on its model this long without a word or a running tool gets a row. */
export const PROVIDER_QUIET_MS = 60_000;

/** What the chat says while a program waits silently for its model. Nothing failed yet. */
export const providerQuietFailure = () =>
  makeProviderFailure({
    class: "provider_error",
    message: "The provider has sent nothing for over a minute.",
    code: PROVIDER_WAIT_CODE,
  });

/** What the card of a subagent says while its model is asked again. */
export const providerRetryProgress = (
  failure: OrchestrationV2ProviderFailure,
  { attempt, maxAttempts }: OrchestrationV2ProviderRetry,
): string =>
  `${failure.message.trim().replace(/([^.!?…])$/u, "$1.")} Retrying (${
    maxAttempts === null ? attempt : `${attempt}/${maxAttempts}`
  }).`;

export function makeProviderRetryTurnItem(input: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  /** Left out while the program only waits for a first answer; see `providerQuietFailure`. */
  readonly retry?: OrchestrationV2ProviderRetry | undefined;
  readonly status: Extract<
    OrchestrationV2TurnItem["status"],
    "running" | "completed" | "failed" | "interrupted" | "cancelled"
  >;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  const completed = input.status !== "running";
  let title = "Provider retry";
  let failure = input.failure;
  if (input.retry === undefined && input.status !== "failed") {
    const waited = formatWorkDuration(
      DateTime.toEpochMillis(input.updatedAt) - DateTime.toEpochMillis(input.startedAt),
    );
    if (input.status === "running") {
      title = "Waiting for the provider";
    } else if (input.status === "completed") {
      title = "Provider answered";
      failure = { ...failure, message: `The provider answered after ${waited}.` };
    } else {
      title = "Stopped waiting for the provider";
      failure = { ...failure, message: `The provider had sent nothing for ${waited}.` };
    }
  } else if (input.status === "completed") {
    title = "Provider recovered";
  } else if (input.status === "failed") {
    title = providerFailureTitle(input.failure);
  } else if (input.status === "interrupted" || input.status === "cancelled") {
    title = "Provider retry stopped";
  }
  return {
    id: IdAllocator.derive.turnItemFromProviderItem({
      driver: input.driver,
      nativeItemId: `terminal-failure:${input.providerTurnId}`,
    }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: input.status,
    title,
    startedAt: input.startedAt,
    completedAt: completed ? input.updatedAt : null,
    updatedAt: input.updatedAt,
    type: "error",
    failure,
    ...(input.retry === undefined ? {} : { retry: input.retry }),
  };
}
