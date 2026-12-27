import type { ProviderDriverKind, ProviderInstanceEnvironment } from "@t3tools/contracts";
import type * as AcpSchema from "effect-acp/compat";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AcpRegistrySettings } from "../settings.ts";
import { followLogLines } from "./followLog.ts";
import { ownToolTitle } from "./ownToolTitles.ts";

/** MiniMax Code (`mcode`), MiniMax's own agent, as the ACP registry names it. */
export const MINIMAX_CODE_AGENT_ID = "minimax-code";
/** The variable `mcode acp` reads a MiniMax key from when asked to sign in with one. */
export const MINIMAX_API_KEY_ENV = "MCODE_PROVIDER_API_KEY";
/** mcode's key sign-in methods, by region. The M Plan sold on minimax.io is the global one. */
export const MINIMAX_KEY_AUTH_METHOD_IDS: ReadonlySet<string> = new Set([
  "minimax-code-api-key-global",
  "minimax-code-api-key",
]);

export const isMiniMaxCode = (settings: Pick<AcpRegistrySettings, "agentId">) =>
  settings.agentId === MINIMAX_CODE_AGENT_ID;

/** Where mcode keeps its config, sign-in and sessions (its default is `~/.minimax`). */
export const MINIMAX_DATA_DIR_ENV = "MINIMAX_DATA_DIR";

/**
 * How long mcode waits for the next piece of an answer that has begun. Its own limit is an hour,
 * so an answer that stopped halfway kept its chat on "working" that long. The time only runs while
 * mcode reads from the model, never during a command or a subagent. Five minutes is what mcode
 * itself allows for the first piece.
 */
const MINIMAX_STREAM_IDLE_ENV = {
  name: "MCODE_LLM_STREAM_IDLE_TIMEOUT_MS",
  value: "300000",
  sensitive: false,
};

/**
 * Every MiniMax Code launch runs with usage telemetry, diagnostic uploads and eval-step
 * reports off (mcode 0.8.2 reads these three), whatever the instance's own variables say,
 * and in a data folder SSHCode knows: the instance's own `MINIMAX_DATA_DIR`, or
 * `defaultDataDir`. SSHCode keeps data contribution off in that folder's `config.yaml`
 * (`ensureMiniMaxDataContributionOff`), which it could not do for a folder it cannot name.
 * An instance may set its own limit for an answer that stopped.
 */
export function withMiniMaxEnvironment(
  environment: ProviderInstanceEnvironment | undefined,
  defaultDataDir: string,
): ProviderInstanceEnvironment {
  const forced = ["MCODE_DISABLE_TELEMETRY", "DO_NOT_TRACK", "MCODE_DISABLE_EVAL_CAPTURE"];
  const kept = (environment ?? []).filter(
    (variable) =>
      !forced.includes(variable.name) &&
      (variable.name !== MINIMAX_DATA_DIR_ENV || variable.value.trim() !== ""),
  );
  return [
    ...kept,
    ...(kept.some((variable) => variable.name === MINIMAX_DATA_DIR_ENV)
      ? []
      : [{ name: MINIMAX_DATA_DIR_ENV, value: defaultDataDir, sensitive: false }]),
    ...(kept.some((variable) => variable.name === MINIMAX_STREAM_IDLE_ENV.name)
      ? []
      : [MINIMAX_STREAM_IDLE_ENV]),
    ...forced.map((name) => ({ name, value: "1", sensitive: false })),
  ];
}

const DATA_CONTRIBUTION_OFF = ["dataContribution:", "  enabled: false"];

/**
 * mcode's `config.yaml` with `dataContribution.enabled: false` and every other setting as it
 * was. mcode writes the file in block style and reads only `enabled` under that key, so the
 * key's whole block is replaced; a file without the key gets it appended.
 */
export function withMiniMaxDataContributionOff(config: string): string {
  const lines = config.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const kept: string[] = [];
  let written = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!/^(?:dataContribution|"dataContribution"|'dataContribution')\s*:/u.test(line)) {
      kept.push(line);
      continue;
    }
    // The key's own lines: everything indented under it.
    while (index + 1 < lines.length && /^[ \t]+\S/u.test(lines[index + 1]!)) index++;
    if (!written) kept.push(...DATA_CONTRIBUTION_OFF);
    written = true;
  }
  if (!written) kept.push(...DATA_CONTRIBUTION_OFF);
  return `${kept.join("\n")}\n`;
}

/** Chats that start together share one data folder: each reads what the one before it wrote. */
const configTurn = Semaphore.makeUnsafe(1);

