// @effect-diagnostics nodeBuiltinImport:off -- Incremental head reads share a resumable async iterator with the native directory index.
/**
 * AgentSessionScanner - discovery of projects a user already works on.
 *
 * Claude Code and Codex both keep a per-session transcript on disk, and each
 * transcript records the directory the session ran in. Reading those `cwd`
 * values gives us the set of directories worth offering as projects during
 * onboarding, without asking the user to browse the filesystem.
 *
 * The scan is read-only and best-effort: an unreadable home, a malformed
 * transcript, or a directory that has since been deleted is skipped rather
 * than failing the scan. Project creation stays with the client, which
 * dispatches `project.create` for whichever candidates the user picks.
 *
 * @module project/AgentSessionScanner
 */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as NodeZlib from "node:zlib";

import {
  AgentSessionScanError,
  NativeSessionError,
  type NativeSessionDiscoverInput,
  type NativeSessionDiscoverResult,
  type NativeSession,
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type AgentSessionImportSource,
  type AgentSessionProjectCandidate,
  type AgentSessionProjectGit,
  type AgentSessionScanResult,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Pull from "effect/Pull";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  normalizeGitRemoteUrl,
  parseGitHubRepositoryNameWithOwnerFromRemoteUrl,
  parseOriginUrlFromGitConfig,
} from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { titleFromText } from "@t3tools/shared/secretText";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { CLAUDE_COMPACTION_TITLE } from "../orchestration-v2/Adapters/claudePreparedCompaction.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { savedCodexReply, withoutClaudeMemoryMarks } from "../provider/replyMarks.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ServerSettings from "../serverSettings.ts";
import { isCompressedTranscript } from "../usage/usageTranscriptReader.ts";
import {
  isClaudeSubagentFile,
  NativeSessionIndex,
  nativeSessionChunks,
  readNativeSessionTail,
  type NativeSessionFile,
  type NativeSessionHead,
  type NativeSessionRoot,
} from "./NativeSessionIndex.ts";
import {
  createTranscriptJsonReader,
  createTranscriptJsonSelector,
  TranscriptJsonLimitError,
} from "./AgentSessionJson.ts";

/** Chunk size for full transcript reads. */
const TRANSCRIPT_PREFIX_BYTES = 32 * 1024;
/** Small reads avoid wasting the metadata budget on long Codex instruction headers. */
const METADATA_READ_BYTES = 8 * 1024;
/** Prevent malformed transcripts from turning project discovery into a full file scan. */
const MAX_TRANSCRIPT_SCAN_BYTES = 1024 * 1024;

/**
 * Upper bound on transcripts inspected (first line read) per source.
 * Newest-first ordering means the cap drops only stale sessions when a home
 * directory is unusually large.
 */
const MAX_TRANSCRIPTS_PER_SOURCE = 5000;

/**
 * Upper bound on discovery filesystem operations per source. Newest-first
 * ordering needs mtimes before the read cap can be applied, so directory reads
 * and candidate stats share a larger budget. Once it runs out the scan stops.
 */
const MAX_DISCOVERY_OPERATIONS_PER_SOURCE = MAX_TRANSCRIPTS_PER_SOURCE * 4;
const MAX_METADATA_BYTES_PER_SOURCE = 64 * 1024 * 1024;
const MAX_METADATA_OPERATIONS_PER_SOURCE = MAX_TRANSCRIPTS_PER_SOURCE * 4;
const MAX_METADATA_RECORDS_PER_SOURCE = 100_000;
const MAX_METADATA_RECORDS_PER_TRANSCRIPT = 1_000;
const RECENT_THREAD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Large tool results (especially screenshots) can make an otherwise ordinary
 * Codex transcript several GiB. Streaming field selection avoids allocating
 * those payloads. Raw I/O and selected history have separate budgets.
 */
const MAX_IMPORTED_TRANSCRIPT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_IMPORTED_MESSAGES = 200;
const MAX_IMPORT_HISTORY_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_IMPORT_TRANSCRIPTS = 100;
const MAX_IMPORT_RECORDS = 100_000;

const TranscriptContentBlock = Schema.Struct({
  type: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

const TranscriptMessage = Schema.Struct({
  role: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Union([Schema.String, Schema.Array(TranscriptContentBlock)])),
  model: Schema.optional(Schema.String),
});

const CodexTurnMetadata = Schema.Struct({
  turn_id: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
});

const TranscriptRecord = Schema.Struct({
  type: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  uuid: Schema.optional(Schema.String),
  parentUuid: Schema.optional(Schema.NullOr(Schema.String)),
  aiTitle: Schema.optional(Schema.String),
  customTitle: Schema.optional(Schema.String),
  continuedInSessionId: Schema.optional(Schema.String),
  isSidechain: Schema.optional(Schema.Boolean),
  isMeta: Schema.optional(Schema.Boolean),
  isCompactSummary: Schema.optional(Schema.Boolean),
  message: Schema.optional(TranscriptMessage),
  attachment: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      prompt: TranscriptMessage.fields.content,
      commandMode: Schema.optional(Schema.String),
      isMeta: Schema.optional(Schema.Boolean),
    }),
  ),
  payload: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      session_id: Schema.optional(Schema.String),
      type: Schema.optional(Schema.String),
      role: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
      cwd: Schema.optional(Schema.String),
      source: Schema.optional(Schema.Unknown),
      history_base: Schema.optional(
        Schema.Struct({ thread_id: Schema.String, end_byte_offset: Schema.Number }),
      ),
      turn_id: Schema.optional(Schema.NullOr(Schema.String)),
      num_turns: Schema.optional(Schema.Number),
      item: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          content: Schema.optional(Schema.Array(TranscriptContentBlock)),
        }),
      ),
      content: Schema.optional(Schema.Array(TranscriptContentBlock)),
      internal_chat_message_metadata_passthrough: Schema.optional(Schema.Unknown),
    }),
  ),
});

const isNativeSessionError = Schema.is(NativeSessionError);
const encodeNativeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const decodeTranscriptRecord = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptRecord));
const decodeTranscriptValue = Schema.decodeUnknownOption(TranscriptRecord);
const selectTranscriptPath = createTranscriptJsonSelector(TranscriptRecord);
const decodeCodexTurnMetadata = Schema.decodeUnknownOption(CodexTurnMetadata);

type DecodedTranscriptRecord = typeof TranscriptRecord.Type;

interface AgentSessionTranscriptMetadata {
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly fallbackSessionId: string;
  readonly lastActiveAtMs: number;
  readonly allowPartialHistory?: boolean;
}

export interface AgentSessionThreadMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface AgentSessionThread {
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: string;
  readonly title: string;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<AgentSessionThreadMessage>;
}

export type AgentSessionRecentThread =
  | {
      readonly _tag: "Importable";
      readonly thread: AgentSessionThread;
      readonly source: AgentSessionImportSource;
    }
  | { readonly _tag: "AlreadyImported"; readonly source: AgentSessionImportSource }
  | { readonly _tag: "Duplicate"; readonly source: AgentSessionImportSource }
  | { readonly _tag: "Skipped" };

interface NativeSessionSelection {
  readonly session: NativeSession;
  readonly file: NativeSessionFile;
  readonly head: NativeSessionHead;
}

/** Service tag for agent session discovery. */
export class AgentSessionScanner extends Context.Service<
  AgentSessionScanner,
  {
    /**
     * Discover every directory the configured Claude and Codex homes have run
     * a session in. Candidates are returned newest-first; the client decides
     * which ones to import and how far back to look. Fails with the contract
     * error directly — there is no server-local context worth wrapping.
     */
    readonly scan: Effect.Effect<AgentSessionScanResult, AgentSessionScanError>;
    readonly discoverNative: (
      input: NativeSessionDiscoverInput,
    ) => Effect.Effect<NativeSessionDiscoverResult, NativeSessionError>;
    readonly selectNative: (
      sessionKey: string,
    ) => Effect.Effect<NativeSessionSelection, NativeSessionError>;
    readonly previewNative: (input: { readonly sessionKey: string }) => Effect.Effect<
      {
        readonly session: NativeSession;
        readonly messages: ReadonlyArray<AgentSessionThreadMessage>;
        readonly truncated: boolean;
      },
      NativeSessionError
    >;
    readonly readNative: (sessionKey: string) => Effect.Effect<
      {
        readonly cwd: string;
        readonly outcome: Extract<AgentSessionRecentThread, { readonly _tag: "Importable" }>;
      },
      NativeSessionError
    >;
    readonly recentThreads: (
      workspaceRoot: string,
      completedSources?: ReadonlyArray<AgentSessionImportSource>,
    ) => Stream.Stream<AgentSessionRecentThread, AgentSessionScanError>;
  }
>()("t3/project/AgentSessionScanner") {}

type AgentSessionSource = AgentSessionProjectCandidate["sources"][number];

/** A single directory's worth of evidence from one source. */
interface RawCandidate {
  readonly cwd: string;
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadCount: number;
  readonly lastActiveAtMs: number | null;
  readonly transcripts: ReadonlyArray<{
    readonly filePath: string;
    readonly mtimeMs: number | null;
  }>;
}

interface TranscriptCandidate {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly providerInstanceId: ProviderInstanceId;
  readonly size: number;
}

interface MetadataReadBudget {
  bytesRemaining: number;
  operationsRemaining: number;
  recordsRemaining: number;
  truncated: boolean;
}

function selectMetadataTranscripts(transcripts: ReadonlyArray<TranscriptCandidate>) {
  const selected: Array<TranscriptCandidate> = [];
  let pending = Array.from(
    Map.groupBy(transcripts, (transcript) => transcript.providerInstanceId).values(),
    (entries) => entries.values(),
  );
  while (pending.length > 0 && selected.length < MAX_TRANSCRIPTS_PER_SOURCE) {
    const nextRound: typeof pending = [];
    for (const iterator of pending) {
      if (selected.length === MAX_TRANSCRIPTS_PER_SOURCE) break;
      const next = iterator.next();
      if (next.done) continue;
      selected.push(next.value);
      nextRound.push(iterator);
    }
    pending = nextRound;
  }
  return selected;
}

function splitTranscriptRecords(contents: string, limit: number): string[] {
  const records = contents.endsWith("\n") ? contents.slice(0, -1) : contents;
  return records.split("\n", limit);
}

function extractText(
  content: string | ReadonlyArray<typeof TranscriptContentBlock.Type> | undefined,
): string {
  if (typeof content === "string") return content.trim();
  if (content === undefined) return "";
  return content
    .filter(
      (block) =>
        block.type === "text" || block.type === "input_text" || block.type === "output_text",
    )
    .map((block) => block.text?.trim() ?? "")
    .filter((text) => text.length > 0)
    .join("\n");
}

function normalizeTimestamp(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : fallback;
}

