import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveMessageRewindPlan,
  deriveThreadCheckpointSummaries,
  sameMessageRewindPlan,
} from "./threadCheckpoints.ts";

function checkpoint(
  run: string,
  overrides: Partial<OrchestrationV2Checkpoint> = {},
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(`checkpoint-${run}`),
    threadId: ThreadId.make("thread"),
    scopeId: CheckpointScopeId.make("scope"),
    runId: RunId.make(run),
    nodeId: NodeId.make(`node-${run}`),
    parentCheckpointId: null,
    ordinalWithinScope: 1,
    appRunOrdinal: 1,
    ref: CheckpointRef.make(`ref-${run}`),
    status: "ready",
    files: [],
    capturedAt: DateTime.makeUnsafe("2026-10-26T09:30:00.123+11:00"),
    ...overrides,
  };
}

function message(
  run: string,
  id: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId: ThreadId.make("thread"),
    runId: RunId.make(run),
    nodeId: null,
    role: "assistant",
    text: "Answer",
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: DateTime.makeUnsafe("2026-10-26T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-10-26T00:00:00.000Z"),
    ...overrides,
  };
}

describe("deriveThreadCheckpointSummaries", () => {
  it("preserves checkpoint order, status, file references and ISO dates while filtering null keys", () => {
    const files = Object.freeze([
      { path: "src/one.ts", kind: "modified", additions: 10, deletions: 2 },
    ]);
    const eligible = ["stale", "error", "missing", "ready"].map((status, index) =>
      checkpoint(`run-${index}`, {
        status: status as OrchestrationV2Checkpoint["status"],
        appRunOrdinal: 4 - index,
        files,
      }),
    );
    const checkpoints = Object.freeze([
      checkpoint("no-ordinal", { appRunOrdinal: null }),
      ...eligible.slice(0, 2),
      checkpoint("no-run", { runId: null }),
      ...eligible.slice(2),
    ]);
    const summaries = deriveThreadCheckpointSummaries({ checkpoints, messages: [] });

    expect(summaries).toEqual(
      eligible.map((entry) => ({
        checkpointId: entry.id,
        scopeId: entry.scopeId,
        runId: entry.runId,
        checkpointTurnCount: entry.appRunOrdinal,
        checkpointRef: entry.ref,
        status: entry.status,
        files,
        assistantMessageId: null,
        completedAt: "2026-10-25T22:30:00.123Z",
      })),
    );
    for (const summary of summaries) expect(summary.files).toBe(files);
  });

  it("selects the last assistant in array order across interleaved runs and duplicate checkpoints", () => {
    const newer = DateTime.makeUnsafe("2026-10-26T01:00:00.000Z");
    const messages = Object.freeze([
      message("a", "newer-timestamp", { createdAt: newer, updatedAt: newer }),
      message("b", "b-first"),
      message("a", "last-in-array"),
      message("b", "b-last"),
      message("a", "user-tail", { role: "user" }),
      message("a", "system-tail", { role: "system" }),
      message("a", "unscoped-tail", { runId: null }),
    ]);
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("b"), checkpoint("a"), checkpoint("b", { appRunOrdinal: 3 })],
      messages,
    });

    expect(summaries.map((summary) => summary.assistantMessageId)).toEqual([
      "b-last",
      "last-in-array",
      "b-last",
    ]);
    expect(messages.map((entry) => entry.id)).toEqual([
      "newer-timestamp",
      "b-first",
      "last-in-array",
      "b-last",
      "user-tail",
      "system-tail",
      "unscoped-tail",
    ]);
  });

  it("finds the last answer of a turn that only has rows, loaded with an earlier page", () => {
    const answer = (runId: string, messageId: string) =>
      ({ item: { type: "assistant_message", runId, messageId } }) as never;
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("older"), checkpoint("recent"), checkpoint("silent")],
      messages: [message("recent", "recent-last")],
      visibleTurnItems: [
        answer("older", "older-first"),
        answer("older", "older-last"),
        { item: { type: "command_execution", runId: "older" } } as never,
        answer("recent", "recent-row"),
      ],
    });
    expect(summaries.map((summary) => summary.assistantMessageId)).toEqual([
      "older-last",
      "recent-last",
      null,
    ]);
  });

  it("returns null for absent runs and runs containing only user or system messages", () => {
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("absent"), checkpoint("user-only"), checkpoint("system-only")],
      messages: [
        message("other", "other-assistant"),
        message("user-only", "user", { role: "user" }),
        message("system-only", "system", { role: "system" }),
      ],
    });
    expect(summaries.map((summary) => summary.assistantMessageId)).toEqual([null, null, null]);
  });

  it.each([null, undefined])("does not fall back past a last assistant with ID %s", (id) => {
    const { id: _id, ...withoutId } = message("a", "last");
    // Preserve the runtime fallback even for legacy objects outside the decoded schema.
    const last = (
      id === undefined ? withoutId : { ...withoutId, id }
    ) as OrchestrationV2ConversationMessage;
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("a"), checkpoint("a")],
      messages: [message("a", "earlier-valid-id"), last],
    });
    expect(summaries.map((summary) => summary.assistantMessageId)).toEqual([null, null]);
  });

  it.each([
    { checkpoints: [] },
    {
      checkpoints: [
        checkpoint("no-ordinal", { appRunOrdinal: null }),
        checkpoint("no-run", { runId: null }),
      ],
    },
  ])("does not read messages with no eligible checkpoints: %j", ({ checkpoints }) => {
    expect(
      deriveThreadCheckpointSummaries({
        checkpoints,
        get messages(): ReadonlyArray<OrchestrationV2ConversationMessage> {
          throw new Error("Ineligible checkpoints must not read message history");
        },
      }),
    ).toEqual([]);
  });

  it("rebuilds associations for message and checkpoint replacements without retaining stale IDs", () => {
    const original = message("a", "original");
    const checkpoints = [checkpoint("a")];
    const first = deriveThreadCheckpointSummaries({ checkpoints, messages: [original] });
    expect(first[0]?.assistantMessageId).toBe("original");
    expect(
      deriveThreadCheckpointSummaries({
        checkpoints,
        messages: [original, message("a", "replacement")],
      })[0]?.assistantMessageId,
    ).toBe("replacement");
    expect(
      deriveThreadCheckpointSummaries({ checkpoints, messages: [] })[0]?.assistantMessageId,
    ).toBeNull();
    expect(
      deriveThreadCheckpointSummaries({
        checkpoints: [checkpoint("b")],
        messages: [original, message("b", "new-checkpoint")],
      })[0]?.assistantMessageId,
    ).toBe("new-checkpoint");
    expect(first[0]?.assistantMessageId).toBe("original");
  });

  it("stops at the newest requested assistant when only tail checkpoints are needed", () => {
    const history = Array.from({ length: 1_000 }, (_, index) => ({
      ...message(`old-${index}`, `old-${index}`),
      get runId(): RunId {
        throw new Error("Tail checkpoints must not traverse older history");
      },
    }));
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("latest"), checkpoint("latest")],
      messages: [...history, message("latest", "latest-answer")],
    });
    expect(summaries.map((summary) => summary.assistantMessageId)).toEqual([
      "latest-answer",
      "latest-answer",
    ]);
  });

  it("does not index assistant IDs from unrelated runs", () => {
    const unrelated = Array.from({ length: 1_000 }, (_, index) => ({
      ...message(`other-${index}`, `other-${index}`),
      get id(): MessageId {
        throw new Error("Unrequested runs must not be indexed");
      },
    }));
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("requested")],
      messages: [message("requested", "requested-answer"), ...unrelated],
    });
    expect(summaries[0]?.assistantMessageId).toBe("requested-answer");
  });

  it.each([20, 100, 1_000])(
    "visits message run metadata at most once for %i eligible checkpoints",
    (count) => {
      let metadataVisits = 0;
      const messages = Array.from({ length: count }, (_, index) => [
        message(`run-${index}`, `user-${index}`, { role: "user" }),
        message(`run-${index}`, `assistant-${index}`),
      ])
        .flat()
        .concat(message("active-run", "active-assistant"))
        .map((entry) => ({
          ...entry,
          get runId() {
            metadataVisits++;
            return entry.runId;
          },
          get text(): string {
            throw new Error("Checkpoint summaries must not read message bodies");
          },
        }));
      const summaries = deriveThreadCheckpointSummaries({
        checkpoints: Array.from({ length: count }, (_, index) => checkpoint(`run-${index}`)),
        messages,
      });

      expect(summaries.map((summary) => summary.assistantMessageId)).toEqual(
        Array.from({ length: count }, (_, index) => `assistant-${index}`),
      );
      expect(metadataVisits).toBeLessThanOrEqual(messages.length);
    },
  );
});