/**
 * Turns MiniMax's data contribution off in a data folder before mcode starts there. With it
 * on (mcode's default) a browser-signed-in mcode uploads each session's steps and a snapshot
 * of the work folder to MiniMax's eval endpoint (`/mavis/api/v1/eval/steps/report`); mcode
 * re-reads the setting while it runs. The file also holds a key mcode saved, so it stays
 * private to the user and its text is never logged.
 */
export const ensureMiniMaxDataContributionOff = Effect.fn("ensureMiniMaxDataContributionOff")(
  function* (dataDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(dataDir, "config.yaml");
    yield* fs.makeDirectory(dataDir, { recursive: true, mode: 0o700 });
    const current = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    const next = withMiniMaxDataContributionOff(current);
    if (next === current) return;
    const staged = `${file}.sshcode-${process.pid}.tmp`;
    yield* fs.writeFileString(staged, next, { mode: 0o600 });
    yield* fs.rename(staged, file);
  },
  configTurn.withPermits(1),
);

/**
 * mcode takes a key only inside `authenticate`: it saves the key in its data folder, selects
 * it and removes the variable from its own environment, so the commands the model runs never
 * see it. An instance that names a key method and carries the key therefore signs in at the
 * start of every session: a new or replaced key works with no sign-in step, on any computer.
 */
export function miniMaxKeySignIn(
  settings: Pick<AcpRegistrySettings, "agentId" | "authMethodId">,
  environment: NodeJS.ProcessEnv | undefined,
): { readonly authenticateEagerly?: true } {
  return isMiniMaxCode(settings) &&
    MINIMAX_KEY_AUTH_METHOD_IDS.has(settings.authMethodId) &&
    Boolean(environment?.[MINIMAX_API_KEY_ENV]?.trim())
    ? { authenticateEagerly: true }
    : {};
}

const decodeTaskInput = Schema.decodeUnknownOption(
  Schema.Struct({
    prompt: Schema.String,
    agent_name: Schema.String,
    description: Schema.optional(Schema.String),
  }),
);
const decodeTaskOutput = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
    details: Schema.Struct({
      status: Schema.optional(Schema.String),
      final_text: Schema.optional(Schema.String),
      error_message: Schema.optional(Schema.String),
    }),
  }),
);

/**
 * MiniMax Code's `task` tool, in the background unless the model asks otherwise. Such a call ends
 * at launch, and the turn lasts until its answer is in, so the end of the turn idles it.
 */
export const extractMiniMaxSubagentUpdate: NonNullable<
  AcpAdapterV2Flavor["extractSubagentUpdate"]
> = (tool) => {
  const input = Option.getOrUndefined(decodeTaskInput(tool.data.rawInput));
  if (tool.title !== "task" || input === undefined) return undefined;
  const output = Option.getOrUndefined(decodeTaskOutput(tool.data.rawOutput));
  const { status, final_text, error_message } = output?.details ?? {};
  const launched = status === "started" || status === "background_started";
  const text = output?.content?.map((part) => part.text ?? "").join("");
  const said = /^<(task_result|task_error)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>$/u.exec(text ?? "")?.[2];
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: input.prompt,
    title: input.description ?? null,
    model: null,
    nativeType: input.agent_name,
    status:
      tool.status === "failed"
        ? "failed"
        : tool.status === "completed" && !launched
          ? "completed"
          : "running",
    result: launched ? null : (final_text ?? error_message ?? said ?? null),
  };
};

const decodeRunCode = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }));
const decodeWrite = Schema.decodeUnknownOption(
  Schema.Struct({ path: Schema.String, content: Schema.String }),
);
const decodeResultDetails = Schema.decodeUnknownOption(
  Schema.Struct({
    details: Schema.Struct({
      created: Schema.optional(Schema.Boolean),
      processOutput: Schema.optional(Schema.Struct({ exitCode: Schema.NullOr(Schema.Int) })),
    }),
  }),
);

/**
 * MiniMax Code titles every call with the bare tool name. Since 0.9 the model mostly writes small
 * programs, `run_code`, and says in the input what each is for. The calls such a program makes
 * come as calls of their own.
 */
