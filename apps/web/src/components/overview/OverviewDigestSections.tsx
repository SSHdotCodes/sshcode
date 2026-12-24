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
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { useEnvironment } from "../../state/environments";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { cn } from "../../lib/utils";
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
  stopped: "bg-destructive-foreground",
} as const;

/**
 * A row's state in a fixed slot on its first line, so every Overview title starts
 * at one edge. Amber is only for what the owner must act on.
 */
export function OverviewStateMark(props: {
  readonly tone: keyof typeof MARK_TONES;
  readonly children?: ReactNode;
}) {
  return (
    <span aria-hidden className="flex h-5 w-3.5 shrink-0 items-center justify-center self-start">
      {props.children ?? <span className={cn("size-2 rounded-full", MARK_TONES[props.tone])} />}
    </span>
  );
}

/** Flat hairline rows; the bleed keeps each row's mark on the heading's edge while hover fills the row. */
export const OVERVIEW_LIST_CLASS = "-mx-3 divide-y divide-border/60";

export function OverviewDigestSection(props: {
  readonly title: "Recently finished" | "In progress";
  readonly rows: ReadonlyArray<OverviewScopedRow>;
  readonly now: number;
  readonly since: number | null;
  readonly opened: number;
  readonly namesComputers: boolean;
}) {
  const { title, rows, now, since, opened, namesComputers } = props;
  const [showAll, setShowAll] = useState(false);
  if (!rows.length) return null;
  const limited = rows.length > OVERVIEW_FINISHED_LIMIT && !showAll;
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h2 className="text-sm font-medium text-muted-foreground">{title}</h2>
      <ul className={OVERVIEW_LIST_CLASS}>
        {(limited ? rows.slice(0, OVERVIEW_FINISHED_LIMIT) : rows).map((row, index) => (
          <OverviewJob
            key={row.environmentId + ":" + row.shell.id}
            row={row}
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
  working,
  now,
  since,
  opened,
  namesComputers,
  readHistory,
}: {
  row: OverviewScopedRow;
  working: boolean;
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
  const label = useEnvironment(environmentId)?.label ?? null;
  const machine = namesComputers ? label : null;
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
  const reportedAt = overviewReportAt(row, input ? (data ?? undefined) : undefined);
  const minute = useNowSecond(working, (ms) => overviewMinute(ms, row.at, reportedAt));
  const job = overviewJob(
    row,
    working,
    Math.max(now, opened, working ? minute : 0),
    since,
    hidden,
    machine,
    input ? (data ?? undefined) : undefined,
  );
  const title = privacyLabel(hidden, "Chat", shell.id, shell.title);
  const footer = job.source !== "" || job.expandable;
  return (
    <li className={cn("min-w-0 px-3 pt-3", footer ? "pb-1" : "pb-3")}>
      <button
        type="button"
        onClick={() => open(row)}
        className="group/open flex w-full min-w-0 flex-col gap-1 rounded-sm text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex w-full min-w-0 items-baseline gap-2">
          <OverviewStateMark tone={working ? "working" : "finished"} />
          <span className="min-w-0 flex-1 truncate font-medium group-hover/open:underline group-hover/open:underline-offset-4">
            {title}
          </span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{job.time}</span>
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 self-center text-muted-foreground group-hover/open:text-foreground"
          />
        </span>
        {job.latest ? (
          <span className="break-words pl-5.5 leading-relaxed">
            {expanded ? job.latest.text : job.excerpt}
          </span>
        ) : null}
        {job.current ? (
          <span className="pl-5.5 text-xs font-medium text-info-foreground">{job.current}</span>
        ) : null}
      </button>
      {/* Where it runs and when it last spoke; a row with neither keeps no empty line. */}
      {footer ? (
        <div className="flex min-h-8 items-center justify-between gap-2 pl-5.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 break-words py-1">{job.source}</span>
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
      {expanded && job.earlier.length ? (
        <ol className="mb-2 ml-5.5 grid gap-3 border-t border-border/50 pt-3 text-sm">
          {job.earlier.map((item) => (
            <li key={String(item.at) + item.text} className="grid gap-1">
              <span className="text-xs tabular-nums text-muted-foreground">{item.when}</span>
              <span className="break-words">{item.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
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
  const change = async () => {
    if (busy) return;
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
        <OverviewStateMark tone={kind === "failed" ? "stopped" : "act"} />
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
          <Button size="sm" disabled={busy} onClick={() => void change()}>
            Retry
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => open(row)}>
          Open
        </Button>
        {kind === "no-progress" && shell.activeRunId !== null ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void change()}>
            Stop
          </Button>
        ) : null}
      </div>
    </li>
  );
}
