import { usePrivateComputers, usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import type {
  EnvironmentId,
  WorkflowRunAgent,
  WorkflowDefinition,
  WorkflowOperation,
  WorkflowRun,
} from "@t3tools/contracts";
import { WorkflowId } from "@t3tools/contracts";
import { currentWorkflowAgents } from "@t3tools/client-runtime/workflow-run";
import { useNavigate } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import {
  ChevronRightIcon,
  CopyIcon,
  EllipsisIcon,
  PencilIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  WorkflowIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";

import { isElectron } from "../../env";
import { cn, randomUUID } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useKeptState } from "../../hooks/useKeptState";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  usePrimaryEnvironmentPending,
} from "../../state/environments";
import { RelativeTimeLabel } from "~/components/RelativeTimeLabel";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ListState } from "../ui/list-state";
import { PanelLoading } from "../ui/panel-loading";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { reportWorkflowFailure } from "./workflowFailure";
import { toastManager } from "../ui/toast";
import {
  agentNeedsYou,
  ModelChip,
  RunStatusBadge,
  STATUS_DOT,
  WorkflowMiniPreview,
  type WorkflowBoxStatus,
} from "./WorkflowStatus";
import { useNow } from "./useNow";
import { useWorkflowRunTitle } from "./useWorkflowRunTitle";
import { useWorkflowCommands, useWorkflowsState } from "./useWorkflows";
import { exampleWorkflow } from "./workflowExamples";
import {
  boxStatus,
  formatElapsed,
  isAgent,
  isRunLive,
  newWorkflowDefinition,
} from "./workflowGraph";
import { useWorkflowModelCatalog } from "./workflowModels";
import { usePendingSave } from "./pendingWorkflows";
import { renameWorkflow } from "./workflowProposals";
import styles from "./workflows.module.css";

