import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelComparison,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { chatNeedsYou, resolveChatStatus } from "./chatOrder.ts";
import {
  comparisonMemberStatus,
  comparisonRowRef,
  comparisonSelectionError,
  comparisonThreadInput,
  groupComparisonThreads,
  sendComparisonFollowUp,
} from "./modelComparison.ts";
import { presentThreadShell } from "./models.ts";

const selection = (model: string, instance = "account") => ({
  instanceId: ProviderInstanceId.make(instance),
  model,
});
const ids = [ThreadId.make("a"), ThreadId.make("b"), ThreadId.make("c")];
const group: ModelComparison = { id: "comparison", title: "Build a tool", threadIds: ids };
const now = "2026-10-26T12:00:00.000Z";
function shell(
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  environment = "mac",
) {
  const date = DateTime.makeUnsafe(now);
  return presentThreadShell(EnvironmentId.make(environment), {
    id,
    projectId: ProjectId.make("folder"),
    title: "Build a tool",
    providerInstanceId: selection("x").instanceId,
    modelSelection: selection("x"),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: date,
    updatedAt: date,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    comparison: group,
    ...overrides,
  });
}

describe("comparison selection", () => {
  it("accepts 2–4 distinct models from any instances", () => {
    for (const count of [2, 3, 4])
      expect(
        comparisonSelectionError(
          Array.from({ length: count }, (_, i) => selection(`live-${i}`, `account-${i}`)),
        ),
      ).toBeNull();
    for (const count of [0, 1, 5])
      expect(
        comparisonSelectionError(Array.from({ length: count }, (_, i) => selection(`live-${i}`))),
      ).toContain("two to four");
    expect(comparisonSelectionError([selection("x"), selection("x")])).toContain("different");
    expect(comparisonSelectionError([selection("x", "one"), selection("x", "two")])).toBeNull();
  });
});

it("creates regular chats with identical content, modes and folder, preserving each model's options", () => {
  const message = {
    messageId: MessageId.make("message"),
    role: "user" as const,
    text: "Build a tool",
    context: { version: 1 as const, records: [] },
    attachments: [
      {
        type: "image" as const,
        id: "image",
        name: "design.png",
        mimeType: "image/png",
        sizeBytes: 10,
        url: "/attachments/image.png",
      },
    ],
  };
  const turns = [
    selection("default"),
    { ...selection("custom", "other-account"), options: [{ id: "effort", value: "high" }] },
  ].map((modelSelection, index) =>
    comparisonThreadInput({
      projectId: ProjectId.make("folder"),
      workspaceRoot: "/repo",
      title: "Build a tool",
      isGitRepo: true,
      baseBranch: "main",
      turn: {
        threadId: ids[index]!,
        message,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: now,
      },
    }),
  );
  expect(turns.map((turn) => turn.message)).toEqual([message, message]);
  expect(turns[0]?.modelSelection?.options).toBeUndefined();
  expect(turns[1]?.modelSelection?.options).toEqual([{ id: "effort", value: "high" }]);
  expect(new Set(turns.map((turn) => turn.threadId)).size).toBe(2);
  for (const turn of turns)
    expect(turn.bootstrap).toMatchObject({
      createThread: {
        projectId: "folder",
        runtimeMode: "full-access",
        interactionMode: "default",
        worktreePath: null,
      },
      prepareWorktree: { projectCwd: "/repo", baseBranch: "main", requireWorktree: true },
    });
  const local = comparisonThreadInput({
    projectId: ProjectId.make("folder"),
    workspaceRoot: "/folder",
    title: "Tool",
    isGitRepo: false,
    baseBranch: null,
    turn: turns[0]!,
  });
  expect(local.bootstrap?.prepareWorktree).toBeUndefined();
  expect(local.bootstrap?.createThread?.projectId).toBe("folder");
  expect(() =>
    comparisonThreadInput({
      projectId: ProjectId.make("folder"),
      workspaceRoot: "/repo",
      title: "Tool",
      isGitRepo: true,
      baseBranch: null,
      turn: turns[0]!,
    }),
  ).toThrow("base branch");
});

