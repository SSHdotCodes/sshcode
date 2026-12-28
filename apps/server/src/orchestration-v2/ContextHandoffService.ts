import { fromLinkedChat } from "@t3tools/provider-core/server/linkedPeerText";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import { linkedPeerPrompt } from "./ThreadLinks.ts";
import {
  type ChatAttachment,
  type ChatImageAttachment,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  MAX_HANDOFF_TOKEN_CAP,
  handoffChangedFiles,
  type HandoffFile,
  handoffTokenCapConfig,
  handoffCoverage,
  handoffMessage,
  renderHistory,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { forkRunOrdinals, type ProjectionStoreV2, type HandoffRow } from "./ProjectionStore.ts";
import { cancelledTurnItemWork } from "./RestartBackgroundNote.ts";

/** Whether a restart cut the turn. What the user withdrew before it began is cancelled as well. */
export function cutByRestart(runs: ReadonlyArray<OrchestrationV2Run>) {
  const goneOnWith = new Set(runs.map((run) => run.restartContinuationOfRunId));
  return (run: OrchestrationV2Run) =>
    run.status === "cancelled" && (run.startedAt !== null || goneOnWith.has(run.id));
}

/**
 * The runs whose conversation another provider needs. Failed and interrupted turns count, and so
 * does one a restart cut: the run that goes on with it holds neither its message nor its work.
 * A fork or merge keeps what was in the conversation at its source turn, even after a rewind.
 */
export function conversationRuns(
  runs: ReadonlyArray<OrchestrationV2Run>,
  through?: OrchestrationV2Run,
): ReadonlyArray<OrchestrationV2Run> {
  const wasCut = cutByRestart(runs);
  const inherited = through && forkRunOrdinals(runs, through);
  return runs.filter(
    (run) =>
      (through === undefined || run.ordinal <= through.ordinal) &&
      (run.id === through?.id ||
        run.status === "completed" ||
        run.status === "failed" ||
        run.status === "interrupted" ||
        wasCut(run) ||
        (run.status === "rolled_back" && inherited?.has(run.id))),
  );
}

type HandoffItem =
  | OrchestrationV2TurnItem
  | {
      readonly type: "merged_history";
      readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
    };

/** A fresh session needs the conversation above each fork marker, oldest first.
 * A delta (including a merge back) carries only the chat's own work. */
export const readHandoffHistory = Effect.fnUntraced(function* (
  read: ProjectionStoreV2["Service"]["getThreadRecords"],
  threadId: ThreadId,
  runIds: ReadonlyArray<RunId | null>,
  includeInherited: boolean,
) {
  // A single row can stand for several merged forks. Use each saved transfer, at the
  // turn that took it, never the fork's current contents or a later provider summary.
  const segment = Effect.fnUntraced(function* (id: ThreadId, ids: ReadonlyArray<RunId | null>) {
    const { thread, turnItems, contextHandoffs } = yield* read(
      id,
      ["turnItems", "contextHandoffs"],
      {
        turnItemRunIds: ids,
        mergedIntoRunIds: ids,
      },
    );
    if (contextHandoffs.length === 0) return { thread, turnItems };
    // Keep each merge independent of the turn's first item. That item may have gone
    // missing, or a restart may omit it because the live prompt carries it again.
    const byRun = Map.groupBy(contextHandoffs, (handoff) => handoff.targetRunId);
    const positions = new Map(ids.map((runId, index) => [runId, index]));
    const items: HandoffItem[] = [];
    let next = 0;
    const addMergesThrough = (end: number) => {
      while (next <= end) {
        const runId = ids[next++];
        if (runId == null) continue;
        for (const merge of byRun.get(runId) ?? []) {
          if (merge.history)
            items.push({ type: "merged_history", messages: merge.history.messages });
        }
      }
    };
    for (const item of turnItems) {
      if (item.runId !== null) addMergesThrough(positions.get(item.runId)!);
      items.push(item);
    }
    addMergesThrough(ids.length - 1);
    return { thread, turnItems: items };
  });
  const local = yield* segment(threadId, runIds);
  let fork = local.thread.forkedFrom;
  if (!includeInherited || fork?.type !== "run") return local.turnItems;
  const seen = new Set([threadId]);
  const segments = [local.turnItems];
  while (fork?.type === "run" && !seen.has(fork.threadId)) {
    const parent: ThreadId = fork.threadId;
    const { runId } = fork;
    seen.add(parent);
    // The original may be gone from this computer. The fork still goes on with its own talk.
    const original = yield* read(parent, ["runs"]).pipe(
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(undefined) }),
    );
    const boundary = original?.runs.find((run) => run.id === runId);
    if (!original || !boundary) break;
    const { thread, runs } = original;
    const inherited = conversationRuns(runs, boundary);
    const { turnItems } = yield* segment(parent, [
      ...(thread.historyOrigin === "v1_import" ? [null] : []),
      ...inherited.map((run) => run.id),
    ]);
    segments.push(turnItems);
    fork = thread.forkedFrom;
  }
  return segments.toReversed().flat();
});