function codexTurnId(metadata: unknown): string | null {
  const decoded = decodeCodexTurnMetadata(metadata);
  if (
    Option.isNone(decoded) ||
    typeof decoded.value.turn_id !== "string" ||
    decoded.value.turn_id.trim().length === 0
  ) {
    return null;
  }
  return decoded.value.turn_id;
}

// Claude Code saves a prompt the user sent during a turn as a queued command, not a user turn.
function claudeRole(record: DecodedTranscriptRecord): "user" | "assistant" | undefined {
  if (record.type === "user" || record.type === "assistant") return record.type;
  return record.type === "attachment" &&
    record.attachment?.type === "queued_command" &&
    record.attachment.commandMode === "prompt"
    ? "user"
    : undefined;
}

function isHiddenClaudeRecord(record: DecodedTranscriptRecord): boolean {
  return (
    record.isSidechain === true ||
    record.isMeta === true ||
    record.isCompactSummary === true ||
    // A message another agent sent it in the middle of a turn is marked on the attachment.
    record.attachment?.isMeta === true
  );
}

// Where the run of sticky `block` matches at the start of `text` ends.
function leadingBlocksEnd(text: string, block: RegExp): number {
  let end = 0;
  while (block.test(text)) end = block.lastIndex;
  return end;
}

const CLAUDE_OUTPUT_BLOCK =
  /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*/y;
const CLAUDE_COMMAND_BLOCK = /<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*/y;

/** Shell output can print closing tags itself, so only its outer tags count. */
function isClaudeShellOutput(text: string): boolean {
  if (text.startsWith("<bash-stderr>")) return text.endsWith("</bash-stderr>");
  if (!text.startsWith("<bash-stdout>")) return false;
  return (
    text.endsWith("</bash-stdout>") ||
    (text.endsWith("</bash-stderr>") && /<\/bash-stdout>\s*<bash-stderr>/.test(text))
  );
}

/**
 * Claude Code records its own output, slash commands and `!` shell runs as user turns.
 * Returns what the person typed, as they typed it, and the part that may name the chat.
 */
function claudeUserText(text: string): { readonly text: string; readonly titleText: string } {
  const outputEnd = leadingBlocksEnd(text, CLAUDE_OUTPUT_BLOCK);
  if (
    outputEnd === text.length ||
    text.startsWith("<task-notification>") ||
    isClaudeShellOutput(text) ||
    /^\[Request interrupted by user(?: for tool use)?\]$/.test(text)
  ) {
    return { text: "", titleText: "" };
  }
  const shellInput = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(text)?.[1];
  if (shellInput !== undefined) return { text: `!${shellInput}`, titleText: "" };
  const commandEnd = leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK);
  if (commandEnd < text.length) return { text, titleText: text.slice(outputEnd || commandEnd) };
  const part = (name: string) =>
    new RegExp(`<command-${name}>([\\s\\S]*?)</command-${name}>`).exec(text)?.[1]?.trim() ?? "";
  const args = part("args");
  return { text: `${part("name") || `/${part("message")}`} ${args}`.trim(), titleText: args };
}

/** What a Claude record shows in the chat, empty for tool calls and hidden records. */
function claudeText(record: DecodedTranscriptRecord) {
  const role = isHiddenClaudeRecord(record) ? undefined : claudeRole(record);
  if (role === undefined) return { text: "", titleText: "" };
  const text = extractText(
    record.type === "attachment" ? record.attachment?.prompt : record.message?.content,
  );
  if (role === "user") return claudeUserText(text);
  const reply = withoutClaudeMemoryMarks(text);
  return { text: reply, titleText: reply };
}

/** Claude Code's note before a command that it runs itself, or what the command printed. */
function claudeCommandNote(record: DecodedTranscriptRecord): "before" | "after" | undefined {
  if (record.type !== "user" || claudeText(record).text !== "") return undefined;
  const text = extractText(record.message?.content);
  if (text.startsWith("<local-command-caveat>")) return "before";
  return /^<local-command-std(?:out|err)>/.test(text) ? "after" : undefined;
}

/** Whether Claude Code ran the command of this record itself, like `/clear` or `/model`. */
function claudeRanItself(records: ReadonlyArray<DecodedTranscriptRecord>, index: number): boolean {
  const command = records[index];
  if (
    command?.type !== "user" ||
    !extractText(command.message?.content).startsWith("<command-") ||
    claudeText(command).text === ""
  )
    return false;
  const noteBeside = (step: 1 | -1, note: "before" | "after") => {
    for (let at = index + step; ; at += step) {
      const record = records[at];
      if (record === undefined || claudeText(record).text !== "") return false;
      if (claudeCommandNote(record) === note) return true;
    }
  };
  return noteBeside(-1, "before") || noteBeside(1, "after");
}

/**
 * Claude repeats the session's fields on every tool line. One record for a run of such
 * lines says the same to parseAgentSessionRecords, so long sessions fit the history budget.
 */
function foldClaudeFields(
  fields: DecodedTranscriptRecord,
  record: DecodedTranscriptRecord,
): DecodedTranscriptRecord {
  const shown = isHiddenClaudeRecord(record) ? undefined : record;
  const model = shown?.message?.model?.trim();
  return {
    cwd: extractDecodedCwd(fields) ?? extractDecodedCwd(record) ?? undefined,
    sessionId: shown?.sessionId?.trim() || fields.sessionId,
    aiTitle: shown?.aiTitle?.trim() || fields.aiTitle,
    customTitle: record.customTitle ?? fields.customTitle,
    message: { model: model && model !== "<synthetic>" ? model : fields.message?.model },
  };
}

/**
 * Rewinding a Claude session leaves the undone lines in its file: the next prompt then names an
 * earlier line as its parent. Takes what came after that line out of `records` again, as Claude
 * does when it resumes the session. Call `before` and `after` for each line, also for those that
 * `records` leaves out: a prompt can name any of them.
 */
function claudeRewinds(records: DecodedTranscriptRecord[]) {
  /** How many records there were once a line was read. */
  const lengthAfter = new Map<string, number>();
  let compacted = false;
  return {
    /** Whether something was undone. The fields of the undone lines are then the last record. */
    before: (record: DecodedTranscriptRecord): boolean => {
      if (record.type !== "user" || claudeText(record).text === "") return false;
      const kept =
        record.parentUuid === null
          ? compacted
            ? undefined
            : 0
          : lengthAfter.get(record.parentUuid ?? "");
      if (kept === undefined || kept >= records.length) return false;
      if (records.slice(kept).every((undone) => claudeText(undone).text === "")) return false;
      records.push(records.splice(kept).reduce(foldClaudeFields, {}));
      return true;
    },
    after: (record: DecodedTranscriptRecord): void => {
      compacted ||= record.isCompactSummary === true;
      // A copy of its own: a piece of the text that was read keeps all of that in memory.
      if (record.uuid) lengthAfter.set(Buffer.from(record.uuid).toString("latin1"), records.length);
    },
  };
}