it("groups only members of the same environment and combines their status", () => {
  const a = shell(ids[0]!);
  const b = { ...shell(ids[1]!), hasPendingUserInput: true };
  const c = {
    ...shell(ids[2]!),
    runtime: {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: selection("x").instanceId,
      providerName: null,
      lastError: null,
      updatedAt: now,
    },
  };
  const grouped = groupComparisonThreads([c, b, a, shell(ids[0]!, {}, "other-mac")]);
  expect(grouped).toHaveLength(2);
  expect(grouped[0]).toMatchObject({
    id: "a",
    title: "Compare: Build a tool",
    hasPendingUserInput: true,
    runtime: { status: "running" },
  });
  expect(grouped[1]?.environmentId).toBe("other-mac");
  expect(groupComparisonThreads(grouped)).toEqual(grouped);
});

it("keeps settled members reachable and returns normal rows when membership ends", () => {
  const rows = [
    shell(ids[0]!),
    shell(ids[1]!, { settledAt: DateTime.makeUnsafe(now), settledOverride: "settled" }),
  ];
  expect(groupComparisonThreads(rows)).toHaveLength(2);
  const ended = rows.map((row) => ({ ...row, source: { ...row.source, comparison: null } }));
  expect(groupComparisonThreads(ended)).toEqual(ended);
});

it("finds the row of a compared chat: the comparison's, or its own once settled", () => {
  const rows = groupComparisonThreads([
    shell(ids[0]!, { settledAt: DateTime.makeUnsafe(now), settledOverride: "settled" }),
    shell(ids[1]!),
    shell(ids[2]!),
  ]);
  const at = (threadId: ThreadId, environment = "mac") =>
    comparisonRowRef(rows, { environmentId: EnvironmentId.make(environment), threadId }).threadId;
  expect(rows.map((thread) => thread.id)).toEqual(["a", "b"]);
  expect([at(ids[0]!), at(ids[1]!), at(ids[2]!)]).toEqual(["a", "b", "b"]);
  expect(at(ids[2]!, "tower")).toBe("c");
});

it("sends a follow-up to every member once and retains individual failures for a safe retry", async () => {
  const sent: string[] = [];
  const results = await sendComparisonFollowUp(["a", "b", "c"], async (id) => {
    sent.push(id);
    if (id === "b") throw new Error("offline");
  });
  expect(sent).toEqual(["a", "b", "c"]);
  expect(results).toEqual([
    { member: "a", error: null },
    { member: "b", error: "offline" },
    { member: "c", error: null },
  ]);
  await sendComparisonFollowUp(
    results.filter((result) => result.error).map((result) => result.member),
    async (id) => {
      sent.push(id);
    },
  );
  expect(sent).toEqual(["a", "b", "c", "b"]);
});

it("surfaces a failed member even after its runtime parks at idle", () => {
  const failed = shell(ids[1]!, { latestRunId: RunId.make("failed-run"), status: "failed" });
  const grouped = groupComparisonThreads([shell(ids[0]!), { ...failed, runtime: null }]);
  expect(grouped[0]?.latestRun?.status).toBe("failed");
});

it("shows a comparison as waiting while a later member waits for its subagents", () => {
  const done = shell(ids[0]!, { latestRunId: RunId.make("done-run"), status: "completed" });
  const waiting = shell(ids[1]!, {
    latestRunId: RunId.make("waiting-run"),
    status: "completed",
    pendingBackgroundTasks: [{ taskId: "subagent", kind: "subagent" }],
  });
  expect(resolveChatStatus(waiting)).toBe("waiting");
  expect(comparisonMemberStatus(waiting)).toBe("Waiting");
  expect(resolveChatStatus(groupComparisonThreads([done, waiting])[0]!)).toBe("waiting");
  const failed = shell(ids[2]!, { latestRunId: RunId.make("failed-run"), status: "failed" });
  expect(resolveChatStatus(groupComparisonThreads([done, waiting, failed])[0]!)).toBe("failed");
});

