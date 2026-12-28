import type {
  AcpAdapterV2SubagentUpdate,
  AcpPromptBackgroundActivity,
  AcpSubagentTranscriptEntry,
} from "@t3tools/provider-acp/server/adapter";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { antigravitySubagentInput, sanitizeAntigravityToolPayload } from "./AntigravityProtocol.ts";

class AntigravityChildWorkReadError extends Data.TaggedError("AntigravityChildWorkReadError")<{
  readonly reason: "outside_data_directory" | "too_many_inbox_files" | "invalid_inbox_file";
}> {}

const NATIVE_ID = /^[a-z0-9_-]{1,128}$/iu;
const MAX_CHILDREN = 64;
const MAX_INBOX_FILES = 8_192;
const MAX_INBOX_ENTRIES = 16_384;
const MAX_MESSAGE_BYTES = 256 * 1024;
const decodeSubagent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.optional(Schema.String),
      conversationId: Schema.optional(Schema.String),
      subagentDescriptor: Schema.optional(Schema.Struct({ role: Schema.optional(Schema.String) })),
    }),
  ),
);
const decodeSwarmRoster = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      members: Schema.Record(
        Schema.String,
        Schema.Struct({
          conversation_id: Schema.optional(Schema.String),
          role: Schema.optional(Schema.String),
          killed: Schema.optional(Schema.Boolean),
          desired_state: Schema.optional(Schema.String),
          phase: Schema.optional(Schema.String),
          wake_mode: Schema.optional(Schema.String),
          applied_model: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  ),
);
type SwarmState = "parked" | "stopped" | "working" | "unknown";
const Message = Schema.Struct({
  sender: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  priority: Schema.optional(Schema.String),
  sourceMetadata: Schema.optional(
    Schema.Struct({
      conversationId: Schema.optional(Schema.String),
      tool: Schema.optional(
        Schema.Struct({
          conversationId: Schema.optional(Schema.String),
          toolCall: Schema.optional(
            Schema.Struct({
              id: Schema.String,
              name: Schema.String,
              argumentsJson: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
});
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(Message));

const decodeReadReceipts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);
const HIGH_PRIORITY = "MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY = "MESSAGE_PRIORITY_LOW";
const messageTime = (message: typeof Message.Type, fallback: number) => {
  const time = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp);
  return Number.isFinite(time) ? time : fallback;
};

function isStopNotice(message: typeof Message.Type) {
  return (
    message.sender === "system" &&
    message.sourceMetadata?.conversationId === undefined &&
    message.content?.startsWith("[Notice]") &&
    (message.content.includes("stopped due to server restart") ||
      message.content.includes("stopped due to user force cancellation"))
  );
}

/** Transcript polling only. Store launch filenames, never prompts or report state. */
export type AntigravityLaunchCache = Map<
  string,
  {
    readonly listing: number;
    readonly files: readonly string[];
    readonly complete: boolean;
  }
>;

interface ChildProfile {
  readonly dataDirectory: string;
  readonly sessionId: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

const openChildProfile = Effect.fnUntraced(function* ({
  sessionId,
  dataDirectory,
  fileSystem: fs,
  path,
}: ChildProfile) {
  const root = yield* fs.realPath(dataDirectory);
  const managedPath = (parts: ReadonlyArray<string>) =>
    fs.realPath(path.join(root, ...parts)).pipe(
      Effect.filterOrFail(
        (candidate) => {
          const relative = path.relative(root, candidate);
          return (
            relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
          );
        },
        () => new AntigravityChildWorkReadError({ reason: "outside_data_directory" }),
      ),
    );
  const records = (id: string, kind: string) => ["brain", id, ".system_generated", kind];
  const readRecord = (directory: ReadonlyArray<string>, name: string) =>
    Effect.gen(function* () {
      const file = yield* managedPath([...directory, name]);
      if (file !== path.join(root, ...directory, name)) {
        return yield* new AntigravityChildWorkReadError({ reason: "invalid_inbox_file" });
      }
      const stat = yield* fs.stat(file);
      if (stat.type !== "File" || stat.size > MAX_MESSAGE_BYTES) {
        return yield* new AntigravityChildWorkReadError({ reason: "invalid_inbox_file" });
      }
      const bytes = yield* fs.open(file, { flag: "r" }).pipe(
        Effect.flatMap((handle) => handle.readAlloc(Number(stat.size) + 1)),
        Effect.scoped,
      );
      if (Option.isNone(bytes) || bytes.value.length !== Number(stat.size)) {
        return yield* new AntigravityChildWorkReadError({ reason: "invalid_inbox_file" });
      }
      return new TextDecoder().decode(bytes.value);
    });
  // Keep only the envelopes the caller needs. Finding a launch can stop the scan early.
  const visitInbox = (
    id: string,
    visit: (message: typeof Message.Type, read: boolean) => boolean,
    options?: { readonly receipts?: "mark" | "unread"; readonly launches?: AntigravityLaunchCache },
  ) =>
    Effect.gen(function* () {
      const directory = records(id, "messages");
      const inbox = yield* managedPath(directory).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      );
      if (inbox === undefined) return false;
      const entries = yield* fs.readDirectory(inbox);
      if (entries.length > MAX_INBOX_ENTRIES)
        return yield* new AntigravityChildWorkReadError({ reason: "too_many_inbox_files" });
      const withReceipts = options?.receipts !== undefined;
      const unreadOnly = options?.receipts === "unread";
      let complete = true;
      let receipts: Readonly<Record<string, boolean>> = {};
      if (withReceipts && entries.includes("read.json")) {
        const read = yield* readRecord(directory, "read.json").pipe(
          Effect.flatMap(decodeReadReceipts),
          Effect.option,
        );
        if (Option.isSome(read)) receipts = read.value;
        else if (unreadOnly) return undefined;
        else complete = false;
      }
      const names = entries.filter(
        (name) =>
          name.endsWith(".json") &&
          name !== "read.json" &&
          (!unreadOnly || receipts[name.slice(0, -5)] !== true),
      );
      if (names.length > MAX_INBOX_FILES)
        return yield* new AntigravityChildWorkReadError({ reason: "too_many_inbox_files" });
      const readMessage = (name: string) =>
        readRecord(directory, name).pipe(Effect.flatMap(decodeMessage), Effect.option);
      // A long inbox is scanned every two seconds per active worker. Recheck the
      // actual launch files each time, but only rescan history when the listing changes.
      const cache = names.length > 16 ? options?.launches : undefined;
      const listing = cache === undefined ? 0 : Hash.array(names);
      const previous = cache?.get(inbox);
      if (previous?.listing === listing) {
        let valid = true;
        for (const name of previous.files) {
          const item = yield* readMessage(name);
          if (Option.isNone(item) || !isChildLaunch(item.value, sessionId)) {
            valid = false;
            break;
          }
          if (visit(item.value, false)) return true;
        }
        if (valid && previous.complete) return false;
      }
      const launches: string[] = [];
      const remember = (finished: boolean) => {
        if (!cache || launches.length === 0 || launches.length > MAX_CHILDREN) return;
        cache.set(inbox, { listing, files: launches, complete: finished && complete });
        if (cache.size > MAX_CHILDREN * 2) cache.delete(cache.keys().next().value!);
      };
      for (let start = 0; start < names.length; start += 16) {
        const batch = yield* Effect.forEach(names.slice(start, start + 16), readMessage, {
          concurrency: 8,
        });
        for (const [offset, item] of batch.entries()) {
          if (Option.isNone(item) || (!unreadOnly && item.value.sender === undefined)) {
            complete = false;
            continue;
          }
          const message = item.value;
          const read =
            withReceipts &&
            (receipts[names[start + offset]!.slice(0, -5)] === true ||
              (message.id !== undefined && receipts[message.id] === true));
          if (cache && isChildLaunch(message, sessionId)) launches.push(names[start + offset]!);
          if (visit(message, read)) {
            remember(false);
            return true;
          }
        }
      }
      remember(true);
      // An incomplete scan can prove a match, never the absence of a wake.
      return complete ? false : undefined;
    }).pipe(Effect.orElseSucceed(() => undefined));
  const childIds = (id: string) =>
    managedPath(records(id, "subagents")).pipe(
      Effect.flatMap(fs.readDirectory),
      Effect.map((names) =>
        names
          .filter((name) => name.endsWith(".json"))
          .map((name) => name.slice(0, -5))
          .filter((name) => NATIVE_ID.test(name)),
      ),
    );
  /**
   * A conversation keeps a record of every child it ever launched, and looking for a launch reads
   * their inboxes. Past the limit only the children whose records changed last are searched.
   */
  const newestChildren = (ids: ReadonlyArray<string>) =>
    ids.length <= MAX_CHILDREN
      ? Effect.succeed(ids)
      : Effect.forEach(
          ids,
          (id) =>
            managedPath([...records(sessionId, "subagents"), id + ".json"]).pipe(
              Effect.flatMap(fs.stat),
              Effect.map((stat) => Option.getOrUndefined(stat.mtime)?.getTime() ?? 0),
              // A swarm member may have no record yet.
              Effect.orElseSucceed(() => Number.MAX_SAFE_INTEGER),
              Effect.map((changedAt) => ({ id, changedAt })),
            ),
          { concurrency: 8 },
        ).pipe(
          Effect.map((children) =>
            children
              .sort((left, right) => right.changedAt - left.changedAt)
              .slice(0, MAX_CHILDREN)
              .map(({ id }) => id),
          ),
        );
  const readTranscript = (child: string, byteCap: number) => {
    const parts = [...records(child, "logs"), "transcript.jsonl"];
    return Effect.gen(function* () {
      const file = yield* managedPath(parts);
      if (file !== path.join(root, ...parts)) return undefined;
      if ((yield* fs.stat(file)).type !== "File") return undefined;
      const handle = yield* fs.open(file, { flag: "r" });
      const stat = yield* handle.stat;
      if (stat.type !== "File" || stat.size === 0n) return undefined;
      const byteStart = stat.size > BigInt(byteCap) ? stat.size - BigInt(byteCap) : 0n;
      if (byteStart > 0n) yield* handle.seek(byteStart - 1n, "start");
      const bytes = Option.getOrUndefined(yield* handle.readAlloc(byteCap + 1));
      if (
        bytes === undefined ||
        bytes.length !== Number(stat.size - byteStart) + (byteStart > 0n ? 1 : 0)
      )
        return undefined;
      const newline = byteStart === 0n ? -1 : bytes.indexOf(0x0a);
      return {
        size: stat.size,
        text:
          byteStart > 0n && newline < 0
            ? ""
            : new TextDecoder().decode(bytes.subarray(newline + 1)),
      };
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
    );
  };
  const lastStep = (child: string) =>
    readTranscript(child, MAX_TRANSCRIPT_BYTES).pipe(
      Effect.map((tail) => {
        if (tail === undefined) return undefined;
        const end = tail.text.trimEnd();
        return Option.getOrUndefined(decodeStep(end.slice(end.lastIndexOf("\n") + 1)));
      }),
    );
  const swarmMembers = () =>
    Effect.gen(function* () {
      const roster = yield* readRecord(records(sessionId, "swarm"), "members.json").pipe(
        Effect.flatMap(decodeSwarmRoster),
        Effect.option,
      );
      const members = new Map<
        string,
        { name: string; state: SwarmState; model: string | undefined }
      >();
      if (Option.isNone(roster)) return members;
      for (const [name, member] of Object.entries(roster.value.members)) {
        const id = member.conversation_id;
        if (!id || id === sessionId || member.role === "coordinator" || !NATIVE_ID.test(id))
          continue;
        const stopped =
          member.killed ||
          [member.desired_state, member.phase].some(
            (state) => state === "KILLED" || state === "STOPPED",
          );
        const state = stopped
          ? "stopped"
          : member.wake_mode === "mentions" || member.wake_mode === "anything"
            ? "parked"
            : member.wake_mode === "working" &&
                (member.phase ?? "RUNNING") === "RUNNING" &&
                (member.desired_state ?? "RUNNING") === "RUNNING"
              ? "working"
              : "unknown";
        const model = typeof member.applied_model === "string" ? member.applied_model.trim() : "";
        members.set(id, { name, state, model: model || undefined });
        if (members.size >= MAX_CHILDREN) break;
      }
      return members;
    });
  return {
    root,
    managedPath,
    records,
    readRecord,
    visitInbox,
    childIds,
    newestChildren,
    readTranscript,
    lastStep,
    swarmMembers,
  };
});

/** A wake can be queued in the inbox or already dequeued, awaiting a model response. */
export const readAntigravityPendingReply = Effect.fnUntraced(function* (input: ChildProfile) {
  const { sessionId } = input;
  if (!NATIVE_ID.test(sessionId)) return false;
  const profile = yield* openChildProfile(input).pipe(Effect.option);
  if (Option.isNone(profile)) return false;
  const { visitInbox, readTranscript } = profile.value;
  const unread = yield* visitInbox(
    sessionId,
    (message, read) => !read && message.priority === HIGH_PRIORITY,
    { receipts: "unread" },
  );
  if (unread) return true;
  const tail = yield* readTranscript(sessionId, MAX_TRANSCRIPT_BYTES);
  let text = tail?.text.trimEnd() ?? "";
  let compacted = false;
  while (text) {
    const start = text.lastIndexOf("\n") + 1;
    const step = Option.getOrUndefined(decodeStep(text.slice(start)));
    if (!step) return false;
    if (step.type === "CHECKPOINT") {
      compacted = true;
      text = text.slice(0, start).trimEnd();
      continue;
    }
    if (step.type === "SYSTEM_MESSAGE") {
      return (
        step.content === undefined ||
        step.content.includes(`priority=${HIGH_PRIORITY}`) ||
        !step.content.includes(`priority=${LOW_PRIORITY}`)
      );
    }
    // A released command can end on a tool result. Compaction after it
    // means the planner is still preparing its answer.
    const status = step.status?.trim().toUpperCase() ?? "";
    return (
      compacted &&
      !TRANSCRIPT_BOUNDARIES.has(step.type) &&
      (status === "DONE" || status === "ERROR" || OPEN_STEP_STATUSES.has(status))
    );
  }
  return false;
});

function isChildLaunch(message: typeof Message.Type, sessionId: string) {
  const launch = message.sourceMetadata?.tool?.toolCall;
  return (
    message.sender === sessionId &&
    (message.sourceMetadata?.tool?.conversationId ?? sessionId) === sessionId &&
    (launch?.name === "invoke_subagent" || launch?.name === "swarm")
  );
}

/** Reads the launch and report envelopes that ACP omits when a child runs past the prompt. */
export const readAntigravityChildrenAtWork = Effect.fnUntraced(function* (
  input: ChildProfile & {
    readonly nativeTaskIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, string>;
    readonly includeParked?: boolean;
    readonly beforeRestart?: true;
  },
) {
  const { sessionId, nativeTaskIds } = input;
  if (!NATIVE_ID.test(sessionId)) return [];
  return yield* Effect.gen(function* () {
    const {
      visitInbox,
      childIds: listChildIds,
      lastStep,
      readRecord,
      records,
      swarmMembers,
    } = yield* openChildProfile(input);
    const members = yield* swarmMembers();
    const childIds = new Set([
      ...members.keys(),
      ...(yield* listChildIds(sessionId).pipe(Effect.orElseSucceed(() => []))),
    ]);
    if (childIds.size === 0) return [];
    // Filenames are not chronological. Treat an undated report as the latest.
    const reported = new Map<string, number>();
    let stopSecond = 0;
    const parentScan = yield* visitInbox(sessionId, (message) => {
      // A child-specific report can quote a stop notice without stopping its siblings.
      if (isStopNotice(message)) {
        stopSecond = Math.max(stopSecond, Math.floor(messageTime(message, 0) / 1_000) * 1_000);
      }
      // agy reports a child that ended without send_message in a system idle notice.
      const id =
        message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender;
      if (id !== undefined)
        reported.set(id, Math.max(reported.get(id) ?? -Infinity, messageTime(message, Infinity)));
      return false;
    });
    const candidates = new Set(nativeTaskIds);
    const taskForSession = new Map(
      [...(input.childSessionIds ?? [])].map(([task, id]) => [id, task]),
    );
    const atWork = new Map<string, AcpAdapterV2SubagentUpdate>();
    for (const childId of childIds) {
      const member = members.get(childId);
      const parked = member?.state === "parked" || member?.state === "stopped";
      if (parked && (!input.includeParked || candidates.size === 0)) continue;
      // Workers post to the board while still working. Their roster wins over inbox reports.
      const report = member === undefined ? reported.get(childId) : undefined;
      const direct = taskForSession.get(childId);
      if (member !== undefined && direct !== undefined && (parked || member.state === "working")) {
        atWork.set(direct, {
          nativeTaskId: direct,
          childSessionId: childId,
          title: member.name,
          prompt: member.name,
          model: member.model ?? null,
          status: parked ? "idle" : "running",
          result: null,
        });
        continue;
      }
      if (report === Infinity) continue;
      // manage_subagents marks a killed child without a final message.
      const record = yield* readRecord(records(sessionId, "subagents"), childId + ".json").pipe(
        Effect.flatMap(decodeSubagent),
        Effect.option,
      );
      const child = Option.getOrUndefined(record);
      if (
        child?.state === "SUBAGENT_STATE_KILLED" ||
        (child?.conversationId ?? childId) !== childId
      )
        continue;
      // agy leaves stopped children ALIVE. Only an unchanged transcript older than
      // the stop (whole-second timestamps) and no later wake prove they are idle.
      const before = member === undefined && stopSecond > 0 ? yield* lastStep(childId) : undefined;
      const checkStop =
        before?.created_at !== undefined && Date.parse(before.created_at) < stopSecond;
      const launches = new Map<string, typeof Message.Type>();
      let instructed = report === undefined;
      let woken = false;
      const scan = yield* visitInbox(
        childId,
        (message, read) => {
          if (
            checkStop &&
            ((message.priority === HIGH_PRIORITY && !read) ||
              (message.priority !== LOW_PRIORITY && messageTime(message, Infinity) >= stopSecond))
          ) {
            woken = true;
          }
          if (
            message.sender === sessionId &&
            report !== undefined &&
            messageTime(message, -Infinity) > report
          )
            instructed = true;
          const call = message.sourceMetadata?.tool?.toolCall;
          if (
            call?.id.trim() &&
            isChildLaunch(message, sessionId) &&
            (candidates.has(call.id) ||
              (launches.size === 0 &&
                (call.name === "invoke_subagent" || member?.state === "working")))
          ) {
            launches.set(call.id, message);
          }
          return false;
        },
        checkStop ? { receipts: "mark" } : undefined,
      );
      if (!instructed || launches.size === 0) continue;
      if (checkStop && scan === false && !woken) {
        const after = yield* lastStep(childId);
        if (
          after?.step_index === before.step_index &&
          after.type === before.type &&
          after.status === before.status &&
          after.created_at === before.created_at
        )
          continue;
      }
      for (const launchMessage of launches.values()) {
        const launch = launchMessage.sourceMetadata!.tool!.toolCall!;
        if (parked && (!candidates.has(launch.id) || atWork.has(launch.id))) continue;
        // A newly launched child can lack a record. A rediscovered child must
        // have an intact inbox and a live record to join this turn.
        // A launch and detached child record can precede its first state update.
        // Protect it from cancellation without adding it to a live turn's roster.
        const detached = input.beforeRestart && child !== undefined && child.state === undefined;
        if (
          !detached &&
          !candidates.has(launch.id) &&
          (scan === undefined ||
            atWork.size >= MAX_CHILDREN ||
            (member?.state !== "working" &&
              (child?.state !== "SUBAGENT_STATE_ALIVE" || parentScan === undefined)))
        )
          continue;
        const args =
          launch.argumentsJson === undefined
            ? undefined
            : Option.getOrUndefined(decodeArgument(launch.argumentsJson));
        const details = antigravitySubagentInput({
          toolCallId: launch.id,
          status: "completed",
          kind: "other",
          data: { rawInput: args },
        });
        const title =
          member?.name ||
          details.title ||
          child?.subagentDescriptor?.role?.trim() ||
          "Antigravity subagent";
        // One launch can span several children. Keep its transcript keyed to the whole batch.
        const previous = atWork.get(launch.id);
        const model = member?.model ?? details.model ?? null;
        atWork.set(launch.id, {
          nativeTaskId: launch.id,
          childSessionId: previous ? null : childId,
          title,
          prompt: details.prompt || launchMessage.content?.trim() || title,
          model: previous && previous.model !== model ? null : model,
          ...(details.typeName === undefined ? {} : { nativeType: details.typeName }),
          status: parked ? "idle" : "running",
          result: null,
        });
      }
    }
    return [...atWork.values()];
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<AcpAdapterV2SubagentUpdate> => []));
});

const MAX_STEP_DIRECTORIES = 256;
const MAX_STEP_OUTPUT_BYTES = 64 * 1024;
const MAX_CHILD_IMAGES = 12;
const GENERATED_IMAGE = /saved at (\S+\.(?:png|jpe?g|webp|gif))/giu;

/**
 * The pictures one launched child saved, in the order it made them. The child is found by the
 * launch call recorded in its inbox; each `generate_image` step's output names where the picture
 * was saved. Only files inside the parent conversation's own folder count.
 */
export const readAntigravityChildImages = Effect.fnUntraced(function* (input: {
  readonly dataDirectory: string;
  readonly sessionId: string;
  readonly nativeTaskId: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { sessionId, nativeTaskId, fileSystem: fs, path } = input;
  if (!NATIVE_ID.test(sessionId)) return [];
  return yield* Effect.gen(function* () {
    const { root, records, childIds, newestChildren, visitInbox } = yield* openChildProfile(input);
    const inside = (base: string, candidate: string) => {
      const relative = path.relative(base, candidate);
      return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      );
    };
    const managedPath = (base: string, ...parts: ReadonlyArray<string>) =>
      fs.realPath(path.join(base, ...parts)).pipe(
        Effect.filterOrFail(
          (candidate) => inside(base, candidate),
          () => new AntigravityChildWorkReadError({ reason: "outside_data_directory" }),
        ),
      );
    const readSmallFile = (file: string, maxBytes: number) =>
      Effect.gen(function* () {
        const stat = yield* fs.stat(file);
        if (stat.type !== "File" || stat.size > maxBytes) {
          return yield* new AntigravityChildWorkReadError({ reason: "invalid_inbox_file" });
        }
        const bytes = yield* fs.open(file, { flag: "r" }).pipe(
          Effect.flatMap((handle) => handle.readAlloc(maxBytes + 1)),
          Effect.scoped,
        );
        if (Option.isNone(bytes) || bytes.value.length > maxBytes) {
          return yield* new AntigravityChildWorkReadError({ reason: "invalid_inbox_file" });
        }
        return new TextDecoder().decode(bytes.value);
      });
    let child: string | undefined;
    for (const childId of yield* newestChildren(yield* childIds(sessionId))) {
      const match = yield* visitInbox(childId, (message) => {
        const launch = message.sourceMetadata?.tool?.toolCall;
        return (
          message.sender === sessionId &&
          launch?.name === "invoke_subagent" &&
          launch.id === nativeTaskId
        );
      });
      if (match) {
        child = childId;
        break;
      }
    }
    if (child === undefined) return [];
    const steps = yield* managedPath(root, ...records(child, "steps"));
    const stepNames = (yield* fs.readDirectory(steps))
      .filter((name) => /^\d{1,9}$/u.test(name))
      .toSorted((a, b) => Number(a) - Number(b));
    if (stepNames.length > MAX_STEP_DIRECTORIES) return [];
    const artifacts = yield* managedPath(root, "brain", sessionId);
    const images: Array<string> = [];
    for (const step of stepNames) {
      const output = yield* managedPath(steps, step, "output.txt").pipe(
        Effect.flatMap((file) => readSmallFile(file, MAX_STEP_OUTPUT_BYTES)),
        Effect.option,
      );
      if (Option.isNone(output)) continue;
      for (const match of output.value.matchAll(GENERATED_IMAGE)) {
        const saved = yield* fs.realPath(match[1]!).pipe(Effect.option);
        if (Option.isNone(saved) || !inside(artifacts, saved.value)) continue;
        if (!images.includes(saved.value)) images.push(saved.value);
        if (images.length >= MAX_CHILD_IMAGES) return images;
      }
    }
    return images;
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
});

const TranscriptStep = Schema.Struct({
  step_index: Schema.Int,
  model: Schema.optional(Schema.Unknown),
  type: Schema.String,
  status: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  tool_calls: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Unknown) })),
  ),
});
const decodeStep = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptStep));
const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const MAX_TRANSCRIPT_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_BATCH_BYTES = 512 * 1024;
const TRANSCRIPT_BOUNDARIES = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "ERROR_MESSAGE",
]);
const OPEN_STEP_STATUSES = new Set(["PENDING", "RUNNING", "IN_PROGRESS"]);
const FAILED_STEP_STATUSES = new Set(["ERROR", "FAILED", "CANCELED", "CANCELLED"]);

const BACKGROUND_TASK_STARTED = /^Tool is running as a background task with task id: (\S+)$/mu;
const BACKGROUND_TASK_FINISHED = /^Task id "([^"]+)" finished with result:/u;
const BACKGROUND_TASK_CANCELLED =
  /^(?:Created At: .*\nCompleted At: .*\n)*Task "([^"]+)" cancelled\.\s*$/u;