type ProviderHistory =
  | ReadonlyArray<HandoffItem>
  | {
      readonly threadId: ThreadId;
      readonly runIds: ReadonlyArray<RunId | null>;
      readonly read: NonNullable<ProjectionStoreV2["Service"]["withHandoffItems"]>;
    };

/** A single conversation can be selected in its database order. Forks and
 * merges first need the original interleaving, including inherited messages. */
export const readProviderSwitchHistory = Effect.fnUntraced(function* (
  store: ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runIds: ReadonlyArray<RunId | null>,
  includeInherited: boolean,
  prefix: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  // A delta can cover just one run in years of history. Keep its run-indexed read.
  if (includeInherited && store.withHandoffItems && prefix.length === 0) {
    const { thread, contextHandoffs } = yield* store.getThreadRecords(
      threadId,
      ["contextHandoffs"],
      { mergedIntoRunIds: runIds },
    );
    if (thread.forkedFrom?.type !== "run" && contextHandoffs.length === 0)
      return { threadId, runIds, read: store.withHandoffItems };
  }
  return [
    ...prefix,
    ...(yield* readHandoffHistory(store.getThreadRecords, threadId, runIds, includeInherited)),
  ];
});

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepare: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<HandoffItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ProviderHistory;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("t3/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

// Pictures, files and pasted text are saved as files the message does not name, so a provider
// that takes the chat over needs their paths.
export function withAttachmentPaths(
  item: OrchestrationV2TurnItem,
  attachmentsDir: string,
): OrchestrationV2TurnItem {
  if (item.type !== "user_message" || item.attachments.length === 0) return item;
  return {
    ...item,
    text: providerMessageTextWithAttachmentPaths({
      text: item.text,
      // Without its source, a captured window's text stays out: the picture shows it.
      attachments: item.attachments.map((attachment): ChatAttachment =>
        attachment.type === "image"
          ? ({ ...attachment, source: undefined } as ChatImageAttachment)
          : attachment,
      ),
      resolveAttachmentPath: (attachment) => resolveAttachmentPath({ attachmentsDir, attachment }),
    }),
  };
}

function handoffMessageReader(attachmentsDir: string, runs?: ReadonlyArray<OrchestrationV2Run>) {
  // Rewinding the source after a fork did not undo those turns in the fork.
  const runStatuses = new Map(
    runs?.filter((run) => run.status !== "rolled_back").map((run) => [run.id, run.status]),
  );
  const messageFor = (item: OrchestrationV2TurnItem | HandoffFile) => {
    const message = handoffMessage(
      item.type === "user_message" ? withAttachmentPaths(item, attachmentsDir) : item,
    );
    return message === null || item.runId === null || !runs
      ? message
      : { ...message, runStatus: runStatuses.get(item.runId) };
  };
  return { messageFor, runStatuses };
}

function indexedHistory(
  threadId: ThreadId,
  rows: readonly HandoffRow[],
  load: (row: HandoffRow) => OrchestrationV2TurnItem,
  attachmentsDir: string,
  runs?: readonly OrchestrationV2Run[],
) {
  const { messageFor, runStatuses } = handoffMessageReader(attachmentsDir, runs);
  const messages: OrchestrationV2HistoricalMessage[] = [];
  const deferred: (HandoffRow | undefined)[] = [];
  const workspaceItems: (OrchestrationV2TurnItem | HandoffFile)[] = [];
  for (const row of rows) {
    if (row.fileName !== null) {
      const file: HandoffFile = {
        type: "file_change",
        fileName: row.fileName,
        id: row.id,
        threadId,
        runId: row.runId,
        providerThreadId: row.providerThreadId,
        status: row.status,
      };
      workspaceItems.push(file);
      messages.push(messageFor(file)!);
    } else if (row.payload !== null) {
      // Whether a withdrawn reply or a notice counts depends on the body.
      const item = load(row);
      workspaceItems.push(item);
      const message = messageFor(item);
      if (message) messages.push(message);
    } else {
      // Priority and source lines only need these fields, even for a linked message.
      deferred[messages.length] = row;
      messages.push({
        threadId,
        runId: row.runId,
        itemId: row.id,
        status: row.status,
        runStatus: row.runId === null ? undefined : runStatuses.get(row.runId),
        kind: row.type,
        ...(row.automated === 1 && { automatedPrompt: true as const }),
        role: row.type === "user_message" ? "user" : "assistant",
        providerThreadId: row.providerThreadId,
        text: "",
      });
    }
  }
  return {
    messages,
    workspace: workspaceOf(workspaceItems),
    materialize(index: number) {
      const row = deferred[index];
      if (row) {
        const message = messageFor(load(row));
        if (!message) throw new Error("A handoff candidate has no message");
        messages[index] = message;
        deferred[index] = undefined;
      }
      return messages[index]!;
    },
  };
}

function handoffMessages(
  items: ReadonlyArray<HandoffItem>,
  attachmentsDir: string,
  runs?: ReadonlyArray<OrchestrationV2Run>,
) {
  const { messageFor } = handoffMessageReader(attachmentsDir, runs);
  const messages: OrchestrationV2HistoricalMessage[] = [];
  const merged = new Set<string>();
  for (const item of items) {
    if (item.type === "merged_history") {
      // A later merge from the same fork can contain all its earlier work.
      for (const message of item.messages) {
        if (merged.has(message.itemId)) continue;
        merged.add(message.itemId);
        messages.push(message);
      }
      continue;
    }
    const message = messageFor(item);
    if (message) messages.push(message);
  }
  return messages;
}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  return `${compacted.slice(0, maxLength - 3)}...`;
}

