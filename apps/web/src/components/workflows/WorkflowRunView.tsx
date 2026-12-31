import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import "@xyflow/react/dist/base.css";

import {
  Background,
  BackgroundVariant,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  currentWorkflowAgents,
  selectedWorkflowAgent,
  workflowAgentsNeedingYou,
  workflowNeedsLabel,
  workflowRunAgainRequest,
} from "@t3tools/client-runtime/workflow-run";
import type {
  EnvironmentId,
  ThreadId,
  WorkflowAgentStatus,
  WorkflowDefinition,
  WorkflowNodeId,
  WorkflowRun,
  WorkflowRunAgent,
  WorkflowRunId,
} from "@t3tools/contracts";
import { validateWorkflow } from "@t3tools/shared/workflows";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PencilIcon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { readThreadShell } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { PanelLoading } from "../ui/panel-loading";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  CanvasContext,
  EDGE_TYPES,
  FLOW_CLASS_HOOKS,
  NODE_TYPES,
  type CanvasContextValue,
  type WorkflowFlowEdge,
  type WorkflowFlowNode,
} from "./WorkflowCanvasParts";
import { WorkflowRunAgentPanel } from "./WorkflowRunAgentPanel";
import { WorkflowStartDialog } from "./WorkflowStartDialog";
import { RunStatusBadge, STATUS_DOT } from "./WorkflowStatus";
import { useNow } from "./useNow";
import { useWorkflowCommands, useWorkflowsState } from "./useWorkflows";
import {
  AGENT_STATUS_LABEL,
  agentChatTarget,
  agentTitle,
  countCapacity,
  formatElapsed,
  isAgent,
  isRunLive,
  tidyWorkflow,
  runBoxes,
} from "./workflowGraph";
import { useWorkflowModelCatalog } from "./workflowModels";
import { canvasDuration } from "./workflowMotion";
import styles from "./workflows.module.css";
import { useWorkflowRunTitle } from "./useWorkflowRunTitle";

/** What a screen reader says of a box that has the focus. */
const RUN_KEYS = { "node.a11yDescription.default": "Press Enter to see its agents." };
const RUN_BOX = { width: 260, height: 132, fanHeight: 172 } as const;

export function WorkflowRunPage({
  environmentId,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: WorkflowRunId;
}) {
  const view = useWorkflowsState(environmentId);
  const run = view.state.runs.find((entry) => entry.id === runId) ?? null;
  const navigate = useNavigate();
  if (!run) {
    return (
      <div className="flex h-full flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="All workflows"
            onClick={() => void navigate({ to: "/workflows" })}
          >
            <ArrowLeftIcon />
          </Button>
          <h1 className="text-sm font-medium">Run</h1>
        </WorkspacePageHeader>
        {view.loading ? (
          <PanelLoading label="Loading run…" toolbar={false} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
            {view.error ?? "This run is gone."}
          </div>
        )}
      </div>
    );
  }
  // The canvas records what ran. Edit and Run again use today's drawing, if it still exists.
  const workflow =
    run.origin === "workflows"
      ? view.state.workflows.find((entry) => entry.id === run.workflowId)
      : undefined;
  return (
    <ReactFlowProvider key={`${environmentId}:${run.id}`}>
      <WorkflowRunView
        environmentId={environmentId}
        run={run}
        canEdit={view.canEdit}
        workflow={workflow}
      />
    </ReactFlowProvider>
  );
}

function RunElapsed({ run }: { readonly run: WorkflowRun }) {
  const live = isRunLive(run.status);
  const now = useNow(live);
  const end = run.completedAt
    ? Date.parse(run.completedAt)
    : live
      ? now
      : Date.parse(run.updatedAt);
  return <span className="tabular-nums">{formatElapsed(end - Date.parse(run.createdAt))}</span>;
}

/** Counts of agents by state, for the header. */
function StatusSummary({ agents }: { readonly agents: ReadonlyArray<WorkflowRunAgent> }) {
  const order: WorkflowAgentStatus[] = [
    "running",
    "waiting",
    "pending",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ];
  const counts = new Map<WorkflowAgentStatus, number>();
  for (const agent of agents) counts.set(agent.status, (counts.get(agent.status) ?? 0) + 1);
  const parts = order.filter((status) => counts.has(status));
  if (parts.length === 0) return null;
  return (
    <span className="flex items-center gap-2.5 text-xs text-muted-foreground">
      {parts.map((status) => (
        <span key={status} className="inline-flex items-center gap-1" data-status={status}>
          <span className={cn("size-1.5 rounded-full", STATUS_DOT[status])} />
          {counts.get(status)} {AGENT_STATUS_LABEL[status].toLowerCase()}
        </span>
      ))}
    </span>
  );
}