// Only a system message from the task itself can end it. The result may quote other notices.
function finishedBackgroundTask(content: string) {
  const start = content.startsWith("[Message] ") ? 0 : content.indexOf("\n[Message] ") + 1;
  if (start === 0 && !content.startsWith("[Message] ")) return undefined;
  const end = content.indexOf("\n", start);
  const header = content.slice(start, end === -1 ? undefined : end);
  const contentAt = header.indexOf(" content=");
  if (contentAt === -1) return undefined;
  const sender = header
    .slice(0, contentAt)
    .split(" ")
    .find((field) => field.startsWith("sender="))
    ?.slice("sender=".length);
  const taskId = BACKGROUND_TASK_FINISHED.exec(header.slice(contentAt + " content=".length))?.[1];
  return taskId !== undefined && taskId === sender ? taskId : undefined;
}

function workerProgress(text: string, agentStartedAt: number) {
  type Step = typeof TranscriptStep.Type;
  const current = (step: Step) =>
    step.created_at !== undefined && Date.parse(step.created_at) >= agentStartedAt;
  const running = (step: Step) => OPEN_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");
  const tasks = new Set<string>();
  let planner: Step | undefined;
  let lastIndex = -1;
  const results: Step[] = [];
  for (const line of text.split("\n")) {
    const step = Option.getOrUndefined(decodeStep(line));
    if (!step) continue;
    lastIndex = step.step_index;
    if (step.type === "CHECKPOINT") continue;
    if (TRANSCRIPT_BOUNDARIES.has(step.type)) {
      planner = step.type === "PLANNER_RESPONSE" ? step : undefined;
      results.length = 0;
      if (step.type === "SYSTEM_MESSAGE" && step.content) {
        const finished = finishedBackgroundTask(step.content);
        if (finished !== undefined) tasks.delete(finished);
      }
      continue;
    }
    const call = planner?.tool_calls?.[results.length];
    results.push(step);
    if (!step.content) continue;
    if (call?.name === "manage_task") {
      const cancelled = BACKGROUND_TASK_CANCELLED.exec(step.content)?.[1];
      if (cancelled) tasks.delete(cancelled);
    } else if (running(step) && current(step)) {
      // Backgrounded results stay RUNNING forever. The end arrives separately.
      const id = BACKGROUND_TASK_STARTED.exec(step.content)?.[1];
      if (id) tasks.add(id);
    }
  }
  // A previous process's tools died with it. An untimed command only counts as progress.
  const calls = planner?.tool_calls ?? [];
  const recent = planner !== undefined && current(planner);
  const open =
    recent &&
    calls.some(
      (call, i) => call.name !== "swarm_wait" && (results[i] === undefined || running(results[i])),
    );
  const command = calls.some(
    (call, i) => call.name === "run_command" && results[i] !== undefined && running(results[i]),
  );
  return {
    lastIndex,
    open,
    live: tasks.size > 0 || (recent && command),
    untimed: command && planner?.created_at === undefined,
  };
}

