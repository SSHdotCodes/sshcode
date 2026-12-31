import { connectionWorkLabel, connectionWorkStatus } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import {
  overviewJob,
  overviewMinute,
  overviewReportAt,
  overviewWorkInput,
  OVERVIEW_FINISHED_LIMIT,
  type OverviewScopedRow,
  type OverviewScopedStuckRow,
} from "@t3tools/client-runtime/overview-digest";
import { failedRunContinuation, NEEDS_YOU_CONTINUE_TEXT } from "@t3tools/client-runtime/needsYou";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ModelSelection,
  type ThreadCatchUp,
} from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import * as DateTime from "effect/DateTime";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { rowProviderEntriesAtom, type RowProviderEntry } from "../../state/rowProviders";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

import { useUiStateStore } from "../../uiStateStore";
import { useNowSecond } from "../../hooks/useNowSecond";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useClockTimeFormatter } from "../../hooks/useClockTimeFormatter";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { useEnvironment } from "../../state/environments";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { cn } from "../../lib/utils";
import { groupOverviewRowsByProject, OVERVIEW_DENSE_FROM } from "./overviewRows.logic";
import { threadEnvironment } from "../../state/threads";
import { sendOnce, sentMessageIds } from "../../state/sendOnce";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";

export function useOpenOverviewChat() {
  const navigate = useNavigate();
  return ({ environmentId, shell }: OverviewScopedRow) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: shell.id },
    });
}

const MARK_TONES = {
  act: "bg-warning-foreground",
  working: "bg-info-foreground",
  finished: "bg-success-foreground",
  away: "bg-muted-foreground",
  stopped: "bg-destructive-foreground",
} as const;

/**
 * A row's state in a fixed slot on its first line, so every Overview title starts
 * at one edge. Amber is only for what the owner must act on.
 */
export function OverviewStateMark(props: {
  readonly tone: keyof typeof MARK_TONES;
  readonly entry?: RowProviderEntry | undefined;
  readonly modelSelection?: ModelSelection | undefined;
}) {
  const { entry, tone, modelSelection } = props;
  return (
    <span aria-hidden className="isolate flex h-5 w-3.5 shrink-0 items-center justify-center">
      {entry ? (
        <ProviderInstanceIcon
          model={entry.instanceId === modelSelection?.instanceId ? modelSelection.model : undefined}
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryAgentId={entry.acpRegistryAgentId}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          iconClassName="size-3.5"
          statusDotClassName={cn("size-1.5", MARK_TONES[tone])}
          indicatorBackground="var(--background)"
        />
      ) : (
        <span className={cn("size-2 rounded-full", MARK_TONES[tone])} />
      )}
    </span>
  );
}

/** Flat hairline rows; the bleed keeps each row's mark on the heading's edge while hover fills the row. */
export const OVERVIEW_LIST_CLASS = "-mx-3 divide-y divide-border/60";