function summarizeDeltaItem(item: HandoffItem): string | null {
  switch (item.type) {
    case "user_message":
      return item.linkedPeer === undefined && item.senderLabel === undefined
        ? `- User: ${compactText(item.text)}`
        : `- ${linkedPeerPrompt(item.linkedPeer, compactText(item.text), item.senderThreadId ?? item.awaySender?.threadId, item.senderLabel)}`;
    case "notification":
      return item.promptText === undefined ? null : `- User: ${compactText(item.promptText)}`;
    case "assistant_message":
      return turnItemIsWithdrawnReply(item) ? null : `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return item.linkedEdit === undefined ? `- File change: ${item.fileName}` : null;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} ${item.files.length === 1 ? "file" : "files"}`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<HandoffItem>;
}): string {
  const itemLines = input.deltaItems.flatMap((item) => {
    const line = summarizeDeltaItem(item);
    return line === null ? [] : [line];
  });
  return [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
    ...(itemLines.length === 0 ? ["- No user-visible delta items."] : itemLines),
  ].join("\n");
}

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [
          item.linkedPeer === undefined && item.senderLabel === undefined
            ? { label: "User", body: item.text }
            : {
                label: fromLinkedChat(item) ? "Linked agent" : "Agent",
                body: linkedPeerPrompt(
                  item.linkedPeer,
                  item.text,
                  item.senderThreadId ?? item.awaySender?.threadId,
                  item.senderLabel,
                ),
              },
        ];
      case "notification":
        return item.promptText === undefined ? [] : [{ label: "User", body: item.promptText }];
      case "assistant_message":
        return turnItemIsWithdrawnReply(item) ? [] : [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from the previous SSHCode orchestrator. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) continue;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const codeUnitAtStart = section.body.charCodeAt(bodyStart);
    const codeUnitBeforeStart = section.body.charCodeAt(bodyStart - 1);
    if (
      codeUnitAtStart >= 0xdc00 &&
      codeUnitAtStart <= 0xdfff &&
      codeUnitBeforeStart >= 0xd800 &&
      codeUnitBeforeStart <= 0xdbff
    ) {
      bodyStart += 1;
    }
    const bodySuffix = section.body.slice(bodyStart).trimStart();
    if (bodySuffix.length === 0) continue;

    const suffix = `${prefix}${bodySuffix}`;
    selected.unshift(suffix);
    remaining -= suffix.length + 2;
  }
  return [header, ...selected].join("\n\n");
}

/** The record of what a subagent answered, as opposed to history a new session needs. */
export const isSubagentResult = (handoff: OrchestrationV2ContextHandoff) =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

export function providerMessageWithContextHandoff(input: {
  readonly handoff: OrchestrationV2ContextHandoff;
  readonly userText: string;
}): string {
  return providerMessageWithContextHandoffs({
    handoffs: [input.handoff],
    userText: input.userText,
  });
}

function providerMessageWithContextHandoffs(input: {
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly userText: string;
}): string {
  const handoffSections = input.handoffs.flatMap((handoff) => {
    const label =
      handoff.strategy === "fork_delta_summary"
        ? "merge_back / fork_delta_summary"
        : handoff.strategy;
    return [`Context handoff (${label}):`, handoff.summaryText, ""];
  });
  return [...handoffSections, "User message:", input.userText].join("\n");
}

