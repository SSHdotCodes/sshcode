import { isDeletedResult, resultWalkState } from "../../subagentResults";
import { privateNameNow, usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useThreadDetailsFold } from "./threadDetailsFolds";
import {
  SUBAGENT_LIST_ROW_HEIGHT,
  SubagentListRow,
  SubagentListRowLink,
  type SubagentListRowProps,
} from "./SubagentListRow";
import { heldRowOrder, useHeldKeys } from "./useHeldRows";
import { useResultList } from "./useResultList";
import { WindowedRows } from "./WindowedRows";
import { Input } from "../ui/input";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  currentSubagent,
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
  subagentPause,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentChatsNeedingYou,
  type SubagentNeed,
  subagentNeedsYou,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  reachableThreadRelationshipRows,
  isParentThreadRelationship,
  recordedRelatedThreadIds,
  relationshipParentId,
  threadRelationshipRowStatus,
  threadsRelatedTo,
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
import { withFinishedSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import { threadFamilyRead, type ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  SUBAGENT_FIND_HINT,
  SUBAGENT_NOT_FOUND,
  subagentFinder,
  stopSubagentWords,
  stopWorkflowWords,
} from "@t3tools/client-runtime/state/subagent-list";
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
  type OrchestrationV2UsageLimitPause,
  type ServerProvider,
  type ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { subagentsToggleNeedsConfirm } from "@t3tools/shared/chatControls";
import { SUBAGENTS_OFF_IN_SETTINGS } from "@t3tools/client-runtime/state/agent-behavior";
import { useSubagentsOffInSettings } from "../../hooks/useSettings";
import * as DateTime from "effect/DateTime";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BotIcon,
  CornerLeftUpIcon,
  GitForkIcon,
  ArrowDownToLineIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  Rows3Icon,
  SearchIcon,
  UnplugIcon,
  UsersIcon,
} from "lucide-react";
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { hasSubagentsToMessage, openBroadcast } from "../../state/broadcast";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  readThreadShell,
  useChildThreadInputs,
  useProjects,
  useServerConfigs,
  useThreadProjectionPart,
} from "../../state/entities";
import { rememberSubagentLead, useRemovedSubagents } from "../../state/subagentStart";
import { useRelatedThreadShells } from "../../state/relatedThreadShells";
import {
  threadEnvironment,
  useOlderFinishedIds,
  useDeletedFinishedIds,
  useFinishedSubagents,
  useLiveDeletedThreadKeys,
  useRemoteFinishedIds,
  useThreadFamily,
  useThreadFamilyResult,
} from "../../state/threads";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useConnectedEnvironmentIds, useEnvironmentIds } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { sendOnceWithinMinutes } from "../../state/sendOnce";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { arriveAtChat } from "../ModelComparisonView.logic";
import { toastManager } from "../ui/toast";
import { Spinner } from "../ui/spinner";
import { requestConfirmDialog } from "../../confirmDialog";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

/** The live list shows about seven rows before it scrolls, or four when finished rows share the panel so the footer stays in reach. */
const LIVE_LIST_CLASS = "max-h-[18.75rem] has-data-workflow-expanded:max-h-[min(28rem,55dvh)]";
const LIVE_LIST_WITH_FINISHED_CLASS =
  "max-h-[11.25rem] has-data-workflow-expanded:max-h-[min(28rem,55dvh)]";
const FINISHED_LIST_CLASS = "max-h-[min(22.5rem,50dvh)] has-data-workflow-expanded:max-h-[55dvh]";
/** The newest results show without opening the full list. */
const LATEST_FINISHED_COUNT = 3;

interface SubagentRowEntry {
  readonly row: ThreadRelationshipWalkRow;
  readonly live: boolean;
  readonly needsYou: SubagentNeed | null;
  /** Set while it waits for its plan's limit to reset. */
  readonly pause: OrchestrationV2UsageLimitPause | undefined;
  /** Its work ended in an error; one that was stopped is not. */
  readonly failed: boolean;
  /** It was stopped before it could finish. */
  readonly stopped: boolean;
  readonly startedAt: number;
  readonly finishedAt: number;
}

const rowEntryKey = (entry: SubagentRowEntry) => entry.row.threadId;

/** Who waits on the owner comes first; the rest keep the order they started in. */
export function orderLiveSubagents(
  entries: ReadonlyArray<SubagentRowEntry>,
): ReadonlyArray<SubagentRowEntry> {
  return entries.toSorted(
    (left, right) =>
      Number(right.needsYou !== null) - Number(left.needsYou !== null) ||
      left.startedAt - right.startedAt ||
      (left.row.threadId < right.row.threadId ? -1 : 1),
  );
}

/**
 * Newest result first. While a team still works, those of it that failed lead: three quick
 * results would push them out of sight. A failure from before that team keeps its place.
 */
export function orderFinishedSubagents(
  entries: ReadonlyArray<SubagentRowEntry>,
  live: ReadonlyArray<SubagentRowEntry>,
): { readonly entries: ReadonlyArray<SubagentRowEntry>; readonly failedCount: number } {
  const since = Math.min(
    ...live.map((entry) => entry.startedAt).filter((startedAt) => startedAt > 0),
  );
  const leads = (entry: SubagentRowEntry) => entry.failed && entry.finishedAt >= since;
  return {
    entries: entries.toSorted(
      (left, right) =>
        Number(leads(right)) - Number(leads(left)) ||
        right.finishedAt - left.finishedAt ||
        (left.row.threadId < right.row.threadId ? -1 : 1),
    ),
    failedCount: entries.filter(leads).length,
  };
}