/** A working swarm member can advance entirely outside ACP. Even a parked
 * worker can still own a background command in the current process. */
export const readAntigravityPromptBackgroundActivity = Effect.fnUntraced(function* (
  input: ChildProfile & { readonly agentStartedAt: number },
): Effect.fn.Return<AcpPromptBackgroundActivity | undefined> {
  if (!NATIVE_ID.test(input.sessionId)) return undefined;
  const profile = yield* openChildProfile(input).pipe(Effect.option);
  if (Option.isNone(profile)) return undefined;
  const { swarmMembers, readTranscript, readRecord, records } = profile.value;
  const members = yield* swarmMembers();
  if (members.size === 0) return undefined;
  const workers = yield* Effect.forEach(
    [...members],
    ([id, member]) =>
      Effect.gen(function* () {
        if (member.state === "stopped") return undefined;
        const child = yield* readRecord(records(input.sessionId, "subagents"), id + ".json").pipe(
          Effect.flatMap(decodeSubagent),
          Effect.orElseSucceed(() => undefined),
        );
        if (child?.state === "SUBAGENT_STATE_KILLED" || (child?.conversationId ?? id) !== id)
          return undefined;
        const tail = yield* readTranscript(id, MAX_TRANSCRIPT_BYTES);
        return {
          id,
          size: tail?.size ?? 0n,
          ...workerProgress(tail?.text ?? "", input.agentStartedAt),
        };
      }),
    { concurrency: 4 },
  );
  const latest = yield* swarmMembers();
  const progressTokens: string[] = [];
  let holdsDeadline = false;
  for (const worker of workers) {
    if (!worker || latest.get(worker.id)?.state === "stopped") continue;
    const working =
      members.get(worker.id)?.state === "working" || latest.get(worker.id)?.state === "working";
    holdsDeadline ||= worker.live || (working && worker.open);
    if (working || worker.untimed)
      progressTokens.push(`${worker.id}:${worker.size}:${worker.lastIndex}`);
  }
  return holdsDeadline || progressTokens.length > 0 ? { holdsDeadline, progressTokens } : undefined;
});

