import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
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

  it("reports the chat's own subagents switch", () => {
    const pick = select();
    pick([shell()]);
    expect(pick([shell({ subagentsEnabled: false })])[0]?.source.subagentsEnabled).toBe(false);
  });
});