function WorkflowRunView({
  environmentId,
  run,
  canEdit,
  workflow,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly canEdit: boolean;
  readonly workflow: WorkflowDefinition | undefined;
}) {
  const router = useRouter();
  const navigate = useNavigate();
  const flow = useReactFlow();
  const runTitle = useWorkflowRunTitle(environmentId, run);
  const privateLabel = usePrivacyLabel();
  const commands = useWorkflowCommands(environmentId);
  const catalog = useWorkflowModelCatalog(environmentId);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [cancelling, setCancelling] = useState(false);
  const [againOpen, setAgainOpen] = useState(false);
  // The box whose panel is open, and the agent picked in it (a box can hold several).
  const [selection, setSelection] = useState<{
    readonly nodeId: WorkflowNodeId;
    readonly threadId: ThreadId | null;
  } | null>(null);
  useEffect(() => observeVisibleAnimation(canvasRef.current), []);

  // Lay the snapshot out as a tree with the lead on top; boxes that hold
  // several agents get room for their fan up front so nothing jumps later.
  const layout = useMemo(() => {
    const sized = {
      ...run.snapshot,
      nodes: run.snapshot.nodes.map((node) =>
        isAgent(node)
          ? {
              ...node,
              width: RUN_BOX.width,
              height: countCapacity(node.count) > 1 ? RUN_BOX.fanHeight : RUN_BOX.height,
            }
          : node,
      ),
    };
    return tidyWorkflow(sized);
  }, [run.snapshot]);
  const boxes = useMemo(() => runBoxes({ ...run, snapshot: layout }), [layout, run]);
  const live = isRunLive(run.status);
  const selectedBox = selection ? boxes.get(selection.nodeId) : undefined;
  const selectedAgent = selection ? selectedWorkflowAgent(run.agents, selection) : null;
  const selectedNodeId = selectedBox ? selectedBox.node.id : null;
  const needing = useMemo(() => workflowAgentsNeedingYou(run.agents), [run.agents]);

  const nodes = useMemo(
    (): WorkflowFlowNode[] =>
      layout.nodes.map((node) => {
        const base = {
          id: node.id,
          position: { x: node.x, y: node.y },
          width: node.width,
          height: node.height,
          draggable: false,
          selectable: false,
          selected: node.id === selectedNodeId,
          zIndex: node.kind === "note" ? 0 : 1,
          ariaLabel: node.kind === "note" ? "Note" : agentTitle(node),
        };
        return node.kind === "agent"
          ? { ...base, type: "agent", data: { node, box: boxes.get(node.id) } }
          : { ...base, type: "note", data: { node } };
      }),
    [boxes, layout.nodes, selectedNodeId],
  );
  const edges = useMemo((): WorkflowFlowEdge[] => {
    const out: WorkflowFlowEdge[] = layout.edges.map((edge) => {
      const child = boxes.get(edge.to);
      return {
        id: edge.id,
        source: edge.from,
        target: edge.to,
        sourceHandle: "a",
        targetHandle: "drop",
        type: "workflow",
        selectable: false,
        data: {
          kind: edge.kind,
          flowing: child?.status === "running" || child?.status === "pending",
          dim: child?.status === "planned",
        },
      };
    });
    for (const node of layout.nodes) {
      if (node.kind !== "note" || node.attachedTo === null) continue;
      out.push({
        id: `attach:${node.id}`,
        source: node.id,
        target: node.attachedTo,
        sourceHandle: "a",
        targetHandle: "drop",
        type: "workflow",
        selectable: false,
        data: { kind: "attach" },
      });
    }
    return out;
  }, [boxes, layout.edges, layout.nodes]);

  const connectedIds = useConnectedEnvironmentIds();
  const openThread = useCallback(
    (threadId: string) =>
      void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } }),
    [environmentId, navigate],
  );
  const chatTarget = useCallback(
    (agent: WorkflowRunAgent) =>
      agentChatTarget(agent, environmentId, (id) => connectedIds.includes(id as EnvironmentId)),
    [connectedIds, environmentId],
  );
  const openAgent = useCallback(
    (agent: WorkflowRunAgent) => {
      const target = chatTarget(agent);
      if (target.kind === "web") {
        window.open(target.url, "_blank", "noopener,noreferrer");
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
      });
    },
    [chatTarget, navigate],
  );
  const pickAgent = useCallback(
    (agent: WorkflowRunAgent) => setSelection({ nodeId: agent.nodeId, threadId: agent.threadId }),
    [],
  );
  const openBox = (id: string) => {
    const nodeId = boxes.get(id as WorkflowNodeId)?.node.id;
    if (nodeId === undefined) return;
    // Reselecting the open box keeps the agent picked in it.
    setSelection((current) => (current?.nodeId === nodeId ? current : { nodeId, threadId: null }));
  };
  const selectedThreadId = selectedAgent?.threadId ?? null;

  const canvasContext = useMemo<CanvasContextValue>(
    () => ({
      mode: "run",
      tool: "hand",
      describe: catalog.describe,
      editingId: null,
      onEditText: () => {},
      onCommitText: () => {},
      onResizeStart: () => {},
      onResizeEnd: () => {},
      onPickAgent: pickAgent,
      selectedThreadId,
    }),
    [catalog.describe, pickAgent, selectedThreadId],
  );

  // Esc closes the panel unless a dialog has it.
  const panelOpen = selection !== null;
  useEffect(() => {
    if (!panelOpen || againOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setSelection(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [againOpen, panelOpen]);

  const editWorkflow = () =>
    void navigate({
      to: "/workflows/$environmentId/$workflowId",
      params: { environmentId, workflowId: run.workflowId },
    });
  const issues = useMemo(
    () => (againOpen && workflow ? validateWorkflow(workflow) : []),
    [againOpen, workflow],
  );
  const runAgain = async (task: string) => {
    const requestedFrom = router.state.location.href;
    const lead = readThreadShell(scopeThreadRef(environmentId, run.leadThreadId));
    if (!workflow) return "This workflow is gone.";
    const result = await commands.start({
      ...workflowRunAgainRequest(run, task, lead?.projectId),
      expectedUpdatedAt: workflow.updatedAt,
    });
    if (!result.ok) {
      return result.issues.length > 0
        ? `Fix the drawing first: ${result.issues[0]!.message}`
        : result.message;
    }
    setAgainOpen(false);
    // Whoever went to another page meanwhile stays there; the run is in the lists.
    if (canvasRef.current && router.state.location.href === requestedFrom) {
      void navigate({
        to: "/workflows/$environmentId/runs/$runId",
        params: { environmentId, runId: result.value.runId },
      });
    }
    return null;
  };

  const cancel = async () => {
    setCancelling(true);
    const result = await commands.mutate({ type: "cancelRun", runId: run.id });
    setCancelling(false);
    if (!result.ok && !result.interrupted) {
      toastManager.add({
        type: "error",
        title: "Couldn't cancel the run",
        description: result.message,
      });
    }
  };

  return (
    <div className="@container/run flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col border-b border-border/60 @3xl/run:flex-row @3xl/run:items-center">
        <WorkspacePageHeader electron={isElectron} className="min-w-0 @3xl/run:flex-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="All workflows"
            onClick={() => void navigate({ to: "/workflows" })}
          >
            <ArrowLeftIcon />
          </Button>
          <h1 className="truncate text-sm font-medium">
            {privateLabel("Task", run.snapshot.name, run.snapshot.name)}
          </h1>
          <RunStatusBadge run={run} />
          <span className="text-xs text-muted-foreground">
            <RunElapsed run={run} />
          </span>
        </WorkspacePageHeader>
        <div className="flex flex-wrap items-center gap-1.5 px-(--workspace-gutter-start) pb-2 @3xl/run:pb-0 @3xl/run:wco:pr-(--workspace-native-controls-inset)">
          {workflow !== undefined ? (
            <Button variant="ghost" size="sm" onClick={editWorkflow}>
              <PencilIcon className="hidden @md/run:block" />
              Edit workflow
            </Button>
          ) : null}
          {!live && workflow !== undefined ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={!canEdit}
              onClick={() => setAgainOpen(true)}
            >
              <RotateCcwIcon className="hidden @md/run:block" />
              Run again
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => openThread(run.leadThreadId)}>
            <MessageSquareIcon className="hidden @md/run:block" />
            Open lead chat
          </Button>
          {live ? (
            <Button
              variant="destructive-outline"
              size="sm"
              disabled={!canEdit || cancelling}
              onClick={() => void cancel()}
            >
              {cancelling ? <Spinner /> : <SquareIcon />}
              Cancel run
            </Button>
          ) : null}
        </div>
      </div>
      {needing.length > 0 ? (
        <div className="flex items-center gap-2 overflow-x-auto border-b border-border/60 px-(--workspace-gutter-start) py-1.5">
          <span className="shrink-0 text-xs font-medium text-muted-foreground">Needs you</span>
          {needing.map((agent) => (
            <Button
              key={agent.threadId}
              variant="outline"
              size="xs"
              className="shrink-0"
              onClick={() => openAgent(agent)}
            >
              <span className="size-1.5 rounded-full bg-warning" />
              {workflowNeedsLabel(agent)}
            </Button>
          ))}
        </div>
      ) : null}
      <WorkflowStartDialog
        draftKey={`workflow-rerun:${environmentId}:${run.id}`}
        open={againOpen}
        onOpenChange={setAgainOpen}
        workflowName={workflow && privateLabel("Task", workflow.name, workflow.name)}
        updatedAt={workflow?.updatedAt}
        nodes={workflow?.nodes ?? []}
        issues={issues}
        onShowIssues={editWorkflow}
        onStart={runAgain}
        initialTask={run.task}
      />
      {run.diagnostics?.length ? (
        <details className="border-b border-border/60 px-(--workspace-gutter-start) py-2 text-xs text-muted-foreground">
          <summary>
            {run.diagnostics.length} execution difference{run.diagnostics.length === 1 ? "" : "s"}
          </summary>
          <ul className="mt-1 list-disc pl-4">
            {run.diagnostics.map((diagnostic) => (
              <li key={`${diagnostic.nodeId}:${diagnostic.kind}:${diagnostic.threadId ?? "box"}`}>
                {diagnostic.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="flex items-center gap-3 border-b border-border/60 px-(--workspace-gutter-start) py-2">
        <Tooltip>
          <TooltipTrigger
            render={<p className="min-w-0 flex-1 truncate text-sm text-foreground/90" />}
          >
            {runTitle}
          </TooltipTrigger>
          <TooltipPopup side="bottom" className="max-w-xl whitespace-pre-wrap">
            {run.task}
          </TooltipPopup>
        </Tooltip>
        <StatusSummary agents={currentWorkflowAgents(run.agents)} />
      </div>
      <div
        ref={canvasRef}
        className={`${styles.canvas} min-h-0 flex-1`}
        data-mode="run"
        onKeyDown={(event) => {
          const box = event.target as HTMLElement;
          if (event.key === "Enter" && box.dataset.id && box.matches(".react-flow__node")) {
            openBox(box.dataset.id);
          }
        }}
      >
        <CanvasContext value={canvasContext}>
          <ReactFlow<WorkflowFlowNode, WorkflowFlowEdge>
            {...FLOW_CLASS_HOOKS}
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            ariaLabelConfig={RUN_KEYS}
            onNodeClick={(_, node) => openBox(node.id)}
            onPaneClick={() => setSelection(null)}
            panOnDrag
            panOnScroll
            zoomOnScroll={false}
            zoomOnPinch
            zoomOnDoubleClick={false}
            minZoom={0.2}
            maxZoom={2}
            fitView
            fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
            proOptions={{ hideAttribution: true }}
          >
            <Background
              variant={BackgroundVariant.Dots}
              gap={22}
              size={1.3}
              color="var(--wf-grid)"
            />
          </ReactFlow>
        </CanvasContext>
        <div className="absolute bottom-3 left-3 z-10 rounded-xl border border-border/70 bg-popover p-1 shadow-md">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Fit to screen"
            onClick={() => void flow.fitView({ padding: 0.2, duration: canvasDuration(240) })}
          >
            <Maximize2Icon />
          </Button>
        </div>
        {selectedBox ? (
          <div className="pointer-events-none absolute top-3 right-3 bottom-3 z-10 flex w-76 flex-col">
            <WorkflowRunAgentPanel
              environmentId={environmentId}
              runId={run.id}
              box={selectedBox}
              agent={selectedAgent}
              canEdit={canEdit}
              catalog={catalog}
              chatTarget={chatTarget}
              onPick={(threadId) => setSelection({ nodeId: selectedBox.node.id, threadId })}
              onOpenAgent={openAgent}
              onClose={() => setSelection(null)}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