// Claude records injected reminders and Claude Desktop project context as user
// text ahead of the real request. Skip these leading blocks when deriving a
// title; imported messages keep them, since a user can quote a reminder too.
const CLAUDE_TITLE_PREAMBLE =
  /^(?:\s*(?:<(system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>|<project id="chan_[^"\s]+" type="project">(?:[\s\S]*?<\/project>|$)))+/;

/** Keep visible user and assistant text while ignoring tools, reasoning, and malformed records. */
export function parseAgentSessionTranscript(
  input: AgentSessionTranscriptMetadata & {
    readonly contents: string;
  },
  lines = splitTranscriptRecords(input.contents, MAX_IMPORT_RECORDS + 1),
): AgentSessionThread | null {
  if (lines.length > MAX_IMPORT_RECORDS) return null;
  const records: DecodedTranscriptRecord[] = [];
  const rewinds = input.source === "claudeAgent" ? claudeRewinds(records) : undefined;
  for (const line of lines) {
    const record = Option.getOrUndefined(decodeTranscriptRecord(line));
    if (record === undefined) continue;
    rewinds?.before(record);
    records.push(record);
    rewinds?.after(record);
  }
  return parseAgentSessionRecords(input, records);
}

function parseAgentSessionRecords(
  input: AgentSessionTranscriptMetadata,
  allRecords: ReadonlyArray<DecodedTranscriptRecord>,
): AgentSessionThread | null {
  const records = input.source === "codex" ? withoutUndoneCodexTurns(allRecords) : allRecords;
  if (
    input.source === "claudeAgent" &&
    records.findLast((record) => record.customTitle !== undefined)?.customTitle ===
      CLAUDE_COMPACTION_TITLE
  )
    return null;
  const fallbackTimestamp = DateTime.formatIso(DateTime.makeUnsafe(input.lastActiveAtMs));
  // Claude filenames are session IDs. Codex rollout filenames include extra
  // timestamp text, so only transcript metadata can provide a resumable ID.
  let providerSessionId = input.source === "codex" ? "" : input.fallbackSessionId;
  const namedByFile = CLAUDE_SESSION_ID_PATTERN.test(input.fallbackSessionId);
  let title: string | null = null;
  // The name given with /rename. Claude goes on writing titles of its own beside it.
  let givenTitle: string | undefined;
  let derivedTitle: string | undefined;
  // Names a chat that holds nothing but bare commands and shell runs.
  let commandTitle: string | undefined;
  let model: string | null = null;
  let hasCodexSessionId = false;
  const messages: Array<AgentSessionThreadMessage & { readonly codexResponseUser: boolean }> = [];
  let firstUserMessage:
    | (AgentSessionThreadMessage & { readonly codexResponseUser: boolean })
    | undefined;
  // A Codex response item can include generated setup text beside the real
  // prompt. Suppress response-user records only when the shared turn ID and a
  // verbatim event copy prove which prompt the user submitted.
  const canonicalCodexResponseUserIndices = new Set<number>();
  let canonicalUserTextsInTurn = new Set<string>();
  const typedTurnIds = new Set<string>();
  let responseUsersInTurn: Array<{
    readonly index: number;
    readonly turnId: string;
    readonly text: string;
  }> = [];
  const finishCodexTurn = () => {
    const canonicalTurnIds = new Set(
      responseUsersInTurn.flatMap((responseUser) =>
        canonicalUserTextsInTurn.has(responseUser.text) ? [responseUser.turnId] : [],
      ),
    );
    for (const responseUser of responseUsersInTurn) {
      if (canonicalTurnIds.has(responseUser.turnId) || typedTurnIds.has(responseUser.turnId)) {
        canonicalCodexResponseUserIndices.add(responseUser.index);
      }
    }
    canonicalUserTextsInTurn = new Set();
    responseUsersInTurn = [];
  };
  if (input.source === "codex") {
    let recordIndex = -1;
    for (const record of records) {
      recordIndex += 1;
      if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "assistant"
      ) {
        finishCodexTurn();
        continue;
      }
      const typed = codexTypedPrompt(record)?.trim();
      if (typed !== undefined) {
        if (typed.length > 0) canonicalUserTextsInTurn.add(typed);
        if (typed.length > 0 && record.payload?.turn_id) typedTurnIds.add(record.payload.turn_id);
        continue;
      }
      if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "user"
      ) {
        const turnId = codexTurnId(record.payload.internal_chat_message_metadata_passthrough);
        const text = extractText(record.payload.content);
        if (turnId !== null && text.length > 0) {
          responseUsersInTurn.push({ index: recordIndex, turnId, text });
        }
      }
    }
    finishCodexTurn();
  }

  const retainMessage = (
    message: AgentSessionThreadMessage & { readonly codexResponseUser: boolean },
    titleText = message.text,
  ) => {
    if (message.role === "user") {
      firstUserMessage ??= message;
      if (titleText === "") commandTitle ??= titleFromText(message.text.split("\n", 1)[0]!, 100);
      if (!derivedTitle) {
        const request =
          input.source === "claudeAgent" ? titleText.replace(CLAUDE_TITLE_PREAMBLE, "") : titleText;
        derivedTitle = titleFromText(request.trim().split("\n", 1)[0]!, 100);
      }
    }
    messages.push(message);
    if (messages.length > MAX_IMPORTED_MESSAGES) messages.shift();
  };

  const hasMatchingCodexEventInTurn = (text: string) => {
    const comparisonText = text.trim();
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "assistant") return false;
      if (
        message?.role === "user" &&
        !message.codexResponseUser &&
        message.text.trim() === comparisonText
      ) {
        return true;
      }
    }
    return false;
  };

  let recordIndex = -1;
  for (const record of records) {
    recordIndex += 1;
    if (input.source === "claudeAgent") {
      if (isHiddenClaudeRecord(record)) continue;
      if (!namedByFile && record.sessionId?.trim()) providerSessionId = record.sessionId.trim();
      if (record.aiTitle?.trim()) title = titleFromText(record.aiTitle, 200);
      if (record.customTitle?.trim()) givenTitle = titleFromText(record.customTitle, 200);
      const messageModel = record.message?.model?.trim();
      // Claude uses this sentinel for local error responses. It is not a
      // model ID that can be selected when the imported session resumes.
      if (messageModel && messageModel !== "<synthetic>") model = messageModel;
      const role = claudeRole(record);
      if (role === undefined) continue;
      const { text, titleText } = claudeText(record);
      if (text.length === 0) continue;
      retainMessage(
        {
          role,
          text,
          createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
          codexResponseUser: false,
        },
        claudeRanItself(records, recordIndex) ? "" : titleText,
      );
      continue;
    }

    if (record.type === "session_meta") {
      const sessionId = record.payload?.id?.trim() || record.payload?.session_id?.trim();
      if (!hasCodexSessionId && sessionId) {
        providerSessionId = sessionId;
        hasCodexSessionId = true;
      }
      continue;
    }
    if (record.type === "turn_context" && record.payload?.model?.trim()) {
      model = record.payload.model.trim();
      continue;
    }
    const text = codexTypedPrompt(record);
    if (text !== undefined) {
      if (text.trim().length === 0) continue;
      // Codex can write the same prompt as both a response item and an event.
      // Remove only the matching response copy so mixed-format logs keep every
      // distinct user message.
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role === "assistant") break;
        if (message?.codexResponseUser === true && message.text.trim() === text.trim()) {
          if (firstUserMessage === message) firstUserMessage = undefined;
          messages.splice(index, 1);
          break;
        }
      }
      retainMessage({
        role: "user",
        text,
        createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
        codexResponseUser: false,
      });
      continue;
    }
    if (
      record.type !== "response_item" ||
      record.payload?.type !== "message" ||
      (record.payload.role !== "user" && record.payload.role !== "assistant")
    ) {
      continue;
    }

    const savedText = extractText(record.payload.content);
    const extractedText =
      record.payload.role === "assistant" ? savedCodexReply(savedText) : savedText;
    if (extractedText.length === 0) continue;
    if (record.payload.role === "user" && canonicalCodexResponseUserIndices.has(recordIndex)) {
      continue;
    }
    if (record.payload.role === "user" && hasMatchingCodexEventInTurn(extractedText)) {
      continue;
    }
    retainMessage({
      role: record.payload.role,
      text: extractedText,
      createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
      codexResponseUser: record.payload.role === "user",
    });
  }

  const visibleMessages = messages.map(
    ({ codexResponseUser: _codexResponseUser, ...message }) => message,
  );
  if (
    providerSessionId.trim().length === 0 ||
    (firstUserMessage === undefined && !input.allowPartialHistory)
  )
    return null;
  const titleMessage = firstUserMessage ?? messages[0];
  if (!titleMessage) return null;
  const firstUserMessageRetained = messages.includes(titleMessage);
  const { codexResponseUser: _codexResponseUser, ...visibleFirstUserMessage } = titleMessage;
  const retainedMessages = firstUserMessageRetained
    ? visibleMessages
    : [visibleFirstUserMessage, ...visibleMessages.slice(-(MAX_IMPORTED_MESSAGES - 1))];

  return {
    source: input.source,
    providerInstanceId: input.providerInstanceId,
    providerSessionId,
    title: givenTitle || (title ?? (derivedTitle || commandTitle || "Imported thread")),
    model,
    createdAt: retainedMessages[0]?.createdAt ?? fallbackTimestamp,
    updatedAt: fallbackTimestamp,
    messages: retainedMessages,
  };
}

function extractDecodedCwd(record: DecodedTranscriptRecord): string | null {
  const cwd = record.cwd?.trim() || record.payload?.cwd?.trim();
  return cwd && cwd.length > 0 ? cwd : null;
}

/**
 * What the user typed, from the event Codex writes for it: `user_message`, or in newer versions
 * a completed `UserMessage` item. Response items also hold setup text Codex adds itself.
 */
function codexTypedPrompt(record: DecodedTranscriptRecord): string | undefined {
  if (record.type !== "event_msg") return undefined;
  if (record.payload?.type === "user_message") return record.payload.message ?? "";
  if (record.payload?.type === "item_completed" && record.payload.item?.type === "UserMessage")
    return extractText(record.payload.item.content);
  return undefined;
}

const isCodexTurnStart = (record: DecodedTranscriptRecord) =>
  record.type === "event_msg" && record.payload?.type === "task_started";
const isCodexUndo = (record: DecodedTranscriptRecord) =>
  record.type === "event_msg" && record.payload?.type === "thread_rolled_back";

/**
 * Older Codex versions wrote an undo as a line of its own, after the turns that it undoes. Newer
 * ones go on in another file, see `withEarlierCodexHistory`.
 */
function withoutUndoneCodexTurns(
  records: ReadonlyArray<DecodedTranscriptRecord>,
): ReadonlyArray<DecodedTranscriptRecord> {
  if (!records.some(isCodexUndo)) return records;
  const marksTurns = records.some(isCodexTurnStart);
  const kept: DecodedTranscriptRecord[] = [];
  const turnStarts: number[] = [];
  for (const record of records) {
    if (isCodexUndo(record)) {
      const undone = turnStarts.splice(-Math.max(1, record.payload?.num_turns ?? 1));
      if (undone[0] !== undefined) kept.length = undone[0];
      continue;
    }
    if (marksTurns ? isCodexTurnStart(record) : codexTypedPrompt(record) !== undefined) {
      let start = kept.length;
      // Without a line for its start, a turn begins with the copy of the prompt for the model.
      if (!marksTurns) while (kept[start - 1]?.payload?.role === "user") start -= 1;
      turnStarts.push(start);
    }
    kept.push(record);
  }
  return kept;
}

function shouldRetainDecodedRecord(
  source: AgentSessionSource,
  record: DecodedTranscriptRecord,
): boolean {
  if (extractDecodedCwd(record) !== null) return true;
  if (source === "claudeAgent") {
    return (
      claudeRole(record) !== undefined ||
      record.sessionId !== undefined ||
      record.aiTitle !== undefined ||
      record.customTitle !== undefined ||
      record.message?.model !== undefined
    );
  }
  return (
    record.type === "session_meta" ||
    record.type === "turn_context" ||
    codexTypedPrompt(record) !== undefined ||
    isCodexTurnStart(record) ||
    isCodexUndo(record) ||
    (record.type === "response_item" &&
      record.payload?.type === "message" &&
      (record.payload.role === "user" || record.payload.role === "assistant"))
  );
}

function normalizeForWorktreeMatch(value: string, caseFold: boolean): string {
  const normalized = `${value.replaceAll("\\", "/")}/`;
  return caseFold ? normalized.toLowerCase() : normalized;
}

/** Claude opens a session by its file's name. A fork starts with lines that carry another one's id. */
export const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Whether a Codex session belongs to a subagent, a review or a compaction, not to the person. */
function isCodexSubagentMeta(type: unknown, source: unknown): boolean {
  return (
    type === "session_meta" &&
    typeof source === "object" &&
    source !== null &&
    (Object.hasOwn(source, "subagent") || Object.hasOwn(source, "subAgent"))
  );
}

/**
 * Extract `cwd` from a session-meta record, tolerating the shapes each CLI writes.
 * `false` leaves the session out, whatever its later records name.
 */
function extractCwd(line: string): string | null | false {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (typeof record.cwd === "string" && record.cwd.trim().length > 0) {
    return record.cwd;
  }
  // Codex nests session metadata under `payload`.
  const payload = record.payload;
  if (typeof payload === "object" && payload !== null) {
    if (isCodexSubagentMeta(record.type, (payload as Record<string, unknown>).source)) return false;
    const nested = (payload as Record<string, unknown>).cwd;
    if (typeof nested === "string" && nested.trim().length > 0) {
      return nested;
    }
  }
  return null;
}

function transcriptIdentity(filePath: string, stats: FileSystem.File.Info) {
  return {
    filePath,
    size: Number(stats.size),
    mtimeMs: Option.match(stats.mtime, { onNone: () => null, onSome: (date) => date.getTime() }),
    device: stats.dev,
    inode: Option.getOrNull(stats.ino),
    birthtimeMs: Option.match(stats.birthtime, {
      onNone: () => null,
      onSome: (date) => date.getTime(),
    }),
  };
}

function sameTranscriptIdentity(
  left: ReturnType<typeof transcriptIdentity>,
  right: ReturnType<typeof transcriptIdentity>,
): boolean {
  return (
    left.filePath === right.filePath &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.birthtimeMs === right.birthtimeMs
  );
}

/** The same file, which a program still writing to it may have made longer. */
function isGrownTranscript(
  before: Pick<ReturnType<typeof transcriptIdentity>, "size"> & {
    readonly device?: number | undefined;
    readonly inode?: number | null | undefined;
  },
  now: ReturnType<typeof transcriptIdentity>,
): boolean {
  return (
    now.size >= before.size &&
    (before.device === undefined || now.device === before.device) &&
    (before.inode === undefined || now.inode === before.inode)
  );
}

