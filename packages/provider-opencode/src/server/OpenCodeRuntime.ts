// @effect-diagnostics nodeBuiltinImport:off -- Random server password for a spawned OpenCode 1.x server.
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import type { ChatAttachment, ProviderApprovalDecision } from "@t3tools/contracts";
import {
  createOpencodeClient,
  type Agent,
  type Command,
  type FilePartInput,
  type Model,
  type OpencodeClient,
  type ProviderListResponse,
  type QuestionAnswer,
  type QuestionRequest,
} from "@opencode-ai/sdk/v2";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as P from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { isWindowsCommandNotFound } from "@t3tools/provider-core/server/snapshotProbe";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import { collectStreamAsString } from "@t3tools/provider-core/server/snapshotProbe";
import * as NetService from "@t3tools/shared/Net";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
const encodeUnknownJsonStringExit = Schema.encodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
const OPENCODE_EMPTY_CONFIG_CONTENT = "{}";

export const MINIMUM_OPENCODE_VERSION = "1.14.19";
const OPENCODE_HEALTH_TIMEOUT = "5 seconds";

const OpenCodeHealthSchema = Schema.Struct({
  healthy: Schema.Literal(true),
  version: Schema.String,
});
const decodeOpenCodeHealth = Schema.decodeUnknownEffect(OpenCodeHealthSchema);

export function resolveOpenCodeConfigContent(
  inputEnvironment: Readonly<Record<string, string | undefined>> | undefined,
  inheritedEnvironment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return (
    inputEnvironment?.OPENCODE_CONFIG_CONTENT ??
    inheritedEnvironment.OPENCODE_CONFIG_CONTENT ??
    OPENCODE_EMPTY_CONFIG_CONTENT
  );
}

export function resolveOpenCodeServerPassword(
  input: {
    readonly external: boolean;
    readonly serverPassword?: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
  },
  inheritedEnvironment: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (input.serverPassword !== undefined) {
    return input.serverPassword;
  }
  if (input.external) {
    return undefined;
  }
  return input.environment === undefined
    ? inheritedEnvironment.OPENCODE_SERVER_PASSWORD
    : input.environment.OPENCODE_SERVER_PASSWORD;
}

const DEFAULT_OPENCODE_SERVER_TIMEOUT_MS = 30_000;
const DEFAULT_HOSTNAME = "127.0.0.1";
/** How long a stopped server group may take to exit before it is force-killed. */
const OPENCODE_SERVER_TERMINATE_GRACE_MS = 1_000;
const OPENCODE_SERVER_EXIT_POLL_MS = 25;
const OPENCODE_SERVER_EXIT_DRAIN_TIMEOUT = "500 millis";
const OPENCODE_SERVER_STARTUP_MAX_OUTPUT_CHARS = 64 * 1024;
const OPENCODE_SKILL_DISCOVERY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** The spawner reports a crash or a kill as a failure that names the signal. */
const exitSignal = (error: PlatformError.PlatformError) =>
  /'(SIG[A-Z0-9]+)'/.exec(String(error.reason.cause))?.[1];

/** The exit code of the server, the signal that ended it, or `null` when neither is known. */
export type OpenCodeServerExit = number | string | null;

export interface OpenCodeServerProcess {
  readonly url: string;
  readonly serverPassword?: string;
  readonly version: string;
  readonly isRunning: Effect.Effect<boolean>;
  readonly exitCode: Effect.Effect<OpenCodeServerExit>;
}

export interface OpenCodeServerConnection {
  readonly url: string;
  readonly serverPassword?: string;
  readonly version: string;
  readonly exitCode: Effect.Effect<OpenCodeServerExit> | null;
  readonly external: boolean;
}

const OPENCODE_RUNTIME_ERROR_TAG = "OpenCodeRuntimeError";
export class OpenCodeRuntimeError extends Data.TaggedError(OPENCODE_RUNTIME_ERROR_TAG)<{
  readonly reason?: "databaseLocked";
  readonly operation: string;
  readonly cause?: unknown;
  readonly detail: string;
}> {
  override get message(): string {
    return this.detail;
  }
}

export const isOpenCodeRuntimeError = (u: unknown): u is OpenCodeRuntimeError =>
  P.isTagged(u, OPENCODE_RUNTIME_ERROR_TAG);

function encodeJsonStringForDiagnostics(input: unknown): string | undefined {
  const result = encodeUnknownJsonStringExit(input);
  return Exit.isSuccess(result) ? result.value : undefined;
}

const JSONC_INPUT_MARKER = "--- JSONC Input ---";
const JSONC_ERRORS_MARKER = "--- Errors ---";
const JSONC_END_MARKER = "--- End ---";
const JSONC_ERROR_LOCATION_LINE = /^[A-Za-z][A-Za-z0-9 _-]{0,80} at line \d+, column \d+$/u;

type JsoncFilterState = "normal" | "input" | "errors";

function createJsoncOutputFilter() {
  let state: JsoncFilterState = "normal";

  const step = (
    rawLine: string,
  ):
    | { readonly _tag: "keep"; readonly line: string }
    | { readonly _tag: "trim-tail" }
    | { readonly _tag: "clear" }
    | { readonly _tag: "skip" } => {
    const line = NodeUtil.stripVTControlCharacters(rawLine).replace(/\r$/u, "");
    const trimmed = line.trim();
    if (trimmed === JSONC_INPUT_MARKER) {
      state = "input";
      return { _tag: "trim-tail" };
    }
    if (trimmed === JSONC_ERRORS_MARKER) {
      // Output cut off at the start loses `--- JSONC Input ---`; discard the trailing file lines.
      const wasNormal = state === "normal";
      state = "errors";
      return wasNormal ? { _tag: "clear" } : { _tag: "skip" };
    }
    if (trimmed === JSONC_END_MARKER) {
      // Output cut off past `--- Errors ---` leaves only echoed file lines before `--- End ---`.
      const wasNormal = state === "normal";
      state = "normal";
      return wasNormal ? { _tag: "clear" } : { _tag: "skip" };
    }
    if (state === "normal") {
      return { _tag: "keep", line };
    }
    if (state === "errors" && JSONC_ERROR_LOCATION_LINE.test(trimmed)) {
      return { _tag: "keep", line: trimmed };
    }
    return { _tag: "skip" };
  };

  return {
    step,
    inRedactedSection: () => state !== "normal",
  };
}

function applyJsoncAction(
  lines: Array<string>,
  action: ReturnType<ReturnType<typeof createJsoncOutputFilter>["step"]>,
) {
  switch (action._tag) {
    case "keep":
      lines.push(action.line);
      return;
    case "trim-tail":
      while (lines.length > 0 && lines.at(-1)!.trim().length === 0) lines.pop();
      if (lines.length > 0) lines[lines.length - 1] = lines.at(-1)!.trimEnd();
      return;
    case "clear":
      lines.length = 0;
      return;
    case "skip":
      return;
  }
}

/**
 * Buffers bounded startup output while dropping OpenCode's JSONC file dumps as lines arrive,
 * so a large invalid `opencode.json` never pushes the markers out of the tail window.
 */