describe("deriveMessageRewindPlan", () => {
  const baseline = (status: OrchestrationV2Checkpoint["status"]) =>
    checkpoint("baseline", { runId: null, ordinalWithinScope: 0, appRunOrdinal: null, status });
  const run = (id: string, ordinal: number, status: string) =>
    ({ id: RunId.make(id), ordinal, status }) as never;
  const projection = (input: {
    readonly status: OrchestrationV2Checkpoint["status"];
    readonly runStatus?: string;
    readonly files?: OrchestrationV2Checkpoint["files"];
    readonly itemType?: string;
    readonly laterRunStatus?: string;
    readonly rollbackStartsNewSession?: boolean;
    readonly worktreePath?: string | null;
  }) => ({
    thread: {
      activeProviderThreadId: "provider-thread",
      worktreePath: input.worktreePath === undefined ? "/worktrees/chat" : input.worktreePath,
    } as never,
    providerThreads: [{ id: "provider-thread", providerSessionId: "session" }] as never,
    providerSessions: [
      {
        id: "session",
        capabilities: {
          threads:
            input.rollbackStartsNewSession === undefined
              ? {}
              : { rollbackStartsNewSession: input.rollbackStartsNewSession },
        },
      },
    ] as never,
    runs: [
      run("run-1", 1, input.runStatus ?? "completed"),
      ...(input.laterRunStatus === undefined ? [] : [run("run-2", 2, input.laterRunStatus)]),
    ],
    checkpoints: [
      baseline(input.status),
      checkpoint("run-1", { status: input.status, files: input.files ?? [] }),
    ],
    turnItems: (input.itemType === undefined
      ? []
      : [{ type: input.itemType, runId: RunId.make("run-1") }]) as never,
    visibleTurnItems: [],
  });
  const plan = (input: Parameters<typeof projection>[0]) =>
    deriveMessageRewindPlan(projection(input), RunId.make("run-1"));

  it("keeps the file choice when git checkpoints exist", () => {
    expect(plan({ status: "ready" })).toEqual({
      turnCount: 0,
      throughRunOrdinal: 1,
      canRestoreFiles: true,
      stoppedLatestRun: false,
      startsNewSession: false,
      skipConfirmation: false,
    });
  });

  it("goes back past runs an earlier rewind took out and messages that never ran", () => {
    const again = (gone: ReadonlyArray<unknown>, status: OrchestrationV2Checkpoint["status"]) => {
      const base = projection({ status });
      const source = 2 + gone.length;
      return deriveMessageRewindPlan(
        {
          ...base,
          runs: [...base.runs, ...(gone as never[]), run("resent", source, "completed")],
          checkpoints: [
            ...base.checkpoints,
            checkpoint("run-2", {
              appRunOrdinal: 2,
              status: status === "ready" ? "stale" : status,
            }),
            checkpoint("resent", { appRunOrdinal: source, status }),
          ],
        },
        RunId.make("resent"),
      );
    };
    const removed = { ...(run("removed", 3, "cancelled") as object), startedAt: null };
    for (const status of ["ready", "missing"] as const) {
      expect(again([run("run-2", 2, "rolled_back"), removed], status)).toMatchObject({
        turnCount: 1,
        canRestoreFiles: false,
      });
    }
    // A run that did start stays in the way: the chat shows it, and going past it would drop it.
    const stopped = { ...(run("run-2", 2, "cancelled") as object), startedAt: "earlier" };
    expect(again([stopped], "ready")).toBeNull();
  });

  it("restores the files saved before a message that replaced a rewound one", () => {
    const base = projection({ status: "ready" });
    expect(
      deriveMessageRewindPlan(
        {
          ...base,
          runs: [...base.runs, run("run-2", 2, "rolled_back"), run("resent", 3, "completed")],
          checkpoints: [
            ...base.checkpoints,
            checkpoint("before-resent", { runId: null, ordinalWithinScope: 2, appRunOrdinal: 2 }),
            checkpoint("resent", { ordinalWithinScope: 3, appRunOrdinal: 3 }),
          ],
        },
        RunId.make("resent"),
      ),
    ).toMatchObject({ turnCount: 2, canRestoreFiles: true });
  });

  it("rewinds only the conversation in the project's own folder", () => {
    expect(plan({ status: "ready", worktreePath: null })?.canRestoreFiles).toBe(false);
  });

  it("rewinds only the conversation when checkpoints are missing", () => {
    expect(plan({ status: "missing" })).toEqual({
      turnCount: 0,
      throughRunOrdinal: 1,
      canRestoreFiles: false,
      stoppedLatestRun: false,
      startsNewSession: false,
      skipConfirmation: false,
    });
  });

  it("is another plan once a later message has run, but not while one waits", () => {
    const first = plan({ status: "ready" });
    const later = plan({ status: "ready", laterRunStatus: "completed" });
    expect(later).toMatchObject({ turnCount: 0, throughRunOrdinal: 2 });
    expect(sameMessageRewindPlan(first, later)).toBe(false);
    const waiting = plan({ status: "ready", laterRunStatus: "queued" });
    expect(sameMessageRewindPlan(first, waiting)).toBe(true);
  });

  it("refuses checkpoints that cannot be rewound", () => {
    expect(plan({ status: "stale" })).toBeNull();
    expect(plan({ status: "error" })).toBeNull();
  });

  it("skips confirmation for the latest stopped run that changed no files", () => {
    expect(plan({ status: "missing", runStatus: "interrupted" })?.skipConfirmation).toBe(true);
    expect(plan({ status: "ready", runStatus: "interrupted" })?.skipConfirmation).toBe(true);
    expect(
      plan({ status: "missing", runStatus: "interrupted", laterRunStatus: "rolled_back" })
        ?.skipConfirmation,
    ).toBe(true);
  });

  it("never skips confirmation when the rewind starts a new provider session", () => {
    for (const status of ["ready", "missing"] as const) {
      expect(
        plan({ status, runStatus: "interrupted", rollbackStartsNewSession: true }),
      ).toMatchObject({ stoppedLatestRun: true, startsNewSession: true, skipConfirmation: false });
    }
    expect(
      plan({ status: "missing", runStatus: "interrupted", rollbackStartsNewSession: false }),
    ).toMatchObject({ startsNewSession: false, skipConfirmation: true });
  });

  it("confirms when the stopped run may have changed files or is not the latest", () => {
    const files = [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }];
    expect(plan({ status: "ready", runStatus: "interrupted", files })).toMatchObject({
      stoppedLatestRun: true,
      skipConfirmation: false,
    });
    for (const itemType of ["file_change", "command_execution"]) {
      expect(
        plan({ status: "missing", runStatus: "interrupted", itemType })?.skipConfirmation,
      ).toBe(false);
    }
    expect(
      plan({ status: "missing", runStatus: "interrupted", laterRunStatus: "completed" }),
    ).toMatchObject({ stoppedLatestRun: false, skipConfirmation: false });
  });
});
