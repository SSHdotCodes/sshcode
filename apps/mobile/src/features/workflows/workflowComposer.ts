import {
  type OrchestrationMessageContext,
  type WorkflowContextRecord,
  type WorkflowDefinition,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

export function workflowComposerRecord(
  workflow: Pick<WorkflowDefinition, "id" | "name">,
): WorkflowContextRecord {
  return {
    version: 1,
    kind: "workflow",
    contextId: toKindScopedComposerContextId("workflow", workflow.id),
    label: sanitizeComposerContextLabel(workflow.name, "workflow"),
    workflowId: workflow.id,
  };
}

/** Removing the chip removes the intent, even before draft-context cleanup runs. */
export function selectedComposerWorkflow(text: string, context?: OrchestrationMessageContext) {
  const references = new Set(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  return (
    context?.records.find(
      (record): record is WorkflowContextRecord =>
        record.kind === "workflow" && references.has(record.contextId),
    ) ?? null
  );
}

export function workflowComposerTask(text: string, record: WorkflowContextRecord) {
  return replaceComposerContextReferences(text, (reference) =>
    reference.contextId === record.contextId ? "" : reference.source,
  ).trim();
}

/** `@` and `/workflow` suggestions: workflows whose name has every typed word, newest first. */
export function matchComposerWorkflows(
  workflows: ReadonlyArray<WorkflowDefinition>,
  query: string,
): WorkflowDefinition[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  return (
    workflows
      .filter((workflow) => words.every((word) => workflow.name.toLowerCase().includes(word)))
      // `filter` returned a new array; Hermes has no `toSorted`.
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  );
}

export function composerWorkflowDescription(workflow: WorkflowDefinition) {
  const agents = workflow.nodes.filter((node) => node.kind === "agent").length;
  return `Workflow · ${agents} ${agents === 1 ? "agent" : "agents"}`;
}