function transcriptArguments(args: unknown): unknown {
  if (typeof args === "string") return Option.getOrElse(decodeArgument(args), () => args);
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
    ]),
  );
}

function transcriptEntries(contents: string, childId: string) {
  const steps = new Map<number, typeof TranscriptStep.Type>();
  for (const line of contents.split("\n")) {
    const decoded = decodeStep(line);
    if (Option.isSome(decoded) && decoded.value.step_index >= 0) {
      steps.set(decoded.value.step_index, decoded.value);
    }
  }
  const ordered = [...steps.values()].sort((a, b) => a.step_index - b.step_index);
  let model: string | undefined;
  const entries: Array<AcpSubagentTranscriptEntry> = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const step = ordered[index]!;
    const id = `${childId}:${step.step_index}`;
    const createdAt =
      step.created_at === undefined
        ? undefined
        : Option.getOrUndefined(DateTime.make(step.created_at));
    const timing = createdAt === undefined ? {} : { createdAt };
    if (step.type === "ERROR_MESSAGE") {
      const text = (step.error ?? step.content ?? "").trim();
      if (text) entries.push({ kind: "error", id, text: text.slice(0, 4_000), ...timing });
    }
    if (step.type !== "PLANNER_RESPONSE") continue;
    if (typeof step.model === "string" && step.model.trim()) model = step.model.trim();
    const thinking = step.thinking?.trim();
    const reply = step.content?.trim();
    if (thinking)
      entries.push({
        kind: "reasoning",
        id: `${id}:thinking`,
        text: thinking.slice(0, 16_000),
        running: OPEN_STEP_STATUSES.has(step.status?.toUpperCase() ?? ""),
        ...timing,
      });
    if (reply)
      entries.push({
        kind: "assistant",
        id: `${id}:reply`,
        text: reply.slice(0, 32_000),
        ...timing,
      });
    for (const [position, call] of (step.tool_calls ?? []).entries()) {
      while (ordered[index + 1]?.type === "CHECKPOINT") index += 1;
      const next = ordered[index + 1];
      const result = next !== undefined && !TRANSCRIPT_BOUNDARIES.has(next.type) ? next : undefined;
      if (result !== undefined) index += 1;
      const status = result?.status?.toUpperCase() ?? "";
      const output = (result?.error ?? result?.content ?? "")
        .replace(/^(?:(?:Created At|Completed At):[^\n]*\n)+/u, "")
        .trim();
      entries.push({
        kind: "tool",
        id: `${id}:tool:${position}`,
        name: call.name,
        input: sanitizeAntigravityToolPayload(transcriptArguments(call.args)) ?? null,
        output: output.slice(0, 8_000) || null,
        status:
          result === undefined || OPEN_STEP_STATUSES.has(status)
            ? "running"
            : FAILED_STEP_STATUSES.has(status)
              ? "failed"
              : "completed",
        ...timing,
      });
    }
  }
  return { entries, model };
}

