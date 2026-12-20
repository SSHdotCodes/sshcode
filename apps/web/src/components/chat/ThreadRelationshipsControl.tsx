import { SubagentGradeBadge } from "./SubagentGradeBadge";
import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { ThreadDetailsSection, ThreadDetailsShowMore } from "./ThreadDetailsSection";
import { useThreadDetailsFold } from "./threadDetailsFolds";
import { CollapsibleSectionHeader, SectionHeaderStatus } from "../ui/collapsible-section-header";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  reachableThreadRelationshipRows,
  isParentThreadRelationship,
  threadRelationshipRowStatus,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  resolveRelatedThreadRef,
  type ThreadRelationshipEdge,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  canDetachThreadProviderSession,
  resolveLatestMergeBackRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  TAKE_OVER_SUBAGENTS_EMPTY,
  TAKE_OVER_SUBAGENTS_LABEL,
  subagentTakeoverSourceDetail,
  subagentTakeoverSummary,
} from "@t3tools/client-runtime/state/subagent-takeover";
import {
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  NodeId,
  type EnvironmentId,
  type OrchestrationV2SubagentTakeoverSource,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { subagentsToggleNeedsConfirm } from "@t3tools/shared/chatControls";
import { SUBAGENTS_OFF_IN_SETTINGS } from "@t3tools/client-runtime/state/agent-behavior";
import { useSubagentsOffInSettings } from "../../hooks/useSettings";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { groupBy } from "effect/Array";
import * as DateTime from "effect/DateTime";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BotIcon,
  CornerLeftUpIcon,
  GitForkIcon,
  ArrowDownToLineIcon,
  LoaderCircleIcon,
  MoreHorizontalIcon,
  SquareIcon,
  UnplugIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  useProjects,
  useServerConfigs,
  useThreadProjection,
  useThreadShells,
} from "../../state/entities";
import { threadEnvironment, useThreadFamily } from "../../state/threads";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentsOffDialog } from "./ComposerAddMenu";
import { NewSubagentControl } from "./NewSubagentControl";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { ThreadLineageWorkflowRow } from "./ThreadLineageWorkflowRow";

import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { randomUUID } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { requestConfirmDialog } from "../../confirmDialog";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

// Lineage paging: a busy thread can accumulate dozens of forks and subagents,
// and the panel it lives in already scrolls. Show a workable window, keep the
// rest behind Show more, and bound what is shown so the sections below Lineage
// stay reachable.
const THREAD_LINEAGE_INITIAL_COUNT = 6;
const THREAD_LINEAGE_PAGE_COUNT = 12;

export function resolveThreadLineageWindow<Row>(
  rows: ReadonlyArray<Row>,
  visibleCount: number,
): { readonly visibleRows: ReadonlyArray<Row>; readonly hiddenCount: number } {
  const visibleRows = rows.slice(0, visibleCount);
  return { visibleRows, hiddenCount: rows.length - visibleRows.length };
}

export function ThreadLineageRowList(props: {
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
  readonly children: ReactNode;
}) {
  return (
    <>
      {/*
        Bounded rather than free-growing so Lineage cannot push the rest of the
        thread details panel out of view. Plain overflow, not a ScrollArea
        component: this sits inside an already scrolling panel, where a
        max-height-only virtual viewport measures badly. Every row is a focusable
        button, so keyboard users reach and scroll the region through the rows
        themselves and the container needs no extra tab stop of its own. An
        expanded workflow asks for a taller window, so it raises the bound while
        its tree is open.
      */}
      <ul
        aria-label="Related chats"
        className="m-0 max-h-[13.5rem] list-none overflow-y-auto overscroll-contain p-0 has-data-workflow-expanded:max-h-[min(28rem,55dvh)]"
      >
        {props.children}
      </ul>
      {props.hiddenCount > 0 ? (
        <ThreadDetailsShowMore
          count={Math.min(props.hiddenCount, THREAD_LINEAGE_PAGE_COUNT)}
          onClick={props.onShowMore}
        />
      ) : null}
    </>
  );
}