export function WorkflowsPage() {
  const primary = usePrimaryEnvironmentId();
  const allEnvironments = usePrivateComputers(useEnvironments().environments);
  const environments = allEnvironments.filter(
    (entry) => entry.serverConfig?.settings.workflowsBeta === true,
  );
  const [selected, setSelected] = useKeptState<EnvironmentId | null>("workflows-computer", null);
  const own = allEnvironments.find((entry) => entry.environmentId === primary);
  // Another computer can answer before this one does; its workflows are not the ones to show then.
  const waiting =
    usePrimaryEnvironmentPending() ||
    (own?.serverConfig === null &&
      (own.connection.phase === "connecting" || own.connection.phase === "connected"));
  const environment =
    environments.find((entry) => entry.environmentId === selected) ??
    environments.find((entry) => entry.environmentId === primary) ??
    (waiting ? undefined : environments[0]);
  return (
    <>
      <WorkspacePageHeader electron={isElectron}>
        <WorkflowIcon className="size-4" />
        <h1 className="text-sm font-medium">Workflows</h1>
        <Badge variant="secondary" size="sm">
          Beta
        </Badge>
        {environment && environments.length > 1 ? (
          <select
            aria-label="Computer for workflows"
            className="ml-auto min-w-0 max-w-full bg-background text-sm"
            value={environment.environmentId}
            onChange={(event) => setSelected(event.target.value as EnvironmentId)}
          >
            {environments.map((entry) => (
              <option key={entry.environmentId} value={entry.environmentId}>
                {entry.label}
              </option>
            ))}
          </select>
        ) : null}
      </WorkspacePageHeader>
      {environment ? (
        <EnvironmentWorkflows
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : waiting ? (
        <PanelLoading label="Loading workflows…" toolbar={false} />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <ListState
            align="center"
            title="No connected computer"
            description="Connect to a computer with Workflows enabled to draw and run multi-agent teams."
          />
        </div>
      )}
    </>
  );
}

function EnvironmentWorkflows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  const view = useWorkflowsState(environmentId);
  const privateLabel = usePrivacyLabel();
  const commands = useWorkflowCommands(environmentId);
  const catalog = useWorkflowModelCatalog(environmentId);
  const [renaming, setRenaming] = useState<WorkflowDefinition | null>(null);
  const [history, setHistory] = useKeptState(`workflow-history:${environmentId}`, false);
  const { workflows, runs } = view.state;
  const showHistory = history && runs.length > 0;
  const lastRunByWorkflow = useMemo(() => {
    const map = new Map<string, WorkflowRun>();
    for (const run of runs) if (!map.has(run.workflowId)) map.set(run.workflowId, run);
    return map;
  }, [runs]);
  const sortedWorkflows = useMemo(
    () => workflows.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [workflows],
  );

  const open = (id: string) =>
    void navigate({
      to: "/workflows/$environmentId/$workflowId",
      params: { environmentId, workflowId: id },
    });
  const openRun = (run: WorkflowRun) =>
    void navigate({
      to: "/workflows/$environmentId/runs/$runId",
      params: { environmentId, runId: run.id },
    });
  const save = async (workflow: WorkflowDefinition) => {
    const result = await commands.mutate({ type: "save", workflow });
    if (!result.ok) reportWorkflowFailure(result, "Couldn't save");
    return result.ok;
  };
  // Stays set until the new one is open, so a double click does not make two.
  const creating = useRef<WorkflowId | null>(null);
  // Leaving this list (including switching computers) cancels only the jump to the editor.
  useLayoutEffect(
    () => () => {
      creating.current = null;
    },
    [],
  );
  const create = async (example: boolean) => {
    if (creating.current) return;
    const now = new Date().toISOString();
    const workflow = example
      ? exampleWorkflow(now, false)
      : newWorkflowDefinition("Untitled workflow", now);
    creating.current = workflow.id;
    const saved = await save(workflow);
    if (creating.current !== workflow.id) return;
    if (saved) open(workflow.id);
    else creating.current = null;
  };
  const duplicate = async (workflow: WorkflowDefinition) => {
    const now = new Date().toISOString();
    await save({
      ...workflow,
      id: WorkflowId.make(`wf_${randomUUID().replaceAll("-", "").slice(0, 12)}`),
      name: `${workflow.name} copy`.slice(0, 120),
      createdAt: now,
      updatedAt: now,
    });
  };
  // The computer names a new workflow by itself and keeps its time stamp. That is no edit.
  const stillShown = useStableCallback((shown: WorkflowDefinition) => {
    const now = workflows.find((workflow) => workflow.id === shown.id);
    return now !== undefined && Equal.equals({ ...now, name: shown.name }, shown);
  });
  const rename = async (name: string | null) => {
    setRenaming((current) => (current === renaming ? null : current));
    const trimmed = name?.trim();
    if (!renaming || !trimmed || trimmed === renaming.name) return true;
    return renameWorkflow(
      environmentId,
      renaming,
      trimmed,
      commands.mutate,
      (description) =>
        toastManager.add({ type: "error", title: "Workflow not saved", description }),
      stillShown(renaming),
    );
  };
  const remove = async (workflow: WorkflowDefinition) => {
    const confirmed =
      (await readLocalApi()?.dialogs.confirm(
        `Delete “${privateLabel("Task", workflow.name, workflow.name)}”? Its runs stay.`,
        {
          variant: "destructive",
        },
      )) ?? false;
    if (!confirmed) return;
    if (!stillShown(workflow)) {
      toastManager.add({ type: "error", title: "This workflow changed. Check it and try again." });
      return;
    }
    const result = await commands.mutate({
      type: "delete",
      id: workflow.id,
      expectedUpdatedAt: workflow.updatedAt,
    });
    if (!result.ok) reportWorkflowFailure(result, "Couldn't delete");
  };
  const changeRun = async (
    operation: Extract<WorkflowOperation, { type: "cancelRun" | "deleteRun" }>,
    failed: string,
  ) => {
    const result = await commands.mutate(operation);
    if (!result.ok) reportWorkflowFailure(result, failed);
  };

  if (view.loading) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer>
          <div role="status" aria-busy="true" aria-label="Loading workflows…">
            <span className="sr-only">Loading workflows…</span>
            <div aria-hidden="true" className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <Skeleton shape="pill" className="h-4 w-24" />
                <Skeleton className="h-7 w-28" />
              </div>
              <div className="divide-y divide-border/60">
                {["wf-skel-1", "wf-skel-2", "wf-skel-3"].map((id) => (
                  <div key={id} className="flex items-center gap-4 py-3">
                    <Skeleton className="h-22 w-2/5 max-w-54" />
                    <div className="flex flex-col gap-2.5">
                      <Skeleton shape="pill" className="h-3.5 w-32" />
                      <Skeleton shape="pill" className="h-3 w-24" />
                      <Skeleton shape="pill" className="h-3 w-16" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </WorkspacePageContainer>
      </div>
    );
  }

  const newWorkflow = (
    <Button size="sm" disabled={!view.canEdit} onClick={() => void create(false)}>
      <PlusIcon />
      New workflow
    </Button>
  );
  return (
    <div className="@container/workflows min-h-0 flex-1">
      <WorkspacePageContainer
        width={runs.length ? "expanded" : "readable"}
        className="h-full min-h-0 gap-3 pt-3 pb-0"
      >
        {view.error ? (
          <p
            role="alert"
            className="max-h-24 shrink-0 overflow-y-auto text-sm wrap-anywhere text-destructive"
          >
            {view.error}
          </p>
        ) : null}
        {runs.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 @5xl/workflows:hidden">
            <ToggleGroup
              aria-label="Show workflows or runs"
              value={[showHistory ? "runs" : "workflows"]}
              onValueChange={([choice]) => {
                if (choice) setHistory(choice === "runs");
              }}
            >
              <Toggle value="workflows">Workflows ({workflows.length})</Toggle>
              <Toggle value="runs">Runs ({runs.length})</Toggle>
            </ToggleGroup>
            {workflows.length > 0 ? newWorkflow : null}
          </div>
        ) : null}
        <div
          className={cn(
            "grid min-h-0 flex-1 grid-rows-1 gap-6",
            runs.length > 0 && "@5xl/workflows:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]",
          )}
        >
          <section
            className={cn(
              "min-w-0 flex-col gap-2",
              showHistory ? "hidden @5xl/workflows:flex" : "flex",
            )}
          >
            {workflows.length === 0 ? (
              <div className="overflow-y-auto">
                <EmptyWorkflows
                  canEdit={view.canEdit}
                  describe={catalog.describe}
                  onCreate={(example) => void create(example)}
                />
              </div>
            ) : (
              <>
                <div
                  className={cn(
                    "items-center justify-between",
                    runs.length > 0 ? "hidden @5xl/workflows:flex" : "flex",
                  )}
                >
                  <h2 className="text-sm font-medium">
                    Workflows{" "}
                    <span className="ml-1 text-xs text-muted-foreground">{workflows.length}</span>
                  </h2>
                  {newWorkflow}
                </div>
                <ul
                  aria-label="Workflows"
                  className="@container/drawings min-h-0 divide-y divide-border/60 overflow-y-auto border-t border-border/60 pb-4"
                >
                  {sortedWorkflows.map((workflow) => (
                    <WorkflowCard
                      key={workflow.id}
                      environmentId={environmentId}
                      workflow={workflow}
                      lastRun={lastRunByWorkflow.get(workflow.id)}
                      describe={catalog.describe}
                      canEdit={view.canEdit}
                      renameKey={
                        renaming?.id === workflow.id
                          ? `workflow-rename:${environmentId}:${workflow.id}`
                          : null
                      }
                      onOpen={() => open(workflow.id)}
                      onOpenRun={openRun}
                      onRename={() => setRenaming(workflow)}
                      onRenamed={rename}
                      onDuplicate={() => void duplicate(workflow)}
                      onDelete={() => void remove(workflow)}
                    />
                  ))}
                </ul>
              </>
            )}
          </section>
          {runs.length > 0 ? (
            <section
              className={cn(
                "min-w-0 flex-col gap-2",
                showHistory ? "flex" : "hidden @5xl/workflows:flex",
              )}
            >
              <h2 className="hidden min-h-7 items-center gap-2 text-sm font-medium @5xl/workflows:flex">
                Runs <span className="text-xs text-muted-foreground">{runs.length}</span>
              </h2>
              <ul
                aria-label="Runs"
                className="@container/runs min-h-0 divide-y divide-border/60 overflow-y-auto border-t border-border/60 pb-4"
              >
                {runs.map((run) => (
                  <RunRow
                    key={run.id}
                    environmentId={environmentId}
                    run={run}
                    canEdit={view.canEdit}
                    onOpen={() => openRun(run)}
                    onCancel={() =>
                      void changeRun(
                        { type: "cancelRun", runId: run.id },
                        "Couldn't cancel the run",
                      )
                    }
                    onDelete={() =>
                      void changeRun(
                        { type: "deleteRun", runId: run.id },
                        "Couldn't remove the run",
                      )
                    }
                  />
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </WorkspacePageContainer>
    </div>
  );
}

function EmptyWorkflows({
  canEdit,
  describe,
  onCreate,
}: {
  readonly canEdit: boolean;
  readonly describe: ReturnType<typeof useWorkflowModelCatalog>["describe"];
  readonly onCreate: (example: boolean) => void;
}) {
  // The finished example: short labels and models read better than raw sketch text.
  const example = useMemo(() => exampleWorkflow(new Date(0).toISOString(), true), []);
  return (
    <div className="flex flex-col items-center gap-5 py-10 text-center">
      <WorkflowMiniPreview
        workflow={example}
        describe={describe}
        showNotes={false}
        className="h-64 w-full max-w-xl text-foreground"
      />
      <div className="flex flex-col gap-1.5">
        <h2 className={`${styles.hand} text-2xl`}>Draw a team of agents</h2>
        <p className="max-w-md text-sm text-muted-foreground">
          Sketch who leads and who helps, on which models. Starting it opens a lead chat that hands
          work down the boxes you drew.
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button disabled={!canEdit} onClick={() => onCreate(false)}>
          <PlusIcon />
          New workflow
        </Button>
        <Button variant="outline" disabled={!canEdit} onClick={() => onCreate(true)}>
          Start from an example
        </Button>
      </div>
    </div>
  );
}

// Waiting on another agent is different from waiting for the owner.
function previewStatus(agents: ReadonlyArray<WorkflowRunAgent>, live: boolean): WorkflowBoxStatus {
  return live && agents.some(agentNeedsYou) ? "needs" : boxStatus(agents);
}

function WorkflowCard({
  environmentId,
  workflow,
  lastRun,
  describe,
  canEdit,
  renameKey,
  onOpen,
  onOpenRun,
  onRename,
  onRenamed,
  onDuplicate,
  onDelete,
}: {
  readonly environmentId: EnvironmentId;
  readonly workflow: WorkflowDefinition;
  readonly lastRun: WorkflowRun | undefined;
  readonly describe: ReturnType<typeof useWorkflowModelCatalog>["describe"];
  readonly canEdit: boolean;
  readonly renameKey: string | null;
  readonly onOpen: () => void;
  readonly onOpenRun: (run: WorkflowRun) => void;
  readonly onRename: () => void;
  readonly onRenamed: (name: string | null) => Promise<boolean>;
  readonly onDuplicate: () => void;
  readonly onDelete: () => void;
}) {
  const hidden = usePrivacyMode();
  const name = usePrivacyLabel()("Task", workflow.name, workflow.name);
  const pending = usePendingSave(environmentId, workflow.id);
  const notSaved = pending && (
    <span
      className={cn(
        "text-xs",
        pending === "failed" ? "text-warning-foreground" : "text-muted-foreground",
      )}
    >
      Not saved yet
    </span>
  );
  const models = useMemo(() => {
    const seen = new Map<string, NonNullable<ReturnType<typeof describe>>>();
    for (const node of workflow.nodes) {
      if (!isAgent(node) || !node.model) continue;
      const key = `${node.model.instanceId}:${node.model.model}`;
      const description = describe(node.model);
      if (description && !seen.has(key)) seen.set(key, description);
    }
    return [...seen.values()];
  }, [describe, workflow.nodes]);
  // While its latest run is live, the preview tints each box by how it's doing.
  const liveStatuses = useMemo(() => {
    if (!lastRun || !isRunLive(lastRun.status)) return undefined;
    const statuses = new Map<string, WorkflowBoxStatus>();
    const agents = currentWorkflowAgents(lastRun.agents);
    for (const node of lastRun.snapshot.nodes) {
      if (!isAgent(node)) continue;
      statuses.set(
        node.id,
        previewStatus(
          agents.filter((agent) => agent.nodeId === node.id),
          true,
        ),
      );
    }
    return statuses;
  }, [lastRun]);
  return (
    <li className="flex flex-col gap-2 py-1.25 @sm/drawings:flex-row @sm/drawings:items-center @sm/drawings:gap-4">
      <button
        type="button"
        aria-label={`Open ${name}`}
        className="flex h-22 shrink-0 items-center justify-center rounded-md outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @sm/drawings:w-2/5 @sm/drawings:max-w-54"
        onClick={onOpen}
      >
        <WorkflowMiniPreview
          workflow={workflow}
          statuses={liveStatuses}
          describe={describe}
          showNotes={false}
          area={CARD_PREVIEW_AREA}
          className="h-full w-full"
        />
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-center gap-2">
          {renameKey && !hidden ? (
            <CardNameInput renameKey={renameKey} name={workflow.name} onRenamed={onRenamed} />
          ) : (
            <button
              type="button"
              className="min-w-0 flex-1 rounded-sm py-0.5 text-left text-sm font-medium wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={onOpen}
            >
              {name}
            </button>
          )}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`More for ${name}`}
                  disabled={!canEdit}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={onRename} disabled={hidden}>
                <PencilIcon />
                Rename
              </MenuItem>
              <MenuItem onClick={onDuplicate}>
                <CopyIcon />
                Duplicate
              </MenuItem>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={onDelete}>
                <Trash2Icon />
                Delete
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
          {models.length > 0 ? (
            models
              .slice(0, 3)
              .map((model) => (
                <ModelChip key={`${model.instanceName}:${model.name}`} description={model} />
              ))
          ) : (
            <span className="text-xs text-muted-foreground">No models yet</span>
          )}
          {models.length > 3 ? (
            <span className="text-xs text-muted-foreground">+{models.length - 3}</span>
          ) : null}
        </div>
        <div className={cn("flex items-center text-xs text-muted-foreground", lastRun && "-ml-2")}>
          {lastRun ? (
            <Button size="xs" variant="ghost-muted" onClick={() => onOpenRun(lastRun)}>
              <span className="sr-only">Open latest run of {name}</span>
              <RunStatusBadge
                run={lastRun}
                needsYou={
                  liveStatuses !== undefined && [...liveStatuses.values()].includes("needs")
                }
              />
              {notSaved ?? <RelativeTimeLabel at={lastRun.createdAt} />}
              <ChevronRightIcon />
            </Button>
          ) : (
            (notSaved ?? <span>Never run</span>)
          )}
        </div>
      </div>
    </li>
  );
}

/** The drawing's size in a full row at the default text size. */
const CARD_PREVIEW_AREA = { width: 216, height: 88 };

function CardNameInput({
  renameKey,
  name,
  onRenamed,
}: {
  readonly renameKey: string;
  readonly name: string;
  readonly onRenamed: (name: string | null) => Promise<boolean>;
}) {
  const [kept, keep] = useKeptState<string | null>(renameKey, null);
  const typed = useRef<string | null>(null);
  const finish = (next: string | null) => {
    typed.current = null;
    const current = next === null ? null : keep(next);
    void onRenamed(next).then((saved) => {
      if (saved && current?.()) keep(null);
    });
  };
  // A shortcut to another page takes the field away without a blur.
  const saveOnLeaving = useEffectEvent(() => {
    if (typed.current !== null) finish(typed.current);
  });
  useEffect(() => () => saveOnLeaving(), []);
  return (
    <input
      autoFocus
      aria-label="Workflow name"
      defaultValue={kept ?? name}
      maxLength={120}
      className="min-w-0 flex-1 rounded-sm bg-transparent text-sm font-medium outline-none ring-1 ring-ring"
      onChange={(event) => {
        typed.current = event.target.value;
      }}
      onBlur={() => finish(typed.current ?? kept)}
      onKeyDown={(event) => {
        // Enter and Escape that end a word in an input method belong to that word.
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
          typed.current = event.currentTarget.value;
          event.currentTarget.blur();
        }
        if (event.key === "Escape") {
          keep(null);
          finish(null);
        }
      }}
    />
  );
}

function RunRow({
  environmentId,
  run,
  canEdit,
  onOpen,
  onCancel,
  onDelete,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly canEdit: boolean;
  readonly onOpen: () => void;
  readonly onCancel: () => void;
  readonly onDelete: () => void;
}) {
  const title = useWorkflowRunTitle(environmentId, run);
  const privateLabel = usePrivacyLabel();
  const live = isRunLive(run.status);
  const now = useNow(live);
  const end = run.completedAt
    ? Date.parse(run.completedAt)
    : live
      ? now
      : Date.parse(run.updatedAt);
  const agents = useMemo(() => currentWorkflowAgents(run.agents), [run.agents]);
  const boxes = useMemo(() => {
    const out: Array<{ id: string; status: WorkflowBoxStatus }> = [];
    for (const node of run.snapshot.nodes) {
      if (!isAgent(node)) continue;
      out.push({
        id: node.id,
        status: previewStatus(
          agents.filter((agent) => agent.nodeId === node.id),
          live,
        ),
      });
    }
    return out;
  }, [agents, live, run.snapshot.nodes]);
  return (
    <li className="flex items-center gap-2 py-2 hover:bg-accent/40">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={onOpen}
      >
        <span className="w-18 shrink-0">
          <RunStatusBadge run={run} needsYou={boxes.some((box) => box.status === "needs")} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="line-clamp-2 text-sm wrap-anywhere">{title}</span>
          <span className="text-xs wrap-anywhere text-muted-foreground">
            {privateLabel("Task", run.snapshot.name, run.snapshot.name)} ·{" "}
            <span className="whitespace-nowrap">
              <RelativeTimeLabel at={run.createdAt} />
            </span>{" "}
            ·{" "}
            <span className="whitespace-nowrap">
              {agents.length === 1 ? "1 agent" : `${agents.length} agents`}
            </span>
          </span>
        </span>
        <span className="flex w-16 shrink-0 flex-col items-end gap-1.5 text-right text-xs tabular-nums text-muted-foreground">
          {formatElapsed(end - Date.parse(run.createdAt))}
          <span
            className="hidden flex-wrap items-center justify-end gap-1 @xs/runs:flex"
            aria-hidden
          >
            {boxes.map((box) => (
              <span
                key={box.id}
                className={cn(
                  "size-2 rounded-full transition-colors duration-300",
                  STATUS_DOT[box.status],
                )}
              />
            ))}
          </span>
        </span>
      </button>
      <Menu>
        <MenuTrigger
          render={
            <Button variant="ghost" size="icon-xs" aria-label="Run actions" disabled={!canEdit} />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          {live ? (
            <MenuItem onClick={onCancel}>
              <SquareIcon />
              Cancel run
            </MenuItem>
          ) : (
            <MenuItem variant="destructive" onClick={onDelete}>
              <Trash2Icon />
              Remove from list
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>
    </li>
  );
}