/** Loads the bounded tail of each transcript proven to belong to this launch. */
export const readAntigravitySubagentTranscript = Effect.fnUntraced(function* (
  input: ChildProfile & {
    readonly nativeTaskId: string;
    readonly childSessionId: string | null;
    readonly launchCache: AntigravityLaunchCache;
  },
): Effect.fn.Return<{
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly model?: string | null;
}> {
  const { sessionId, nativeTaskId, childSessionId } = input;
  if (!NATIVE_ID.test(sessionId)) return { entries: [] };
  return yield* Effect.gen(function* () {
    const { readTranscript, visitInbox, childIds, newestChildren, swarmMembers } =
      yield* openChildProfile(input);
    const members = yield* swarmMembers();
    const listed = new Set([
      ...members.keys(),
      ...(yield* childIds(sessionId).pipe(Effect.orElseSucceed(() => []))),
    ]);
    const matches: string[] = [];
    for (const child of yield* newestChildren([...listed])) {
      const match = yield* visitInbox(
        child,
        (message) =>
          isChildLaunch(message, sessionId) &&
          message.sourceMetadata?.tool?.toolCall?.id === nativeTaskId,
        { launches: input.launchCache },
      );
      if (match) matches.push(child);
    }
    if (
      matches.length === 0 &&
      childSessionId !== null &&
      childSessionId !== sessionId &&
      NATIVE_ID.test(childSessionId)
    ) {
      matches.push(childSessionId);
    }
    if (matches.length === 0) return { entries: [] };
    const byteCap = Math.min(
      MAX_TRANSCRIPT_BYTES,
      Math.floor(MAX_TRANSCRIPT_BATCH_BYTES / matches.length),
    );
    const entries: AcpSubagentTranscriptEntry[] = [];
    const models = new Set<string>();
    for (const child of matches.sort()) {
      const contents = yield* readTranscript(child, byteCap);
      const transcript = contents && transcriptEntries(contents.text, child);
      if (transcript) entries.push(...transcript.entries);
      // A switch reaches the roster before the worker writes its next reply.
      const model = members.get(child)?.model ?? transcript?.model;
      if (model) models.add(model);
    }
    // A launch can represent a batch. Clear an earlier label when a sibling disagrees.
    const [first] = models;
    return { entries, ...(first === undefined ? {} : { model: models.size === 1 ? first : null }) };
  }).pipe(Effect.orElseSucceed(() => ({ entries: [] })));
});