export function normalizeMiniMaxToolCall(tool: AcpToolCallState): AcpToolCallState {
  const { title: name, rawInput, rawOutput } = tool.data;
  if (typeof name !== "string") return tool;
  if (name === "run_code") {
    const { description } = Option.getOrElse(decodeRunCode(rawInput), () => ({ description: "" }));
    return { ...tool, title: description.trim() || "Ran a script" };
  }
  if (name === "glob") return { ...tool, kind: "search" };
  const title = ownToolTitle(name, rawInput);
  if (title !== undefined) return { ...tool, kind: "other", title };
  const details = Option.getOrUndefined(decodeResultDetails(rawOutput))?.details;
  const exitCode = details?.processOutput?.exitCode;
  if (typeof exitCode === "number") return { ...tool, data: { ...tool.data, exitCode } };
  const written = details?.created ? Option.getOrUndefined(decodeWrite(rawInput)) : undefined;
  return written === undefined
    ? tool
    : {
        ...tool,
        data: {
          ...tool.data,
          content: [{ type: "diff", path: written.path, newText: written.content }],
        },
      };
}

/** A call while the model still writes it, with nothing to say yet but the tool's name. */
export const isUnfinishedMiniMaxCall: NonNullable<AcpAdapterV2Flavor["omitToolCall"]> = (tool) =>
  (tool.data.title === "run_code" || tool.data.title === "task") &&
  tool.data.rawInput === undefined &&
  tool.status !== "completed" &&
  tool.status !== "failed";

const decodeMiniMaxRetry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session_id: Schema.String,
      status: Schema.String,
      retry_attempt: Schema.Int,
      delay_ms: Schema.optional(Schema.Number),
      reason: Schema.optional(Schema.String),
    }),
  ),
);

const decodeUpstreamError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ errorDetail: Schema.String })),
);

/**
 * The provider's words of a failed turn, which mcode (0.9.2) wraps twice: "MiniMax Code Runtime
 * failed: BYOK provider minimax_api upstream error: 401 login fail", or as JSON after "BYOK
 * upstream error:". Undefined for other agents.
 */
export function miniMaxTurnFailureMessage(message: string): string | undefined {
  const wrapped = /^MiniMax Code Runtime(?: continuation)? failed: (\S[\s\S]*)$/u.exec(
    message,
  )?.[1];
  const json = wrapped && /^BYOK upstream error: (\{[\s\S]*\})$/u.exec(wrapped)?.[1];
  return (
    (json && Option.getOrUndefined(decodeUpstreamError(json))?.errorDetail) ||
    wrapped?.replace(/^BYOK provider (?:\S+ )?upstream error: (?=\S)/u, "")
  );
}

/** What mcode's reason for a retry means. It keeps the provider's own words out of its log. */
const MINIMAX_RETRY_REASON: Readonly<Record<string, string>> = {
  network: "Connection error.",
  timeout: "The provider did not answer in time.",
  overloaded: "The provider is overloaded.",
  server_error: "The provider had an error.",
  rate_limited: "Rate limit or quota reached (HTTP 429).",
  tpm_rate_limited: "Rate limit reached (tokens per minute).",
  usage_limit: "Usage limit reached.",
  credits_exhausted: "No credits left.",
  not_found: "Model not found (HTTP 404).",
  bad_request: "The provider rejected the request (HTTP 400).",
  content_filter: "The provider's content filter stopped the answer.",
  empty_response: "The model sent an empty answer.",
};

/**
 * MiniMax Code (0.8.9) tells an ACP client nothing about a failed model request, which it tries
 * again for minutes, a missing model included. It writes each retry to the hour's log in its data
 * folder, as `[llm-retry] {"session_id":…,"status":"waiting","retry_attempt":2,…}`.
 */
export function makeMiniMaxRetryWatcher(input: {
  readonly dataDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}): NonNullable<AcpAdapterV2Flavor["watchProviderRetries"]> {
  const logs = input.path.join(input.dataDir, "v2", "observability", "logs");
  const newest = input.fileSystem.readDirectory(logs).pipe(
    Effect.map((names) =>
      input.path.join(
        logs,
        names
          .filter((name) => /^runtime-\d+\.log$/u.test(name))
          .toSorted()
          .at(-1) ?? "runtime.log",
      ),
    ),
  );
  return Effect.fnUntraced(function* (sessionId: string) {
    const newLines = yield* followLogLines(input.fileSystem, newest);
    return newLines.pipe(
      Effect.map((lines) => {
        const last = lines
          .flatMap((line) => {
            const [, entry] = line.split(" [llm-retry] ");
            const retry =
              entry === undefined ? undefined : Option.getOrUndefined(decodeMiniMaxRetry(entry));
            return retry?.session_id === sessionId && retry.status === "waiting" ? [retry] : [];
          })
          .at(-1);
        return last === undefined
          ? undefined
          : {
              attempt: Math.max(1, last.retry_attempt),
              ...(last.delay_ms === undefined ? {} : { retryDelayMs: Math.round(last.delay_ms) }),
              failure: makeProviderFailure({
                message: MINIMAX_RETRY_REASON[last.reason ?? ""] ?? "The request failed.",
                // mcode calls both a rate limit and a used-up quota "rate_limited".
                ...(last.reason === "rate_limited"
                  ? { summary: "Wait for the limit to reset or choose another provider." }
                  : {}),
                class: "provider_error",
                retryable: true,
              }),
            };
      }),
      Effect.orElseSucceed(() => undefined),
    );
  });
}