function createStartupOutputBuffer(maxChars: number) {
  const filter = createJsoncOutputFilter();
  const lines: Array<string> = [];
  let charCount = 0;
  let pending = "";
  let pendingInlineRedacted = false;
  let pendingInlineTail = "";
  let trailingNewline = false;
  const inlineTailKeep = JSONC_END_MARKER.length + 8;

  const trimToMax = () => {
    while (charCount > maxChars && lines.length > 1) {
      const removed = lines.shift()!;
      charCount -= removed.length + 1;
    }
    if (charCount > maxChars && lines.length === 1) {
      lines[0] = lines[0]!.slice(-maxChars);
      charCount = lines[0]!.length;
    }
  };

  const pushLine = (rawLine: string, terminated: boolean) => {
    const action = filter.step(rawLine);
    if (action._tag === "skip") return;
    if (action._tag === "clear") {
      lines.length = 0;
      charCount = 0;
      trailingNewline = false;
      return;
    }
    if (action._tag === "trim-tail") {
      while (lines.length > 0 && lines.at(-1)!.trim().length === 0) {
        const removed = lines.pop()!;
        charCount -= removed.length + (lines.length > 0 ? 1 : 0);
      }
      if (lines.length > 0) {
        const last = lines.at(-1)!;
        const trimmed = last.trimEnd();
        charCount -= last.length - trimmed.length;
        lines[lines.length - 1] = trimmed;
      }
      trailingNewline = false;
      return;
    }
    let line = action.line;
    if (
      line.includes(JSONC_INPUT_MARKER) ||
      line.includes(JSONC_ERRORS_MARKER) ||
      line.includes(JSONC_END_MARKER)
    ) {
      const inputIdx = line.indexOf(JSONC_INPUT_MARKER);
      const errorsIdx = line.indexOf(JSONC_ERRORS_MARKER);
      const endIdx = line.indexOf(JSONC_END_MARKER);
      const cutAtStart =
        (errorsIdx !== -1 && (inputIdx === -1 || errorsIdx < inputIdx)) ||
        (endIdx !== -1 && (inputIdx === -1 || endIdx < inputIdx));
      if (cutAtStart) {
        lines.length = 0;
        charCount = 0;
      }
      line = withoutInlineDump(line);
    }
    charCount += line.length + (lines.length > 0 ? 1 : 0);
    lines.push(line);
    trailingNewline = terminated;
    trimToMax();
  };

  const absorbPendingChunk = (fragment: string) => {
    if (pendingInlineRedacted) {
      const combined = `${pendingInlineTail}${fragment}`;
      const endIdx = combined.indexOf(JSONC_END_MARKER);
      if (endIdx === -1) {
        pendingInlineTail = combined.slice(-inlineTailKeep);
        return;
      }
      pendingInlineRedacted = false;
      pendingInlineTail = "";
      pending = `${pending}${combined.slice(endIdx + JSONC_END_MARKER.length)}`;
    } else {
      pending = `${pending}${fragment}`;
    }

    if (filter.inRedactedSection()) {
      if (pending.length > 4_096) pending = "";
      return;
    }
    if (pending.length <= maxChars) return;

    // Redact inline dumps before slicing an oversized line so `--- JSONC Input ---` is never lost.
    const clean = NodeUtil.stripVTControlCharacters(pending);
    const inputIdx = clean.indexOf(JSONC_INPUT_MARKER);
    const errorsIdx = clean.indexOf(JSONC_ERRORS_MARKER);
    const endIdx = clean.indexOf(JSONC_END_MARKER);
    if (inputIdx !== -1 || errorsIdx !== -1 || endIdx !== -1) {
      const lastOpen = Math.max(
        clean.lastIndexOf(JSONC_INPUT_MARKER),
        clean.lastIndexOf(JSONC_ERRORS_MARKER),
      );
      const lastEnd = clean.lastIndexOf(JSONC_END_MARKER);
      if (lastOpen > lastEnd) {
        const cutAtStart =
          (errorsIdx !== -1 && (inputIdx === -1 || errorsIdx < inputIdx)) ||
          (endIdx !== -1 && (inputIdx === -1 || endIdx < inputIdx));
        if (cutAtStart) {
          lines.length = 0;
          charCount = 0;
        }
        pending = withoutInlineDump(clean).slice(-maxChars);
        pendingInlineRedacted = true;
        pendingInlineTail = clean.slice(-inlineTailKeep);
        return;
      }
      pending = withoutInlineDump(clean);
    }
    if (pending.length > maxChars) pending = pending.slice(-maxChars);
  };

  return {
    push(chunk: string) {
      const parts = chunk.split("\n");
      if (parts.length === 1) {
        absorbPendingChunk(parts[0]!);
        return;
      }
      absorbPendingChunk(parts[0]!);
      const finishedLine = pending;
      pending = "";
      pendingInlineRedacted = false;
      pendingInlineTail = "";
      pushLine(finishedLine, true);
      for (let i = 1; i < parts.length - 1; i += 1) {
        pushLine(parts[i]!, true);
      }
      const tail = parts[parts.length - 1]!;
      if (tail.length > 0) absorbPendingChunk(tail);
    },
    finish(): string {
      if (pending.length > 0) {
        const finishedLine = pending;
        pending = "";
        pendingInlineRedacted = false;
        pendingInlineTail = "";
        pushLine(finishedLine, false);
      } else {
        pendingInlineRedacted = false;
        pendingInlineTail = "";
      }
      if (lines.length === 0) return "";
      const joined = withoutInlineDump(lines.join("\n"));
      return trailingNewline ? `${joined}\n` : joined;
    },
    discard() {
      lines.length = 0;
      charCount = 0;
      pending = "";
      pendingInlineRedacted = false;
      pendingInlineTail = "";
      trailingNewline = false;
    },
  };
}

/**
 * What OpenCode printed, for a person: without its colors, and without the settings file it prints in
 * full when it cannot parse it. That file can hold API keys; the places of the mistakes stay.
 */
function readableOutput(text: string): string {
  const stripped = NodeUtil.stripVTControlCharacters(text);
  if (
    !stripped.includes(JSONC_INPUT_MARKER) &&
    !stripped.includes(JSONC_ERRORS_MARKER) &&
    !stripped.includes(JSONC_END_MARKER)
  ) {
    return sanitizeDiagnosticText(stripped);
  }
  const filter = createJsoncOutputFilter();
  const lines: Array<string> = [];
  for (const line of stripped.split("\n")) {
    applyJsoncAction(lines, filter.step(line));
  }
  return sanitizeDiagnosticText(withoutInlineDump(lines.join("\n")));
}

const HIDDEN_SETTINGS = "[settings file left out]";

function inlineErrorLocations(section: string): string {
  const found: Array<string> = [];
  for (const part of section.split(/\\+r(?:\\+n)?|\\+n|\r?\n/u)) {
    const trimmed = part.trim();
    if (JSONC_ERROR_LOCATION_LINE.test(trimmed)) found.push(trimmed);
  }
  return found.length > 0 ? ` (${found.join("; ")})` : "";
}

