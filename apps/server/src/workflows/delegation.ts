import { isReasoningOptionId } from "@t3tools/shared/model";
import type {
  ModelSelection,
  OrchestratorMcpDelegateTaskInput,
  WorkflowRun,
  WorkflowRunAgent,
  WorkflowNodeId,
} from "@t3tools/contracts";
import { compactWorkflowPlan, workflowChildren, workflowLabelKey } from "@t3tools/shared/workflows";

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
  if (candidates.length > 1) {
    const matches = candidates.filter(
      (n) => n.label && title.startsWith(workflowLabelKey(n.label)),
    );
    const longest = Math.max(...matches.map((n) => workflowLabelKey(n.label).length));
    candidates = matches.filter((n) => workflowLabelKey(n.label).length === longest);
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
  if (count >= (node.count.kind === "exact" ? node.count.n : node.count.max))
    return denied(`${node.label} count is full.`);
  if (
    run.snapshot.edges.some(
      (e) => e.kind === "then" && e.from === node.id && siblings.some((a) => a.nodeId === e.to),
    )
  )
    return denied(`${node.label} already has a started successor.`);
  const results: string[] = [];
  for (const edge of run.snapshot.edges.filter((e) => e.kind === "then" && e.to === node.id)) {
    const previous = children.find((n) => n.id === edge.from)!;
    const instances = siblings.filter((a) => a.nodeId === previous.id);
    const minimum = previous.count.kind === "exact" ? previous.count.n : 1;
    if (instances.length < minimum || instances.some((a) => a.status !== "completed"))
      return denied(`Wait for ${previous.label} to complete.`);
    for (const a of instances)
      results.push(`Read ${previous.label}'s result in thread ${a.threadId} before starting.`);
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
    input: {
      ...input,
      title: (input.title && title.startsWith(workflowLabelKey(node.label))
        ? input.title
        : `${node.label}: ${input.title ?? input.task.slice(0, 80)}`
      ).slice(0, 200),
      isolation: node.isolation,
      target: {
        providerInstanceId: node.model.instanceId,
        model: node.model.model,
        ...(options ? { options } : {}),
        userNamedModel: true,
      },
      task: [input.task, ...results, compactWorkflowPlan(run.snapshot, node.id)].join("\n\n"),
    } satisfies OrchestratorMcpDelegateTaskInput,
  };
}
