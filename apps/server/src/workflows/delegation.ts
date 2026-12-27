import { isReasoningOptionId } from "@t3tools/shared/model";
import { titleFromText } from "@t3tools/shared/secretText";
import type {
  ModelSelection,
  OrchestratorMcpDelegateTaskInput,
  WorkflowRun,
  WorkflowAgentNode,
  WorkflowRunAgent,
  WorkflowNodeId,
} from "@t3tools/contracts";
import { compactWorkflowPlan, workflowChildren, workflowLabelKey } from "@t3tools/shared/workflows";

/** What one box hands to the next, over all agents before it. */
const PRECEDING_RESULTS_CHARS = 16_000;
/** Delimiters that mark a title prefix as addressing a sibling box rather than starting prose. */
const CROSS_MODEL_LABEL_END = /^\s*(?:[:：\-–—/|([#（【「]|$)/;

/**
 * The results a box starts from, each under its agent's title. Together they stay short: a long
 * one is cut so that every agent's result is there, and says where the whole of it is.
 */
export function precedingResults(
  agents: ReadonlyArray<Pick<WorkflowRunAgent, "threadId" | "title">>,
  results: ReadonlyMap<WorkflowRunAgent["threadId"], string>,
): string | undefined {
  if (agents.length === 0) return undefined;
  // Short results leave their share to the long ones.
  let left = PRECEDING_RESULTS_CHARS;
  const share = new Map<WorkflowRunAgent["threadId"], number>();
  const bySize = [...agents].sort(
    (a, b) => (results.get(a.threadId)?.length ?? 0) - (results.get(b.threadId)?.length ?? 0),
  );
  for (const [index, { threadId }] of bySize.entries()) {
    const size = Math.min(
      results.get(threadId)?.length ?? 0,
      Math.floor(left / (bySize.length - index)),
    );
    share.set(threadId, size);
    left -= size;
  }
  return [
    "Preceding results:",
    ...agents.map(({ threadId, title }) => {
      const result = results.get(threadId);
      if (!result) return `${title}: read thread ${threadId}.`;
      const size = share.get(threadId)!;
      return result.length <= size
        ? `${title}:\n${result}`
        : `${title} (first ${size} of ${result.length} characters; the rest is in thread ${threadId}):\n${result.slice(0, size).replace(/[\uD800-\uDBFF]$/, "")}`;
    }),
  ].join("\n\n");
}

/** Policy is scoped to the invoking parent instance, including counts and sibling sequencing. */
export function planWorkflowDelegation(
  run: WorkflowRun,
  parentThreadId: WorkflowRun["leadThreadId"],
  input: OrchestratorMcpDelegateTaskInput,
  inherited: ModelSelection,
  reserved: ReadonlyArray<WorkflowRunAgent> = [],
  nodeId?: WorkflowNodeId,
  replacement?: WorkflowRunAgent["threadId"],
) {
  const parent = run.agents.find((a) => a.threadId === parentThreadId);
  if (!parent) return { error: "Workflow parent is unavailable." };
  if (["cancelled", "interrupted", "failed"].includes(parent.status))
    return { error: "Workflow parent has stopped." };
  if (run.agents.some((a) => a.retryOf === parentThreadId))
    return { error: "Workflow agent was replaced." };
  const children = workflowChildren(run.snapshot, parent.nodeId);
  const allowed =
    children
      .map((n) => `${n.label} (${n.model?.model ?? "no model"})`)
      .join(", ")
      .slice(0, 800) || "none";
  const denied = (reason: string) => ({ error: `${reason} Allowed boxes: ${allowed}.` });
  if (["completed", "failed", "cancelled"].includes(run.status)) return denied("Run has ended.");
  const model = input.target?.model ?? inherited.model;
  const instance =
    input.target?.providerInstanceId ?? (input.target?.model ? undefined : inherited.instanceId);
  let candidates = children.filter((n) =>
    nodeId
      ? n.id === nodeId
      : n.model?.model === model && (instance === undefined || n.model.instanceId === instance),
  );
  const title = workflowLabelKey(input.title ?? "");
  if (!nodeId && children.length > 1) {
    // A title can name a sibling with a different model. Never give that task
    // the brief of the only box matching the lead's inherited model.
    const matches = children.filter((n) => {
      const label = workflowLabelKey(n.label);
      if (!label || !title.startsWith(label)) return false;
      // A partial word can disambiguate same-model siblings. Across models,
      // require a standalone or delimited label so prose like "Review and test"
      // or combining marks won't conflict with a sibling box named "Review".
      return (
        (candidates.length > 1 && candidates.includes(n)) ||
        CROSS_MODEL_LABEL_END.test(title.slice(label.length))
      );
    });
    if (matches.length > 0 || candidates.length > 1) {
      const longest = Math.max(...matches.map((n) => workflowLabelKey(n.label).length));
      candidates = candidates.filter(
        (n) => workflowLabelKey(n.label).length === longest && matches.includes(n),
      );
      if (matches.length && !candidates.length)
        return denied("Use the model drawn for the box named in the title.");
    }
    // Old snapshots can contain labels that differ only in case. Respect an exact spelling.
    if (candidates.length > 1) {
      candidates = candidates.filter((n) => input.title?.trim().startsWith(n.label));
      if (candidates.length !== 1) return denied("Ambiguous box label. Use the exact spelling.");
    }
  }
  const node = candidates[0];
  if (!node || candidates.length !== 1 || !node.model)
    return denied("Choose a drawn model and start the title with its box label.");
  if (input.isolation !== undefined && input.isolation !== node.isolation)
    return denied(`Use isolation ${node.isolation} for ${node.label}.`);
  const all = [...run.agents, ...reserved];
  const replaced = new Set(all.flatMap((a) => (a.retryOf ? [a.retryOf] : [])));
  const agents = all.filter((a) => !replaced.has(a.threadId) && a.threadId !== replacement);
  const siblings = agents.filter((a) => a.parentThreadId === parentThreadId);
  const count = siblings.filter((a) => a.nodeId === node.id).length;
  // A box whose agent ended without a result stays filled: that agent can still go on.
  const goOn = (box: WorkflowAgentNode) =>
    siblings.some(
      (a) => a.nodeId === box.id && ["failed", "cancelled", "interrupted"].includes(a.status),
    )
      ? ` ${box.label} did not finish; continue it with t3_thread_send and its taskId.`
      : "";
  if (count >= (node.count.kind === "exact" ? node.count.n : node.count.max))
    return denied(`${node.label} count is full.${goOn(node)}`);
  if (
    run.snapshot.edges.some(
      (e) => e.kind === "then" && e.from === node.id && siblings.some((a) => a.nodeId === e.to),
    )
  )
    return denied(`${node.label} already has a started successor.`);
  const predecessors: WorkflowRunAgent[] = [];
  for (const edge of run.snapshot.edges.filter((e) => e.kind === "then" && e.to === node.id)) {
    const previous = children.find((n) => n.id === edge.from)!;
    const instances = siblings.filter((a) => a.nodeId === previous.id);
    const minimum = previous.count.kind === "exact" ? previous.count.n : 1;
    if (instances.length < minimum || instances.some((a) => a.status !== "completed"))
      return denied(goOn(previous).trim() || `Wait for ${previous.label} to complete.`);
    for (const a of instances) predecessors.push(a);
  }
  const slots = new Set(agents.filter((a) => a.nodeId === node.id).map((a) => a.slot));
  let slot = 0;
  while (slots.has(slot)) slot++;
  // The drawn node still owns the account, model and non-effort options.
  // An explicit level on this delegation overrides only its reasoning control.
  const requested = input.target?.options?.filter((option) => isReasoningOptionId(option.id));
  const options = requested?.length
    ? [
        ...(node.model.options ?? []).filter((option) => !isReasoningOptionId(option.id)),
        ...requested,
      ]
    : node.model.options;
  return {
    node,
    slot,
    predecessors,
    input: {
      ...input,
      title: (input.title && title.startsWith(workflowLabelKey(node.label))
        ? input.title
        : `${node.label}: ${input.title ?? titleFromText(input.task, 80)}`
      ).slice(0, 200),
      isolation: node.isolation,
      target: {
        providerInstanceId: node.model.instanceId,
        model: node.model.model,
        ...(options ? { options } : {}),
        userNamedModel: true,
      },
      task: [input.task, compactWorkflowPlan(run.snapshot, node.id)].join("\n\n"),
    } satisfies OrchestratorMcpDelegateTaskInput,
  };
}