const MAX_PENDING_WORK = 20;

/** What the successor should know about the workspace, from the covered items. */
function workspaceOf(items: ReadonlyArray<OrchestrationV2TurnItem | HandoffFile>) {
  const changedFiles = handoffChangedFiles(items);
  // Settled runs leave background work running: subagents, monitors, background shells.
  const pendingWork = items
    .filter(
      (item) =>
        (item.status === "pending" || item.status === "running" || item.status === "waiting") &&
        (item.type === "subagent" ||
          item.type === "dynamic_tool" ||
          (item.type === "command_execution" && item.monitor === true)),
    )
    .flatMap((item) => {
      const work = item.type === "file_change" ? undefined : cancelledTurnItemWork(item);
      return work === undefined ? [] : [{ kind: work.kind, label: work.label }];
    })
    .slice(-MAX_PENDING_WORK);
  return {
    ...(changedFiles.length === 0 ? {} : { changedFiles }),
    ...(pendingWork.length === 0 ? {} : { pendingWork }),
  };
}

export function selectLegacyImportHistory(input: {
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly threadId: ThreadId;
  readonly budget: number;
}) {
  const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
  return {
    coverage,
    ...selectHistory({
      messages: input.items.flatMap((item) => {
        const message = handoffMessage(item);
        return message === null ? [] : [message];
      }),
      coverage,
      budget: input.budget,
    }),
  };
}

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    // Stored at the largest size a target can take; delivery selects again for the actual target.
    const tokenCap = Option.getOrElse(
      yield* handoffTokenCapConfig.pipe(Effect.orElseSucceed(() => Option.none<number>())),
      () => MAX_HANDOFF_TOKEN_CAP,
    );

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const items = input.items.map((item) => withAttachmentPaths(item, attachmentsDir));
        const selected = selectLegacyImportHistory({ ...input, items, budget: tokenCap });
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(items),
          history: {
            messages: selected.messages,
            coverage: selected.coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepare = Effect.fn("orchestrationV2.contextHandoff.prepare")(function* (input: {
      readonly threadId: ThreadId;
      readonly targetRunId: RunId;
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
    }) {
      const now = yield* DateTime.now;
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: ProviderInstanceId.make("manual"),
          toProviderInstanceId: ProviderInstanceId.make("manual"),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: null,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: "Manual context handoff.",
        createdByProviderInstanceId: null,
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<HandoffItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
        });
        const selected = selectHistory({
          messages: handoffMessages(input.deltaItems, attachmentsDir),
          coverage,
          budget: tokenCap,
        });
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ProviderHistory;
      readonly createdAt: DateTime.Utc;
    }) {
      const prepareError = (cause: unknown) =>
        new ContextHandoffPrepareError({
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: input.fromProviderThreadIds,
          toProviderThreadId: input.toProviderThreadId,
          cause,
        });
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(Effect.mapError(prepareError));
      const coverage = handoffCoverage(input);
      const select = ({
        messages,
        workspace,
        materialize,
      }: {
        messages: OrchestrationV2HistoricalMessage[];
        workspace: ReturnType<typeof workspaceOf>;
        materialize?: (index: number) => OrchestrationV2HistoricalMessage;
      }) => {
        const source = { messages, coverage, materialize };
        const selected = selectHistory({ ...source, budget: tokenCap });
        // The record agents read back keeps the smallest handoff's size; delivery uses history.
        const summary =
          tokenCap <= DEFAULT_HANDOFF_TOKEN_CAP
            ? selected
            : selectHistory({ ...source, budget: DEFAULT_HANDOFF_TOKEN_CAP });
        return { selected, summary, workspace };
      };
      const items = input.items;
      const { selected, summary, workspace } =
        "read" in items
          ? yield* items
              .read(items.threadId, items.runIds, (rows, load) =>
                select(indexedHistory(items.threadId, rows, load, attachmentsDir, input.runs)),
              )
              .pipe(Effect.mapError(prepareError))
          : select({
              messages: handoffMessages(items, attachmentsDir, input.runs),
              workspace: workspaceOf(items.filter((item) => item.type !== "merged_history")),
            });
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: renderHistory(summary.messages, summary.context),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
          ...workspace,
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepare,
      prepareForkDelta,
      prepareProviderHandoff,
    });
  },
);

export const layer: Layer.Layer<
  ContextHandoffServiceV2,
  never,
  IdAllocator.IdAllocatorV2 | ServerConfig.ServerConfig
> = Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