it("asks for the user about a failed member only until that chat was opened", () => {
  const at = (minutes: number) =>
    DateTime.makeUnsafe(Date.parse(now) + minutes * 60_000) as DateTime.Utc;
  const ended = (index: number, status: "completed" | "failed", completed: number, seen: number) =>
    shell(ids[index]!, {
      latestRunId: RunId.make(`run-${index}`),
      status,
      latestRunRequestedAt: at(0),
      latestRunCompletedAt: at(completed),
      updatedAt: at(completed),
      lastVisitedAt: at(seen),
    });
  const needsYou = (...members: Parameters<typeof groupComparisonThreads>[0]) =>
    chatNeedsYou(groupComparisonThreads(members)[0]!, undefined, Date.parse(now) + 20 * 60_000);
  // Opening a comparison marks each chat as seen up to its own last change.
  expect(needsYou(ended(0, "completed", 1, 1), ended(1, "failed", 5, 5))).toBe(false);
  expect(needsYou(ended(0, "completed", 1, 9), ended(1, "failed", 5, 2))).toBe(true);
  // A failure already seen does not hide one that nobody has seen.
  expect(needsYou(ended(0, "failed", 1, 1), ended(1, "failed", 5, 2))).toBe(true);
});

it("keeps a comparison's row while only other chats change", () => {
  const first = shell(ids[0]!);
  const second = shell(ids[1]!);
  const other = shell(ids[0]!, { comparison: null }, "other-mac");
  const [row] = groupComparisonThreads([first, second, other]);
  expect(groupComparisonThreads([{ ...other }, first, second])[1]).toBe(row);
  // A change in any member still arrives.
  const asking = { ...second, hasPendingApprovals: true };
  expect(groupComparisonThreads([first, asking, other])[0]?.hasPendingApprovals).toBe(true);
  expect(groupComparisonThreads([first, second, other])[0]?.hasPendingApprovals).toBe(false);
});

it("says in a word what each compared chat is doing", () => {
  const member = shell(ids[0]!);
  const runtime = { status: "running", activeRunId: null } as unknown as NonNullable<
    typeof member.runtime
  >;
  const run = { status: "completed" } as NonNullable<typeof member.latestRun>;
  const word = (overrides: Partial<typeof member>) =>
    comparisonMemberStatus({ ...member, runtime: null, latestRun: null, ...overrides });
  expect(word({})).toBe("Ready");
  expect(word({ runtime })).toBe("Working");
  // Its files are being saved: every turn ends through this state, and the chat list says Working.
  const saving = { ...runtime, status: "waiting" } as typeof runtime;
  expect(word({ runtime: saving })).toBe("Working");
  expect(word({ runtime, hasPendingApprovals: true })).toBe("Needs you");
  expect(word({ runtime: { ...runtime, status: "completed" }, latestRun: run })).toBe("Done");
  // Its reply ended, but subagents or other background work will wake it.
  expect(word({ runtime: { ...runtime, status: "idle" }, latestRun: run })).toBe("Waiting");
  expect(
    word({
      runtime: { ...runtime, status: "idle", waitingOnBackgroundWork: true },
      latestRun: run,
    }),
  ).toBe("Waiting");
  expect(word({ latestRun: { ...run, status: "interrupted" } })).toBe("Stopped");
  const failed = { ...runtime, status: "failed" } as typeof runtime;
  expect(word({ runtime: failed })).toBe("Failed");
  expect(word({ runtime: { ...failed, retryAt: "2026-12-24T20:00:00.000Z" } })).toBe("Working");
});