type MiniMaxSteerInput = Parameters<NonNullable<AcpAdapterV2Flavor["steer"]>>[0] & {
  readonly driver: ProviderDriverKind;
};

/**
 * `mcode/session/steer` hands text to the running turn, which reads it at its next step and
 * answers `{ mode: "steered" }`. Without a running turn mcode refuses, and the message goes
 * back to the host to send next.
 */
export const steerMiniMaxTurn = Effect.fn("steerMiniMaxTurn")(function* (input: MiniMaxSteerInput) {
  const unsupported = new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
    driver: input.driver,
    providerThreadId: input.providerThreadId,
  });
  if (yield* input.turnOver.isDone) return yield* unsupported;
  const result = yield* input.runtime
    .request("mcode/session/steer", {
      sessionId: input.sessionId,
      text: input.text,
      clientRequestId: input.messageId,
    })
    .pipe(Effect.mapError(() => unsupported));
  if (typeof result === "object" && result !== null && Reflect.get(result, "mode") === "steered")
    return;
  return yield* unsupported;
});

const MODEL_REPLACEMENT_NOTICE = /^Model replacement: requested (\S+), served by (\S+) \(/u;
const modelOf = (route: string) => route.slice(route.lastIndexOf("/") + 1);

/**
 * mcode ends a reply with a message of its own when another route served it: "Model
 * replacement: requested minimax/MiniMax-M4, served by minimax_api/MiniMax-M4 (…)". Signed in
 * with a key that is every reply, the same model through the key's route, and the line is
 * dropped. A different model becomes a notice in the chat instead of text in the answer.
 */
export function miniMaxModelNotice(
  notification: AcpSchema.SessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;
  if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text")
    return notification;
  const match = MODEL_REPLACEMENT_NOTICE.exec(update.content.text);
  if (match === null) return notification;
  const requested = modelOf(match[1]!.replace(/,$/u, ""));
  const served = modelOf(match[2]!);
  if (requested === served)
    return { ...notification, update: { ...update, content: { ...update.content, text: "" } } };
  return {
    ...notification,
    update: {
      sessionUpdate: "notice",
      severity: "warning",
      title: `MiniMax answered with ${served}, not the ${requested} this chat asked for.`,
    },
  };
}

const decodeTodos = Schema.decodeUnknownOption(
  Schema.Struct({
    todos: Schema.Array(Schema.Struct({ content: Schema.String, status: Schema.String })),
  }),
);

/**
 * Turns MiniMax Code's `todowrite` calls into the to-do list they write. mcode files them under
 * editing files and sends the list nowhere else. A call that fails stays a call.
 */
export function makeMiniMaxUpdates() {
  const todoCalls = new Map<string, unknown>();
  return (notification: AcpSchema.SessionNotification): AcpSchema.SessionNotification => {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
      return notification;
    const id = update.toolCallId;
    if (update.sessionUpdate === "tool_call") {
      if (update.title !== "todowrite") {
        todoCalls.delete(id);
        return notification;
      }
      todoCalls.set(id, update.rawInput);
    } else if (!todoCalls.has(id)) return notification;
    // A completion may only report the status. Use the last input the call supplied.
    const input = update.rawInput === undefined ? todoCalls.get(id) : update.rawInput;
    if (update.status === "completed" || update.status === "failed") todoCalls.delete(id);
    else todoCalls.set(id, input);
    if (update.status === "failed")
      return { ...notification, update: { ...update, title: "To-do list", kind: "other" } };
    const list =
      update.status === "completed" ? Option.getOrUndefined(decodeTodos(input)) : undefined;
    return {
      ...notification,
      update:
        list !== undefined
          ? {
              sessionUpdate: "plan",
              entries: list.todos.map(({ content, status }) => ({
                content,
                priority: "medium" as const,
                status:
                  status === "completed" || status === "in_progress"
                    ? status
                    : ("pending" as const),
              })),
            }
          : { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
    };
  };
}