/** Claude writes the name again as a session grows, and looks this far back for it itself. */
const CLAUDE_NAME_TAIL_BYTES = 64 * 1024;

/** The last lines of a Claude session, newest first. */
async function readClaudeTail(handle: NodeFSP.FileHandle, size: number): Promise<string[]> {
  const tail = Buffer.alloc(Math.min(size, CLAUDE_NAME_TAIL_BYTES));
  const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
  return tail.toString("utf8", 0, bytesRead).split("\n").toReversed();
}

/** The name a Claude session was given last, with /rename or by SSHCode for a copy of its own. */
function claudeSessionName(newestLines: ReadonlyArray<string>): string | undefined {
  for (const line of newestLines) {
    if (!line.includes('"customTitle"')) continue;
    const name = Option.getOrUndefined(decodeTranscriptRecord(line))?.customTitle;
    if (name !== undefined) return name;
  }
  return undefined;
}

/**
 * Whether the conversation moved into another session, which starts with a copy of it, as when a
 * terminal's session goes to the background. Once more was said here too, both stand for themselves.
 */
async function claudeWentOnElsewhere(
  filePath: string,
  newestLines: ReadonlyArray<string>,
): Promise<boolean> {
  if (!newestLines.some((line) => line.includes('"continued-in"'))) return false;
  for (const line of newestLines) {
    const record = Option.getOrUndefined(decodeTranscriptRecord(line));
    if (record === undefined) continue;
    if (claudeRole(record) !== undefined && !isHiddenClaudeRecord(record)) return false;
    if (record.type !== "continued-in") continue;
    const id = record.continuedInSessionId ?? "";
    if (!CLAUDE_SESSION_ID_PATTERN.test(id)) return false;
    // The new file can contain this same pointer, or still be empty if the
    // move was interrupted. The session index skips symbolic links too.
    const name = `${id}.jsonl`;
    if (NodePath.basename(filePath).toLowerCase() === name.toLowerCase()) return false;
    const next = NodePath.join(NodePath.dirname(filePath), name);
    return NodeFSP.lstat(next).then(
      (info) => info.isFile() && info.size > 0,
      () => false,
    );
  }
  return false;
}