export function OverviewDigestSection(props: {
  readonly initiallyShowAll?: boolean;
  readonly title: "Recently finished" | "In progress";
  readonly rows: ReadonlyArray<OverviewScopedRow>;
  readonly now: number;
  readonly since: number | null;
  readonly opened: number;
  readonly namesComputers: boolean;
}) {
  const { title, rows, now, since, opened, namesComputers } = props;
  const [showAll, setShowAll] = useState(props.initiallyShowAll ?? false);
  const hidden = usePrivacyMode();
  const projects = useProjects();
  const providers = useAtomValue(rowProviderEntriesAtom);
  const projectName = useMemo(() => {
    const names = new Map(
      projects.map((project) => [
        project.environmentId + ":" + project.id,
        privacyLabel(hidden, "Project", project.id, project.title),
      ]),
    );
    return (row: OverviewScopedRow) => names.get(row.environmentId + ":" + row.shell.projectId);
  }, [hidden, projects]);
  const provider = ({ shell, environmentId }: OverviewScopedRow) =>
    providers
      .get(environmentId)
      ?.get(shell.activeRunProviderInstanceId ?? shell.providerInstanceId);
  // Many chats at work read as a table: one line each, under the project they belong to.
  const dense = title === "In progress" && rows.length >= OVERVIEW_DENSE_FROM;
  const groups = useMemo(
    () =>
      dense ? groupOverviewRowsByProject(rows, (row) => projectName(row) ?? "No project") : [],
    [dense, projectName, rows],
  );
  if (!rows.length) return null;
  if (dense) {
    return (
      <section aria-label={title} className="flex flex-col gap-1">
        <h2
          tabIndex={-1}
          data-overview-jump="working"
          className="scroll-mt-14 text-sm font-semibold"
        >
          {title}
          <span className="ml-2 text-xs font-normal text-muted-foreground tabular-nums">
            {rows.length}
          </span>
        </h2>
        {groups.map((group) => (
          <div key={group.project} className="flex flex-col">
            {groups.length > 1 ? (
              <h3 className="pt-2 pb-1 text-xs font-medium text-muted-foreground">
                {group.project}
                <span className="ml-1.5 font-normal">{group.rows.length}</span>
              </h3>
            ) : null}
            <ul className={OVERVIEW_LIST_CLASS + " border-y border-border/60"}>
              {group.rows.map((row) => (
                <OverviewJob
                  key={row.environmentId + ":" + row.shell.id}
                  row={row}
                  entry={provider(row)}
                  working
                  dense
                  now={now}
                  since={since}
                  opened={opened}
                  namesComputers={namesComputers}
                  readHistory={false}
                />
              ))}
            </ul>
          </div>
        ))}
      </section>
    );
  }
  const limited = rows.length > OVERVIEW_FINISHED_LIMIT && !showAll;
  return (
    <section
      aria-label={title}
      data-overview-all-results={title === "Recently finished" && showAll ? "" : undefined}
      className="flex flex-col gap-1"
    >
      <h2
        tabIndex={-1}
        data-overview-jump={title === "In progress" ? "working" : "finished"}
        className="scroll-mt-14 text-sm font-semibold"
      >
        {title}
        <span className="ml-2 text-xs font-normal text-muted-foreground tabular-nums">
          {rows.length}
        </span>
      </h2>
      <ul className={OVERVIEW_LIST_CLASS}>
        {(limited ? rows.slice(0, OVERVIEW_FINISHED_LIMIT) : rows).map((row, index) => (
          <OverviewJob
            key={row.environmentId + ":" + row.shell.id}
            row={row}
            entry={provider(row)}
            project={projectName(row)}
            working={title === "In progress"}
            now={now}
            since={since}
            opened={opened}
            namesComputers={namesComputers}
            readHistory={index < OVERVIEW_FINISHED_LIMIT}
          />
        ))}
      </ul>
      {limited ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setShowAll(true)}>
            Show all {rows.length}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function OverviewJob({
  row,
  entry,
  project,
  working,
  dense = false,
  now,
  since,
  opened,
  namesComputers,
  readHistory,
}: {
  row: OverviewScopedRow;
  entry: RowProviderEntry | undefined;
  project?: string | undefined;
  working: boolean;
  /** One line: name, what it is doing now and how long. Its words and history open below. */
  dense?: boolean;
  now: number;
  since: number | null;
  opened: number;
  namesComputers: boolean;
  readHistory: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const open = useOpenOverviewChat();
  const { shell, environmentId } = row;
  const hidden = usePrivacyMode();
  const environment = useEnvironment(environmentId);
  const machine = (namesComputers && environment?.label) || null;
  // What a computer that is away or being checked said last may be over by now.
  const away = working
    ? connectionWorkStatus(environment?.connection.phase, environment?.connection.checking === true)
    : null;
  const configs = useServerConfigs();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const input =
    !hidden &&
    canRead &&
    (readHistory || expanded) &&
    configs.get(environmentId)?.environment.capabilities.threadCatchUp
      ? overviewWorkInput(shell, opened)
      : null;
  const { data } = useEnvironmentQuery(
    input ? serverEnvironment.threadCatchUp({ environmentId, input }) : null,
  );
  // Every return to the window asks again; until that answer is here, the last one about the
  // same request stands, so the row does not shrink and grow.
  const asked = shell.latestUserAuthoredMessageAt ?? shell.latestUserMessageAt;
  const askedAt = asked ? DateTime.toEpochMillis(asked) : 0;
  const [answered, setAnswered] = useState<{ askedAt: number; data: ThreadCatchUp } | null>(null);
  if (data !== null && (answered?.data !== data || answered.askedAt !== askedAt))
    setAnswered({ askedAt, data });
  const history = input
    ? (data ?? (answered?.askedAt === askedAt ? answered.data : undefined))
    : undefined;
  const reportedAt = overviewReportAt(row, history);
  const minute = useNowSecond(working && !away, (ms) => overviewMinute(ms, row.at, reportedAt));
  const localLastVisitedAt = useUiStateStore((state) =>
    shell.lastVisitedAt === undefined
      ? state.threadLastVisitedAtById[scopedThreadKey(scopeThreadRef(environmentId, shell.id))]
      : undefined,
  );
  const formatClockTime = useClockTimeFormatter();
  const job = overviewJob(
    row,
    working,
    // Opening gives a more precise time within the minute, unless the clock went back.
    Math.max(now, opened < now + 60_000 ? opened : 0, working ? minute : 0),
    since,
    hidden,
    machine,
    history,
    localLastVisitedAt,
    formatClockTime,
  );
  const title = privacyLabel(hidden, "Chat", shell.id, shell.title);
  const current = away ? connectionWorkLabel(away) : job.current;
  const time = away ? null : job.time;
  const currentTone = away ? "text-muted-foreground" : "font-medium text-info-foreground";
  const footer = job.note !== "" || job.expandable;
  const mark = (
    <OverviewStateMark
      tone={away ? "away" : working ? "working" : "finished"}
      entry={entry}
      modelSelection={shell.modelSelection}
    />
  );
  const earlier =
    expanded && job.earlier.length ? (
      <ol className="mb-2 ml-5.5 grid gap-3 border-t border-border/50 pt-3 text-sm">
        {job.earlier.map((item) => (
          <li key={String(item.at) + item.text} className="grid gap-1">
            <span className="text-xs tabular-nums text-muted-foreground">{item.when}</span>
            <span className="break-words">{item.text}</span>
          </li>
        ))}
      </ol>
    ) : null;
  if (dense) {
    const computer = machine && privacyLabel(hidden, "Computer", environmentId, machine);
    return (
      <li className="min-w-0 px-3">
        <div className="flex h-9 min-w-0 items-center gap-1 text-sm">
          <button
            type="button"
            onClick={() => open(row)}
            className="group/open flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {mark}
            <span
              className={cn(
                "shrink-0 truncate font-medium group-hover/open:underline group-hover/open:underline-offset-4",
                computer ? "w-[38%]" : "w-[45%]",
              )}
            >
              {title}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs",
                current ? currentTone : "text-muted-foreground",
              )}
            >
              {/* What the list already knows, so forty rows ask the server for nothing. */}
              {current || job.excerpt || (hidden ? null : row.detail)}
            </span>
            {computer ? (
              <span className="w-[14%] shrink-0 truncate text-right text-xs text-muted-foreground">
                {computer}
              </span>
            ) : null}
            <span className="w-12 shrink-0 text-end text-xs tabular-nums text-muted-foreground">
              {time}
            </span>
          </button>
          <button
            type="button"
            aria-label={"Updates for " + title}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={expanded ? "size-3.5 rotate-180" : "size-3.5"}
            />
          </button>
        </div>
        {expanded ? (
          <div className="flex flex-col gap-1 pb-3 pl-5.5 text-sm">
            {job.latest ? (
              <span className="break-words leading-relaxed">{job.latest.text}</span>
            ) : null}
            {job.source ? (
              <span className="text-xs text-muted-foreground">{job.source}</span>
            ) : null}
            {!job.latest && !job.source ? (
              <span className="text-xs text-muted-foreground">No update yet.</span>
            ) : null}
          </div>
        ) : null}
        {earlier}
      </li>
    );
  }
  return (
    <li className={cn("min-w-0 px-3 pt-2.5 hover:bg-accent/40", footer ? "pb-1" : "pb-2.5")}>
      <button
        type="button"
        onClick={() => open(row)}
        className="group/open flex w-full min-w-0 flex-col gap-0.5 rounded-sm text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          {mark}
          <span className="min-w-0 truncate font-medium group-hover/open:underline group-hover/open:underline-offset-4">
            {title}
          </span>
          {project ? (
            <span className="max-w-[32%] min-w-0 truncate text-xs text-muted-foreground">
              · {project}
            </span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-2 text-xs tabular-nums text-muted-foreground">
            {job.isNew ? <span className="font-medium text-info-foreground">New</span> : null}
            {time}
          </span>
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 self-center text-muted-foreground group-hover/open:text-foreground"
          />
        </span>
        {job.latest ? (
          <span
            className={cn(
              "pl-5.5 wrap-anywhere",
              expanded ? "leading-relaxed" : "text-xs leading-5 text-muted-foreground",
            )}
          >
            {expanded ? job.latest.text : job.excerpt}
          </span>
        ) : null}
        {current ? <span className={cn("pl-5.5 text-xs", currentTone)}>{current}</span> : null}
      </button>
      {/* Where it runs and when it last spoke; a row with neither keeps no empty line. */}
      {footer ? (
        <div className="flex min-h-8 items-center justify-between gap-2 pl-5.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 break-words py-1">{job.note}</span>
          {job.expandable ? (
            <button
              type="button"
              aria-label={"Updates for " + title}
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
              className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 font-medium outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {expanded ? "Less" : job.earlier.length ? "History" : "More"}
              <ChevronDownIcon aria-hidden className={expanded ? "size-3 rotate-180" : "size-3"} />
            </button>
          ) : null}
        </div>
      ) : null}
      {earlier}
    </li>
  );
}

export function OverviewStuckChat({
  row,
  namesComputers,
}: {
  readonly row: OverviewScopedStuckRow;
  readonly namesComputers: boolean;
}) {
  const open = useOpenOverviewChat();
  const label = useEnvironment(row.environmentId)?.label;
  const stop = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const start = useOrchestrationCommand(threadEnvironment.startTurn);
  const [busy, setBusy] = useState(false);
  const { shell, environmentId, kind } = row;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const entry = useAtomValue(rowProviderEntriesAtom)
    .get(environmentId)
    ?.get(shell.activeRunProviderInstanceId ?? shell.providerInstanceId);
  const change = async () => {
    if (busy || !canOperate) return;
    setBusy(true);
    try {
      if (kind === "no-progress" && shell.activeRunId !== null) {
        toastCommandFailure(
          await stop({ environmentId, input: { threadId: shell.id, runId: shell.activeRunId } }),
          "Could not stop the chat",
        );
      } else if (kind === "failed") {
        const words = ["continue", environmentId, shell.id, shell.latestRunId];
        const result = await sendOnce(words, (id) => {
          const { commandId, messageId } = sentMessageIds(id);
          return start({
            environmentId,
            input: {
              commandId,
              threadId: shell.id,
              ...failedRunContinuation(shell),
              message: {
                messageId,
                role: "user",
                text: NEEDS_YOU_CONTINUE_TEXT,
                attachments: [],
              },
              runtimeMode: shell.runtimeMode,
              interactionMode: shell.interactionMode,
              dispatchMode: "start",
            },
          });
        });
        toastCommandFailure(result, "Could not continue the chat");
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="flex items-center justify-between gap-2 px-3 py-3">
      <div className="flex min-w-0 flex-1 gap-2 text-sm">
        {/* A quiet or stuck chat is the owner's call; a stop is only a state. */}
        <OverviewStateMark
          tone={kind === "failed" ? "stopped" : "act"}
          entry={entry}
          modelSelection={shell.modelSelection}
        />
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate font-medium">{shell.title}</span>
            {namesComputers && label ? (
              <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
            ) : null}
          </p>
          <p className="truncate text-muted-foreground">{row.detail}</p>
        </div>
      </div>
      <div className="flex shrink-0 gap-1">
        {kind === "failed" ? (
          <Button size="sm" disabled={busy || !canOperate} onClick={() => void change()}>
            Try again
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => open(row)}>
          Open
        </Button>
        {kind === "no-progress" && shell.activeRunId !== null ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !canOperate}
            onClick={() => void change()}
          >
            Stop
          </Button>
        ) : null}
      </div>
    </li>
  );
}
