import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { compactOverviewDigest, formatOverviewTime } from "@t3tools/client-runtime/overview-digest";
import * as DateTime from "effect/DateTime";

import { overviewStatusUpdate } from "./statusText.ts";

const now = Date.parse("2026-10-18T18:05:00.000Z");
const at = (minutesAgo: number) => DateTime.makeUnsafe(now - minutesAgo * 60_000);

function shell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  const instanceId = ProviderInstanceId.make("claudeAgent");
  return {
    id: threadId,
    projectId: ProjectId.make("project-scratch"),
    title: id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: at(600),
    updatedAt: at(30),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("Overview status", () => {
  it("tells a later question what changed since the last one, and starts over on a new context", () => {
    const row = (id: string, detail: string | null = null) => ({
      shell: shell(id, { title: `Chat ${id}` }),
      at: now,
      detail,
    });
    const digest = (
      minute: number,
      rows: {
        readonly working?: ReadonlyArray<ReturnType<typeof row>>;
        readonly finished?: ReadonlyArray<ReturnType<typeof row>>;
      },
    ) =>
      [
        compactOverviewDigest(
          { working: [], finished: [], stuck: [], ...rows },
          [],
          now + minute * 60_000,
        ),
        "",
        "Previous question: How is it going?",
        // An answer lists chats too, and is no part of the digest.
        "Previous answer: Busy:\n- [Chat gone](t3-thread://v1/gone) still works",
      ].join("\n");
    const later = formatOverviewTime(now + 5 * 60_000);
    const first = digest(0, { working: [row("a", "Running tests"), row("b"), row("c")] });

    assert.include(overviewStatusUpdate(first), "Full snapshot (replaces earlier status)");
    assert.include(overviewStatusUpdate(first), "Previous answer: Busy:");
    assert.strictEqual(
      overviewStatusUpdate(
        digest(5, { working: [row("a", "Running tests"), row("b"), row("c")] }),
        first,
      ),
      `Now ${later}. Finished rows cover the past 3 hours.\nNo chat changes.`,
    );
    assert.strictEqual(
      overviewStatusUpdate(
        digest(5, { working: [row("a", "Running tests")], finished: [row("c")] }),
        first,
      ),
      [
        `Now ${later}. Finished rows cover the past 3 hours.`,
        "No longer listed: t3-thread://v1/b",
        "Changed records (replace by link):",
        `- [Chat c](t3-thread://v1/c) · Finished · ${formatOverviewTime(now)}`,
      ].join("\n"),
    );
  });
});