const GROUP_LABEL_CLASS =
  "flex h-8 items-center px-2.5 text-2xs font-medium text-muted-foreground select-none";

/** What finished: the newest few, or all of them with a search by name. */
function FinishedSubagents(props: {
  readonly list: ReturnType<typeof useResultList<HTMLUListElement>>;
  readonly entries: ReadonlyArray<SubagentRowEntry>;
  /** How many of the team that still works failed; their rows come first. */
  readonly failedCount: number;
  /** How many more finished before those; their rows come once `onReachOlder` was called. */
  readonly olderCount: number;
  readonly onReachOlder: () => void;
  /** Whether those rows are still on their way. */
  readonly olderRead: ThreadFamilyRead;
  /** Everything a row can be found by: its name, model and how it ended. */
  readonly searchText: (entry: SubagentRowEntry) => string;
  readonly children: (
    entry: SubagentRowEntry,
    results: ReadonlyArray<SubagentRowEntry>,
  ) => ReactNode;
}) {
  const { entries, failedCount, olderCount, onReachOlder, olderRead, searchText } = props;
  const total = entries.length + olderCount;
  const failedTotal = entries.filter((entry) => entry.failed).length;
  const stoppedTotal = entries.filter((entry) => entry.stopped).length;
  // Under "Finished", and short enough for the panel with thousands of them.
  const outcomeLabel = [
    `All ${total.toLocaleString("en-US")}`,
    failedTotal > 0 ? `${failedTotal.toLocaleString("en-US")} failed` : null,
    stoppedTotal > 0 ? `${stoppedTotal.toLocaleString("en-US")} stopped` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const [open, toggle] = useThreadDetailsFold("agents");
  const { query, searchFor: setQuery, scroller } = props.list;
  // Pressing "All finished" is the start of a search: the field takes the typing and the list
  // comes into view. A list that was left open doesn't grab the keyboard when the panel opens.
  const [pressed, setPressed] = useState(false);
  const sectionRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pressed) sectionRef.current?.scrollIntoView({ block: "nearest" });
  }, [pressed]);
  const all = open && total > LATEST_FINISHED_COUNT;
  const finds = all ? subagentFinder(query) : null;
  const found = finds === null ? entries : entries.filter((entry) => finds(searchText(entry)));
  useLayoutEffect(() => {
    if (all)
      props.list.restoreWindow(
        (id) => found.findIndex((entry) => rowEntryKey(entry) === id),
        SUBAGENT_LIST_ROW_HEIGHT,
      );
  });
  if (total === 0) return null;
  // The newest rows fill the list, so an open one asks for the rest when it is reached for.
  const reachOlder = all && olderCount > 0 ? onReachOlder : undefined;
  return (
    <div ref={sectionRef} onPointerEnter={reachOlder} onFocus={reachOlder}>
      <div className={GROUP_LABEL_CLASS}>
        <span className="min-w-0 flex-1 truncate">
          Finished{all ? ` \u00b7 ${total.toLocaleString("en-US")}` : ""}
          {failedCount > 0 ? ` \u00b7 ${failedCount.toLocaleString("en-US")} failed` : ""}
        </span>
        {all ? (
          <ThreadDetailsControl
            part="meta"
            className="-me-1.5"
            onClick={() => {
              setPressed(false);
              setQuery("");
              toggle();
            }}
          >
            Show less
          </ThreadDetailsControl>
        ) : null}
      </div>
      {all ? (
        <>
          <div className="px-1 pb-1">
            <Input
              type="search"
              size="compact"
              value={query}
              autoFocus={pressed}
              aria-label="Find a finished subagent"
              placeholder={SUBAGENT_FIND_HINT}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          </div>
          {found.length === 0 ? (
            olderCount > 0 ? null : (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{SUBAGENT_NOT_FOUND}</p>
            )
          ) : (
            <WindowedRows
              // A new search starts at its first match.
              key={query.trim()}
              label="Finished subagents"
              scroller={scroller}
              rows={found}
              rowKey={rowEntryKey}
              rowHeight={SUBAGENT_LIST_ROW_HEIGHT}
              className={FINISHED_LIST_CLASS}
            >
              {(entry) => props.children(entry, found)}
            </WindowedRows>
          )}
          {finds !== null && olderCount > 0 ? (
            <p role="status" className="px-2.5 py-2 text-xs text-muted-foreground">
              {olderRead === "failed" ? "Could not load the older ones." : "Looking in older ones…"}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <ul aria-label="Latest finished subagents" className="m-0 list-none p-0">
            {entries.slice(0, LATEST_FINISHED_COUNT).map((entry) => (
              <Fragment key={rowEntryKey(entry)}>{props.children(entry, entries)}</Fragment>
            ))}
          </ul>
          {total > LATEST_FINISHED_COUNT ? (
            <ThreadDetailsControl
              part="row"
              tone="muted"
              onClick={() => {
                if (olderCount > 0) onReachOlder();
                setPressed(true);
                toggle();
              }}
            >
              <SearchIcon aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 truncate">
                {failedTotal === 0 && stoppedTotal === 0
                  ? `All ${total.toLocaleString("en-US")} finished`
                  : outcomeLabel}
              </span>
            </ThreadDetailsControl>
          ) : null}
        </>
      )}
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

const SETTLED_ROW_STATUSES = new Set([
  "completed",
  "failed",
  "error",
  "cancelled",
  "interrupted",
  "idle",
]);

const NO_SUBAGENTS: ReadonlyArray<OrchestrationV2Subagent> = [];

/** The lead's record of a subagent, in the shape its row draws. */
type ProjectedSubagent = RuntimeSubagent &
  Pick<
    OrchestrationV2Subagent,
    | "id"
    | "threadId"
    | "runId"
    | "nativeTaskRef"
    | "driver"
    | "providerInstanceId"
    | "origin"
    | "remote"
    | "modelSelection"
  > & { readonly nativeStatus: OrchestrationV2Subagent["status"] };

/** What the panel reads of a chat; the streamed messages and steps stay out. */
const relationshipParts = (projection: OrchestrationV2ThreadProjection) => ({
  thread: projection.thread,
  runs: projection.runs,
  subagents: projection.subagents,
  contextTransfers: projection.contextTransfers,
  providerThreads: projection.providerThreads,
  providerSessions: projection.providerSessions,
});

export function ThreadRelationshipsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useThreadProjectionPart(ref, relationshipParts);
  useThreadFamily(props.environmentId, props.threadId, "newest");
  const olderFinishedHere = useOlderFinishedIds(props.environmentId, props.threadId);
  const deleted = useDeletedFinishedIds(props.environmentId, props.threadId);
  const remoteFinishedIds = useRemoteFinishedIds(props.environmentId, props.threadId);
  const olderFinishedIds = useMemo(
    () =>
      remoteFinishedIds.length === 0
        ? olderFinishedHere
        : [...olderFinishedHere, ...remoteFinishedIds],
    [olderFinishedHere, remoteFinishedIds],
  );
  const list = useResultList<HTMLUListElement>(ref);
  const { olderWanted, setOlderWanted } = list;
  // The list of chats has no rows for these, so theirs come from the chat's own records.
  const remoteFinished = useFinishedSubagents(
    olderWanted && remoteFinishedIds.length > 0
      ? scopeThreadRef(props.environmentId, props.threadId)
      : null,
  );
  const configs = useServerConfigs();
  const privateLabel = usePrivacyLabel();
  const { removed } = useRemovedSubagents();
  const loadedSubagents = projection?.subagents;
  const allSubagents = useMemo(
    () =>
      loadedSubagents === undefined
        ? undefined
        : withFinishedSubagents(
            loadedSubagents,
            remoteFinished.subagents.filter((subagent) => subagent.remote !== undefined),
          ),
    [loadedSubagents, remoteFinished.subagents],
  );
  const recordedSubagents = useMemo(
    () =>
      removed.size === 0
        ? allSubagents
        : allSubagents?.filter((subagent) => !removed.has(subagent.id)),
    [allSubagents, removed],
  );
  const runtimeSubagents = useMemo(
    () => projectedSubagentsToRuntime(recordedSubagents ?? []),
    [recordedSubagents],
  );
  const subagentsByThreadId = useMemo((): ReadonlyMap<ThreadId | null, ProjectedSubagent> => {
    const byId = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
    return new Map(
      (recordedSubagents ?? [])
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
            autoModel: subagent.autoModel,
          },
        ]),
    );
  }, [recordedSubagents, runtimeSubagents]);
  // A workflow coordinator is already a subagent row here; the grouped model
  // is what lets that row unfold into the phases and members it ran.
  const workflowGroupsById = useMemo(
    () =>
      new Map(deriveWorkflowGroups(runtimeSubagents).map((group) => [group.workflow.id, group])),
    [runtimeSubagents],
  );
  const contextTransfers = projection?.contextTransfers;
  // The chat streams a new projection many times a second; its relations rarely change.
  const relations = useMemo(
    () =>
      recordedSubagents === undefined || contextTransfers === undefined
        ? null
        : { thread: { id: props.threadId }, subagents: recordedSubagents, contextTransfers },
    [contextTransfers, props.threadId, recordedSubagents],
  );
  const parentThreadId = projection === null ? null : relationshipParentId(projection.thread);
  // Remote subagents and linked chats are no children of this chat on this computer.
  const linkedThreadIds = useMemo(
    () => recordedRelatedThreadIds(relations, parentThreadId),
    [parentThreadId, relations],
  );
  const threadShells = useRelatedThreadShells(ref, linkedThreadIds);
  const shellsByKey = useMemo(
    () =>
      new Map(
        threadShells.map((shell) => [
          scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)),
          shell,
        ]),
      ),
    [threadShells],
  );
  const askingInputs = useChildThreadInputs(ref);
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
      ...threadsRelatedTo(
        archivedShells ?? [],
        props.threadId,
        linkedThreadIds,
        (thread) => thread,
      ),
    ];
    return deriveThreadRelationshipGraph({
      threads: shells,
      projection: relations,
      around: props.threadId,
    });
  }, [
    archivedShells,
    linkedThreadIds,
    props.environmentId,
    props.threadId,
    relations,
    threadShells,
  ]);
  // A chat the family only named is there, though its row has not come yet.
  const namedOnly = useMemo(() => new Set(olderFinishedIds), [olderFinishedIds]);
  const isMissing = (threadId: ThreadId) =>
    graph.nodes.get(threadId)?.missing === true && !namedOnly.has(threadId);
  // Whether a workflow's finished members still have chats is only in the whole family.
  const workflowMemberUnknown =
    recordedSubagents?.some((subagent) =>
      subagent.workflow?.agents.some(
        (agent) =>
          agent.childThreadId != null &&
          graph.nodes.get(agent.childThreadId as ThreadId)?.missing !== false,
      ),
    ) === true;
  const olderFrom =
    olderWanted || workflowMemberUnknown
      ? (projection?.thread.lineage.rootThreadId ?? props.threadId)
      : null;
  useThreadFamily(props.environmentId, olderFrom);
  const familyRead = threadFamilyRead(
    useThreadFamilyResult(
      olderFrom === null ? null : scopeThreadRef(props.environmentId, olderFrom),
      "all",
    ),
  );
  const olderRead =
    familyRead === "settled" && remoteFinishedIds.length > 0 ? remoteFinished.read : familyRead;
  const currentThread = projection?.thread ?? graph.nodes.get(props.threadId)?.thread;
  const currentProject = projects.find(
    (project) =>
      project.environmentId === props.environmentId && project.id === currentThread?.projectId,
  );
  const navigate = useNavigate();
  const router = useRouter();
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
  const computers = useEnvironmentIds();
  const connected = useConnectedEnvironmentIds();
  const loadTakeoverSources = useAtomCommand(orchestrationEnvironment.subagentTakeoverSources, {
    reportFailure: false,
  });
  const takeOverSubagentsCommand = useAtomCommand(orchestrationEnvironment.takeOverSubagents, {
    reportFailure: false,
  });
  // Read each time the menu opens; null while it loads, "error" when the load failed.
  const [takeoverSources, setTakeoverSources] = useState<
    ReadonlyArray<OrchestrationV2SubagentTakeoverSource> | "error" | null
  >(null);
  const [subagentsOffConfirmOpen, setSubagentsOffConfirmOpen] = useState(false);
  // Read each time the menu opens.
  const [canMessageSubagents, setCanMessageSubagents] = useState(false);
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
  const remoteSubagentEnvironmentIds = useMemo(() => {
    const ids = new Set<EnvironmentId>();
    for (const row of relationshipRows) {
      if (row.edge.kind !== "subagent" || isParentThreadRelationship(row.edge, props.threadId)) {
        continue;
      }
      const agent = subagentsByThreadId.get(row.threadId);
      const envId = agent?.remote?.environmentId ?? graph.nodes.get(row.threadId)?.environmentId;
      if (envId && envId !== props.environmentId) ids.add(envId);
    }
    return [...ids];
  }, [graph, props.environmentId, props.threadId, relationshipRows, subagentsByThreadId]);
  const liveRemoteDeletedKeys = useLiveDeletedThreadKeys(remoteSubagentEnvironmentIds);

  const { related, live, finished, failedCount, deletedCount } = useMemo(() => {
    const approvals = new Set(
      askingInputs.filter((child) => child.hasPendingApprovals).map((child) => child.id),
    );
    const asking = subagentChatsNeedingYou(askingInputs);
    const related: ThreadRelationshipWalkRow[] = [];
    const live: SubagentRowEntry[] = [];
    const finished: SubagentRowEntry[] = [];
    let deletedCount = 0;
    for (const row of relationshipRows) {
      const { edge, threadId } = row;
      if (edge.kind !== "subagent" || isParentThreadRelationship(edge, props.threadId)) {
        related.push(row);
        continue;
      }
      const projected = subagentsByThreadId.get(threadId);
      const rowEnvironmentId =
        projected?.remote?.environmentId ??
        graph.nodes.get(threadId)?.environmentId ??
        props.environmentId;
      const child = scopeThreadRef(rowEnvironmentId, threadId);
      const childKey = scopedThreadKey(child);
      const shell = shellsByKey.get(childKey);
      // The graph only sees local shells. A follow-up in a remote chat can outlive the lead's report.
      const agent =
        projected?.remote && projected.kind !== "workflow"
          ? currentSubagent(projected, shell?.source)
          : projected;
      const status = agent && agent.status !== projected?.status ? agent.status : edge.status;
      // The panel keeps reports even after their chats are deleted. Team only shows the rest.
      if (
        (!agent?.remote && deleted.has(threadId)) ||
        (shell
          ? shell.deletedAt != null
          : liveRemoteDeletedKeys.has(childKey) || isDeletedResult(child))
      ) {
        deletedCount++;
      }
      const settled = SETTLED_ROW_STATUSES.has(status ?? "");
      // Its own question, one from a subagent under it, or one on the other computer.
      const needsYou = subagentNeedsYou(shell?.source, {
        approval: approvals.has(threadId),
        any: asking.has(threadId),
      });
      const completed = Date.parse(agent?.completedAt ?? "") || 0;
      const childCompleted = shell?.source.latestRunCompletedAt;
      const entry: SubagentRowEntry = {
        row: status === edge.status ? row : { ...row, edge: { ...edge, status } },
        live: !settled || needsYou !== null,
        needsYou,
        pause: subagentPause(agent, shell?.source),
        failed: status === "failed" || status === "error",
        stopped: status === "cancelled" || status === "interrupted",
        startedAt:
          Date.parse(agent?.startedAt ?? agent?.firstSeenAt ?? shell?.createdAt ?? "") || 0,
        finishedAt: Math.max(
          completed,
          childCompleted ? DateTime.toEpochMillis(childCompleted) : 0,
        ),
      };
      (entry.live ? live : finished).push(entry);
    }
    const ordered = orderFinishedSubagents(finished, live);
    return {
      related,
      live: orderLiveSubagents(live),
      finished: ordered.entries,
      failedCount: ordered.failedCount,
      deletedCount,
    };
  }, [
    askingInputs,
    deleted,
    graph,
    liveRemoteDeletedKeys,
    props.environmentId,
    props.threadId,
    relationshipRows,
    shellsByKey,
    subagentsByThreadId,
  ]);
  // Nothing changes place under the pointer: a subagent that finishes stays in its row, with its
  // result, until the pointer leaves the list.
  const { held, holdProps, onMessagingChange } = useHeldKeys(() => live.map(rowEntryKey));
  const shownLive =
    held === null
      ? live
      : heldRowOrder({ rows: live, all: [...live, ...finished], held, keyOf: rowEntryKey });
  const heldKeys = held === null ? null : new Set(held);
  const shownFinished =
    heldKeys === null ? finished : finished.filter((entry) => !heldKeys.has(rowEntryKey(entry)));
  const olderCount = useMemo(() => {
    if (olderFinishedIds.length === 0) return 0;
    const listed = new Set<string | null>(relationshipRows.map((row) => row.threadId));
    // Taken off this list by hand: only the chat's records tell which chat that was.
    for (const subagent of remoteFinished.subagents) {
      if (removed.has(subagent.id)) listed.add(subagent.childThreadId);
    }
    return olderFinishedIds.filter((threadId) => !listed.has(threadId)).length;
  }, [olderFinishedIds, relationshipRows, remoteFinished.subagents, removed]);
  const subagentCount = live.length + finished.length + olderCount;
  const teamCount = subagentCount - deletedCount;
  // Subagents without a child thread yet have no row, so count them separately.
  const activeCount =
    (projection?.subagents.filter(
      (agent) =>
        agent.childThreadId === null &&
        (agent.status === "pending" || agent.status === "running" || agent.status === "waiting"),
    ).length ?? 0) + live.length;

  const currentShell = shellsByKey.get(scopedThreadKey(ref));
  // A subagent reports to a turn of the chat: a chat that never ran has none to report to,
  // and one that moved to another computer takes no new work here. The chat list knows both,
  // so the row does not push the rest of the panel down when the chat itself has loaded.
  const leadThread = projection?.thread ?? currentShell?.source;
  const leadRan = projection ? projection.runs.length > 0 : currentShell?.latestRun != null;
  const newSubagentProviders =
    leadRan && leadThread?.movedTo === undefined
      ? configs.get(props.environmentId)?.providers
      : undefined;
  const newSubagent =
    leadThread !== undefined && newSubagentProviders !== undefined ? (
      <NewSubagentControl
        environmentId={props.environmentId}
        threadId={props.threadId}
        projectId={leadThread.projectId}
        providers={newSubagentProviders}
        subagents={projection?.subagents ?? NO_SUBAGENTS}
      />
    ) : null;

  // The chat's subagents switch is rarely touched: it lives in the section's menu.
  // Settings > Agents at None turns every chat's switch off; the chat keeps its own choice.
  const offInSettings = useSubagentsOffInSettings(props.environmentId);
  const subagentsEnabled = !offInSettings && currentShell?.subagentsEnabled !== false;
  const setSubagents = (enabled: boolean) =>
    void runChatControlsCommand({
      environmentId: props.environmentId,
      input: { action: "subagents", threadId: props.threadId, enabled },
    }).then((result) => toastCommandFailure(result, "Could not change subagents for this chat"));
  const canToggleSubagents = canOperateChat && currentShell !== undefined;
  // A switch with the mark the other lines have, as in the composer's + menu: a check mark's
  // own column put this line's words 6 px to the right of the lines under it.
  const subagentsSwitch = canToggleSubagents ? (
    <MenuCheckboxItem
      variant="switch"
      checked={subagentsEnabled}
      disabled={offInSettings}
      onCheckedChange={(checked) =>
        subagentsToggleNeedsConfirm(checked)
          ? setSubagentsOffConfirmOpen(true)
          : setSubagents(checked)
      }
    >
      <span className="flex items-center gap-2">
        <UsersIcon
          aria-hidden
          className="-mx-0.5 size-3.5 shrink-0 text-muted-foreground opacity-80"
        />
        {offInSettings ? (
          <span className="flex flex-col">
            Subagents
            <span className="text-xs text-muted-foreground">{SUBAGENTS_OFF_IN_SETTINGS}</span>
          </span>
        ) : (
          "Subagents"
        )}
      </span>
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

  const openThread = (threadId: ThreadId, results?: ReadonlyArray<SubagentRowEntry>) => {
    const remote = subagentsByThreadId.get(threadId)?.remote;
    const ref = remote
      ? scopeThreadRef(remote.environmentId, threadId)
      : resolveRelatedThreadRef(props.environmentId, projection, threadId);
    // One that never started has no chat of its own to read its lead from.
    const lead = scopeThreadRef(props.environmentId, props.threadId);
    rememberSubagentLead(ref, lead);
    if (results) {
      const index = results.findIndex((entry) => rowEntryKey(entry) === threadId);
      list.remember(threadId, index * SUBAGENT_LIST_ROW_HEIGHT);
    }
    const siblings = results?.flatMap(({ row }) => {
      const remote = subagentsByThreadId.get(row.threadId)?.remote;
      return isMissing(row.threadId)
        ? []
        : [scopeThreadRef(remote?.environmentId ?? props.environmentId, row.threadId)];
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      ...(siblings && siblings.length > 1 ? { state: resultWalkState(ref, siblings, lead) } : {}),
    });
  };

  const merge = async () => {
    if (!latestMergeBackRun || mergeTargetThreadId === null || busyAction !== null) return;
    setBusyAction("merge");
    const sentFrom = router.state.location.pathname;
    const input = {
      sourceThreadId: props.threadId,
      targetThreadId: mergeTargetThreadId,
      runId: latestMergeBackRun.id,
    };
    const result = await sendOnceWithinMinutes(["merge back", props.environmentId, input], (id) =>
      mergeBack({
        environmentId: props.environmentId,
        input: { ...input, commandId: CommandId.make(id) },
      }),
    );
    setBusyAction(null);
    if (result._tag === "Success") {
      arriveAtChat(
        router,
        sentFrom,
        resolveRelatedThreadRef(props.environmentId, projection, mergeTargetThreadId),
        parentTitle ? `Merged back into “${parentTitle}”` : "Merged back",
      );
    } else {
      toastCommandFailure(result, "Could not merge back", {
        unconfirmed: "Check the parent chat before merging again.",
      });
    }
  };

  const detach = async () => {
    if (!canDetach || busyAction !== null) return;
    setBusyAction("detach");
    const result = await stopSession({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not disconnect agent",
        ...(cause instanceof Error && cause.message.length > 0
          ? { description: cause.message }
          : {}),
      });
    }
  };

  // Stop sits in a list people scan and click through, and a stopped run can't be picked
  // up again, so it asks first. Without a dialog host it goes ahead.
  const stopSubagent = async (
    childThreadId: ThreadId,
    agent: Pick<OrchestrationV2Subagent, "id" | "origin" | "threadId" | "remote">,
    title: string,
  ) => {
    if (stoppingId !== null) return;
    const environmentId = agent.remote?.environmentId ?? props.environmentId;
    const child = scopeThreadRef(environmentId, childThreadId);
    // The task's run belongs to the lead. Stop must follow the turn in the child's own chat.
    const readChild = () =>
      agent.origin === "app_owned" ? readThreadShell(child)?.source : undefined;
    const before = readChild();
    const words = stopSubagentWords(title);
    const confirmation = requestConfirmDialog(`${words.title}\n${words.effect}`, {
      variant: "destructive",
    });
    if (confirmation !== undefined && !(await confirmation)) return;
    const current = readChild();
    if (
      (before?.activeRunId ?? before?.latestRunId) !==
      (current?.activeRunId ?? current?.latestRunId)
    ) {
      toastManager.add({
        type: "info",
        title: "The subagent’s turn changed. Nothing was stopped.",
      });
      return;
    }
    setStoppingId(childThreadId);
    const result = await interruptTurn({
      environmentId,
      input:
        agent.origin === "provider_native"
          ? { threadId: agent.threadId, subagentId: agent.id }
          : {
              threadId: childThreadId,
              ...(current?.activeRunId ? { runId: current.activeRunId } : {}),
            },
    });
    setStoppingId(null);
    toastCommandFailure(result, words.failed);
  };

  const stopWorkflow = async (subagentId: string, title: string) => {
    if (stoppingId !== null) return;
    const words = stopWorkflowWords(title);
    const confirmation = requestConfirmDialog(`${words.title}\n${words.effect}`, {
      variant: "destructive",
    });
    if (confirmation !== undefined && !(await confirmation)) return;
    setStoppingId(subagentId);
    const result = await stopWorkflowCommand({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: NodeId.make(subagentId) },
    });
    setStoppingId(null);
    toastCommandFailure(result, words.failed);
  };

  const refreshTakeoverSources = async () => {
    setTakeoverSources(null);
    const result = await loadTakeoverSources({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    // Read ahead for its submenu, which says so itself: the menu was opened for something else.
    if (result._tag === "Failure") {
      setTakeoverSources("error");
      return;
    }
    setTakeoverSources(result.value);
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
    const summary = subagentTakeoverSummary(
      privateNameNow("Chat", source.threadId, source.title),
      result.value,
    );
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
              <Spinner aria-hidden size="sm" />
              Looking…
            </MenuItem>
          ) : takeoverSources === "error" ? (
            <MenuItem disabled>Couldn’t load chats</MenuItem>
          ) : takeoverSources.length === 0 ? (
            <MenuItem disabled>{TAKE_OVER_SUBAGENTS_EMPTY}</MenuItem>
          ) : (
            takeoverSources.map((source) => (
              <MenuItem key={source.threadId} onClick={() => void takeOverSubagents(source)}>
                <span className="min-w-0 flex-1 truncate">
                  {privateLabel("Chat", source.threadId, source.title)}
                </span>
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
      : privateLabel(
          "Chat",
          mergeTargetThreadId,
          graph.nodes.get(mergeTargetThreadId)?.thread?.title ?? "",
        );

  let askingCount = 0;
  let pausedCount = 0;
  let unreachableCount = 0;
  for (const { row, needsYou, pause } of live) {
    if (needsYou !== null) askingCount++;
    else if (pause !== undefined) pausedCount++;
    else if (computers.length !== connected.length) {
      const computer = graph.nodes.get(row.threadId)?.environmentId ?? props.environmentId;
      if (computers.includes(computer) && !connected.includes(computer)) unreachableCount++;
    }
  }
  const runningCount = activeCount - askingCount - pausedCount - unreachableCount;
  const subagentsTitle = [
    "Subagents",
    askingCount > 0 ? `${askingCount} ${askingCount === 1 ? "needs" : "need"} you` : null,
    runningCount > 0 ? `${runningCount} running` : null,
    unreachableCount > 0 ? `${unreachableCount} unreachable` : null,
    pausedCount > 0 ? `${pausedCount} paused` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const rowFacts = (threadId: ThreadId) => {
    const rowEnvironmentId = graph.nodes.get(threadId)?.environmentId ?? props.environmentId;
    const rowThread = shellsByKey.get(
      scopedThreadKey(scopeThreadRef(rowEnvironmentId, threadId)),
    )?.source;
    return {
      rowEnvironmentId,
      // An archived chat has no live shell.
      rowThread: rowThread ?? graph.nodes.get(threadId)?.thread,
      providers: configs.get(rowEnvironmentId)?.providers,
    };
  };
  const providerOf = (
    providers: ReadonlyArray<ServerProvider> | undefined,
    instanceId: string | undefined,
  ) => providers?.find((entry) => entry.instanceId === instanceId);
  const subagentTitle = (
    threadId: ThreadId,
    rowThread: OrchestrationV2ThreadShell | null | undefined,
  ) => {
    const agent = subagentsByThreadId.get(threadId);
    // A workflow's name is shorter than its child thread's title.
    const workflowName =
      agent === undefined ? undefined : workflowGroupsById.get(agent.id)?.workflow.workflowName;
    return privateLabel(
      "Chat",
      threadId,
      formatSubagentDisplayTitle(workflowName ?? rowThread?.title ?? agent?.title ?? threadId),
    );
  };
  const searchText = (entry: SubagentRowEntry) => {
    const { rowThread, providers } = rowFacts(entry.row.threadId);
    const agent = subagentsByThreadId.get(entry.row.threadId);
    const { modelLabel } = resolveSubagentMetadata({
      model: agent?.model ?? rowThread?.modelSelection?.model ?? null,
      provider: providerOf(providers, agent?.providerInstanceId ?? rowThread?.providerInstanceId),
    });
    const ended = threadRelationshipStatusLabel(entry.row.edge.status);
    return `${subagentTitle(entry.row.threadId, rowThread)} ${modelLabel} ${ended}`;
  };

  const subagentRow = (
    { row, needsYou, pause }: SubagentRowEntry,
    results?: ReadonlyArray<SubagentRowEntry>,
  ) => {
    const { threadId, edge } = row;
    const { rowEnvironmentId, rowThread, providers } = rowFacts(threadId);
    const projected = subagentsByThreadId.get(threadId);
    const workflowGroup =
      projected === undefined ? undefined : workflowGroupsById.get(projected.id);
    const agent = workflowGroup
      ? projected && { ...projected, usageLimitPause: pause }
      : currentSubagent(projected, rowThread);
    const provider = providerOf(
      providers,
      agent?.providerInstanceId ?? rowThread?.providerInstanceId,
    );
    const title = subagentTitle(threadId, rowThread);
    const canStop =
      agent !== undefined &&
      (agent.origin === "app_owned" ||
        (agent.origin === "provider_native" &&
          agent.driver === "claudeAgent" &&
          agent.runId != null &&
          agent.nativeTaskRef?.strength === "strong" &&
          agent.nativeTaskRef.nativeId !== null &&
          ["pending", "running", "waiting"].includes(agent.nativeStatus))) &&
      agent.startedAt !== null &&
      (pause !== undefined || ["pending", "running", "waiting"].includes(agent.status));
    const rowProps: SubagentListRowProps = {
      environmentId: props.environmentId,
      rowEnvironmentId,
      threadId,
      title,
      agent,
      needsYou,
      status: pause ? null : threadRelationshipRowStatus(graph, { threadId, edge }),
      provider,
      providers,
      parentThread: currentThread ?? undefined,
      parentProject: currentProject,
      missing: isMissing(threadId),
      onOpen: results ? (id) => openThread(id, results) : openThread,
      onStop:
        canStop && projected ? () => void stopSubagent(threadId, projected, title) : undefined,
      stopping: stoppingId === threadId,
      stopDisabled: stoppingId !== null,
      onMessagingChange,
    };
    if (workflowGroup === undefined || agent === undefined)
      return <SubagentListRow key={threadId} {...rowProps} />;
    const canStopWorkflow =
      canOperateWorkflow &&
      workflowGroup.workflow.status === "running" &&
      agent.origin === "provider_native" &&
      agent.driver === "claudeAgent";
    // A workflow pairs its row with a disclosure, so the row is the leading half of a split.
    return (
      <ThreadLineageWorkflowRow
        key={threadId}
        rowKey={threadId}
        group={workflowGroup}
        providerInstanceId={agent.providerInstanceId}
        provider={provider}
        providers={providers}
        driver={agent.driver}
        onOpenThread={(memberThreadId) => openThread(memberThreadId as ThreadId)}
        isThreadAvailable={(memberThreadId) =>
          graph.nodes.get(memberThreadId as ThreadId)?.missing === false
        }
        onStop={canStopWorkflow ? () => void stopWorkflow(agent.id, title) : undefined}
        stopping={stoppingId === agent.id}
        stopDisabled={stoppingId !== null}
        header={<SubagentListRowLink {...rowProps} part="primary" hasActions={canStopWorkflow} />}
      />
    );
  };

  /** The chat's parent, its forks and chats it exchanged context with. */
  const relatedRow = ({ threadId, edge }: ThreadRelationshipWalkRow) => {
    const { rowThread, providers } = rowFacts(threadId);
    const isParent = isParentThreadRelationship(edge, props.threadId);
    const isSubagent = edge.kind === "subagent";
    const isMergeTarget = threadId === mergeTargetThreadId;
    const rowStatus = threadRelationshipRowStatus(graph, { threadId, edge });
    const missing = graph.nodes.get(threadId)?.missing === true;
    const failed = rowStatus === "failed" || rowStatus === "error";
    const title = privateLabel(
      "Chat",
      threadId,
      isSubagent
        ? formatSubagentDisplayTitle(rowThread?.title ?? threadId)
        : (rowThread?.title ?? threadId),
    );
    const content = (
      <>
        <ThreadRelationshipIcon
          model={rowThread?.modelSelection?.model}
          provider={providerOf(providers, rowThread?.providerInstanceId)}
          fallbackIcon={isParent ? CornerLeftUpIcon : isSubagent ? BotIcon : GitForkIcon}
          status={rowStatus}
        />
        <span className="min-w-0 flex-1 truncate text-left leading-4 text-foreground/85">
          {title}
        </span>
        <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 motion-reduce:transition-none" />
        {!isMergeTarget && rowStatus !== null ? (
          // No status to show (a chat on the other computer): no "Unknown" label.
          <span
            className={`shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"}`}
          >
            {threadRelationshipStatusLabel(rowStatus)}
          </span>
        ) : null}
      </>
    );
    const hint = missing
      ? "This related chat is unavailable"
      : `Open ${relationshipLabel(edge, props.threadId).toLowerCase()}`;
    if (!isMergeTarget) {
      return (
        <li key={threadId} className="group flex h-8 items-center rounded-lg">
          <div className="min-w-0 flex-1">
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={
                  <ThreadDetailsControl
                    part="row"
                    disabled={missing}
                    onClick={() => openThread(threadId)}
                  />
                }
              >
                {content}
              </TooltipTrigger>
              <TooltipPopup side="left">{hint}</TooltipPopup>
            </Tooltip>
          </div>
        </li>
      );
    }
    return (
      <li key={threadId} className="group flex h-8 items-center rounded-lg">
        <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <ThreadDetailsControl
                  part="primary"
                  aria-label={
                    rowStatus === null
                      ? title
                      : `${title} ${threadRelationshipStatusLabel(rowStatus)}`
                  }
                  disabled={missing}
                  onClick={() => openThread(threadId)}
                />
              }
            >
              {content}
            </TooltipTrigger>
            <TooltipPopup side="left">{hint}</TooltipPopup>
          </Tooltip>
          <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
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
                    <Spinner aria-hidden size="xs" />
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
      </li>
    );
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-lineage-heading"
      title={related.length > 0 ? "Related chats" : subagentsTitle}
      data-thread-relationships-panel
      actions={
        canDetach || subagentsSwitch !== null || takeoverMenu !== null ? (
          <Menu
            onOpenChange={(open) => {
              if (!open) return;
              setCanMessageSubagents(hasSubagentsToMessage(ref));
              if (takeoverMenu !== null) void refreshTakeoverSources();
            }}
          >
            <MenuTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label="Subagent options"
                  disabled={busyAction !== null}
                />
              }
            >
              <MoreHorizontalIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end" className="min-w-60 max-w-(--available-width)">
              {canMessageSubagents ? (
                <MenuItem onClick={() => openBroadcast(ref)}>
                  <MessagesSquareIcon className="size-3.5" />
                  Message all subagents
                </MenuItem>
              ) : null}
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
      {related.length === 0 ? null : (
        <ul aria-label="Related chats" className="m-0 list-none p-0">
          {related.map(relatedRow)}
        </ul>
      )}
      {related.length > 0 && subagentCount > 0 ? (
        <p className={GROUP_LABEL_CLASS}>{subagentsTitle}</p>
      ) : null}
      {subagentCount === 0 ? null : (
        <div {...holdProps}>
          {shownLive.length === 0 ? null : (
            <WindowedRows
              label="Running subagents"
              rows={shownLive}
              rowKey={rowEntryKey}
              rowHeight={SUBAGENT_LIST_ROW_HEIGHT}
              className={
                shownFinished.length > 0 || olderCount > 0
                  ? LIVE_LIST_WITH_FINISHED_CLASS
                  : LIVE_LIST_CLASS
              }
            >
              {subagentRow}
            </WindowedRows>
          )}
          <FinishedSubagents
            list={list}
            entries={shownFinished}
            failedCount={failedCount}
            olderCount={olderCount}
            onReachOlder={() => setOlderWanted(true)}
            olderRead={olderRead}
            searchText={searchText}
          >
            {subagentRow}
          </FinishedSubagents>
        </div>
      )}
      {subagentCount < 2 || teamCount === 0 ? null : (
        <ThreadDetailsControl
          part="row"
          tone="muted"
          onClick={() =>
            void navigate({
              to: "/team/$leadEnvironmentId/$leadThreadId",
              params: { leadEnvironmentId: ref.environmentId, leadThreadId: ref.threadId },
            })
          }
        >
          <Rows3Icon aria-hidden className="size-4 shrink-0" />
          {teamCount === 1
            ? "Open team page"
            : `${deletedCount ? "View" : "All"} ${teamCount.toLocaleString("en-US")} on one page`}
        </ThreadDetailsControl>
      )}
      {/* One quiet last line: start a subagent yourself; says so when the chat's switch is off.
          The Settings reason is longer, so it wraps under the button in a narrow panel. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {newSubagent === null ? null : <div className="min-w-0 grow">{newSubagent}</div>}
        {canToggleSubagents && !subagentsEnabled ? (
          <span className="ms-auto shrink-0 pe-1 text-xs text-muted-foreground">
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