/** Inside an encoded error the line breaks are written as `\\n`, so the whole dump is one line. */
function withoutInlineDump(text: string): string {
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const input = text.indexOf(JSONC_INPUT_MARKER, cursor);
    const errors = text.indexOf(JSONC_ERRORS_MARKER, cursor);
    const end = text.indexOf(JSONC_END_MARKER, cursor);
    const earliest = [input, errors, end].reduce(
      (best, index) => (index !== -1 && (best === -1 || index < best) ? index : best),
      -1,
    );
    if (earliest === -1) {
      out += text.slice(cursor);
      break;
    }
    if (earliest === input) {
      out += text.slice(cursor, input);
      const afterInput = input + JSONC_INPUT_MARKER.length;
      const nextEnd = text.indexOf(JSONC_END_MARKER, afterInput);
      const nextInput = text.indexOf(JSONC_INPUT_MARKER, afterInput);
      const hasClosingEnd = nextEnd !== -1 && (nextInput === -1 || nextEnd < nextInput);
      const blockEnd = hasClosingEnd
        ? nextEnd + JSONC_END_MARKER.length
        : nextInput !== -1
          ? nextInput
          : text.length;
      const sectionErrors = text.indexOf(JSONC_ERRORS_MARKER, afterInput);
      const locations =
        sectionErrors !== -1 && sectionErrors < blockEnd
          ? inlineErrorLocations(
              text.slice(
                sectionErrors + JSONC_ERRORS_MARKER.length,
                hasClosingEnd ? nextEnd : blockEnd,
              ),
            )
          : "";
      out += `${HIDDEN_SETTINGS}${locations}`;
      cursor = blockEnd;
    } else if (earliest === errors) {
      // Cut off at the start: everything before `--- Errors ---` can be the file.
      const afterErrors = errors + JSONC_ERRORS_MARKER.length;
      const nextEnd = text.indexOf(JSONC_END_MARKER, afterErrors);
      const nextInput = text.indexOf(JSONC_INPUT_MARKER, afterErrors);
      const hasClosingEnd = nextEnd !== -1 && (nextInput === -1 || nextEnd < nextInput);
      const blockEnd = hasClosingEnd
        ? nextEnd + JSONC_END_MARKER.length
        : nextInput !== -1
          ? nextInput
          : text.length;
      const locations = inlineErrorLocations(
        text.slice(afterErrors, hasClosingEnd ? nextEnd : blockEnd),
      );
      out = `${HIDDEN_SETTINGS}${locations}`;
      cursor = blockEnd;
    } else {
      // Cut off past `--- Errors ---`: everything before `--- End ---` can be echoed file lines.
      out = HIDDEN_SETTINGS;
      cursor = end + JSONC_END_MARKER.length;
    }
  }
  return out;
}

/** How OpenCode 1.x refuses every request in a folder whose settings it cannot read. */
const ConfigProblemBodySchema = Schema.Struct({
  name: Schema.Literals(["ConfigInvalidError", "ConfigJsonError"]),
  data: Schema.Struct({
    path: Schema.String,
    message: Schema.optional(Schema.String),
    issues: Schema.optional(
      Schema.Array(
        Schema.Struct({
          path: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
          message: Schema.String,
        }),
      ),
    ),
  }),
});
const decodeConfigProblemBody = Schema.decodeUnknownOption(ConfigProblemBodySchema);
function configProblemDetail(cause: unknown): string | undefined {
  const candidates: Array<unknown> = [cause];
  if (cause && typeof cause === "object") {
    const obj = cause as Record<string, unknown>;
    candidates.push(obj.body, obj.error, obj.data);
  }
  let problem: (typeof ConfigProblemBodySchema.Type)["data"] | undefined;
  for (const candidate of candidates) {
    const decoded = Option.getOrUndefined(decodeConfigProblemBody(candidate));
    if (decoded !== undefined) {
      problem = decoded.data;
      break;
    }
  }
  if (problem === undefined) return undefined;
  const reasons = [
    ...(problem.message ? [readableOutput(problem.message).trim()] : []),
    ...(problem.issues ?? []).map(({ path, message }) =>
      path?.length ? `${path.join(".")}: ${message}` : message,
    ),
  ].filter((reason) => reason.length > 0);
  return `OpenCode cannot read its settings in ${problem.path}${reasons.length > 0 ? `: ${reasons.join("; ")}` : "."}`;
}

const REDACTED_DIAGNOSTIC_KEYS = new Set(["request", "response", "headers", "authorization"]);
function stripDiagnosticSecrets(value: unknown, seen = new Set<unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => stripDiagnosticSecrets(entry, seen));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (REDACTED_DIAGNOSTIC_KEYS.has(key.toLowerCase())) continue;
    const cleaned = stripDiagnosticSecrets(entry, seen);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

/**
 * Formats OpenCode SDK and runtime failures, including errors with missing or
 * non-string messages.
 */
export function openCodeRuntimeErrorDetail(cause: unknown): string {
  if (isOpenCodeRuntimeError(cause)) return cause.detail;
  // Effect's TimeoutError can be constructed without a message, so `message`
  // is not guaranteed to be a string on every Error that reaches here.
  if (cause instanceof Error) {
    const configProblem = configProblemDetail(cause.cause) ?? configProblemDetail(cause);
    if (configProblem !== undefined) return configProblem;
    const message = cause.message;
    if (typeof message === "string") {
      const trimmedMessage = readableOutput(message).trim();
      if (trimmedMessage.length > 0) return trimmedMessage;
    }
  }
  if (cause && typeof cause === "object") {
    const configProblem = configProblemDetail(cause);
    if (configProblem !== undefined) return configProblem;
    // SDK v2 throws { response, request, error? } shapes — extract what's useful
    const anyCause = cause as Record<string, unknown>;
    const status = (anyCause.response as { status?: number } | undefined)?.status;
    const body = anyCause.error ?? anyCause.data ?? anyCause.body;
    // Strip requests, responses and headers at any nesting depth so passwords never enter logs.
    const encodedBody = encodeJsonStringForDiagnostics(stripDiagnosticSecrets(body ?? anyCause));
    if (encodedBody) {
      return `status=${status ?? "?"} body=${readableOutput(encodedBody)}`;
    }
  }
  return readableOutput(String(cause));
}

const SHORT_ERROR_WORD = /^[\w.-]{1,80}$/u;
const shortErrorWord = (value: unknown) =>
  typeof value === "string" && SHORT_ERROR_WORD.test(value) ? value : undefined;

/**
 * What callers get to know of a failed SDK call: its cleaned text, HTTP status, error code and
 * name. The original can hold the request with its headers, or the text of a settings file OpenCode
 * could not read. Both can contain keys, and an attached cause ends up in logs.
 */
export function sdkFailureCause(
  cause: unknown,
  detail: string = openCodeRuntimeErrorDetail(cause),
): Error {
  if (isOpenCodeRuntimeError(cause)) return cause;
  let status: number | undefined;
  let code: string | undefined;
  let name: string | undefined;
  const seen = new Set<unknown>();
  const queue: Array<unknown> = [cause];
  while (queue.length > 0 && seen.size < 32) {
    const node = queue.shift();
    if (node === null || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    const record = node as Record<string, unknown>;
    const response = record.response as { readonly status?: unknown } | null | undefined;
    status ??= [record.status, record.statusCode, response?.status].find(
      (value) => typeof value === "number",
    );
    code ??= shortErrorWord(record.code);
    if (!(node instanceof Error)) name ??= shortErrorWord(record.name);
    queue.push(record.cause, record.body, record.error, record.data);
  }
  // Why the connection failed ("connect ECONNREFUSED 127.0.0.1:4096") is said one level down.
  const reason = cause instanceof Error && cause.cause instanceof Error ? cause.cause : undefined;
  const failure = new Error(detail, {
    cause: {
      ...(name === undefined ? {} : { name }),
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { message: readableOutput(reason.message) }),
    },
  });
  if (cause instanceof Error) failure.name = shortErrorWord(cause.name) ?? "Error";
  return failure;
}