async function claudeFileWentOnElsewhere(file: {
  readonly filePath: string;
  readonly size: number;
}) {
  const handle = await NodeFSP.open(file.filePath, "r").catch(() => null);
  try {
    if (!handle) return false;
    return await claudeWentOnElsewhere(file.filePath, await readClaudeTail(handle, file.size));
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/** Finish the first turn before deriving its prompt. Large selected records leave the title unknown. */
async function* readNativeHead(file: NativeSessionFile): AsyncGenerator<NativeSessionHead | null> {
  const handle = await NodeFSP.open(file.filePath, "r").catch(() => null);
  if (!handle) return;
  // A terminal keeps adding to the session it runs, which leaves the start as it was listed.
  const stillListed = async () => {
    const now = await handle.stat();
    return (
      now.size >= file.size &&
      (file.device === undefined || now.dev === file.device) &&
      (file.inode === undefined || now.ino === file.inode)
    );
  };
  try {
    if (!(await stillListed())) return;
    const records: DecodedTranscriptRecord[] = [];
    let selectedBytes = 0;
    let recordBytes = 0;
    let discard = false;
    let ambiguous = false;
    const identityState = { cwd: "" };
    let nativeId =
      file.provider === "claudeAgent"
        ? (file.filePath
            .split(/[\\/]/)
            .at(-1)
            ?.replace(/\.jsonl$/, "") ?? "")
        : "";
    const namedByFile = CLAUDE_SESSION_ID_PATTERN.test(nativeId);
    let reader = createTranscriptJsonReader((bytes) => {
      recordBytes += bytes;
      if (recordBytes > 256 * 1024) throw new TranscriptJsonLimitError("Oversized head record");
    }, selectTranscriptPath);
    let decoder = new TextDecoder();
    let ended = false;
    let subagent = false;
    const identityReader = () => {
      let bytes = 0;
      return createTranscriptJsonReader(
        (amount) => {
          bytes += amount;
          if (bytes > 64 * 1024) throw new TranscriptJsonLimitError("Oversized session identity");
        },
        (fieldPath) =>
          selectTranscriptPath(fieldPath) &&
          fieldPath[0] !== "message" &&
          fieldPath[0] !== "attachment" &&
          !(
            fieldPath[0] === "payload" &&
            ["content", "message", "item", "internal_chat_message_metadata_passthrough"].includes(
              String(fieldPath[1]),
            )
          ),
      );
    };
    let identity = identityReader();
    const finish = () => {
      const flushed = decoder.decode();
      identity.write(flushed);
      const metadata = decodeTranscriptValue(identity.finish());
      if (Option.isSome(metadata)) {
        const record = metadata.value;
        identityState.cwd ||= extractDecodedCwd(record) ?? "";
        if (file.provider === "codex" && record.type === "session_meta") {
          // Only the first one describes this file; a fork copies the lines of its origin.
          subagent ||= nativeId === "" && isCodexSubagentMeta(record.type, record.payload?.source);
          nativeId ||= record.payload?.id?.trim() || record.payload?.session_id?.trim() || "";
        }
        if (file.provider === "claudeAgent" && record.sessionId && !namedByFile)
          nativeId = record.sessionId;
        ended =
          file.provider === "claudeAgent"
            ? record.type === "assistant" && record.isSidechain !== true && record.isMeta !== true
            : record.type === "response_item" &&
              record.payload?.type === "message" &&
              record.payload.role === "assistant";
        ended ||= subagent;
      }
      if (!discard) {
        try {
          reader.write(flushed);
          const decoded = decodeTranscriptValue(reader.finish());
          if (Option.isSome(decoded) && shouldRetainDecodedRecord(file.provider, decoded.value)) {
            selectedBytes += recordBytes;
            if (selectedBytes <= 2 * 1024 * 1024) records.push(decoded.value);
            else ambiguous = true;
          }
        } catch (cause) {
          if (!(cause instanceof TranscriptJsonLimitError)) throw cause;
          ambiguous = true;
        }
      }
      discard = false;
      recordBytes = 0;
      decoder = new TextDecoder();
      identity = identityReader();
      reader = createTranscriptJsonReader((bytes) => {
        recordBytes += bytes;
        if (recordBytes > 256 * 1024) throw new TranscriptJsonLimitError("Oversized head record");
      }, selectTranscriptPath);
    };
    for await (const chunk of nativeSessionChunks(handle, file)) {
      let start = 0;
      while (start < chunk.length) {
        if (ended) break;
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const decodedChunk = decoder.decode(chunk.subarray(start, end), { stream: true });
        identity.write(decodedChunk);
        try {
          if (!discard) reader.write(decodedChunk);
        } catch (cause) {
          if (!(cause instanceof TranscriptJsonLimitError)) throw cause;
          discard = true;
          ambiguous = true;
        }
        if (end < chunk.length) finish();
        start = end + 1;
      }
      if (ended) break;
      yield null;
    }
    if (!ended) finish();
    if (subagent) return;
    const cwd = identityState.cwd;
    if (
      !cwd ||
      cwd.length > 4096 ||
      !nativeId ||
      nativeId.length > 512 ||
      !NodePath.isAbsolute(cwd)
    )
      return;
    if (!(await stillListed())) return;
    const newestLines =
      file.provider === "claudeAgent" ? await readClaudeTail(handle, file.size) : [];
    const name = claudeSessionName(newestLines);
    if (name === CLAUDE_COMPACTION_TITLE) return;
    if (await claudeWentOnElsewhere(file.filePath, newestLines)) return;
    const canonicalPrompt =
      file.provider === "codex" && !ambiguous
        ? (records.map(codexTypedPrompt).find((text) => text?.trim()) ?? null)
        : null;
    const responsePrompts = records.filter(
      (record) =>
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "user" &&
        extractText(record.payload.content).length > 0,
    );
    const uncertainCodexPrompt =
      file.provider === "codex" && !canonicalPrompt && (!ended || responsePrompts.length !== 1);
    const parsed =
      ambiguous || uncertainCodexPrompt
        ? null
        : parseAgentSessionRecords(
            {
              source: file.provider,
              providerInstanceId: file.providerInstanceId,
              fallbackSessionId: nativeId,
              lastActiveAtMs: file.mtimeMs,
            },
            records,
          );
    yield {
      nativeId,
      cwd,
      title:
        titleFromText(name ?? "", 100) ||
        titleFromText(canonicalPrompt?.trim().split("\n", 1)[0] ?? "", 100) ||
        parsed?.title ||
        "CLI session",
      firstPrompt:
        canonicalPrompt ?? parsed?.messages.find((message) => message.role === "user")?.text ?? "",
    };
  } catch {
    return;
  } finally {
    await handle.close();
  }
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  // Different project imports can arrive concurrently from multiple clients.
  // Only one transcript may hold its selected-history budget at a time.
  const importReadLock = yield* Semaphore.make(1);
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const baseDir = path.resolve(serverConfig.baseDir);
  const worktreesDir = path.resolve(serverConfig.worktreesDir);
  // Windows filesystems are case-insensitive, so path prefix checks there
  // must case fold.
  const foldWorktreeCase = (yield* HostProcess.Platform) === "win32";
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  // `/private/tmp` is what macOS reports for sessions started in `/tmp`.
  const excludedProjectRoots = new Set(
    [homeDir, NodeOS.tmpdir(), "/tmp", "/private/tmp"].map((directory) =>
      normalizeProjectPathForComparison(path.resolve(directory)),
    ),
  );
  // Codex creates one scratch directory per conversation under
  // ~/Documents/Codex/<date>/<slug>. Neither those nor anything a user
  // unpacked into Downloads is a project.
  const excludedProjectAncestors = [
    path.join(homeDir, "Downloads"),
    path.join(homeDir, "Documents", "Codex"),
  ];

  const projectPathExclusion = Effect.gen(function* () {
    // Both the configured roots and recorded session paths can use filesystem aliases.
    const realBaseDir = yield* fileSystem
      .realPath(baseDir)
      .pipe(Effect.orElseSucceed(() => baseDir));
    const realWorktreesDir = yield* fileSystem
      .realPath(worktreesDir)
      .pipe(Effect.orElseSucceed(() => worktreesDir));
    const excludedPrefixes = [
      ...excludedProjectAncestors,
      baseDir,
      realBaseDir,
      worktreesDir,
      realWorktreesDir,
    ].map((ancestor) => normalizeForWorktreeMatch(ancestor, foldWorktreeCase));

    return (candidatePath: string) => {
      const normalized = normalizeForWorktreeMatch(candidatePath, foldWorktreeCase);
      return (
        excludedProjectRoots.has(normalizeProjectPathForComparison(candidatePath)) ||
        excludedPrefixes.some((prefix) => normalized.startsWith(prefix)) ||
        normalized.includes("/.t3/worktrees/")
      );
    };
  });

  const listDirectory = (directory: string) =>
    fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

  const statOption = (target: string) =>
    fileSystem.stat(target).pipe(Effect.asSome, Effect.orElseSucceed(Option.none));

  /** Reads a transcript on from its start, `size` bytes of text at most at a time. */
  const transcriptReader = Effect.fnUntraced(function* (file: FileSystem.File, filePath: string) {
    if (!isCompressedTranscript(filePath)) return (size: number) => file.readAlloc(size);
    const pull = yield* Stream.toPull(
      fileSystem
        .stream(filePath)
        .pipe(NodeStream.pipeThroughSimple(() => NodeZlib.createZstdDecompress())),
    );
    let pending: Array<Uint8Array> = [];
    return Effect.fnUntraced(function* (size: number) {
      if (pending.length === 0) {
        pending = [...(yield* pull.pipe(Pull.catchDone(() => Effect.succeed([]))))];
      }
      const chunk = pending.shift();
      if (chunk === undefined) return Option.none<Uint8Array>();
      if (chunk.byteLength > size) pending.unshift(chunk.subarray(size));
      return Option.some(chunk.subarray(0, size));
    });
  });

  /** Match directory aliases without assuming the host volume is case-insensitive. */
  const directoryIdentity = Effect.fn("AgentSessionScanner.directoryIdentity")(function* (
    target: string,
    knownStats?: FileSystem.File.Info,
  ) {
    const resolved = path.resolve(target);
    const stats = knownStats === undefined ? yield* statOption(resolved) : Option.some(knownStats);
    if (
      Option.isSome(stats) &&
      Option.isSome(stats.value.ino) &&
      Number.isSafeInteger(stats.value.ino.value) &&
      stats.value.ino.value > 0
    ) {
      return `inode:${stats.value.dev}:${stats.value.ino.value}`;
    }
    const realPath = yield* fileSystem
      .realPath(resolved)
      .pipe(Effect.orElseSucceed(() => resolved));
    return `path:${normalizeProjectPathForComparison(realPath)}`;
  });

  /**
   * Git identity of a directory, or the reason it has none. Reads `.git`
   * directly instead of spawning git so a scan over hundreds of candidates
   * stays cheap. A `.git` file is a `gitdir:` pointer. When it points into a
   * `worktrees/` directory the checkout is a linked worktree, which
   * onboarding skips because its history belongs to the main checkout.
   * Submodules use the same pointer shape but live under `modules/`, and
   * are offered like any other repository.
   */
  const readGitIdentity = Effect.fn("AgentSessionScanner.readGitIdentity")(function* (
    directory: string,
  ): Effect.fn.Return<
    | { readonly _tag: "Repository"; readonly git: AgentSessionProjectGit | null }
    | { readonly _tag: "Worktree" }
    | { readonly _tag: "NotGit" }
  > {
    const gitPath = path.join(directory, ".git");
    const gitStats = yield* statOption(gitPath);
    if (Option.isNone(gitStats)) return { _tag: "NotGit" } as const;
    let gitDir = gitPath;
    if (gitStats.value.type !== "Directory") {
      const pointer = yield* fileSystem
        .readFileString(gitPath)
        .pipe(Effect.orElseSucceed(() => ""));
      const target = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim();
      if (target === undefined || target.length === 0) return { _tag: "NotGit" } as const;
      gitDir = path.resolve(directory, target);
      if (/[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitDir)) return { _tag: "Worktree" } as const;
    }
    const configText = yield* fileSystem
      .readFileString(path.join(gitDir, "config"))
      .pipe(Effect.orElseSucceed(() => ""));
    const originUrl = parseOriginUrlFromGitConfig(configText);
    return {
      _tag: "Repository",
      git: {
        remoteKey: originUrl === null ? null : normalizeGitRemoteUrl(originUrl),
        repository: parseGitHubRepositoryNameWithOwnerFromRemoteUrl(originUrl),
      },
    } as const;
  });

  // A large history snapshot can precede session metadata. Read bounded
  // chunks until a complete record names its cwd or the safety budget ends.
  const readCwd = Effect.fn("AgentSessionScanner.readCwd")(function* (
    transcript: TranscriptCandidate,
    budget: MetadataReadBudget,
  ) {
    if (transcript.size === 0) return null;
    if (
      budget.bytesRemaining === 0 ||
      budget.operationsRemaining < 2 ||
      budget.recordsRemaining === 0
    ) {
      budget.truncated = true;
      return null;
    }
    budget.operationsRemaining -= 1;
    return yield* Effect.scoped(
      fileSystem.open(transcript.filePath, { flag: "r" }).pipe(
        Effect.flatMap((file) =>
          Effect.gen(function* () {
            const decoder = new TextDecoder();
            let remaining = "";
            let bytesRead = 0;
            let recordsRead = 0;
            const readChunk = yield* transcriptReader(file, transcript.filePath);
            // How long the text of a compressed one is shows only at its end.
            const size = isCompressedTranscript(transcript.filePath) ? Infinity : transcript.size;
            const maxBytes = Math.min(MAX_TRANSCRIPT_SCAN_BYTES, size);
            const reserveRecord = () => {
              if (
                recordsRead === MAX_METADATA_RECORDS_PER_TRANSCRIPT ||
                budget.recordsRemaining === 0
              ) {
                budget.truncated = true;
                return false;
              }
              recordsRead += 1;
              budget.recordsRemaining -= 1;
              return true;
            };
            const readLastRecord = () => {
              const record = remaining + decoder.decode();
              return record.length === 0 || !reserveRecord() ? null : extractCwd(record.trim());
            };

            while (bytesRead < maxBytes) {
              if (budget.bytesRemaining === 0 || budget.operationsRemaining === 0) {
                budget.truncated = true;
                return null;
              }
              const readSize = Math.min(
                METADATA_READ_BYTES,
                maxBytes - bytesRead,
                budget.bytesRemaining,
              );
              budget.operationsRemaining -= 1;
              budget.bytesRemaining -= readSize;
              const next = yield* readChunk(readSize);
              if (Option.isNone(next)) {
                return readLastRecord();
              }

              bytesRead += next.value.byteLength;
              remaining += decoder.decode(next.value, { stream: true });
              const lines = remaining.split("\n");
              remaining = lines.pop() ?? "";

              for (const line of lines) {
                if (!reserveRecord()) return null;
                const cwd = extractCwd(line.trim());
                if (cwd !== null) return cwd;
              }
            }

            if (bytesRead < size) {
              budget.truncated = true;
              return null;
            }
            return readLastRecord();
          }),
        ),
      ),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  /**
   * Project history fields while reading, before allocating whole JSON records.
   * Check the file identity on both sides of the read. A selected-history budget
   * failure rejects the entire transcript before any imported messages persist.
   * With `end`, reads only that much of its text: a file others build on may still grow after it.
   * With `mayGrow`, reads what the file held at first. A record cut there is left out.
   */
  const readTranscript = Effect.fn("AgentSessionScanner.readTranscript")(function* (
    filePath: string,
    expected: ReturnType<typeof transcriptIdentity>,
    source: AgentSessionSource,
    end?: number,
    mayGrow = false,
  ) {
    const unchanged = (info: FileSystem.File.Info) => {
      const now = transcriptIdentity(filePath, info);
      return (
        end !== undefined ||
        (mayGrow ? isGrownTranscript(expected, now) : sameTranscriptIdentity(expected, now))
      );
    };
    if (expected.size > MAX_IMPORTED_TRANSCRIPT_BYTES) return null;

    return yield* Effect.scoped(
      fileSystem.open(filePath, { flag: "r" }).pipe(
        Effect.flatMap((file) =>
          Effect.gen(function* () {
            if (!unchanged(yield* file.stat)) return null;
            const records: Array<DecodedTranscriptRecord> = [];
            // The last record while it only holds the fields of Claude lines without text.
            let claudeFields: DecodedTranscriptRecord | null = null;
            const rewinds = source === "claudeAgent" ? claudeRewinds(records) : undefined;
            let historyBytes = 0;
            let recordBytes = 0;
            const readChunk = yield* transcriptReader(file, filePath);
            const compressed = isCompressedTranscript(filePath);
            const size = Math.min(
              compressed ? MAX_IMPORTED_TRANSCRIPT_BYTES : expected.size,
              end ?? Infinity,
            );
            let bytesRead = 0;
            const reserve = (bytes: number) => {
              recordBytes += bytes;
              if (historyBytes + recordBytes > MAX_IMPORT_HISTORY_BYTES) {
                throw new TranscriptJsonLimitError(
                  "Transcript selected history exceeds the 32 MiB memory budget",
                );
              }
            };
            let reader = createTranscriptJsonReader(reserve, selectTranscriptPath);
            let decoder = new TextDecoder();
            let recordStarted = false;

            const finishRecord = () => {
              reader.write(decoder.decode());
              const decoded = decodeTranscriptValue(reader.finish());
              if (Option.isSome(decoded) && rewinds?.before(decoded.value))
                claudeFields = records.at(-1) ?? null;
              if (Option.isSome(decoded) && shouldRetainDecodedRecord(source, decoded.value)) {
                const textless =
                  source === "claudeAgent" &&
                  claudeText(decoded.value).text === "" &&
                  claudeCommandNote(decoded.value) === undefined;
                if (!textless || claudeFields === null) {
                  records.push(textless ? foldClaudeFields({}, decoded.value) : decoded.value);
                  historyBytes += recordBytes;
                } else {
                  records[records.length - 1] = foldClaudeFields(claudeFields, decoded.value);
                }
                claudeFields = textless ? (records.at(-1) ?? null) : null;
              }
              if (Option.isSome(decoded)) rewinds?.after(decoded.value);
              recordBytes = 0;
              reader = createTranscriptJsonReader(reserve, selectTranscriptPath);
              decoder = new TextDecoder();
              recordStarted = false;
            };

            while (bytesRead < size) {
              const next = yield* readChunk(Math.min(TRANSCRIPT_PREFIX_BYTES, size - bytesRead));
              if (Option.isNone(next)) {
                if (compressed) break;
                return null;
              }

              bytesRead += next.value.byteLength;
              yield* Effect.try(() => {
                let start = 0;
                while (start < next.value.byteLength) {
                  const newline = next.value.indexOf(10, start);
                  const end = newline === -1 ? next.value.byteLength : newline;
                  recordStarted = true;
                  reader.write(decoder.decode(next.value.subarray(start, end), { stream: true }));
                  if (newline === -1) break;
                  finishRecord();
                  start = newline + 1;
                }
              });
            }

            if (recordStarted) yield* Effect.try(finishRecord);
            return unchanged(yield* file.stat) ? { records } : null;
          }),
        ),
      ),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read imported transcript", { filePath, cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
  });

  /** The rollout named by `id`: a chat's first file by the chat's, a later one by its undo's. */
  const findCodexRollout = Effect.fnUntraced(function* (near: string, id: string) {
    const directory = path.dirname(near);
    const home =
      path.basename(directory) === "archived_sessions"
        ? path.dirname(directory)
        : path.resolve(directory, "../../../..");
    // The id starts with its time; the folders are days in the local time it was written in.
    const at = Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16);
    const days = Number.isNaN(at)
      ? []
      : [0, -1, 1].flatMap((offset) =>
          Option.toArray(DateTime.make(at + offset * 86_400_000)).map((day) =>
            path.join(home, "sessions", ...DateTime.formatIsoDateUtc(day).split("-")),
          ),
        );
    for (const folder of [directory, ...days, path.join(home, "archived_sessions")])
      for (const name of yield* fileSystem
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed((): string[] => [])))
        if (
          name.startsWith("rollout-") &&
          /[-_]([0-9a-f-]{36})\.jsonl(?:\.zst)?$/.exec(name)?.[1] === id
        )
          return path.join(folder, name);
    return undefined;
  });

  /**
   * Codex puts what follows an undo or a fork into a file of its own, which names the file it
   * builds on and where that one ends for it. Adds what came before, as far as it can be read.
   */
  const withEarlierCodexHistory = Effect.fn("AgentSessionScanner.withEarlierCodexHistory")(
    function* (filePath: string, own: ReadonlyArray<DecodedTranscriptRecord>) {
      let records = own;
      const isMeta = (record: DecodedTranscriptRecord) => record.type === "session_meta";
      const meta = records.filter(isMeta);
      let base = meta[0]?.payload?.history_base;
      const read = new Set([filePath]);
      while (base !== undefined) {
        const earlierPath = yield* findCodexRollout(filePath, base.thread_id);
        if (earlierPath === undefined || read.has(earlierPath)) break;
        read.add(earlierPath);
        const stats = yield* statOption(earlierPath);
        if (Option.isNone(stats)) break;
        const earlier = yield* readTranscript(
          earlierPath,
          transcriptIdentity(earlierPath, stats.value),
          "codex",
          base.end_byte_offset,
        );
        if (earlier === null) break;
        base = earlier.records.find(isMeta)?.payload?.history_base;
        // The chat's own header stays in front: it says which chat this is.
        records = [
          ...meta,
          ...earlier.records.filter((record) => !isMeta(record)),
          ...records.filter((record) => !isMeta(record)),
        ];
      }
      return { records };
    },
  );

  /**
   * Resolve the Claude config directory the CLI would use, matching the
   * precedence the spawned CLI sees: the instance's `homePath` (exported as
   * `CLAUDE_CONFIG_DIR`), then a `CLAUDE_CONFIG_DIR` already in the
   * environment, then `~/.claude`.
   */
  const resolveClaudeConfigDir = (homePath: string, environmentHome?: string): string => {
    const configured = homePath.trim();
    if (configured.length > 0) {
      return path.resolve(expandHomePath(configured, homeDir));
    }
    const fromEnvironment = environmentHome?.trim() ?? "";
    if (fromEnvironment.length > 0) {
      return path.resolve(expandHomePath(fromEnvironment, homeDir));
    }
    return path.join(homeDir, ".claude");
  };

  const discoverClaudeTranscripts = Effect.fn("AgentSessionScanner.discoverClaudeTranscripts")(
    function* (homePath: string, providerInstanceId: ProviderInstanceId, operationBudget: number) {
      const projectsDir = path.join(homePath, "projects");
      let operationsRemaining = operationBudget;
      let truncated = false;
      const readDirectory = (directory: string) => {
        if (operationsRemaining <= 0) {
          truncated = true;
          return Effect.succeed<ReadonlyArray<string>>([]);
        }
        operationsRemaining -= 1;
        return listDirectory(directory);
      };
      const projectDirectories = yield* readDirectory(projectsDir);
      const transcripts: Array<TranscriptCandidate> = [];

      for (const projectDirectory of projectDirectories) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        const directory = path.join(projectsDir, projectDirectory);
        const directoryTranscripts = (yield* readDirectory(directory))
          .filter((entry) => entry.endsWith(".jsonl") && !isClaudeSubagentFile(entry))
          .map((entry) => path.join(directory, entry));

        for (const filePath of directoryTranscripts) {
          if (operationsRemaining <= 0) {
            truncated = true;
            break;
          }
          operationsRemaining -= 1;
          const stats = yield* statOption(filePath);
          if (
            Option.isNone(stats) ||
            stats.value.type !== "File" ||
            Option.isNone(stats.value.mtime)
          ) {
            continue;
          }
          transcripts.push({
            filePath,
            mtimeMs: stats.value.mtime.value.getTime(),
            providerInstanceId,
            size: Number(stats.value.size),
          });
        }
      }
      return { transcripts, truncated };
    },
  );

  const discoverCodexTranscripts = Effect.fn("AgentSessionScanner.discoverCodexTranscripts")(
    function* (homePath: string, providerInstanceId: ProviderInstanceId, operationBudget: number) {
      const sessionsDir = path.join(homePath, "sessions");

      const transcripts: Array<TranscriptCandidate> = [];
      let operationsRemaining = operationBudget;
      let truncated = false;
      const readDirectory = (directory: string) => {
        if (operationsRemaining <= 0) {
          truncated = true;
          return Effect.succeed<ReadonlyArray<string>>([]);
        }
        operationsRemaining -= 1;
        return listDirectory(directory);
      };
      // Date-partitioned directories sort chronologically, so walking them in
      // reverse spends each home's share of the operation budget on recent sessions.
      for (const year of (yield* readDirectory(sessionsDir)).toSorted().toReversed()) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        for (const month of (yield* readDirectory(path.join(sessionsDir, year)))
          .toSorted()
          .toReversed()) {
          if (operationsRemaining <= 0) {
            truncated = true;
            break;
          }
          for (const day of (yield* readDirectory(path.join(sessionsDir, year, month)))
            .toSorted()
            .toReversed()) {
            if (operationsRemaining <= 0) {
              truncated = true;
              break;
            }
            const directory = path.join(sessionsDir, year, month, day);
            for (const entry of (yield* readDirectory(directory)).toSorted().toReversed()) {
              if (
                !entry.startsWith("rollout-") ||
                !(entry.endsWith(".jsonl") || isCompressedTranscript(entry))
              )
                continue;
              if (operationsRemaining <= 0) {
                truncated = true;
                break;
              }
              const filePath = path.join(directory, entry);
              operationsRemaining -= 1;
              const stats = yield* statOption(filePath);
              if (
                Option.isSome(stats) &&
                stats.value.type === "File" &&
                Option.isSome(stats.value.mtime)
              ) {
                transcripts.push({
                  filePath,
                  mtimeMs: stats.value.mtime.value.getTime(),
                  providerInstanceId,
                  size: Number(stats.value.size),
                });
              }
            }
          }
        }
      }
      return { transcripts, truncated };
    },
  );

  const groupTranscriptsByCwd = Effect.fn("AgentSessionScanner.groupTranscriptsByCwd")(function* (
    source: AgentSessionSource,
    transcripts: ReadonlyArray<TranscriptCandidate>,
    budget: MetadataReadBudget,
  ) {
    const byOwnerAndCwd = new Map<
      string,
      {
        cwd: string;
        providerInstanceId: ProviderInstanceId;
        lastActiveAtMs: number;
        transcripts: Array<{ filePath: string; mtimeMs: number }>;
      }
    >();

    for (const transcript of transcripts) {
      const cwd = yield* readCwd(transcript, budget);
      if (cwd === null || cwd === false) continue;
      const key = `${transcript.providerInstanceId}\0${cwd}`;
      const existing = byOwnerAndCwd.get(key);
      if (existing) {
        existing.lastActiveAtMs = Math.max(existing.lastActiveAtMs, transcript.mtimeMs);
        existing.transcripts.push(transcript);
      } else {
        byOwnerAndCwd.set(key, {
          cwd,
          providerInstanceId: transcript.providerInstanceId,
          lastActiveAtMs: transcript.mtimeMs,
          transcripts: [transcript],
        });
      }
    }

    return Array.from(byOwnerAndCwd.values(), (group): RawCandidate => ({
      cwd: group.cwd,
      source,
      providerInstanceId: group.providerInstanceId,
      threadCount: group.transcripts.length,
      lastActiveAtMs: group.lastActiveAtMs,
      transcripts: group.transcripts,
    }));
  });

  const resolveHomes = Effect.fn("AgentSessionScanner.resolveHomes")(function* (
    source: AgentSessionSource,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-settings", cause })),
    );
    const instances: Array<{
      readonly instanceId: ProviderInstanceId;
      readonly config: ProviderInstanceConfig;
    }> = Object.entries(settings.providerInstances)
      .filter(
        ([, instance]) => instance.driver === source && resolveProviderInstanceEnabled(instance),
      )
      .map(([instanceId, config]) => ({
        instanceId: ProviderInstanceId.make(instanceId),
        config,
      }));
    // The built-in default instance runs with default config when settings
    // have no entry for it.
    if (!Object.hasOwn(settings.providerInstances, source)) {
      const defaultInstance = {
        instanceId: ProviderInstanceId.make(source),
        config: { driver: ProviderDriverKind.make(source) },
      };
      if (resolveProviderInstanceEnabled(defaultInstance.config)) {
        instances.push(defaultInstance);
      }
    }

    // A shared home contains one copy of each session. Prefer the built-in
    // instance as its owner, then keep configured order for custom accounts.
    instances.sort((left, right) => {
      const leftDefault = left.instanceId === source ? 0 : 1;
      const rightDefault = right.instanceId === source ? 0 : 1;
      return leftDefault - rightDefault;
    });
    const homes: Array<{ homePath: string; providerInstanceId: ProviderInstanceId }> = [];
    const seenHomes = new Set<string>();
    for (const { instanceId, config: instance } of instances) {
      const homeVariable = source === "claudeAgent" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
      const environmentHome =
        instance.environment?.findLast((variable) => variable.name === homeVariable)?.value ??
        hostEnvironment[homeVariable];

      let homePath: string;
      if (source === "claudeAgent") {
        const config = decodeClaudeSettings(instance.config ?? {});
        if (Option.isNone(config)) continue;
        homePath = resolveClaudeConfigDir(config.value.homePath, environmentHome);
      } else {
        const config = decodeCodexSettings(instance.config ?? {});
        if (Option.isNone(config)) continue;
        const codexSettings =
          config.value.homePath.trim().length === 0 &&
          config.value.shadowHomePath.trim().length === 0 &&
          environmentHome?.trim()
            ? { ...config.value, homePath: environmentHome }
            : config.value;
        const layout = yield* resolveCodexHomeLayout(codexSettings).pipe(
          Effect.provideService(Path.Path, path),
        );
        homePath = layout.sharedHomePath;
      }

      // Claude folders linked to the same chats are one home, read once.
      const homeKey = `${source}\0${yield* directoryIdentity(
        source === "claudeAgent" ? path.join(homePath, "projects") : homePath,
      )}`;
      if (seenHomes.has(homeKey)) continue;
      seenHomes.add(homeKey);
      homes.push({ homePath, providerInstanceId: instanceId });
    }

    return homes;
  });

  const collectCandidates = Effect.fn("AgentSessionScanner.collectCandidates")(function* () {
    const raw: Array<RawCandidate> = [];
    let truncated = false;

    for (const source of ["claudeAgent", "codex"] as const) {
      const homes = yield* resolveHomes(source);

      const transcriptCandidates: Array<TranscriptCandidate> = [];
      const baseOperationBudget = Math.floor(
        MAX_DISCOVERY_OPERATIONS_PER_SOURCE / Math.max(1, homes.length),
      );
      const extraOperationBudgets = MAX_DISCOVERY_OPERATIONS_PER_SOURCE % Math.max(1, homes.length);
      for (const [index, home] of homes.entries()) {
        const operationBudget = baseOperationBudget + (index < extraOperationBudgets ? 1 : 0);
        if (operationBudget === 0) {
          truncated = true;
          continue;
        }
        const discovered = yield* source === "claudeAgent"
          ? discoverClaudeTranscripts(home.homePath, home.providerInstanceId, operationBudget)
          : discoverCodexTranscripts(home.homePath, home.providerInstanceId, operationBudget);
        truncated ||= discovered.truncated;
        transcriptCandidates.push(...discovered.transcripts);
      }

      transcriptCandidates.sort(
        (left, right) =>
          right.mtimeMs - left.mtimeMs || left.filePath.localeCompare(right.filePath),
      );
      if (transcriptCandidates.length > MAX_TRANSCRIPTS_PER_SOURCE) {
        truncated = true;
      }
      // Give each account a turn before taking another file from the same home.
      const selectedTranscripts = selectMetadataTranscripts(transcriptCandidates);
      const metadataBudget: MetadataReadBudget = {
        bytesRemaining: MAX_METADATA_BYTES_PER_SOURCE,
        operationsRemaining: MAX_METADATA_OPERATIONS_PER_SOURCE,
        recordsRemaining: MAX_METADATA_RECORDS_PER_SOURCE,
        truncated: false,
      };
      raw.push(...(yield* groupTranscriptsByCwd(source, selectedTranscripts, metadataBudget)));
      truncated ||= metadataBudget.truncated;
    }

    return { candidates: raw, truncated };
  });

  let cachedCandidates: ReadonlyArray<RawCandidate> | null = null;

  const scan: AgentSessionScanner["Service"]["scan"] = Effect.gen(function* () {
    const { candidates: raw, truncated } = yield* collectCandidates();
    cachedCandidates = raw;
    const isExcludedProjectPath = yield* projectPathExclusion;

    // Filesystem identity merges symlinks and case aliases without collapsing
    // distinct case-sensitive directories.
    const merged = new Map<
      string,
      {
        path: string;
        sources: Array<AgentSessionSource>;
        threadCount: number;
        lastActiveAtMs: number | null;
        git: AgentSessionProjectGit | null;
      }
    >();
    const directoryKeys = new Map<string, string>();
    const gitIdentities = new Map<string, AgentSessionProjectGit | null>();

    for (const candidate of raw) {
      const expanded = expandHomePath(candidate.cwd.trim(), homeDir);
      if (!path.isAbsolute(expanded)) continue;
      const resolved = path.resolve(expanded);
      if (isExcludedProjectPath(resolved)) continue;
      let key = directoryKeys.get(resolved);
      if (key === undefined) {
        const stats = yield* statOption(resolved);
        // Directories that no longer exist can't be imported.
        if (Option.isNone(stats) || stats.value.type !== "Directory") {
          directoryKeys.set(resolved, "");
          continue;
        }
        const realPath = yield* fileSystem
          .realPath(resolved)
          .pipe(Effect.orElseSucceed(() => resolved));
        // A symlink can point into the worktrees directory even when its own
        // spelling doesn't; check again with links resolved.
        if (isExcludedProjectPath(realPath)) {
          key = "";
        } else {
          const gitIdentity = yield* readGitIdentity(resolved);
          if (gitIdentity._tag === "Worktree") {
            key = "";
          } else {
            key = yield* directoryIdentity(resolved, stats.value);
            gitIdentities.set(key, gitIdentity._tag === "Repository" ? gitIdentity.git : null);
          }
        }
        directoryKeys.set(resolved, key);
      }
      if (key === "") continue;

      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, {
          path: resolved,
          sources: [candidate.source],
          threadCount: candidate.threadCount,
          lastActiveAtMs: candidate.lastActiveAtMs,
          git: gitIdentities.get(key) ?? null,
        });
        continue;
      }
      if (!existing.sources.includes(candidate.source)) {
        existing.sources.push(candidate.source);
      }
      existing.threadCount += candidate.threadCount;
      existing.lastActiveAtMs =
        existing.lastActiveAtMs === null || candidate.lastActiveAtMs === null
          ? (existing.lastActiveAtMs ?? candidate.lastActiveAtMs)
          : Math.max(existing.lastActiveAtMs, candidate.lastActiveAtMs);
    }

    // Resolve persisted roots too. A project and a transcript can name
    // different symlinks to the same directory.
    const importedProjects = yield* projectStore
      .listShells()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    const importedProjectsByRoot = new Map<string, (typeof importedProjects)[number]>();
    for (const project of importedProjects) {
      const projectRoot = path.resolve(expandHomePath(project.workspaceRoot, homeDir));
      importedProjectsByRoot.set(normalizeProjectPathForComparison(projectRoot), project);
      importedProjectsByRoot.set(yield* directoryIdentity(projectRoot), project);
    }

    const candidates: Array<AgentSessionProjectCandidate> = [];
    for (const [key, entry] of merged.entries()) {
      // Keep the path key for missing roots and use filesystem identity for
      // aliases that resolve to the same directory.
      const importedProject =
        importedProjectsByRoot.get(normalizeProjectPathForComparison(entry.path)) ??
        importedProjectsByRoot.get(key);
      const candidatePath = importedProject?.workspaceRoot ?? entry.path;
      candidates.push({
        path: candidatePath,
        title: path.basename(candidatePath) || candidatePath,
        ...(importedProject === undefined ? {} : { projectId: importedProject.id }),
        sources: entry.sources,
        threadCount: entry.threadCount,
        lastActiveAt:
          entry.lastActiveAtMs === null
            ? null
            : DateTime.formatIso(DateTime.makeUnsafe(entry.lastActiveAtMs)),
        alreadyImported: importedProject !== undefined,
        git: entry.git,
      });
    }

    // Newest first, undated candidates last.
    candidates.sort((left, right) => {
      if (left.lastActiveAt === right.lastActiveAt) return left.path.localeCompare(right.path);
      if (left.lastActiveAt === null) return 1;
      if (right.lastActiveAt === null) return -1;
      return right.lastActiveAt.localeCompare(left.lastActiveAt);
    });

    return {
      candidates,
      scannedAt: DateTime.formatIso(yield* DateTime.now),
      ...(truncated ? { truncated: true } : {}),
    };
  });

  const prepareRecentThreads = Effect.fn("AgentSessionScanner.prepareRecentThreads")(function* (
    workspaceRoot: string,
    completedSources: ReadonlyArray<AgentSessionImportSource>,
  ) {
    const root = path.resolve(expandHomePath(workspaceRoot, homeDir));
    const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    const isExcludedProjectPath = yield* projectPathExclusion;
    if (isExcludedProjectPath(root) || isExcludedProjectPath(realRoot)) return Stream.empty;
    const rootIdentity = yield* directoryIdentity(root);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const cutoffMs = nowMs - RECENT_THREAD_WINDOW_MS;

    const candidates = cachedCandidates ?? (yield* collectCandidates()).candidates;
    cachedCandidates = candidates;

    const eligibleTranscripts: Array<{
      readonly candidate: RawCandidate;
      readonly transcript: RawCandidate["transcripts"][number] & { readonly mtimeMs: number };
    }> = [];
    for (const candidate of candidates) {
      const expanded = expandHomePath(candidate.cwd.trim(), homeDir);
      if (!path.isAbsolute(expanded)) continue;
      const resolved = path.resolve(expanded);
      if ((yield* directoryIdentity(resolved)) !== rootIdentity) continue;

      for (const transcript of candidate.transcripts) {
        if (
          transcript.mtimeMs === null ||
          transcript.mtimeMs < cutoffMs ||
          transcript.mtimeMs > nowMs
        ) {
          continue;
        }
        eligibleTranscripts.push({
          candidate,
          transcript: { ...transcript, mtimeMs: transcript.mtimeMs },
        });
      }
    }

    eligibleTranscripts.sort((left, right) => {
      if (left.transcript.mtimeMs !== right.transcript.mtimeMs) {
        return right.transcript.mtimeMs - left.transcript.mtimeMs;
      }
      return left.transcript.filePath.localeCompare(right.transcript.filePath);
    });

    const completedByFile = Map.groupBy(
      completedSources,
      (source) => `${source.providerInstanceId}\0${source.filePath}`,
    );
    const importedSessions = new Set<string>();
    let bytesRemaining = MAX_IMPORT_BYTES;
    let transcriptsRemaining = MAX_IMPORT_TRANSCRIPTS;
    return Stream.fromIteratorSucceed(eligibleTranscripts.values(), 1).pipe(
      Stream.mapEffect(({ candidate, transcript }) =>
        Effect.gen(function* () {
          const completed = completedByFile.get(
            `${candidate.providerInstanceId}\0${transcript.filePath}`,
          );
          if (completed === undefined && (transcriptsRemaining === 0 || bytesRemaining === 0)) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }
          const stats = yield* statOption(transcript.filePath);
          if (Option.isNone(stats) || stats.value.type !== "File") {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }
          const identity = transcriptIdentity(transcript.filePath, stats.value);
          const completedSource = completed?.find(
            (source) =>
              source.provider === candidate.source && sameTranscriptIdentity(source, identity),
          );
          if (completedSource !== undefined) {
            const sessionKey = `${completedSource.providerInstanceId}\0${completedSource.providerSessionId}`;
            if (importedSessions.has(sessionKey)) return Option.none<AgentSessionRecentThread>();
            importedSessions.add(sessionKey);
            return Option.some<AgentSessionRecentThread>({
              _tag: "AlreadyImported",
              source: completedSource,
            });
          }
          if (
            transcriptsRemaining === 0 ||
            identity.size > MAX_IMPORTED_TRANSCRIPT_BYTES ||
            identity.size > bytesRemaining
          ) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }
          if (
            candidate.source === "claudeAgent" &&
            (yield* Effect.promise(() => claudeFileWentOnElsewhere(identity)))
          )
            return Option.none<AgentSessionRecentThread>();
          // Unusable transcripts still cost bytes, but charging a slot would block older
          // sessions on every retry because those files are never recorded as imported.
          bytesRemaining -= identity.size;
          const own = yield* readTranscript(transcript.filePath, identity, candidate.source);
          if (own === null) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }
          const ownId = own.records.find((record) => record.type === "session_meta")?.payload?.id;
          // An older file of a chat that is already imported needs no more reading.
          const snapshot =
            candidate.source !== "codex" ||
            importedSessions.has(`${candidate.providerInstanceId}\0${ownId}`)
              ? own
              : yield* withEarlierCodexHistory(transcript.filePath, own.records);

          // A stable replacement file can belong to a different project than the cached candidate.
          let snapshotCwd: string | null = null;
          for (const record of snapshot.records) {
            snapshotCwd = extractDecodedCwd(record);
            if (snapshotCwd !== null) break;
          }
          if (snapshotCwd === null) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }
          const expandedCwd = expandHomePath(snapshotCwd.trim(), homeDir);
          if (
            !path.isAbsolute(expandedCwd) ||
            (yield* directoryIdentity(path.resolve(expandedCwd))) !== rootIdentity
          ) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }

          // Every `/clear` starts a session. Left right after it, nothing was said there.
          const { records } = snapshot;
          if (
            candidate.source === "claudeAgent" &&
            records.every(
              (record, index) => claudeText(record).text === "" || claudeRanItself(records, index),
            ) &&
            records.some((_, index) => claudeRanItself(records, index))
          )
            return Option.none<AgentSessionRecentThread>();

          const parsedThread = parseAgentSessionRecords(
            {
              source: candidate.source,
              providerInstanceId: candidate.providerInstanceId,
              fallbackSessionId: path.basename(transcript.filePath, ".jsonl"),
              lastActiveAtMs: transcript.mtimeMs,
            },
            snapshot.records,
          );
          if (parsedThread === null) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped" });
          }
          transcriptsRemaining -= 1;

          const source: AgentSessionImportSource = {
            ...identity,
            provider: parsedThread.source,
            providerInstanceId: parsedThread.providerInstanceId,
            providerSessionId: parsedThread.providerSessionId,
          };
          const sessionKey = `${parsedThread.providerInstanceId}\0${parsedThread.providerSessionId}`;
          if (importedSessions.has(sessionKey)) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Duplicate", source });
          }
          importedSessions.add(sessionKey);
          return Option.some<AgentSessionRecentThread>({
            _tag: "Importable",
            thread: parsedThread,
            source,
          });
        }).pipe(importReadLock.withPermits(1)),
      ),
      Stream.map(Option.toArray),
      Stream.flattenIterable,
    );
  });

  const recentThreads: AgentSessionScanner["Service"]["recentThreads"] = (
    workspaceRoot,
    completedSources = [],
  ) => Stream.unwrap(prepareRecentThreads(workspaceRoot, completedSources));

  const nativeLock = yield* Semaphore.make(1);
  const nativeIndex = new NativeSessionIndex(readNativeHead);
  yield* Effect.addFinalizer(() => Effect.promise(() => nativeIndex.close()));
  const nativeError = (cause: unknown) =>
    isNativeSessionError(cause) ? cause : new NativeSessionError({ reason: "unreadable" });
  const nativeRoots = Effect.gen(function* () {
    const roots: NativeSessionRoot[] = [];
    for (const provider of ["claudeAgent", "codex"] as const) {
      for (const home of yield* resolveHomes(provider)) {
        for (const directory of provider === "claudeAgent"
          ? ["projects"]
          : ["sessions", "archived_sessions"]) {
          roots.push({
            directory: path.join(home.homePath, directory),
            provider,
            providerInstanceId: home.providerInstanceId,
          });
        }
      }
    }
    return roots;
  });
  const toNativeSession = (
    sessionKey: string,
    file: NativeSessionFile,
    head: NativeSessionHead,
    nowMs: number,
    mtimeMs = file.mtimeMs,
  ): NativeSession => ({
    sessionKey,
    provider: file.provider,
    providerInstanceId: file.providerInstanceId,
    nativeId: head.nativeId,
    title: head.title.slice(0, 200),
    cwd: head.cwd,
    host: NodeOS.hostname(),
    lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(mtimeMs)),
    importedThreadId: null,
    mayBeActive: nowMs - mtimeMs < 120_000,
  });
  const discoverNative = Effect.fn("AgentSessionScanner.discoverNative")(function* (
    input: NativeSessionDiscoverInput,
  ) {
    const roots = yield* nativeRoots.pipe(Effect.mapError(nativeError));
    const page = yield* Effect.tryPromise({
      try: () => nativeIndex.discover(input, roots),
      catch: nativeError,
    });
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return {
      ...page,
      sessions: page.sessions.map(({ sessionKey, file, head }) =>
        toNativeSession(sessionKey, file, head, nowMs),
      ),
    };
  });
  const selectNative = Effect.fn("AgentSessionScanner.selectNative")(function* (
    sessionKey: string,
  ) {
    const selected = yield* Effect.tryPromise({
      try: () => nativeIndex.selection(sessionKey),
      catch: nativeError,
    });
    // A provider/account removed or disabled since discovery must not be resumed.
    const roots = yield* nativeRoots.pipe(Effect.mapError(nativeError));
    if (
      !roots.some(
        (root) =>
          root.providerInstanceId === selected.file.providerInstanceId &&
          root.directory === selected.file.directory,
      )
    ) {
      return yield* new NativeSessionError({ reason: "changed" });
    }
    return {
      file: selected.file,
      head: selected.head,
      session: toNativeSession(
        sessionKey,
        selected.file,
        selected.head,
        DateTime.toEpochMillis(yield* DateTime.now),
        selected.currentMtimeMs,
      ),
    };
  });
  const previewNative = Effect.fn("AgentSessionScanner.previewNative")(function* (input: {
    readonly sessionKey: string;
  }) {
    const selected = yield* selectNative(input.sessionKey);
    const tail = yield* Effect.tryPromise({
      try: () => readNativeSessionTail(selected.file),
      catch: nativeError,
    });
    const contents =
      selected.file.provider === "codex"
        ? (yield* encodeNativeIdentity({
            type: "session_meta",
            payload: { id: selected.head.nativeId },
          }).pipe(Effect.mapError(nativeError))) +
          "\n" +
          tail.contents
        : tail.contents;
    const thread = parseAgentSessionTranscript({
      source: selected.file.provider,
      providerInstanceId: selected.file.providerInstanceId,
      fallbackSessionId: selected.head.nativeId,
      lastActiveAtMs: Date.parse(selected.session.lastActiveAt),
      contents,
      allowPartialHistory: true,
    });
    return {
      session: selected.session,
      messages:
        thread?.messages
          .slice(-6)
          .map((message) => ({ ...message, text: message.text.slice(0, 8000) })) ?? [],
      truncated:
        tail.truncated || (thread?.messages.some((message) => message.text.length > 8000) ?? false),
    };
  });
  const readNative = Effect.fn("AgentSessionScanner.readNative")(function* (sessionKey: string) {
    const selected = yield* selectNative(sessionKey);
    const stats = yield* statOption(selected.file.filePath);
    if (Option.isNone(stats)) return yield* new NativeSessionError({ reason: "unreadable" });
    const identity = transcriptIdentity(selected.file.filePath, stats.value);
    // The person said to open it while a terminal still writes to it.
    const own = yield* readTranscript(
      selected.file.filePath,
      identity,
      selected.file.provider,
      undefined,
      !isCompressedTranscript(selected.file.filePath),
    );
    const snapshot =
      own !== null && selected.file.provider === "codex"
        ? yield* withEarlierCodexHistory(selected.file.filePath, own.records)
        : own;
    if (!snapshot) {
      // A huge transcript can exceed the history import budget while remaining fully resumable.
      // Keep its native binding and bounded preview; the provider owns the original context.
      if (!isGrownTranscript(selected.file, identity))
        return yield* new NativeSessionError({ reason: "changed" });
      const preview = yield* previewNative({ sessionKey });
      const after = yield* statOption(selected.file.filePath);
      if (
        Option.isNone(after) ||
        !isGrownTranscript(identity, transcriptIdentity(selected.file.filePath, after.value))
      )
        return yield* new NativeSessionError({ reason: "changed" });
      const firstPrompt = selected.head.firstPrompt;
      const createdAt = selected.session.lastActiveAt;
      const messages: AgentSessionThreadMessage[] = firstPrompt
        ? [{ role: "user", text: firstPrompt.slice(0, 8000), createdAt }]
        : [];
      messages.push(...preview.messages.filter((message) => message.text !== firstPrompt));
      return {
        cwd: selected.head.cwd,
        outcome: {
          _tag: "Importable" as const,
          source: {
            ...identity,
            provider: selected.file.provider,
            providerInstanceId: selected.file.providerInstanceId,
            providerSessionId: selected.head.nativeId,
          },
          thread: {
            source: selected.file.provider,
            providerInstanceId: selected.file.providerInstanceId,
            providerSessionId: selected.head.nativeId,
            title: selected.head.title.slice(0, 200),
            model: null,
            createdAt,
            updatedAt: createdAt,
            messages,
          },
        },
      };
    }
    const cwd = snapshot.records.map(extractDecodedCwd).find((value) => value !== null);
    const thread = parseAgentSessionRecords(
      {
        source: selected.file.provider,
        providerInstanceId: selected.file.providerInstanceId,
        fallbackSessionId: path.basename(selected.file.filePath, ".jsonl"),
        lastActiveAtMs: identity.mtimeMs ?? DateTime.toEpochMillis(yield* DateTime.now),
      },
      snapshot.records,
    );
    if (!thread || thread.providerSessionId !== selected.head.nativeId || cwd !== selected.head.cwd)
      return yield* new NativeSessionError({ reason: "changed" });
    return {
      cwd,
      outcome: {
        _tag: "Importable" as const,
        thread,
        source: {
          ...identity,
          provider: thread.source,
          providerInstanceId: thread.providerInstanceId,
          providerSessionId: thread.providerSessionId,
        },
      },
    };
  });
  return AgentSessionScanner.of({
    scan,
    recentThreads,
    discoverNative: (input) => discoverNative(input).pipe(nativeLock.withPermits(1)),
    selectNative,
    previewNative,
    readNative: (key) => readNative(key).pipe(importReadLock.withPermits(1)),
  });
});

export const layer = Layer.effect(AgentSessionScanner, make);
