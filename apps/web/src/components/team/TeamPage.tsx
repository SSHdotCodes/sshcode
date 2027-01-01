import { AUTO_MODEL_LABEL, currentAutoPick } from "@t3tools/client-runtime/auto-model";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentActivityLine,
  subagentAwayLabel,
  subagentCardDetail,
  subagentChatsNeedingYou,
  subagentLine,
  subagentReportText,
  subagentSilence,
  subagentWaitLine,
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
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type ProviderDriverKind,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { focusThreadSearchSnippet } from "@t3tools/shared/threadSearch";
import { useAtomValue } from "@effect/atom-react";
import { useResultList } from "../chat/useResultList";
import { isDeletedResult, resultWalkState } from "../../subagentResults";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { ChevronDownIcon, SearchIcon, UsersRoundIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { isElectron } from "../../env";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { useClockTimeFormatter } from "../../hooks/useClockTimeFormatter";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import {
  useChildThreadInputs,
  useServerConfigs,
  useThreadProjectionPart,
  useThreadShell,
  useThreadShellPart,
  useThreadStatus,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useRelatedThreadShells } from "../../state/relatedThreadShells";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { useRemovedSubagents } from "../../state/subagentStart";
import { useDeletedFinishedIds, useFinishedSubagents, useThreadFamily } from "../../state/threads";
import { buildThreadRouteParams, isThreadRouteSnapshotAuthoritative } from "../../threadRoutes";
import { AgentElapsed } from "../chat/AgentElapsed";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import { ThreadRelationshipIcon } from "../chat/ThreadRelationshipIcon";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { HighlightedSearchText } from "../ThreadSearchMatch";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ListState } from "../ui/list-state";
import { SidebarInset } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  groupTeamRows,
  TEAM_GROUPS,
  TEAM_LEAD_GONE,
  teamAsk,
  teamCosts,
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
  readonly hasResultChat: boolean;
  readonly title: string;
  readonly line: SubagentLine;
  readonly liveActivity: ((shell: EnvironmentThreadShell) => string | null) | undefined;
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
const COLUMNS_WITH_COST = cn(
  COLUMNS,
  "@3xl/team-page:grid-cols-[1.25rem_minmax(0,5fr)_minmax(0,7fr)_7rem_6rem_4rem_3.5rem] @4xl/team-page:grid-cols-[1.25rem_minmax(0,5fr)_minmax(0,7fr)_8rem_7rem_4rem_4rem]",
);
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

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
  const deleted = useDeletedFinishedIds(environmentId, threadId);
  const { removed } = useRemovedSubagents();
  const loadedIds = useMemo(
    () => new Set(loaded?.map((subagent) => subagent.childThreadId)),
    [loaded],
  );
  const older = useMemo(
    () =>
      finished.subagents.filter(
        (subagent) =>
          !loadedIds.has(subagent.childThreadId) &&
          !removed.has(subagent.id) &&
          subagent.childThreadId !== null &&
          (subagent.remote !== undefined || !deleted.has(subagent.childThreadId)) &&
          !isDeletedResult(
            scopeThreadRef(subagent.remote?.environmentId ?? environmentId, subagent.childThreadId),
          ),
      ),
    [deleted, environmentId, finished.subagents, loadedIds, removed],
  );
  // A long chat has a thousand of them: they come on request, unless there is nothing newer.
  const hidden = usePrivacyMode();
  const { scroller, query, searchFor, remember, olderWanted, setOlderWanted, openReports } =
    useResultList<HTMLDivElement>(ref);
  const searchInput = useRef<HTMLInputElement>(null);
  const search = query.trim();
  const olderShown = olderWanted || loadedIds.size === 0 || search !== "";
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
  const asking = useChildThreadInputs(ref);
  const configs = useServerConfigs();
  const { environments } = useEnvironments();
  const navigate = useNavigate();

  // A working subagent's last words grow old without a word from the server.
  const nowMinute = useNowMinuteMs();
  const formatClockTime = useClockTimeFormatter();
  const activity = useCallback(
    (shell: EnvironmentThreadShell) =>
      subagentWaitLine(shell) ??
      subagentSilence(shell.source, nowMinute, formatClockTime) ??
      subagentActivityLine(shell.source),
    [nowMinute, formatClockTime],
  );
  // A changing line only concerns its row unless it can change which rows match.
  const searchActivity = search && !hidden ? activity : undefined;
  const shells = useRelatedThreadShells(ref, childIds, searchActivity);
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
    const computers = new Map(environments.map((entry) => [entry.environmentId, entry]));
    const approvals = new Set(
      asking.filter((child) => child.hasPendingApprovals).map((child) => child.id),
    );
    const askingIds = subagentChatsNeedingYou(asking);
    // A subagent that was woken again is recorded again: its newest record is the one to show.
    const byChild = new Map<ThreadId, TeamRow>();
    for (const subagent of subagents) {
      if (subagent.childThreadId === null || removed.has(subagent.id)) continue;
      const childId = subagent.childThreadId;
      if (!subagent.remote && deleted.has(childId)) continue;
      const rowEnvironmentId = subagent.remote?.environmentId ?? environmentId;
      const child = scopeThreadRef(rowEnvironmentId, childId);
      const shell = shellByKey.get(scopedThreadKey(child));
      if (shell ? shell.deletedAt != null : isDeletedResult(child)) continue;
      const recorded = runtime.get(subagent.id);
      // A workflow's record follows all its members, which its own chat does not.
      const agent =
        recorded?.kind === "workflow" ? recorded : currentSubagent(recorded, shell?.source);
      if (agent === undefined) continue;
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
      const computer = computers.get(rowEnvironmentId);
      const away =
        needsYou === null && agent.usageLimitPause === undefined
          ? subagentAwayLabel(agent.status, computer?.connection.phase)
          : null;
      const showsActivity =
        shell &&
        working &&
        agent.status !== "pending" &&
        needsYou === null &&
        !agent.usageLimitPause &&
        !away &&
        !hidden;
      byChild.set(childId, {
        threadId: childId,
        environmentId: rowEnvironmentId,
        hasResultChat: !working && !needsYou && !agent.usageLimitPause,
        title: privacyLabel(
          hidden,
          "Chat",
          childId,
          formatSubagentDisplayTitle(shell?.title ?? agent.title ?? childId),
        ),
        liveActivity: showsActivity && !searchActivity ? activity : undefined,
        line: subagentLine({
          status: agent.status,
          formatClockTime,
          needsYou,
          usageLimitPause: agent.usageLimitPause,
          away,
          activity: showsActivity ? searchActivity?.(shell) : null,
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
          computer === undefined
            ? null
            : privacyLabel(hidden, "Computer", rowEnvironmentId, computer.label),
        away: away !== null,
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
  }, [
    activity,
    asking,
    configs,
    deleted,
    environmentId,
    environments,
    formatClockTime,
    hidden,
    removed,
    searchActivity,
    shells,
    subagents,
  ]);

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
  const canReadUsage = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const { data: usage } = useEnvironmentQuery(
    useMemo(
      () =>
        canReadUsage
          ? serverEnvironment.threadUsage({
              environmentId,
              input: { threadId, timeZone, perSubagent: true },
            })
          : null,
      [canReadUsage, environmentId, threadId],
    ),
  );
  const someElsewhere = rows.some((row) => row.environmentId !== environmentId);
  const costs = useMemo(
    () => teamCosts(usage?.perSubagent, someElsewhere),
    [someElsewhere, usage?.perSubagent],
  );
  const columns = costs.total === null ? COLUMNS : COLUMNS_WITH_COST;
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
  const summary = placeholder === null ? teamSummary(rows, olderCount, costs.total) : null;
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean);
  const sections = TEAM_GROUPS.map(({ group, label }) => ({
    group,
    label,
    entries: groups[group].flatMap((row) => {
      const ask =
        group === "needsYou" && row.environmentId === environmentId && !hidden
          ? teamAsk(asked?.items, row.threadId, row.requestId)
          : null;
      const lead = ask?.kind ?? row.line.lead;
      const detail = hidden ? null : ask ? ask.text : row.line.detail;
      if (!words.length) return [{ row, lead, detail }];
      const facts = [label, row.title, row.modelLabel, row.computer, lead].join(" ").toLowerCase();
      const terms = words.filter((word) => !facts.includes(word));
      if (!terms.length) return [{ row, lead, detail }];
      const snippet = teamExcerpt(
        terms,
        detail,
        hidden || row.working || row.paused || row.needsYou ? null : row.agent,
      );
      return snippet === null ? [] : [{ row, lead, detail: snippet }];
    }),
  }));
  const count = sections.reduce((sum, section) => sum + section.entries.length, 0);
  const first = sections.find((section) => section.entries.length > 0)?.entries[0]?.row;
  const open = (row: TeamRow | ScopedThreadRef) => {
    const results =
      "hasResultChat" in row && row.hasResultChat
        ? sections.flatMap(({ entries }) =>
            entries.flatMap(({ row }) =>
              row.hasResultChat ? [scopeThreadRef(row.environmentId, row.threadId)] : [],
            ),
          )
        : [];
    remember(row.threadId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(row.environmentId, row.threadId)),
      ...(results.length > 1 ? { state: resultWalkState(row, results, ref) } : {}),
    });
  };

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
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto scroll-pt-12 px-5 pt-3 pb-10 scrollbar-gutter-both"
      >
        <div data-team-list className="@container/team-page mx-auto w-full max-w-6xl">
          {summary ? (
            <p className="mb-1 px-2 text-xs text-muted-foreground @2xl/team:hidden">{summary}</p>
          ) : null}
          {placeholder === null ? (
            <div className="sticky top-0 z-10 mb-2 flex items-center gap-3 bg-background py-1">
              <div className="min-w-0 max-w-sm flex-1">
                <InputGroup>
                  <InputGroupAddon>
                    <SearchIcon aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    ref={searchInput}
                    type="search"
                    size="sm"
                    value={query}
                    aria-label="Search subagents"
                    placeholder="Search subagents and reports"
                    title="Search names, activity, reports, models or computers"
                    spellCheck={false}
                    onChange={(event) => searchFor(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Escape" && query) {
                        event.preventDefault();
                        event.stopPropagation();
                        searchFor("");
                      } else if (event.key === "Enter" && count === 1 && search && first) {
                        event.preventDefault();
                        open(first);
                      }
                    }}
                  />
                  {query ? (
                    <InputGroupAddon align="inline-end">
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label="Clear search"
                        onClick={() => {
                          searchFor("");
                          searchInput.current?.focus();
                        }}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
              </div>
              {search ? (
                <span role="status" className="text-xs text-muted-foreground tabular-nums">
                  {count} of {rows.length}
                </span>
              ) : null}
            </div>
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
          ) : count === 0 ? (
            <div className="py-8">
              <ListState
                align="center"
                title={
                  finished.read === "pending"
                    ? "Searching older subagents…"
                    : "No matching subagents"
                }
              />
            </div>
          ) : (
            <div
              aria-hidden
              className={cn(
                columns,
                "me-9 hidden pb-1 text-2xs font-medium text-muted-foreground @3xl/team-page:grid",
              )}
            >
              <span />
              <span>Subagent</span>
              <span>Activity</span>
              <span>Model</span>
              <span>Computer</span>
              {costs.total === null ? null : <span className="text-end">API cost</span>}
              <span className="text-end">Time</span>
            </div>
          )}
          {sections.map(({ group, label, entries }) =>
            entries.length === 0 ? null : (
              <section key={group} aria-label={label} className="mb-4">
                <h2
                  className={cn(
                    "px-2 py-1.5 text-xs font-medium @xl/team-page:px-3",
                    group === "needsYou" ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                >
                  {label} <span className="ml-1.5 font-normal">{entries.length}</span>
                </h2>
                <ul className="divide-y divide-border/60 border-t border-border/60">
                  {entries.map(({ row, lead, detail }, index) => (
                    // Rows off the screen cost nothing to lay out: a lead can have a thousand.
                    <li
                      key={row.threadId}
                      className="group/entry relative [contain-intrinsic-size:auto_2.75rem] [content-visibility:auto]"
                    >
                      <TeamRowButton
                        row={row}
                        reopen={openReports?.has(row.agent.id) === true}
                        eager={index < 32}
                        lead={lead}
                        detail={detail}
                        query={search}
                        showReport={
                          !hidden &&
                          (group === "finished" || group === "failed" || group === "stopped")
                        }
                        columns={columns}
                        cost={
                          costs.total === null
                            ? undefined
                            : (costs.byChat.get(row.threadId) ?? null)
                        }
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

/** Check the displayed activity first. Only look past the preview for words still missing. */
function teamExcerpt(terms: string[], detail: string | null, agent: RuntimeSubagent | null) {
  const preview = detail?.toLowerCase();
  const missing = terms.filter((term) => !preview?.includes(term));
  if (detail && !missing.length) return focusThreadSearchSnippet(detail, terms.join(" "));
  if (!agent?.result) return null;
  const report = agent.result;
  const lower = report.toLowerCase();
  if (!missing.every((term) => lower.includes(term))) return null;
  // Only format the part the row will show, even if the report is many pages long.
  const term = missing[0]!;
  const hit = lower.indexOf(term);
  const start = Math.max(0, hit - 80);
  const text = subagentCardDetail(report.slice(start, hit + 280), agent.status);
  if (!text || !text.toLowerCase().includes(term)) return null;
  return focusThreadSearchSnippet(text, term);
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

function LiveActivity(props: {
  readonly row: TeamRow;
  readonly activity: (shell: EnvironmentThreadShell) => string | null;
  readonly fallback: string | null;
}) {
  return (
    useThreadShellPart(
      scopeThreadRef(props.row.environmentId, props.row.threadId),
      props.activity,
    ) ?? props.fallback
  );
}

function TeamRowButton(props: {
  readonly reopen: boolean;
  readonly eager: boolean;
  readonly showReport: boolean;
  readonly row: TeamRow;
  readonly lead: string | null;
  readonly detail: string | null;
  readonly query: string;
  readonly columns: string;
  /** What it used at API prices; null while unknown, undefined while the page has no such column. */
  readonly cost: string | null | undefined;
  readonly onOpen: () => void;
}) {
  const { row, lead, detail, query } = props;
  // The button inside a content-visibility:auto item gets its first size when the browser
  // starts laying it out, including after a jump to the end. Fill in the columns before
  // that paint. Until then the button and its text still support Tab and find-in-page.
  const [seen, setSeen] = useState(props.reopen);
  const detailed = props.eager || seen || typeof ResizeObserver === "undefined";
  const attach = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button) return;
      if (detailed) return keepTeamRowFocus(button);
      const stop = observeResize(button, ([entry]) => {
        if (entry && entry.contentRect.width > 0) setSeen(true);
      });
      const restore = keepTeamRowFocus(button);
      return () => {
        stop();
        restore?.();
      };
    },
    [detailed],
  );
  const activityId = useId();
  const title = row.title;
  const words = row.liveActivity ? (
    <LiveActivity row={row} activity={row.liveActivity} fallback={detail} />
  ) : (
    detail
  );
  const facts = [row.modelLabel, row.computer, props.cost].filter(Boolean).join(" · ");
  const button = (
    <button
      type="button"
      ref={attach}
      data-team-row={row.threadId}
      aria-label={`Open ${title}`}
      aria-describedby={activityId}
      onClick={props.onOpen}
      // Keep the intrinsic height until the columns exist. The grid's first track is
      // only icon-wide and would wrap a plain title into a tall, cached row.
      className={
        detailed
          ? cn(
              props.columns,
              "min-h-11 w-full cursor-pointer gap-y-0.5 py-1.5 text-left text-sm outline-none hover:bg-accent/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )
          : "block h-11 w-full truncate"
      }
    >
      {!detailed ? (
        <>
          {title}
          <span id={activityId}>
            {lead}
            {lead && detail ? " · " : null}
            {words}
          </span>
          {facts}
        </>
      ) : (
        <>
          <ThreadRelationshipIcon
            model={row.model}
            driver={row.driver}
            provider={row.provider}
            status={row.agent.usageLimitPause === undefined && !row.away ? row.agent.status : null}
            needsYou={row.needsYou}
          />
          <span className="min-w-0 font-medium wrap-anywhere @3xl/team-page:group-has-[details[open]]/entry:col-span-2">
            {query ? <HighlightedSearchText text={title} query={query} /> : title}
          </span>
          <span
            id={activityId}
            className="col-start-2 col-end-4 row-start-2 min-w-0 line-clamp-2 text-xs wrap-anywhere text-muted-foreground empty:hidden group-has-[details[open]]/entry:hidden @xl/team-page:col-end-3 @3xl/team-page:col-auto @3xl/team-page:row-auto @3xl/team-page:empty:block"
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
            {lead !== null && detail !== null ? " · " : null}
            {query && detail ? <HighlightedSearchText text={detail} query={query} /> : words}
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
          {props.cost === undefined ? null : (
            <span className="hidden text-end text-xs whitespace-nowrap text-muted-foreground tabular-nums @3xl/team-page:block">
              {props.cost}
            </span>
          )}
          <span className="col-start-3 row-start-1 text-end text-xs whitespace-nowrap text-muted-foreground tabular-nums @3xl/team-page:col-auto @3xl/team-page:row-auto">
            {row.agent.usageLimitPause !== undefined || row.away ? null : row.working ? (
              <AgentElapsed agent={row.agent} compact />
            ) : row.finishedAtText !== null ? (
              <RelativeTimeLabel at={row.finishedAtText} />
            ) : null}
          </span>
        </>
      )}
    </button>
  );
  const report = detailed && props.showReport ? subagentReportText(row.agent.result) : null;
  return (
    <>
      <div className="me-9">{button}</div>
      {report ? (
        <TeamReport
          key={row.agent.id}
          id={row.agent.id}
          initialOpen={props.reopen}
          title={title}
          report={report}
          query={query}
        />
      ) : null}
    </>
  );
}

function TeamReport(props: {
  id: string;
  initialOpen: boolean;
  title: string;
  report: string;
  query: string;
}) {
  // A lead can have thousands of long reports. Only mount the ones being read.
  const [open, setOpen] = useState(props.initialOpen);
  return (
    <details
      data-team-report={props.id}
      open={open}
      className="group/report"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <summary
              aria-label={`Report from ${props.title}`}
              className="absolute end-0 top-1 flex size-9 cursor-pointer list-none items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
            />
          }
        >
          <ChevronDownIcon aria-hidden className="size-4 group-open/report:rotate-180" />
        </TooltipTrigger>
        <TooltipPopup>{open ? "Hide report" : "Read report"}</TooltipPopup>
      </Tooltip>
      {open ? (
        <div className="mb-3 flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 @xl/team-page:ms-10">
          <div className="min-w-0 flex-1 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere select-text">
            {props.query ? (
              <HighlightedSearchText text={props.report} query={props.query} />
            ) : (
              props.report
            )}
          </div>
          <MessageCopyButton
            label="Copy report"
            text={props.report}
            variant="ghost"
            size="icon-xs"
          />
        </div>
      ) : null}
    </details>
  );
}
