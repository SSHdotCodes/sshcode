import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { subagentActivityLine } from "@t3tools/client-runtime/state/subagent-display";
import { deriveThreadRelationshipGraph } from "@t3tools/client-runtime/state/thread-relationships";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createRelatedThreadShellsSelector } from "./relatedThreadShells";

const environmentId = EnvironmentId.make("here");
const threadId = ThreadId.make("lead");

function shell(extra: Record<string, unknown> = {}) {
  const source = {
    id: threadId,
    title: "Lead",
    status: "completed",
    lineage: { parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    modelSelection: { instanceId: "claude", model: "opus" },
    providerInstanceId: "claude",
    ...extra,
  };
  return { environmentId, ...source, source } as unknown as EnvironmentThreadShell;
}

describe("createRelatedThreadShellsSelector", () => {
  const select = () =>
    createRelatedThreadShellsSelector({ environmentId, threadId }, new Set<string>());

  it("keeps the same rows while only a chat's words change", () => {
    const pick = select();
    const before = pick([shell({ replyPreview: "Reading" })]);
    expect(pick([shell({ replyPreview: "Writing" })])).toBe(before);
  });

  it("updates a team search when the last of 100 chats changes its activity", () => {
    const children = Array.from({ length: 100 }, (_, index) =>
      shell({ id: ThreadId.make(`child-${index}`), replyPreview: "Reading" }),
    );
    const pick = createRelatedThreadShellsSelector(
      { environmentId, threadId },
      new Set(children.map((child) => child.id)),
      (child) => subagentActivityLine(child.source),
    );
    const before = pick(children);
    const changeLast = (replyPreview: string) => [
      ...children.slice(0, -1),
      shell({ id: children.at(-1)!.id, replyPreview }),
    ];
    expect(pick(changeLast("Reading "))).toBe(before);
    const matches = pick(changeLast("Testing")).filter((child) =>
      subagentActivityLine(child.source)?.includes("Testing"),
    );
    expect(matches.map((child) => child.id)).toEqual(["child-99"]);
    expect(pick(children)).toEqual(before);
  });

  it("drops every expired retry from the running count after a fresh shell snapshot", () => {
    const pick = select();
    const running = (retry: boolean) => {
      const children = Array.from({ length: 36 }, (_, index) =>
        shell({
          id: ThreadId.make(`child-${index}`),
          lineage: { parentThreadId: threadId, relationshipToParent: "subagent" },
          latestRunId: `run-${index}`,
          status: index < 18 ? "failed" : "completed",
          ...(index < 18 && retry ? { providerRetryAt: "2026-12-21T01:00:00.000Z" } : {}),
        }),
      );
      return deriveThreadRelationshipGraph({
        threads: pick([shell(), ...children]).map((row) => row.source),
        around: threadId,
        projection: null,
      }).edges.filter((edge) => edge.status === "running").length;
    };
    expect(running(true)).toBe(18);
    expect(running(false)).toBe(0);
    expect(running(true)).toBe(18);
  });

  it("reports the chat's own subagents switch", () => {
    const pick = select();
    pick([shell()]);
    expect(pick([shell({ subagentsEnabled: false })])[0]?.source.subagentsEnabled).toBe(false);
  });
});
