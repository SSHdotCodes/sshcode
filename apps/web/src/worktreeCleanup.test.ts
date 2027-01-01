import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "./types";
import { makeThreadFixture } from "./test-fixtures";
import {
  formatWorktreePathForDisplay,
  getOrphanedWorktreePathForThread,
  chatDeletionQuestion,
  chatsDeletionQuestion,
  worktreeDeletionQuestion,
} from "./worktreeCleanup";

const localEnvironmentId = EnvironmentId.make("environment-local");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-02-13T00:00:00.000Z",
    updatedAt: "2026-02-13T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("getOrphanedWorktreePathForThread", () => {
  it("returns null when the target thread does not exist", () => {
    const result = getOrphanedWorktreePathForThread([], ThreadId.make("missing-thread"));
    expect(result).toBeNull();
  });

  it("returns null when the target thread has no worktree", () => {
    const threads = [makeThread()];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBeNull();
  });

  it("returns the path when no other thread links to that worktree", () => {
    const threads = [makeThread({ worktreePath: "/tmp/repo/worktrees/feature-a" })];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBe("/tmp/repo/worktrees/feature-a");
  });

  it("returns null when another thread links to the same worktree", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBeNull();
  });

  it("ignores threads linked to different worktrees", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-b",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBe("/tmp/repo/worktrees/feature-a");
  });
});

describe("formatWorktreePathForDisplay", () => {
  it("shows only the last path segment for unix-like paths", () => {
    const result = formatWorktreePathForDisplay(
      "/Users/julius/.t3/worktrees/t3code-mvp/t3code-4e609bb8",
    );
    expect(result).toBe("t3code-4e609bb8");
  });

  it("normalizes windows separators before selecting the final segment", () => {
    const result = formatWorktreePathForDisplay(
      "C:\\Users\\julius\\.t3\\worktrees\\t3code-mvp\\t3code-4e609bb8",
    );
    expect(result).toBe("t3code-4e609bb8");
  });

  it("uses the final segment even when outside ~/.t3/worktrees", () => {
    const result = formatWorktreePathForDisplay("/tmp/custom-worktrees/my-worktree");
    expect(result).toBe("my-worktree");
  });

  it("ignores trailing slashes", () => {
    const result = formatWorktreePathForDisplay("/tmp/custom-worktrees/my-worktree/");
    expect(result).toBe("my-worktree");
  });
});

it("says what deleting a worktree takes along", () => {
  const question = (uncommitted: number | null) =>
    worktreeDeletionQuestion("/worktrees/thread", uncommitted).split("\n").slice(3);
  expect(question(0)).toEqual(["Delete the worktree too?"]);
  expect(question(1)).toEqual([
    "1 file with uncommitted changes is deleted with it.",
    "Delete the worktree too?",
  ]);
  expect(question(3)[0]).toBe("3 files with uncommitted changes are deleted with it.");
  expect(question(null)[0]).toBe("SSHCode could not check it for uncommitted changes.");
});

it("names the commits that are on no branch beside the uncommitted files", () => {
  const question = (uncommitted: number | null, looseCommits?: number) =>
    worktreeDeletionQuestion("/worktrees/thread", uncommitted, looseCommits).split("\n").slice(3);
  expect(question(0, 1)).toEqual([
    "1 commit that is on no branch is lost with it.",
    "Delete the worktree too?",
  ]);
  expect(question(2, 3).slice(0, 2)).toEqual([
    "2 files with uncommitted changes are deleted with it.",
    "3 commits that are on no branch are lost with it.",
  ]);
  expect(question(0, 0)).toEqual(["Delete the worktree too?"]);
});

it("warns when deleting a chat will stop its agent or monitors", () => {
  const chat = makeThread();
  const active = makeThread({
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: chat.modelSelection.instanceId,
      providerName: null,
      lastError: null,
      updatedAt: chat.updatedAt,
    },
  });
  expect(chatDeletionQuestion("Work", active)).toContain("The agent will stop.");
  expect(chatDeletionQuestion("Work", chat)).not.toContain("stop");
  expect(chatsDeletionQuestion(3, [active, active, chat])).toContain("2 agents will stop.");
  expect(
    chatDeletionQuestion("Work", {
      source: {
        longRunningWork: { monitorCount: 2, backgroundTaskCount: 0, runningSubagentCount: 0 },
      },
    }),
  ).toContain("2 monitors will stop.");
});

it("says that unfinished subagents lose their work with the chat", () => {
  const work = (runningSubagentCount: number) => ({
    source: { longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount } },
  });
  const loss = (chat: Parameters<typeof chatDeletionQuestion>[1]) =>
    chatDeletionQuestion("Evening round", chat).split("\n").slice(2);
  expect(loss(null)).toEqual([]);
  expect(loss(work(0))).toEqual([]);
  expect(loss(work(1))).toEqual(["1 subagent is still working. It stops, and its work is lost."]);
  expect(loss(work(11))).toEqual([
    "11 subagents are still working. They stop, and their work is lost.",
  ]);
});

it("names ignored entries separately and says why a protected checkout will stay", () => {
  const losses = { ignoredEntries: [".env", "dist/"], moreIgnored: true };
  expect(worktreeDeletionQuestion("/atlas", 0, 0, losses)).toContain('".env", "dist/" and more');
  const kept = worktreeDeletionQuestion("/atlas", 0, 0, { ...losses, keptPath: ".env" });
  expect(kept.split("\n")).toEqual([
    'The worktree stays, because it contains ".env":',
    "atlas",
    "",
    "Delete this chat?",
  ]);
  const invalid = worktreeDeletionQuestion("/atlas", 0, 0, { ...losses, keptPath: "invalid rule" });
  expect(invalid).not.toContain('contains "invalid rule"');
  expect(invalid).toContain("Settings → Storage");
});

it("warns that work saved only inside an ignored repository will be lost", () => {
  const question = worktreeDeletionQuestion("/atlas", 0, 0, {
    ignoredEntries: ["ignored/"],
    nestedRepositories: { paths: ["ignored/my-repo"], more: false },
  });
  expect(question).toContain('"ignored/"');
  expect(question).toContain('Git repository in "ignored/my-repo"');
  expect(question).toContain("work saved only there");
});
