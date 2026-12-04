import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  isWorkflowLeadThread,
  isWorkflowThread,
  workflowListHiddenKeys,
} from "./workflowVisibility";

const key = (thread: ReturnType<typeof makeThreadShellFixture>) =>
  threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });

describe("workflow list visibility", () => {
  it("lists a run's lead like any chat and hides the agents under it", () => {
    const normal = makeThreadShellFixture({ id: ThreadId.make("chat"), title: "Normal chat" });
    const lead = makeThreadShellFixture({ id: ThreadId.make("lead"), title: "Workflow lead" });
    // Wire provenance is preserved after its bounded run record has been pruned.
    Object.defineProperty(lead.source, "creationSource", { value: "workflows" });
    const child = makeThreadShellFixture({
      id: ThreadId.make("child"),
      title: "Worker",
      lineage: { parentThreadId: lead.id, relationshipToParent: "subagent", rootThreadId: lead.id },
    });
    // An agent Workflows started under the lead, with workflow provenance of its own.
    const agent = makeThreadShellFixture({
      id: ThreadId.make("agent"),
      title: "Agent",
      lineage: { parentThreadId: lead.id, relationshipToParent: "subagent", rootThreadId: lead.id },
    });
    Object.defineProperty(agent.source, "creationSource", { value: "workflows" });
    expect(isWorkflowThread(lead)).toBe(true);
    expect(isWorkflowThread(normal)).toBe(false);
    expect(isWorkflowLeadThread(lead)).toBe(true);
    expect(isWorkflowLeadThread(agent)).toBe(false);
    const hidden = workflowListHiddenKeys([normal, lead, child, agent]);
    expect([...hidden]).toEqual([key(child), key(agent)]);
    expect(hidden.has(key(normal))).toBe(false);
    expect(hidden.has(key(lead))).toBe(false);
  });
});