/** Rows under a label are history: they wait behind the section's remembered fold. */
function ThreadLineageGroup(props: {
  readonly label: string | null;
  readonly rows: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly children: (rows: ReadonlyArray<ThreadRelationshipWalkRow>) => ReactNode;
}) {
  const [foldOpen, toggleFold] = useThreadDetailsFold("agents");
  const expanded = props.label === null || foldOpen;
  const [visibleCount, setVisibleCount] = useState(THREAD_LINEAGE_INITIAL_COUNT);
  const { visibleRows, hiddenCount } = resolveThreadLineageWindow(props.rows, visibleCount);
  const failedCount = props.rows.filter(
    ({ edge }) => edge.status === "failed" || edge.status === "error",
  ).length;
  if (props.rows.length === 0) return null;
  return (
    <div>
      {props.label ? (
        <CollapsibleSectionHeader
          variant="panel"
          expanded={expanded}
          onClick={toggleFold}
          accessory={
            // Only finished agents are grouped under a label; their failures are history.
            failedCount > 0 ? (
              <SectionHeaderStatus quiet>{failedCount} failed</SectionHeaderStatus>
            ) : null
          }
        >
          {props.label}
          {!expanded && ` (${props.rows.length})`}
        </CollapsibleSectionHeader>
      ) : null}
      {expanded ? (
        <div
          className={
            props.label
              ? "transition-[opacity,translate] duration-140 ease-drawer starting:opacity-0 starting:-translate-y-1 motion-reduce:transition-none motion-reduce:starting:opacity-100 motion-reduce:starting:translate-y-0"
              : undefined
          }
        >
          <ThreadLineageRowList
            hiddenCount={hiddenCount}
            onShowMore={() => setVisibleCount((count) => count + THREAD_LINEAGE_PAGE_COUNT)}
          >
            {props.children(visibleRows)}
          </ThreadLineageRowList>
        </div>
      ) : null}
    </div>
  );
}

function relationshipLabel(edge: ThreadRelationshipEdge, currentThreadId: ThreadId) {
  if (edge.kind === "transfer") return "Context transfer";
  if (edge.kind === "subagent") {
    return edge.sourceThreadId === currentThreadId ? "Subagent" : "Parent agent";
  }
  return edge.sourceThreadId === currentThreadId ? "Fork" : "Parent chat";
}

function relationshipThreadTitle(input: {
  readonly title: string;
  readonly isSubagent: boolean;
}): string {
  if (!input.isSubagent) return input.title;
  return formatSubagentDisplayTitle(input.title);
}

/**
 * The row's timer and hover card follow current child work, including queued
 * follow-ups whose provider turn has not started yet.
 */
function currentSubagent<Agent extends RuntimeSubagent>(
  agent: Agent | undefined,
  childThread: OrchestrationV2ThreadShell | null | undefined,
): Agent | undefined {
  const liveStatus =
    childThread?.activityRunStatus ?? (childThread?.status === "queued" ? "queued" : null);
  if (!agent || !childThread) return agent;
  const newerRun =
    childThread.latestRunRequestedAt &&
    DateTime.toEpochMillis(childThread.latestRunRequestedAt) >
      Date.parse(agent.completedAt ?? agent.startedAt ?? agent.updatedAt);
  if (!liveStatus && !newerRun) return agent;
  const status = liveStatus ?? childThread.status;
  const startedAt = liveStatus ? childThread.activityRunStartedAt : childThread.latestRunStartedAt;
  const completedAt = liveStatus ? null : childThread.latestRunCompletedAt;
  return {
    ...agent,
    status:
      status === "preparing" || status === "starting" || status === "queued"
        ? "pending"
        : status === "rolled_back"
          ? "interrupted"
          : status,
    startedAt: startedAt ? DateTime.formatIso(startedAt) : null,
    completedAt: completedAt ? DateTime.formatIso(completedAt) : null,
    // The task's output belongs to its recorded run, not newer child work.
    progress: null,
    result: null,
    error: null,
  };
}