export const runOpenCodeSdk = <A>(
  operation: string,
  fn: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, OpenCodeRuntimeError> =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) => {
      const detail = openCodeRuntimeErrorDetail(cause);
      return new OpenCodeRuntimeError({
        operation,
        detail,
        cause: sdkFailureCause(cause, detail),
      });
    },
  }).pipe(Effect.withSpan(`opencode.${operation}`));

export const verifyOpenCodeServerVersion = Effect.fn("verifyOpenCodeServerVersion")(function* (
  client: OpencodeClient,
) {
  const healthOption = yield* runOpenCodeSdk("global.health", (signal) =>
    client.global.health({ signal }),
  ).pipe(Effect.timeoutOption(OPENCODE_HEALTH_TIMEOUT));
  if (Option.isNone(healthOption)) {
    return yield* new OpenCodeRuntimeError({
      operation: "global.health",
      detail: "OpenCode took too long to say its version. Try again.",
    });
  }

  const health = yield* decodeOpenCodeHealth(healthOption.value.data).pipe(
    Effect.mapError(
      (cause) =>
        new OpenCodeRuntimeError({
          operation: "global.health",
          detail: `OpenCode did not answer as expected. SSHCode needs OpenCode v${MINIMUM_OPENCODE_VERSION} or newer.`,
          cause,
        }),
    ),
  );
  if (parseSemver(health.version) === null) {
    return yield* new OpenCodeRuntimeError({
      operation: "global.health",
      detail: `OpenCode did not say its version. SSHCode needs OpenCode v${MINIMUM_OPENCODE_VERSION} or newer.`,
    });
  }
  if (compareSemverVersions(health.version, MINIMUM_OPENCODE_VERSION) < 0) {
    return yield* new OpenCodeRuntimeError({
      operation: "global.health",
      detail: `OpenCode v${health.version} is too old. Upgrade to v${MINIMUM_OPENCODE_VERSION} or newer.`,
    });
  }
  return health.version;
});

export interface OpenCodeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export interface OpenCodeInventory {
  readonly providerList: ProviderListResponse;
  readonly agents: ReadonlyArray<Agent>;
  readonly skills: ReadonlyArray<OpenCodeSkill>;
  readonly commands?: ReadonlyArray<OpenCodeSlashCommand>;
}

export type OpenCodeSlashCommand = Pick<Command, "name" | "description" | "source" | "hints">;

/** Command templates stay in OpenCode, which expands arguments and runs MCP prompts. */
export const loadOpenCodeCommands = (client: OpencodeClient, requestSignal?: AbortSignal) =>
  runOpenCodeSdk("command.list", (signal) =>
    client.command.list(undefined, {
      signal: requestSignal === undefined ? signal : AbortSignal.any([signal, requestSignal]),
    }),
  ).pipe(
    Effect.map((result): ReadonlyArray<OpenCodeSlashCommand> =>
      (result.data ?? []).map(({ name, description, source, hints }) => ({
        name,
        ...(description === undefined ? {} : { description }),
        ...(source === undefined ? {} : { source }),
        hints,
      })),
    ),
  );

export interface ParsedOpenCodeModelSlug {
  readonly providerID: string;
  readonly modelID: string;
}

export interface OpenCodeSkill {
  readonly name?: string | null;
  readonly description?: string | null;
  readonly location?: string | null;
}

const OpenCodeSkillSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  location: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeOpenCodeSkillsCliOutputExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Array(OpenCodeSkillSchema)),
);

