import { AUTO_MODEL_LABEL, currentAutoPick } from "@t3tools/client-runtime/auto-model";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentActivityLine,
  subagentChatsNeedingYou,
  subagentLine,
  SUBAGENT_WAITS_ON_LEAD,
  type SubagentLine,
  subagentNeedsYou,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  currentSubagent,
  isActiveSubagentStatus,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { withFinishedSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import { subagentWaitsOn } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ProviderDriverKind,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { subagentBackgroundWaitLabel } from "@t3tools/shared/chatControls";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { UsersRoundIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { isElectron } from "../../env";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { cn } from "../../lib/utils";
import {
  useChildThreadInputs,
  useServerConfigs,
  useThreadProjectionPart,
  useThreadShell,
  useThreadStatus,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useRelatedThreadShells } from "../../state/relatedThreadShells";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { useRemovedSubagents } from "../../state/subagentStart";
import { useFinishedSubagents, useThreadFamily } from "../../state/threads";
import { buildThreadRouteParams, isThreadRouteSnapshotAuthoritative } from "../../threadRoutes";
import { AgentElapsed } from "../chat/AgentElapsed";
import { ThreadRelationshipIcon } from "../chat/ThreadRelationshipIcon";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import { ListState } from "../ui/list-state";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  groupTeamRows,
  TEAM_GROUPS,
  TEAM_LEAD_GONE,
  teamAsk,
  teamPlaceholder,
  teamSummary,
  type TeamRowFacts,
} from "./teamRows.logic";

const teamParts = (projection: OrchestrationV2ThreadProjection) => ({
  subagents: projection.subagents,
});

interface TeamRow extends TeamRowFacts {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly line: SubagentLine;
  readonly agent: RuntimeSubagent;
  readonly model: string | null;
  readonly modelLabel: string | null;
  readonly driver: ProviderDriverKind;
  readonly provider: ServerProvider | undefined;
  readonly computer: string | null;
  readonly finishedAtText: string | null;
  /** The request the subagent waits on, when its row names one. */
  readonly requestId: string | null;
}

// Only a live chat list can say that a chat is gone, as on the chat's own page.
const chatListLiveAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(environmentId), (state) =>
    isThreadRouteSnapshotAuthoritative(state.status),
  ).pipe(Atom.setIdleTTL(0)),
);

// In a narrow pane the time stays beside the task and its update gets the next line.
const COLUMNS =
  "grid grid-cols-[auto_1fr_auto] items-center gap-x-3 px-2 @xl/team-page:gap-x-4 @xl/team-page:px-3 @3xl/team-page:grid-cols-[1.25rem_minmax(0,5fr)_minmax(0,7fr)_9rem_8rem_4.5rem]";

/**
 * Every subagent of one lead on one page: what each is doing or what came of it, its model and
 * computer and how long it has run. Who waits on the owner leads; a row opens that subagent.
 */