export function ThreadRelationshipsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useThreadProjection(ref)?.projection ?? null;
  useThreadFamily(props.environmentId, projection?.thread.lineage.rootThreadId ?? props.threadId);
  const configs = useServerConfigs();
  const runtimeSubagents = useMemo(
    () => projectedSubagentsToRuntime(projection?.subagents ?? []),
    [projection?.subagents],
  );
  const subagentsByThreadId = useMemo(() => {
    const byId = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
    return new Map(
      (projection?.subagents ?? [])
        .filter((subagent) => subagent.childThreadId !== null)
        .map((subagent) => [
          subagent.childThreadId,
          {
            ...byId.get(subagent.id)!,
            id: subagent.id,
            threadId: subagent.threadId,
            runId: subagent.runId,
            nativeTaskRef: subagent.nativeTaskRef,
            nativeStatus: subagent.status,
            driver: subagent.driver,
            providerInstanceId: subagent.providerInstanceId,
            origin: subagent.origin,
            remote: subagent.remote,
            modelSelection: subagent.modelSelection,
          },
        ]),
    );
  }, [projection?.subagents, runtimeSubagents]);
  // A workflow coordinator is already a subagent row here; the grouped model
  // is what lets that row unfold into the phases and members it ran.
  const workflowGroupsById = useMemo(
    () =>
      new Map(deriveWorkflowGroups(runtimeSubagents).map((group) => [group.workflow.id, group])),
    [runtimeSubagents],
  );
  const threadShells = useThreadShells();
  const projects = useProjects();
  const archived = useArchivedThreadSnapshots([props.environmentId]);
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  const graph = useMemo(() => {
    const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
      ...threadShells
        .filter((thread) => thread.environmentId === props.environmentId)
        .map((thread) => thread.source),
      ...(archivedShells ?? []),
    ];
    return deriveThreadRelationshipGraph({ threads: shells, projection });
  }, [archivedShells, projection, props.environmentId, threadShells]);
  const currentThread = projection?.thread ?? graph.nodes.get(props.threadId)?.thread;
  const currentProject = projects.find(
    (project) =>
      project.environmentId === props.environmentId && project.id === currentThread?.projectId,
  );
  const navigate = useNavigate();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const stopSession = useAtomCommand(threadEnvironment.stopSession);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const runChatControlsCommand = useAtomCommand(serverEnvironment.chatControlsCommand, {
    reportFailure: false,
  });
  const canOperateChat = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const loadTakeoverSources = useAtomCommand(orchestrationEnvironment.subagentTakeoverSources, {
    reportFailure: false,
  });
  const takeOverSubagentsCommand = useAtomCommand(orchestrationEnvironment.takeOverSubagents, {
    reportFailure: false,
  });
  // Read each time the menu opens; null while it loads.
  const [takeoverSources, setTakeoverSources] =
    useState<ReadonlyArray<OrchestrationV2SubagentTakeoverSource> | null>(null);
  const [subagentsOffConfirmOpen, setSubagentsOffConfirmOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"merge" | "detach" | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const latestMergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergeTargetThreadId = resolveMergeBackTargetThreadId(projection);
  const relationshipRows = useMemo(
    () =>
      orderWebThreadLineageRows({
        graph,
        rows: reachableThreadRelationshipRows(
          graph,
          immediateThreadRelationships(graph, props.threadId),
          (threadId) => subagentsByThreadId.has(threadId),
        ),
        currentThreadId: props.threadId,
        mergeTargetThreadId,
      }).map((row) => {
        const agent =
          row.edge.kind === "subagent" && !isParentThreadRelationship(row.edge, props.threadId)
            ? subagentsByThreadId.get(row.threadId)
            : undefined;
        const workflowGroup = agent === undefined ? undefined : workflowGroupsById.get(agent.id);
        return workflowGroup === undefined
          ? row
          : { ...row, edge: { ...row.edge, status: workflowGroup.workflow.status } };
      }),
    [graph, mergeTargetThreadId, props.threadId, subagentsByThreadId, workflowGroupsById],
  );
  const canMerge = mergeTargetThreadId !== null && latestMergeBackRun !== null;
  const canDetach = projection ? canDetachThreadProviderSession(projection) : false;

  const {
    related = [],
    active = [],
    previous = [],
  } = groupBy(relationshipRows, ({ edge }) => {
    if (edge.kind !== "subagent" || isParentThreadRelationship(edge, props.threadId))
      return "related";
    return ["completed", "failed", "error", "cancelled", "interrupted", "idle"].includes(
      edge.status ?? "",
    )
      ? "previous"
      : "active";
  });
  const groups = [
    { id: "related", label: null, rows: related },
    { id: "active", label: null, rows: active },
    { id: "previous", label: "Previous agents", rows: previous },
  ];
  // Subagents without a child thread yet have no row, so count them separately.
  const activeCount =
    (projection?.subagents.filter(
      (agent) =>
        agent.childThreadId === null &&
        (agent.status === "pending" || agent.status === "running" || agent.status === "waiting"),
    ).length ?? 0) + active.length;

  // A subagent reports to a turn of the chat: a chat that never ran has none to report to.
  const newSubagentProviders =
    projection !== null && projection.runs.length > 0
      ? configs.get(props.environmentId)?.providers
      : undefined;
  const newSubagent =
    projection !== null && newSubagentProviders !== undefined ? (
      <NewSubagentControl
        environmentId={props.environmentId}
        threadId={props.threadId}
        projectId={projection.thread.projectId}
        providers={newSubagentProviders}
        subagents={projection.subagents}
      />
    ) : null;

  // The chat's subagents switch is rarely touched: it lives in the section's menu.
  const currentShell = threadShells.find(
    (thread) => thread.environmentId === props.environmentId && thread.id === props.threadId,
  );
  // Settings > Agents at None turns every chat's switch off; the chat keeps its own choice.
  const offInSettings = useSubagentsOffInSettings(props.environmentId);
  const subagentsEnabled = !offInSettings && currentShell?.subagentsEnabled !== false;
  const setSubagents = (enabled: boolean) =>
    void runChatControlsCommand({
      environmentId: props.environmentId,
      input: { action: "subagents", threadId: props.threadId, enabled },
    });
  const canToggleSubagents = canOperateChat && currentShell !== undefined;
  const subagentsSwitch = canToggleSubagents ? (
    <MenuCheckboxItem
      checked={subagentsEnabled}
      disabled={offInSettings}
      onCheckedChange={(checked) =>
        subagentsToggleNeedsConfirm(checked)
          ? setSubagentsOffConfirmOpen(true)
          : setSubagents(checked)
      }
    >
      {offInSettings ? (
        <span className="flex flex-col">
          Subagents
          <span className="text-xs text-muted-foreground">{SUBAGENTS_OFF_IN_SETTINGS}</span>
        </span>
      ) : (
        "Subagents"
      )}
    </MenuCheckboxItem>
  ) : null;

  if (
    relationshipRows.length === 0 &&
    activeCount === 0 &&
    newSubagent === null &&
    subagentsSwitch === null
  ) {
    return null;
  }
  const leadModel = currentShell?.modelSelection;
  const leadModelLabel =
    leadModel === undefined
      ? ""
      : (configs
          .get(props.environmentId)
          ?.providers.find((provider) => provider.instanceId === leadModel.instanceId)
          ?.models.find((model) => model.slug === leadModel.model)?.name ?? leadModel.model);

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        resolveRelatedThreadRef(props.environmentId, projection, threadId),
      ),
    });
  };

  const merge = async () => {
    if (!latestMergeBackRun || mergeTargetThreadId === null || busyAction !== null) return;
    setBusyAction("merge");
    const result = await mergeBack({
      environmentId: props.environmentId,
      input: {
        sourceThreadId: props.threadId,
        targetThreadId: mergeTargetThreadId,
        runId: latestMergeBackRun.id,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") openThread(mergeTargetThreadId);
  };

  const detach = async () => {
    if (!canDetach || busyAction !== null) return;
    setBusyAction("detach");
    await stopSession({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setBusyAction(null);
  };

  // Stop sits in a list people scan and click through, and a stopped run can't be picked
  // up again, so it asks first. Without a dialog host it goes ahead.
  const stopSubagent = async (
    childThreadId: ThreadId,
    agent: Pick<OrchestrationV2Subagent, "id" | "origin" | "threadId" | "remote">,
    title: string,
  ) => {
    if (stoppingId !== null) return;
    const confirmation = requestConfirmDialog(
      `Stop subagent “${title}”?\nWhat it has done so far stays in its chat.`,
      { variant: "destructive" },
    );
    if (confirmation !== undefined && !(await confirmation)) return;
    setStoppingId(childThreadId);
    const result = await interruptTurn({
      environmentId: agent.remote?.environmentId ?? props.environmentId,
      input:
        agent.origin === "provider_native"
          ? { threadId: agent.threadId, subagentId: agent.id }
          : { threadId: childThreadId },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: "Could not stop subagent" });
    }
  };

  const stopWorkflow = async (subagentId: string, title: string) => {
    if (stoppingId !== null) return;
    const confirmation = requestConfirmDialog(
      `Stop workflow “${title}”?\nEvery subagent it is running stops with it.`,
      { variant: "destructive" },
    );
    if (confirmation !== undefined && !(await confirmation)) return;
    setStoppingId(subagentId);
    const result = await stopWorkflowCommand({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: NodeId.make(subagentId) },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: "Could not stop workflow" });
    }
  };

  const refreshTakeoverSources = async () => {
    setTakeoverSources(null);
    const result = await loadTakeoverSources({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setTakeoverSources(result._tag === "Success" ? result.value : []);
  };

  const takeOverSubagents = async (source: OrchestrationV2SubagentTakeoverSource) => {
    const result = await takeOverSubagentsCommand({
      environmentId: props.environmentId,
      input: {
        commandId: CommandId.make(`take-over-subagents:${randomUUID()}`),
        threadId: props.threadId,
        fromThreadId: source.threadId,
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const cause = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Couldn't take over the subagents",
        ...(cause instanceof Error && cause.message.length > 0
          ? { description: cause.message }
          : {}),
      });
      return;
    }
    const summary = subagentTakeoverSummary(source.title, result.value);
    toastManager.add({ type: result.value.moved > 0 ? "success" : "info", ...summary });
  };

  // Rarely needed, so it waits in the section's menu: bring another chat's subagents here.
  // A chat that never ran has no turn for their results to wake.
  const takeoverMenu =
    canOperateChat && projection !== null && projection.runs.length > 0 ? (
      <MenuSub>
        <MenuSubTrigger>
          <ArrowDownToLineIcon className="size-3.5" />
          <MenuItemLabel>{TAKE_OVER_SUBAGENTS_LABEL}</MenuItemLabel>
        </MenuSubTrigger>
        <MenuSubPopup className="min-w-56 max-w-80">
          {takeoverSources === null ? (
            <MenuItem disabled>
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              Looking…
            </MenuItem>
          ) : takeoverSources.length === 0 ? (
            <MenuItem disabled>{TAKE_OVER_SUBAGENTS_EMPTY}</MenuItem>
          ) : (
            takeoverSources.map((source) => (
              <MenuItem key={source.threadId} onClick={() => void takeOverSubagents(source)}>
                <span className="min-w-0 flex-1 truncate">{source.title}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {subagentTakeoverSourceDetail(source.count)}
                </span>
              </MenuItem>
            ))
          )}
        </MenuSubPopup>
      </MenuSub>
    ) : null;

  const parentTitle =
    mergeTargetThreadId === null
      ? null
      : (graph.nodes.get(mergeTargetThreadId)?.thread?.title ?? null);

  return (
    <ThreadDetailsSection
      headingId="thread-details-lineage-heading"
      title={activeCount > 0 ? `Lineage · ${activeCount} active` : "Lineage"}
      data-thread-relationships-panel
      actions={
        canDetach || subagentsSwitch !== null || takeoverMenu !== null ? (
          <Menu
            onOpenChange={(open) => {
              if (open && takeoverMenu !== null) void refreshTakeoverSources();
            }}
          >
            <MenuTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label="Lineage options"
                  disabled={busyAction !== null}
                />
              }
            >
              <MoreHorizontalIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end" className="min-w-60 max-w-(--available-width)">
              {subagentsSwitch}
              {takeoverMenu}
              {canDetach ? (
                <MenuItem onClick={() => void detach()}>
                  <UnplugIcon className="size-3.5" />
                  Disconnect agent
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null
      }
    >
      {groups.map((group) => (
        <ThreadLineageGroup key={`${scopedThreadKey(ref)}:${group.id}`} {...group}>
          {(visibleRows) =>
            visibleRows.map(({ threadId, edge }) => {
              const node = graph.nodes.get(threadId);
              const rowEnvironmentId = node?.environmentId ?? props.environmentId;
              const rowThread =
                node?.environmentId === undefined
                  ? node?.thread
                  : threadShells.find(
                      (thread) =>
                        thread.environmentId === rowEnvironmentId && thread.id === threadId,
                    )?.source;
              const providers = configs.get(rowEnvironmentId)?.providers;
              const isSubagent = edge.kind === "subagent";
              const isMergeTarget = threadId === mergeTargetThreadId;
              const isParent = isParentThreadRelationship(edge, props.threadId);
              const rowStatus = threadRelationshipRowStatus(graph, { threadId, edge });
              const RelationshipIcon = isParent
                ? CornerLeftUpIcon
                : isSubagent
                  ? BotIcon
                  : GitForkIcon;
              const relationship = relationshipLabel(edge, props.threadId);
              const projectedAgent =
                isSubagent && !isParent ? subagentsByThreadId.get(threadId) : undefined;
              const workflowGroup =
                projectedAgent === undefined
                  ? undefined
                  : workflowGroupsById.get(projectedAgent.id);
              const agent = workflowGroup
                ? projectedAgent
                : currentSubagent(projectedAgent, rowThread);
              const failed = rowStatus === "failed" || rowStatus === "error";
              const canStop =
                agent &&
                (agent.origin === "app_owned" ||
                  (agent.origin === "provider_native" &&
                    agent.driver === "claudeAgent" &&
                    agent.runId != null &&
                    agent.nativeTaskRef?.strength === "strong" &&
                    agent.nativeTaskRef.nativeId !== null &&
                    ["pending", "running", "waiting"].includes(agent.nativeStatus))) &&
                agent.startedAt &&
                ["pending", "running", "waiting"].includes(agent.status);
              const threadTitle = relationshipThreadTitle({
                // A workflow's name is shorter than its child thread's title.
                title:
                  workflowGroup?.workflow.workflowName ??
                  rowThread?.title ??
                  agent?.title ??
                  threadId,
                isSubagent,
              });
              const provider = providers?.find(
                (entry) =>
                  entry.instanceId === (agent?.providerInstanceId ?? rowThread?.providerInstanceId),
              );
              const providerDriver = agent?.driver ?? provider?.driver;
              const canStopWorkflow =
                canOperateWorkflow &&
                workflowGroup?.workflow.status === "running" &&
                agent?.origin === "provider_native" &&
                providerDriver === "claudeAgent";
              const trailingVisibilityClass = (workflowGroup ? canStopWorkflow : canStop)
                ? "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
                : "";
              const project = projects.find(
                (project) =>
                  project.environmentId === rowEnvironmentId && project.id === rowThread?.projectId,
              );
              const relationshipHint = node?.missing
                ? "This related chat is unavailable"
                : `Open ${relationship.toLowerCase()} in this chat`;
              const RelationshipPopup = agent ? ThreadHoverCardPopup : TooltipPopup;
              const relationshipTooltip = agent ? (
                <SubagentTooltipContent
                  title={threadTitle}
                  model={agent.model}
                  providerInstanceId={agent.providerInstanceId}
                  origin={agent.origin}
                  modelSelection={agent.modelSelection}
                  provider={provider}
                  providers={providers}
                  driver={providerDriver}
                  elapsed={<AgentElapsed agent={agent} />}
                  status={agent.status}
                  result={agent.result}
                  progress={agent.progress}
                  parentThread={currentThread ?? undefined}
                  childThread={rowThread ?? undefined}
                  parentProject={currentProject}
                  childProject={project}
                />
              ) : (
                relationshipHint
              );
              const relationshipContent = (
                <>
                  <ThreadRelationshipIcon
                    model={
                      agent?.model ??
                      agent?.modelSelection?.model ??
                      rowThread?.modelSelection?.model
                    }
                    driver={isSubagent && !isParent ? providerDriver : undefined}
                    provider={provider}
                    fallbackIcon={RelationshipIcon}
                    status={rowStatus}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
                      {threadTitle}
                    </span>
                  </span>
                  {agent ? null : (
                    <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                  )}
                  {agent &&
                  !failed &&
                  (deriveSubagentElapsedMs(agent, 0) !== null || canStopWorkflow) ? (
                    <span
                      className={`shrink-0 text-2xs font-normal tabular-nums text-muted-foreground ${canStopWorkflow ? "min-w-6 text-end" : ""} ${trailingVisibilityClass}`}
                    >
                      <AgentElapsed agent={agent} compact />
                    </span>
                  ) : !isMergeTarget && rowStatus !== null ? (
                    // No status to show (a chat on the other computer): no "Unknown" label.
                    <span
                      className={
                        workflowGroup
                          ? "sr-only"
                          : `shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${trailingVisibilityClass}`
                      }
                    >
                      {threadRelationshipStatusLabel(rowStatus)}
                    </span>
                  ) : null}
                </>
              );
              // A workflow pairs this row with a disclosure, so it renders as the
              // leading half of a split row; everything else renders it directly.
              const relationshipLink = (
                <Tooltip>
                  <TooltipTrigger
                    delay={200}
                    render={
                      <ThreadDetailsControl
                        size="sm"
                        variant="ghost"
                        part={workflowGroup ? "primary" : "row"}
                        disabled={node?.missing === true}
                        onClick={() => openThread(threadId)}
                      />
                    }
                  >
                    {relationshipContent}
                  </TooltipTrigger>
                  <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
                </Tooltip>
              );
              if (workflowGroup && agent) {
                return (
                  <ThreadLineageWorkflowRow
                    key={threadId}
                    group={workflowGroup}
                    providerInstanceId={agent.providerInstanceId}
                    provider={provider}
                    providers={providers}
                    driver={providerDriver}
                    onOpenThread={(memberThreadId) => openThread(memberThreadId as ThreadId)}
                    isThreadAvailable={(memberThreadId) =>
                      graph.nodes.get(memberThreadId as ThreadId)?.missing === false
                    }
                    onStop={
                      canStopWorkflow ? () => void stopWorkflow(agent.id, threadTitle) : undefined
                    }
                    stopping={stoppingId === agent.id}
                    stopDisabled={stoppingId !== null}
                    header={relationshipLink}
                  />
                );
              }
              return (
                <li key={threadId} className="group relative flex h-8 items-center rounded-lg">
                  {isMergeTarget ? (
                    <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
                      <Tooltip>
                        <TooltipTrigger
                          delay={200}
                          render={
                            <ThreadDetailsControl
                              size="sm"
                              variant="ghost"
                              part="primary"
                              aria-label={
                                rowStatus === null
                                  ? threadTitle
                                  : `${threadTitle} ${threadRelationshipStatusLabel(rowStatus)}`
                              }
                              disabled={node?.missing === true}
                              onClick={() => openThread(threadId)}
                            />
                          }
                        >
                          {relationshipContent}
                        </TooltipTrigger>
                        <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
                      </Tooltip>
                      <span
                        aria-hidden="true"
                        className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS}
                      />
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              size="sm"
                              variant="ghost"
                              part="secondary"
                              aria-label={
                                parentTitle
                                  ? `Merge back to ${parentTitle}`
                                  : "Merge back to source conversation"
                              }
                              disabled={!canMerge || busyAction !== null}
                              onClick={() => void merge()}
                            >
                              {busyAction === "merge" ? (
                                <LoaderCircleIcon className="size-3 animate-spin" />
                              ) : (
                                <PullRequestGlyph.merged className="size-3" />
                              )}
                            </ThreadDetailsControl>
                          }
                        />
                        <TooltipPopup side="left">
                          {latestMergeBackRun === null
                            ? "Complete a run in this fork before merging it back"
                            : parentTitle
                              ? `Merge this conversation back into ${parentTitle}`
                              : "Merge this conversation back into its source"}
                        </TooltipPopup>
                      </Tooltip>
                      <span className="shrink-0 border border-transparent ps-1 pe-2.5 text-2xs font-medium text-muted-foreground">
                        {threadRelationshipStatusLabel(rowStatus)}
                      </span>
                    </div>
                  ) : (
                    <div className="min-w-0 flex-1">{relationshipLink}</div>
                  )}
                  {agent ? (
                    <SubagentGradeBadge
                      environmentId={props.environmentId}
                      taskId={agent.id}
                      origin={agent.origin}
                      status={agent.status}
                    />
                  ) : null}
                  {canStop && agent ? (
                    <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              size="icon-xs"
                              variant="ghost"
                              part="icon"
                              tone="destructive"
                              aria-label={`Stop subagent ${threadTitle}`}
                              disabled={stoppingId !== null}
                              onClick={() => void stopSubagent(threadId, agent, threadTitle)}
                            />
                          }
                        >
                          {stoppingId === threadId ? (
                            <LoaderCircleIcon aria-hidden className="size-3 animate-spin" />
                          ) : (
                            <SquareIcon aria-hidden className="size-3 fill-current" />
                          )}
                        </TooltipTrigger>
                        <TooltipPopup side="left">Stop subagent</TooltipPopup>
                      </Tooltip>
                    </div>
                  ) : null}
                </li>
              );
            })
          }
        </ThreadLineageGroup>
      ))}
      {/* One quiet last line: start a subagent yourself; says so when the chat's switch is off.
          The Settings reason is longer, so it wraps under the button in a narrow panel. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {newSubagent === null ? null : <div className="min-w-0 grow">{newSubagent}</div>}
        {canToggleSubagents && !subagentsEnabled ? (
          <span className="ms-auto shrink-0 pe-1 text-xs text-muted-foreground/70">
            {offInSettings ? "Subagents off in Settings › Agents" : "Subagents off"}
          </span>
        ) : null}
      </div>
      {subagentsOffConfirmOpen ? (
        <SubagentsOffDialog
          modelLabel={leadModelLabel}
          onCancel={() => setSubagentsOffConfirmOpen(false)}
          onConfirm={() => {
            setSubagentsOffConfirmOpen(false);
            setSubagents(false);
          }}
        />
      ) : null}
    </ThreadDetailsSection>
  );
}