export class OpenCodeRuntime extends Context.Service<
  OpenCodeRuntime,
  {
    /**
     * Spawns a local OpenCode server process. Its lifetime is bound to the caller's
     * `Scope.Scope` — the child is killed automatically when that scope closes.
     * Consumers that want a long-lived server must create and hold a scope explicitly
     * (see {@link Scope.make}) and close it when done.
     */
    readonly startOpenCodeServerProcess: (input: {
      readonly binaryPath: string;
      readonly directory: string;
      readonly serverPassword?: string;
      readonly environment?: NodeJS.ProcessEnv;
      readonly port?: number;
      readonly hostname?: string;
      readonly timeoutMs?: number;
      /** Checks the listening server and returns its version. Defaults to the 1.x health check. */
      readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntimeError>;
    }) => Effect.Effect<OpenCodeServerProcess, OpenCodeRuntimeError, Scope.Scope>;
    /**
     * Returns a handle to either an externally-managed OpenCode server (when
     * `serverUrl` is provided — no lifetime is attached to the caller's scope) or a
     * freshly spawned local server whose lifetime is bound to the caller's scope.
     */
    readonly connectToOpenCodeServer: (input: {
      readonly binaryPath: string;
      readonly directory: string;
      readonly serverUrl?: string | null;
      readonly serverPassword?: string;
      readonly environment?: NodeJS.ProcessEnv;
      readonly port?: number;
      readonly hostname?: string;
      readonly timeoutMs?: number;
    }) => Effect.Effect<OpenCodeServerConnection, OpenCodeRuntimeError, Scope.Scope>;
    readonly runOpenCodeCommand: (input: {
      readonly binaryPath: string;
      readonly args: ReadonlyArray<string>;
      readonly environment?: NodeJS.ProcessEnv;
      readonly cwd?: string;
      readonly maxOutputBytes?: number;
    }) => Effect.Effect<OpenCodeCommandResult, OpenCodeRuntimeError>;
    readonly createOpenCodeSdkClient: (input: {
      readonly baseUrl: string;
      readonly directory: string;
      readonly serverPassword?: string;
    }) => OpencodeClient;
    readonly loadOpenCodeInventory: (
      client: OpencodeClient,
    ) => Effect.Effect<OpenCodeInventory, OpenCodeRuntimeError>;
    readonly loadOpenCodeSkills: (
      client: OpencodeClient,
    ) => Effect.Effect<ReadonlyArray<OpenCodeSkill>, OpenCodeRuntimeError>;
    readonly loadInventoryFromCli: (input: {
      readonly binaryPath: string;
      readonly cwd: string;
      readonly environment?: NodeJS.ProcessEnv;
    }) => Effect.Effect<OpenCodeInventory, OpenCodeRuntimeError>;
    readonly loadSkillsFromCli: (input: {
      readonly binaryPath: string;
      readonly cwd: string;
      readonly environment?: NodeJS.ProcessEnv;
    }) => Effect.Effect<ReadonlyArray<OpenCodeSkill>, OpenCodeRuntimeError>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeRuntime") {}

export function parseServerUrlFromOutput(output: string): string | null {
  // The last element is an unfinished line; a chunk can end mid-URL.
  for (const line of output.split("\n").slice(0, -1)) {
    const match = line.match(/server listening on\s+(https?:\/\/[^\s]+)/i);
    if (match?.[1]) return match[1];
  }
  return null;
}

const SLUG_LINE_RE = /^(\S+\/\S+)\s*$/;
const AGENT_HEADER_RE = /^(.+)\s+\((\S+)\)\s*$/;

// Agents that are always hidden in OpenCode but the CLI "agent list" command
// does not expose the hidden flag. Keep in sync with OpenCode agent
// definitions (in the OpenCode repo: packages/opencode/src/agent/agent.ts).
const KNOWN_HIDDEN_AGENTS = new Set(["compaction", "summary", "title"]);

/** @internal */
export function parseModelsCliOutput(stdout: string): {
  readonly providers: ReadonlyMap<
    string,
    { readonly id: string; readonly name: string; readonly models: { [key: string]: Model } }
  >;
  readonly connected: ReadonlyArray<string>;
} {
  const providers = new Map<
    string,
    { id: string; name: string; models: { [key: string]: Model } }
  >();
  const lines = stdout.split("\n");
  let currentSlug: string | null = null;
  const jsonLines: Array<string> = [];

  const flushModel = () => {
    if (currentSlug !== null && jsonLines.length > 0) {
      const jsonStr = jsonLines.join("\n").trim();
      if (jsonStr.length > 0) {
        try {
          const model = JSON.parse(jsonStr) as Model;
          const separator = currentSlug.indexOf("/");
          if (separator > 0) {
            const providerID = currentSlug.slice(0, separator);
            const modelID = currentSlug.slice(separator + 1);
            let provider = providers.get(providerID);
            if (!provider) {
              provider = { id: providerID, name: providerID, models: {} };
              providers.set(providerID, provider);
            }
            provider.models[modelID] = model;
          }
        } catch {
          // Skip unparseable model JSON
        }
      }
    }
    currentSlug = null;
    jsonLines.length = 0;
  };

  for (const line of lines) {
    // A model's JSON body is a single `JSON.stringify` line starting with `{`,
    // while a provider/model slug is a bare `provider/model` header. Only the
    // latter can be a slug: without this guard a body line with no interior
    // whitespace and a `/` in one of its values (e.g. an OpenRouter model whose
    // `id` is `vendor/model`) matches SLUG_LINE_RE, so flushModel runs against
    // an empty body and the model is silently dropped.
    const slugMatch = line.trimStart().startsWith("{") ? null : SLUG_LINE_RE.exec(line);
    if (slugMatch) {
      flushModel();
      currentSlug = slugMatch[1]!;
    } else if (currentSlug !== null) {
      jsonLines.push(line);
    }
  }
  flushModel();

  return { providers, connected: [...providers.keys()] };
}

/** @internal */
export function parseAgentListCliOutput(stdout: string): ReadonlyArray<Agent> {
  const agents: Array<Agent> = [];
  const lines = stdout.split("\n");
  let currentHeader: { name: string; mode: string } | null = null;
  const blockLines: Array<string> = [];

  const flushAgent = () => {
    if (currentHeader !== null) {
      const jsonStr = blockLines.join("\n").trim();
      if (jsonStr.length > 0) {
        try {
          const permission = JSON.parse(jsonStr);
          agents.push({
            name: currentHeader.name,
            mode: currentHeader.mode as Agent["mode"],
            hidden: KNOWN_HIDDEN_AGENTS.has(currentHeader.name),
            permission,
            options: {},
          });
        } catch {
          // Skip unparseable agent
        }
      }
    }
    currentHeader = null;
    blockLines.length = 0;
  };

  for (const line of lines) {
    const match = AGENT_HEADER_RE.exec(line);
    if (match) {
      flushAgent();
      currentHeader = { name: match[1]!, mode: match[2]! };
    } else if (currentHeader !== null) {
      blockLines.push(line);
    }
  }
  flushAgent();

  return agents;
}

/** @internal */
export function parseSkillsCliOutput(stdout: string): ReadonlyArray<OpenCodeSkill> {
  const result = decodeOpenCodeSkillsCliOutputExit(stdout);
  return Exit.isSuccess(result) ? result.value : [];
}

export function parseOpenCodeModelSlug(
  slug: string | null | undefined,
): ParsedOpenCodeModelSlug | null {
  if (typeof slug !== "string") {
    return null;
  }

  const trimmed = slug.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return null;
  }

  return {
    providerID: trimmed.slice(0, separator),
    modelID: trimmed.slice(separator + 1),
  };
}

export function openCodeQuestionId(
  index: number,
  question: QuestionRequest["questions"][number],
): string {
  const header = question.header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  return header.length > 0 ? `question-${index}-${header}` : `question-${index}`;
}

/**
 * Attachments OpenCode can hand to a model as a native file part. Anything
 * else (ZIP, binaries, image formats like BMP/AVIF/SVG that model APIs
 * reject, or files over the direct-attachment size limit) would make the turn
 * fail before it starts, so those ride only as the file path ProviderService
 * puts in the prompt. Text is native only as text/plain, which OpenCode reads
 * itself; other text types (HTML, Markdown, CSV) reach the model API as raw
 * file parts, which Anthropic and OpenAI reject.
 */
const OPENCODE_NATIVE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const OPENCODE_NATIVE_FILE_PART_MAX_BYTES = 20 * 1024 * 1024;

function isOpenCodeNativeFilePart(input: {
  readonly mimeType: string;
  readonly sizeBytes: number;
}): boolean {
  if (input.sizeBytes > OPENCODE_NATIVE_FILE_PART_MAX_BYTES) {
    return false;
  }
  const normalized = input.mimeType.trim().toLowerCase();
  return (
    OPENCODE_NATIVE_IMAGE_MIMES.has(normalized) ||
    normalized === "text/plain" ||
    normalized === "application/pdf"
  );
}

export function toOpenCodeFileParts(input: {
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
}): Array<FilePartInput> {
  const parts: Array<FilePartInput> = [];

  for (const attachment of input.attachments ?? []) {
    if (
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text"
    ) {
      continue;
    }
    if (!isOpenCodeNativeFilePart(attachment)) {
      continue;
    }
    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      continue;
    }

    parts.push({
      type: "file",
      mime: attachment.mimeType,
      filename: attachment.name,
      url: NodeURL.pathToFileURL(attachmentPath).href,
    });
  }

  return parts;
}

export function toOpenCodePermissionReply(
  decision: ProviderApprovalDecision,
): "once" | "always" | "reject" {
  switch (decision) {
    // OpenCode 1.x keeps an "always" reply for every session of the project, not just this one.
    case "accept":
    case "acceptForSession":
      return "once";
    case "acceptAlways":
      return "always";
    case "decline":
    case "cancel":
    default:
      return "reject";
  }
}

export function toOpenCodeQuestionAnswers(
  request: QuestionRequest,
  answers: Record<string, unknown>,
): Array<QuestionAnswer> {
  return request.questions.map((question, index) => {
    const raw =
      answers[openCodeQuestionId(index, question)] ??
      answers[question.header] ??
      answers[question.question];
    if (Array.isArray(raw)) {
      return raw.filter((value): value is string => typeof value === "string");
    }
    if (typeof raw === "string") {
      return raw.trim().length > 0 ? [raw] : [];
    }
    return [];
  });
}

function ensureRuntimeError(
  operation: OpenCodeRuntimeError["operation"],
  detail: string,
  cause: unknown,
): OpenCodeRuntimeError {
  return isOpenCodeRuntimeError(cause)
    ? cause
    : new OpenCodeRuntimeError({ operation, detail, cause });
}