export function TeamPage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const ref = useMemo(() => scopeThreadRef(environmentId, threadId), [environmentId, threadId]);
  const lead = useThreadShell(ref, true);
  const loaded = useThreadProjectionPart(ref, teamParts)?.subagents;
  const finished = useFinishedSubagents(ref);
  const { removed } = useRemovedSubagents();
  const loadedIds = useMemo(
    () => new Set(loaded?.map((subagent) => subagent.childThreadId)),
    [loaded],
  );
  const older = useMemo(
    () =>
      finished.subagents.filter(
        (subagent) => !loadedIds.has(subagent.childThreadId) && !removed.has(subagent.id),
      ),
    [finished.subagents, loadedIds, removed],
  );
  // A long chat has a thousand of them: they come on request, unless there is nothing newer.
  const [olderWanted, setOlderWanted] = useState(false);
  const olderShown = olderWanted || loadedIds.size === 0;
  const subagents = useMemo(
    () => (loaded === undefined || !olderShown ? loaded : withFinishedSubagents(loaded, older)),
    [loaded, older, olderShown],
  );
  const olderCount = olderShown ? 0 : older.length;
  const leadStatus = useThreadStatus(lead === null ? ref : null);
  const chatListLive = useAtomValue(chatListLiveAtom(environmentId));
  useThreadFamily(environmentId, threadId, "newest");
  const childIds = useMemo(
    () =>
      new Set<string>(
        (subagents ?? []).flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
      ),
    [subagents],
  );
  const shells = useRelatedThreadShells(ref, childIds);
  const asking = useChildThreadInputs(ref);
  const configs = useServerConfigs();
  const { environments } = useEnvironments();
  const hidden = usePrivacyMode();
  const navigate = useNavigate();

  const rows = useMemo((): ReadonlyArray<TeamRow> => {
    if (subagents === undefined) return [];
    const runtime = new Map(
      projectedSubagentsToRuntime(subagents).map((agent) => [agent.id, agent]),
    );
    const shellByKey = new Map(
      shells.map((shell) => [
        scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)),
        shell,
      ]),
    );
    const computers = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
    const approvals = new Set(
      asking.filter((child) => child.hasPendingApprovals).map((child) => child.id),
    );
    const askingIds = subagentChatsNeedingYou(asking);
    // A subagent that was woken again is recorded again: its newest record is the one to show.
    const byChild = new Map<ThreadId, TeamRow>();
    for (const subagent of subagents) {
      if (subagent.childThreadId === null || removed.has(subagent.id)) continue;
      const childId = subagent.childThreadId;
      const rowEnvironmentId = subagent.remote?.environmentId ?? environmentId;
      const shell = shellByKey.get(scopedThreadKey(scopeThreadRef(rowEnvironmentId, childId)));
      const recorded = runtime.get(subagent.id);
      // A workflow's record follows all its members, which its own chat does not.
      const agent =
        recorded?.kind === "workflow" ? recorded : currentSubagent(recorded, shell?.source);
      if (agent === undefined) continue;
      const waitsOn = shell === undefined ? null : subagentWaitsOn(shell.source);
      const needsYou = subagentNeedsYou(shell?.source, {
        approval: approvals.has(childId),
        any: askingIds.has(childId),
      });
      const working = isActiveSubagentStatus(agent.status);
      const provider = configs
        .get(rowEnvironmentId)
        ?.providers.find((entry) => entry.instanceId === subagent.providerInstanceId);
      const model = agent.model ?? subagent.modelSelection?.model ?? null;
      const { modelLabel } = resolveSubagentMetadata({
        model,
        modelOptions: subagent.modelSelection?.options,
        provider,
      });
      const finishedAtText = agent.completedAt ?? shell?.latestRun?.completedAt ?? null;
      const computerLabel = computers.get(rowEnvironmentId);
      byChild.set(childId, {
        threadId: childId,
        environmentId: rowEnvironmentId,
        title: formatSubagentDisplayTitle(shell?.title ?? agent.title ?? childId),
        line: subagentLine({
          status: agent.status,
          needsYou,
          usageLimitPause: agent.usageLimitPause,
          waitLabel:
            working && shell !== undefined
              ? waitsOn === "lead"
                ? SUBAGENT_WAITS_ON_LEAD
                : subagentBackgroundWaitLabel({
                    runtimeStatus: shell.runtime?.status ?? null,
                    longRunningWork: shell.longRunningWork,
                  })
              : null,
          activity: working ? subagentActivityLine(shell?.source) : null,
          progress: agent.progress,
          result: agent.result ?? agent.error ?? (working ? null : shell?.source.replyPreview),
        }),
        agent,
        model,
        modelLabel: model
          ? [modelLabel, currentAutoPick(subagent.autoModel, model) ? AUTO_MODEL_LABEL : null]
              .filter(Boolean)
              .join(" · ")
          : null,
        driver: subagent.driver,
        provider,
        // Privacy mode hides computer names along with titles.
        computer:
          computerLabel === undefined
            ? null
            : privacyLabel(hidden, "Computer", rowEnvironmentId, computerLabel),
        finishedAtText,
        requestId: shell?.source.pendingRuntimeRequest?.id ?? null,
        needsYou: needsYou !== null,
        working,
        paused: agent.usageLimitPause !== undefined,
        failed: agent.status === "failed",
        stopped: agent.status === "interrupted" || agent.status === "cancelled",
        startedAt: Date.parse(agent.startedAt ?? agent.firstSeenAt) || 0,
        finishedAt: Date.parse(finishedAtText ?? "") || 0,
      });
    }
    return [...byChild.values()];
  }, [asking, configs, environmentId, environments, hidden, removed, shells, subagents]);

  const groups = useMemo(() => groupTeamRows(rows), [rows]);
  // What each waiting subagent asks is read from the lead's computer, and only while one waits.
  const someoneAsks = groups.needsYou.length > 0 && !hidden;
  const {
    data: asked,
    refresh: refreshAsked,
    isPending: readingAsked,
  } = useEnvironmentQuery(
    useMemo(
      () => (someoneAsks ? serverEnvironment.needsYou({ environmentId, input: {} }) : null),
      [environmentId, someoneAsks],
    ),
  );
  // Overview may have read the list before this subagent asked: read it once more for each new
  // question it lacks, never on every update.
  const unlisted =
    asked === null || readingAsked
      ? ""
      : groups.needsYou
          .filter(
            (row) =>
              row.environmentId === environmentId &&
              teamAsk(asked.items, row.threadId, row.requestId) === null,
          )
          .map((row) => `${row.threadId}:${row.requestId ?? ""}`)
          .join(",");
  const checkedUnlisted = useRef("");
  useEffect(() => {
    if (unlisted === "" || checkedUnlisted.current === unlisted) return;
    checkedUnlisted.current = unlisted;
    refreshAsked();
  }, [refreshAsked, unlisted]);
  const open = (row: Pick<TeamRow, "environmentId" | "threadId">) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(row.environmentId, row.threadId)),
    });
  const leadTitle = privacyLabel(hidden, "Chat", threadId, lead?.title ?? "Team");
  const placeholder =
    rows.length > 0
      ? null
      : teamPlaceholder({
          subagentsLoaded: subagents !== undefined && finished.read !== "pending",
          lead: lead === null ? "unknown" : lead.deletedAt != null ? "deleted" : "known",
          chatListLive,
          leadStatus,
        });
  const summary = placeholder === null ? teamSummary(rows, olderCount) : null;

  return (
    <SidebarInset className="@container/team h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <UsersRoundIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-medium">{leadTitle}</h1>
          {summary ? (
            <p className="hidden text-xs text-muted-foreground @2xl/team:block">{summary}</p>
          ) : null}
        </div>
        {placeholder === "gone" ? null : (
          <Button variant="outline" size="sm" onClick={() => open({ environmentId, threadId })}>
            Open chat
          </Button>
        )}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-10 scrollbar-gutter-both">
        <div data-team-list className="@container/team-page mx-auto w-full max-w-6xl">
          {summary ? (
            <p className="mb-1 px-2 text-xs text-muted-foreground @2xl/team:hidden">{summary}</p>
          ) : null}
          {placeholder === "loading" ? (
            <p className="py-16 text-center text-sm text-muted-foreground">Loading…</p>
          ) : placeholder === "gone" ? (
            <div className="py-8">
              <ListState align="center" {...TEAM_LEAD_GONE} />
            </div>
          ) : placeholder === "nobody" ? (
            <div className="py-8">
              <ListState
                align="center"
                title="This chat has started no subagents"
                description="The ones it starts show here."
              />
            </div>
          ) : (
            <div
              aria-hidden
              className={cn(
                COLUMNS,
                "hidden pb-1 text-2xs font-medium text-muted-foreground @3xl/team-page:grid",
              )}
            >
              <span />
              <span>Subagent</span>
              <span>Activity</span>
              <span>Model</span>
              <span>Computer</span>
              <span className="text-end">Time</span>
            </div>
          )}
          {TEAM_GROUPS.map(({ group, label }) =>
            groups[group].length === 0 ? null : (
              <section key={group} aria-label={label} className="mb-4">
                <h2
                  className={cn(
                    "px-2 py-1.5 text-xs font-medium @xl/team-page:px-3",
                    group === "needsYou" ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                >
                  {label} <span className="ml-1.5 font-normal">{groups[group].length}</span>
                </h2>
                <ul className="divide-y divide-border/60 border-t border-border/60">
                  {groups[group].map((row) => (
                    // Rows off the screen cost nothing to lay out: a lead can have a thousand.
                    <li
                      key={row.threadId}
                      className="[contain-intrinsic-size:auto_2.75rem] [content-visibility:auto]"
                    >
                      <TeamRowButton
                        row={row}
                        ask={
                          group === "needsYou" && row.environmentId === environmentId
                            ? teamAsk(asked?.items, row.threadId, row.requestId)
                            : null
                        }
                        hidden={hidden}
                        onOpen={() => open(row)}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            ),
          )}
          {finished.read === "failed" && placeholder !== "gone" ? (
            <Button variant="ghost" size="sm" onClick={finished.readAgain}>
              Could not load the older ones. Try again
            </Button>
          ) : olderCount > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => setOlderWanted(true)}>
              Show {olderCount.toLocaleString("en-US")} older
            </Button>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}

// Moving between sections replaces the button even though the subagent is the same.
function keepTeamRowFocus(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (document.activeElement !== button) return;
    const list = button.closest("[data-team-list]");
    const id = button.dataset.teamRow;
    queueMicrotask(() => {
      if (
        !list?.isConnected ||
        !id ||
        button.isConnected ||
        document.activeElement !== document.body
      )
        return;
      list.querySelector<HTMLElement>(`[data-team-row="${CSS.escape(id)}"]`)?.focus();
    });
  };
}

function TeamRowButton(props: {
  readonly row: TeamRow;
  /** What the subagent asks, once its computer has said; until then the row says that it waits. */
  readonly ask: ReturnType<typeof teamAsk>;
  readonly hidden: boolean;
  readonly onOpen: () => void;
}) {
  const { row, hidden } = props;
  const activityId = useId();
  const lead = props.ask?.kind ?? row.line.lead;
  const detail = props.ask === null ? row.line.detail : props.ask.text;
  const title = privacyLabel(hidden, "Chat", row.threadId, row.title);
  const facts = [row.modelLabel, row.computer].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      ref={keepTeamRowFocus}
      data-team-row={row.threadId}
      aria-label={`Open ${title}`}
      aria-describedby={activityId}
      onClick={props.onOpen}
      className={cn(
        COLUMNS,
        "min-h-11 w-full cursor-pointer gap-y-0.5 py-1.5 text-left text-sm outline-none hover:bg-accent/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
    >
      <ThreadRelationshipIcon
        model={row.model}
        driver={row.driver}
        provider={row.provider}
        status={row.agent.usageLimitPause === undefined ? row.agent.status : null}
        needsYou={row.needsYou}
      />
      <span className="min-w-0 font-medium wrap-anywhere">{title}</span>
      <span
        id={activityId}
        className="col-start-2 col-end-4 row-start-2 min-w-0 line-clamp-2 text-xs wrap-anywhere text-muted-foreground empty:hidden @xl/team-page:col-end-3 @3xl/team-page:col-auto @3xl/team-page:row-auto @3xl/team-page:empty:block"
      >
        {lead === null ? null : (
          <span
            className={cn(
              "font-medium",
              row.line.tone === "needs-you" && "text-warning-foreground",
              row.line.tone === "failed" && "text-destructive",
            )}
          >
            {lead}
          </span>
        )}
        {lead !== null && detail !== null && !hidden ? " · " : null}
        {hidden ? null : detail}
      </span>
      {facts ? (
        <span className="col-span-2 col-start-2 truncate text-2xs text-muted-foreground @xl/team-page:col-span-1 @xl/team-page:col-start-3 @xl/team-page:row-start-2 @xl/team-page:max-w-40 @xl/team-page:text-end @3xl/team-page:hidden">
          {facts}
        </span>
      ) : null}
      <span className="hidden min-w-0 truncate text-xs text-muted-foreground @3xl/team-page:block">
        {row.modelLabel}
      </span>
      <span className="hidden min-w-0 truncate text-xs text-muted-foreground @3xl/team-page:block">
        {row.computer}
      </span>
      <span className="col-start-3 row-start-1 text-end text-xs whitespace-nowrap text-muted-foreground tabular-nums @3xl/team-page:col-auto @3xl/team-page:row-auto">
        {row.agent.usageLimitPause !== undefined ? null : row.working ? (
          <AgentElapsed agent={row.agent} compact />
        ) : row.finishedAtText !== null ? (
          <RelativeTimeLabel at={row.finishedAtText} />
        ) : null}
      </span>
    </button>
  );
}