const makeOpenCodeRuntime = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const netService = yield* NetService.NetService;
  const hostPlatform = yield* HostProcess.Platform;
  const serverLedger = yield* OpenCodeServerLedger.OpenCodeServerLedger;
  const agentScope = yield* AgentScope;
  const resolveCommand = (command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    resolveSpawnCommand(command, args, env ? { env } : {});

  const runOpenCodeCommand: OpenCodeRuntime["Service"]["runOpenCodeCommand"] = (input) =>
    Effect.gen(function* () {
      const spawnCommand = yield* resolveCommand(input.binaryPath, input.args, input.environment);
      const child = yield* spawner.spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          detached: hostPlatform !== "win32",
          shell: spawnCommand.shell,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.environment ? { env: input.environment } : { extendEnv: true }),
        }),
      );
      const terminateCommandGroup =
        hostPlatform === "win32"
          ? child.kill({ killSignal: "SIGKILL" }).pipe(Effect.asVoid)
          : Effect.sync(() => {
              try {
                signalProcessGroup(Number(child.pid), "SIGKILL");
              } catch {
                // The command and its process group may already have exited.
              }
            });
      yield* Effect.addFinalizer(() => terminateCommandGroup.pipe(Effect.ignore));
      const collectOptions =
        input.maxOutputBytes === undefined ? undefined : { maxBytes: input.maxOutputBytes };
      const [stdout, stderr, code] = yield* Effect.all(
        [
          collectStreamAsString(child.stdout, collectOptions),
          collectStreamAsString(child.stderr, collectOptions),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      const exitCode = Number(code);
      if (yield* isWindowsCommandNotFound(exitCode, stderr)) {
        return yield* new OpenCodeRuntimeError({
          operation: "runOpenCodeCommand",
          detail: `spawn ${input.binaryPath} ENOENT`,
        });
      }
      return {
        stdout,
        stderr,
        code: exitCode,
      } satisfies OpenCodeCommandResult;
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        ensureRuntimeError(
          "runOpenCodeCommand",
          `Failed to execute '${input.binaryPath} ${input.args.join(" ")}': ${openCodeRuntimeErrorDetail(cause)}`,
          cause,
        ),
      ),
    );

  const createOpenCodeSdkClient: OpenCodeRuntime["Service"]["createOpenCodeSdkClient"] = (input) =>
    createOpencodeClient({
      baseUrl: input.baseUrl,
      directory: input.directory,
      ...(input.serverPassword
        ? {
            headers: {
              Authorization: `Basic ${Buffer.from(`opencode:${input.serverPassword}`, "utf8").toString("base64")}`,
            },
          }
        : {}),
      throwOnError: true,
    });

  const startServerAttempt: OpenCodeRuntime["Service"]["startOpenCodeServerProcess"] = (input) =>
    Effect.gen(function* () {
      // Bind this server's lifetime to the caller's scope. When the caller's
      // scope closes, the spawned child is killed and all associated fibers
      // are interrupted automatically — no `close()` method needed.
      const runtimeScope = yield* Scope.Scope;

      const hostname = input.hostname ?? DEFAULT_HOSTNAME;
      const port =
        input.port ??
        (yield* netService.findAvailablePort(0).pipe(
          Effect.mapError(
            (cause) =>
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `OpenCode could not be started, because no network port was free: ${openCodeRuntimeErrorDetail(cause)}`,
                cause,
              }),
          ),
        ));
      const timeoutMs = input.timeoutMs ?? DEFAULT_OPENCODE_SERVER_TIMEOUT_MS;
      const args = ["serve", `--hostname=${hostname}`, `--port=${port}`];
      // One server runs every session of the instance, so its scope has no thread.
      const launch = yield* agentScope.wrap({
        command: input.binaryPath,
        args,
        name: "opencode",
        env: input.environment,
      });
      const spawnCommand = yield* resolveCommand(launch.command, launch.args, input.environment);
      // OpenCode 1.x serves without a password unless given one, and loopback
      // alone keeps out neither another local program nor a browser page. A
      // server T3 starts always has one: the configured one, or a fresh one
      // that only this process and the child's environment hold.
      const serverPassword =
        resolveOpenCodeServerPassword({
          external: false,
          ...(input.serverPassword !== undefined ? { serverPassword: input.serverPassword } : {}),
          ...(input.environment !== undefined ? { environment: input.environment } : {}),
        }) || NodeCrypto.randomBytes(32).toString("base64url");

      // Scopes close in reverse order. Forking this before the group kill is
      // registered forgets the ledger entry only once the group is stopped.
      const ledgerScope = yield* Scope.fork(runtimeScope);
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            detached: hostPlatform !== "win32",
            shell: spawnCommand.shell,
            env: {
              ...input.environment,
              OPENCODE_SERVER_PASSWORD: serverPassword,
              // The name the client signs in with. A person can have set another one for
              // their own server, and this one would then refuse every request.
              OPENCODE_SERVER_USERNAME: "opencode",
              // Respect an OPENCODE_CONFIG_CONTENT provided by the caller or
              // the inherited process environment, only falling back to the
              // empty config when neither is set. Setting it unconditionally
              // previously clobbered the user's opencode config, hiding their
              // providers/models. The value is set explicitly (rather than
              // relying on inheritance) because `extendEnv` is false whenever
              // `input.environment` is provided.
              OPENCODE_CONFIG_CONTENT: resolveOpenCodeConfigContent(input.environment),
            },
            extendEnv: input.environment === undefined,
          }),
        )
        .pipe(
          Effect.provideService(Scope.Scope, runtimeScope),
          Effect.mapError(
            (cause) =>
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `OpenCode could not be started: ${openCodeRuntimeErrorDetail(cause)}`,
                cause,
              }),
          ),
        );

      const killOpenCodeProcessGroup = (signal: NodeJS.Signals) =>
        hostPlatform === "win32"
          ? child.kill({ killSignal: signal, forceKillAfter: "1 second" }).pipe(Effect.asVoid)
          : Effect.sync(() => {
              try {
                signalProcessGroup(Number(child.pid), signal);
              } catch {
                // The direct child may already have exited after starting the
                // server; the process group kill is best-effort cleanup for
                // any serve process left in that group.
              }
            });
      const openCodeProcessGroupAlive = () => {
        try {
          signalProcessGroup(Number(child.pid), 0);
          return true;
        } catch {
          return false;
        }
      };
      // The group normally exits within milliseconds of SIGTERM. Waiting the whole
      // grace every time added a second to each provider check and each closed chat.
      const awaitOpenCodeProcessGroupExit =
        hostPlatform === "win32"
          ? Effect.sleep(`${OPENCODE_SERVER_TERMINATE_GRACE_MS} millis`)
          : Effect.gen(function* () {
              for (
                let waited = 0;
                waited < OPENCODE_SERVER_TERMINATE_GRACE_MS && openCodeProcessGroupAlive();
                waited += OPENCODE_SERVER_EXIT_POLL_MS
              ) {
                yield* Effect.sleep(`${OPENCODE_SERVER_EXIT_POLL_MS} millis`);
              }
            });
      const terminateChild = killOpenCodeProcessGroup("SIGTERM").pipe(
        Effect.andThen(awaitOpenCodeProcessGroupExit),
        Effect.andThen(killOpenCodeProcessGroup("SIGKILL")),
        Effect.ignore,
      );
      // Registered before recording, so an interrupt while the ledger writes
      // still stops the group.
      yield* Scope.addFinalizer(runtimeScope, terminateChild);
      const forgetServer = yield* serverLedger.track({ pid: Number(child.pid), port, args });
      yield* Scope.addFinalizer(ledgerScope, forgetServer);

      const stdoutRef = yield* Ref.make<string | null>("");
      const stdoutBuffer = createStartupOutputBuffer(OPENCODE_SERVER_STARTUP_MAX_OUTPUT_CHARS);
      const stderrBuffer = createStartupOutputBuffer(OPENCODE_SERVER_STARTUP_MAX_OUTPUT_CHARS);
      let captureStartupOutput = true;
      const readyDeferred = yield* Deferred.make<string, OpenCodeRuntimeError>();

      const setReadyFromStdoutChunk = (chunk: string) =>
        Effect.suspend(() => {
          if (captureStartupOutput) stdoutBuffer.push(chunk);
          return Ref.modify(stdoutRef, (stdout) => {
            if (stdout === null) {
              return [null, null] as const;
            }
            const nextStdout = `${stdout}${chunk}`;
            return [
              parseServerUrlFromOutput(nextStdout),
              nextStdout.slice(-OPENCODE_SERVER_STARTUP_MAX_OUTPUT_CHARS),
            ] as const;
          }).pipe(
            Effect.flatMap((parsed) =>
              parsed ? Deferred.succeed(readyDeferred, parsed).pipe(Effect.ignore) : Effect.void,
            ),
          );
        });

      const stdoutFiber = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach(setReadyFromStdoutChunk),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );
      const stderrFiber = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            if (captureStartupOutput) stderrBuffer.push(chunk);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );

      const exitFiber = yield* Effect.result(child.exitCode).pipe(
        Effect.flatMap((ended) =>
          Effect.gen(function* () {
            if (yield* Deferred.isDone(readyDeferred)) return;
            // The process can exit before its last diagnostic arrives. A descendant
            // may still own its pipes, so give the readers a bounded time to finish.
            const drained = yield* Fiber.joinAll([stdoutFiber, stderrFiber]).pipe(
              Effect.timeoutOption(OPENCODE_SERVER_EXIT_DRAIN_TIMEOUT),
            );
            if (Option.isNone(drained)) yield* Fiber.interruptAll([stdoutFiber, stderrFiber]);
            const stdout = stdoutBuffer.finish();
            const stderr = stderrBuffer.finish();
            // A crash or a kill leaves a signal instead of an exit code.
            const exitCode = ended._tag === "Success" ? Number(ended.success) : null;
            const how =
              ended._tag === "Success"
                ? `code: ${String(exitCode)}`
                : `killed by ${exitSignal(ended.failure) ?? "a signal"}`;
            yield* Deferred.fail(
              readyDeferred,
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: [
                  `OpenCode server exited before startup completed (${how}).`,
                  stdout.trim() ? `stdout:\n${stdout.trim()}` : null,
                  stderr.trim() ? `stderr:\n${stderr.trim()}` : null,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
                ...(/SQLITE_BUSY|database is locked/i.test(stderr)
                  ? { reason: "databaseLocked" as const }
                  : {}),
                cause: { exitCode, stdout, stderr },
              }),
            ).pipe(Effect.ignore);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );

      const readyExit = yield* Effect.exit(
        Deferred.await(readyDeferred).pipe(Effect.timeoutOption(timeoutMs)),
      );

      if (Exit.isFailure(readyExit) || Option.isNone(readyExit.value)) {
        yield* Fiber.interruptAll([stdoutFiber, stderrFiber, exitFiber]).pipe(Effect.ignore);
      }

      if (Exit.isFailure(readyExit)) {
        const squashed = Cause.squash(readyExit.cause);
        return yield* ensureRuntimeError(
          "startOpenCodeServerProcess",
          `Failed while waiting for OpenCode server startup: ${openCodeRuntimeErrorDetail(squashed)}`,
          squashed,
        );
      }

      const readyOption = readyExit.value;
      if (Option.isNone(readyOption)) {
        return yield* new OpenCodeRuntimeError({
          operation: "startOpenCodeServerProcess",
          detail: "OpenCode took too long to start. Try again.",
        });
      }

      // Keep draining both pipes until the process scope closes. Stopping the
      // readers can block OpenCode when its output buffers fill. Startup output
      // is no longer needed, so discard later output instead of retaining it.
      captureStartupOutput = false;
      stdoutBuffer.discard();
      stderrBuffer.discard();
      yield* Ref.set(stdoutRef, null);

      const url = readyOption.value;
      const version = yield* (
        input.verify?.(url) ??
          verifyOpenCodeServerVersion(
            createOpenCodeSdkClient({
              baseUrl: url,
              directory: input.directory,
              serverPassword,
            }),
          )
      );

      return {
        url,
        serverPassword,
        version,
        isRunning: child.isRunning.pipe(Effect.orElseSucceed(() => false)),
        exitCode: child.exitCode.pipe(
          Effect.map((code): OpenCodeServerExit => Number(code)),
          Effect.catch((error) => Effect.succeed(exitSignal(error) ?? null)),
        ),
      } satisfies OpenCodeServerProcess;
    });

  const startOpenCodeServerProcess: OpenCodeRuntime["Service"]["startOpenCodeServerProcess"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.Scope;
      const attempt = Effect.gen(function* () {
        const attemptScope = yield* Scope.fork(ownerScope);
        return yield* startServerAttempt(input).pipe(
          Effect.provideService(Scope.Scope, attemptScope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(attemptScope, exit) : Effect.void,
          ),
        );
      });
      // Concurrent OpenCode instances can briefly hold the shared database lock.
      return yield* attempt.pipe(
        Effect.retry({
          times: 3,
          schedule: Schedule.spaced("250 millis"),
          while: (error) => error.reason === "databaseLocked",
        }),
      );
    });

  const connectToOpenCodeServer: OpenCodeRuntime["Service"]["connectToOpenCodeServer"] = (
    input,
  ) => {
    const serverUrl = input.serverUrl?.trim();
    if (serverUrl) {
      const serverPassword = resolveOpenCodeServerPassword({
        external: true,
        ...(input.serverPassword !== undefined ? { serverPassword: input.serverPassword } : {}),
      });
      return verifyOpenCodeServerVersion(
        createOpenCodeSdkClient({
          baseUrl: serverUrl,
          directory: input.directory,
          ...(serverPassword !== undefined ? { serverPassword } : {}),
        }),
      ).pipe(
        Effect.map((version) => ({
          url: serverUrl,
          ...(serverPassword !== undefined ? { serverPassword } : {}),
          version,
          exitCode: null,
          external: true,
        })),
      );
    }

    return startOpenCodeServerProcess({
      binaryPath: input.binaryPath,
      directory: input.directory,
      ...(input.serverPassword !== undefined ? { serverPassword: input.serverPassword } : {}),
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    }).pipe(
      Effect.map((server) => ({
        url: server.url,
        ...(server.serverPassword !== undefined ? { serverPassword: server.serverPassword } : {}),
        version: server.version,
        exitCode: server.exitCode,
        external: false,
      })),
    );
  };

  const loadProviders = (client: OpencodeClient) =>
    runOpenCodeSdk("provider.list", (signal) => client.provider.list(undefined, { signal })).pipe(
      Effect.filterMapOrFail(
        (list) =>
          list.data
            ? Result.succeed(list.data)
            : Result.fail(
                new OpenCodeRuntimeError({
                  operation: "provider.list",
                  detail: "OpenCode listed no providers. Connect one in OpenCode first.",
                }),
              ),
        (result) => result,
      ),
    );

  const loadAgents = (client: OpencodeClient) =>
    runOpenCodeSdk("app.agents", (signal) => client.app.agents(undefined, { signal })).pipe(
      Effect.map((result) => result.data ?? []),
      Effect.orElseSucceed((): ReadonlyArray<Agent> => []),
    );

  const loadOpenCodeSkills: OpenCodeRuntime["Service"]["loadOpenCodeSkills"] = (client) =>
    runOpenCodeSdk("app.skills", (signal) => client.app.skills(undefined, { signal })).pipe(
      Effect.map((result) =>
        (result.data ?? []).map((skill) => ({
          name: skill.name,
          ...(skill.description === undefined ? {} : { description: skill.description }),
          location: skill.location,
        })),
      ),
    );
  const loadSkills = (client: OpencodeClient) =>
    loadOpenCodeSkills(client).pipe(Effect.orElseSucceed((): ReadonlyArray<OpenCodeSkill> => []));

  const loadOpenCodeInventory: OpenCodeRuntime["Service"]["loadOpenCodeInventory"] = (client) =>
    Effect.all(
      [
        loadProviders(client),
        loadAgents(client),
        loadSkills(client),
        loadOpenCodeCommands(client).pipe(Effect.orElseSucceed(() => [])),
      ],
      {
        concurrency: "unbounded",
      },
    ).pipe(
      Effect.map(([providerList, agents, skills, commands]) => ({
        providerList,
        agents,
        skills,
        commands,
      })),
    );

  const loadInventoryFromCli: OpenCodeRuntime["Service"]["loadInventoryFromCli"] = (input) =>
    Effect.gen(function* () {
      const env = input.environment !== undefined ? { environment: input.environment } : ({} as {});
      const commandContext = { cwd: input.cwd, ...env };

      const runModelsCli = () =>
        runOpenCodeCommand({
          binaryPath: input.binaryPath,
          args: ["models", "--verbose"],
          ...commandContext,
        }).pipe(Effect.exit);
      const runAgentsCli = () =>
        runOpenCodeCommand({
          binaryPath: input.binaryPath,
          args: ["agent", "list"],
          ...commandContext,
        }).pipe(Effect.exit);
      const runSkillsCli = () =>
        runOpenCodeCommand({
          binaryPath: input.binaryPath,
          args: ["debug", "skill"],
          maxOutputBytes: OPENCODE_SKILL_DISCOVERY_MAX_OUTPUT_BYTES,
          ...commandContext,
        }).pipe(Effect.exit);

      // Every OpenCode CLI command opens the same shared SQLite database. Running them
      // concurrently causes "database is locked" failures, so run them one at a time.
      const [initialModelsResult, initialAgentsResult, initialSkillsResult] = yield* Effect.all(
        [runModelsCli(), runAgentsCli(), runSkillsCli()],
        { concurrency: 1 },
      );
      let modelsResult = initialModelsResult;
      let agentsResult = initialAgentsResult;
      let skillsResult = initialSkillsResult;

      // Retry once after 1s on transient failures (e.g. SQLite "database is locked")
      const needsModelsRetry = modelsResult._tag === "Failure" || modelsResult.value.code !== 0;
      const needsAgentsRetry = agentsResult._tag === "Failure" || agentsResult.value.code !== 0;
      const needsSkillsRetry = skillsResult._tag === "Failure" || skillsResult.value.code !== 0;
      if (needsModelsRetry || needsAgentsRetry || needsSkillsRetry) {
        yield* Effect.sleep("1 second");
        const [m2, a2, s2] = yield* Effect.all(
          [
            needsModelsRetry ? runModelsCli() : Effect.succeed(modelsResult),
            needsAgentsRetry ? runAgentsCli() : Effect.succeed(agentsResult),
            needsSkillsRetry ? runSkillsCli() : Effect.succeed(skillsResult),
          ],
          { concurrency: 1 },
        );
        modelsResult = m2;
        agentsResult = a2;
        skillsResult = s2;
      }

      if (modelsResult._tag === "Failure") {
        const cause = Cause.squash(modelsResult.cause);
        return yield* ensureRuntimeError(
          "loadInventoryFromCli",
          `The OpenCode models could not be read: ${openCodeRuntimeErrorDetail(cause)}`,
          cause,
        );
      }
      if (modelsResult.value.code !== 0) {
        return yield* new OpenCodeRuntimeError({
          operation: "loadInventoryFromCli",
          detail: `OpenCode could not list its models (code ${modelsResult.value.code}). Run \`opencode models\` in a terminal to see why.`,
        });
      }

      const parsed = parseModelsCliOutput(modelsResult.value.stdout);
      const connected = [...parsed.connected];
      const allProviders: ProviderListResponse["all"] = [...parsed.providers.values()].map(
        (provider) => ({
          id: provider.id,
          name: provider.name,
          source: "config" as const,
          env: [],
          options: {},
          models: provider.models,
        }),
      );

      // Agent and skill metadata enrich the provider snapshot but are not required
      // for an authoritative model inventory, so either may degrade to an empty list.
      let agents: ReadonlyArray<Agent> = [];
      if (agentsResult._tag === "Success" && agentsResult.value.code === 0) {
        agents = parseAgentListCliOutput(agentsResult.value.stdout);
      }
      let skills: ReadonlyArray<OpenCodeSkill> = [];
      if (skillsResult._tag === "Success" && skillsResult.value.code === 0) {
        skills = parseSkillsCliOutput(skillsResult.value.stdout);
      }

      return {
        providerList: { all: allProviders, default: {}, connected },
        agents,
        skills,
      };
    });

  const loadSkillsFromCli: OpenCodeRuntime["Service"]["loadSkillsFromCli"] = (input) =>
    runOpenCodeCommand({
      binaryPath: input.binaryPath,
      args: ["debug", "skill"],
      cwd: input.cwd,
      maxOutputBytes: OPENCODE_SKILL_DISCOVERY_MAX_OUTPUT_BYTES,
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
    }).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(parseSkillsCliOutput(result.stdout))
          : Effect.fail(
              new OpenCodeRuntimeError({
                operation: "loadSkillsFromCli",
                detail: `OpenCode could not list its skills (code ${result.code}).`,
              }),
            ),
      ),
    );

  return {
    startOpenCodeServerProcess,
    connectToOpenCodeServer,
    runOpenCodeCommand,
    createOpenCodeSdkClient,
    loadOpenCodeInventory,
    loadOpenCodeSkills,
    loadInventoryFromCli,
    loadSkillsFromCli,
  } satisfies OpenCodeRuntime["Service"];
});

export const layer = Layer.effect(OpenCodeRuntime, makeOpenCodeRuntime).pipe(
  Layer.provide(NetService.layer),
);
