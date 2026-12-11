import { useNavigate } from "@tanstack/react-router";
import {
  formatOverviewElapsed,
  formatOverviewTime,
  OVERVIEW_FINISHED_LIMIT,
  type OverviewScopedRow,
  type OverviewScopedStuckRow,
} from "@t3tools/client-runtime/overview-digest";
import { NEEDS_YOU_CONTINUE_TEXT } from "@t3tools/client-runtime/needsYou";
import { useState } from "react";

import { newMessageId } from "../../lib/utils";
import { threadEnvironment } from "../../state/threads";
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

export function OverviewDigestSection(props: {
  readonly title: "Finished" | "Working";
  readonly rows: ReadonlyArray<OverviewScopedRow>;
  readonly now: number;
}) {
  const { title, rows, now } = props;
  const [showAll, setShowAll] = useState(false);
  const open = useOpenOverviewChat();
  if (rows.length === 0) return null;
  const limited = title === "Finished" && rows.length > OVERVIEW_FINISHED_LIMIT && !showAll;
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <h2 className="flex items-baseline justify-between text-sm font-medium">
        {title}
        <span className="tabular-nums text-muted-foreground">{rows.length}</span>
      </h2>
      <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-card/60 dark:bg-card">
        {(limited ? rows.slice(0, OVERVIEW_FINISHED_LIMIT) : rows).map((row) => (
          <li key={`${row.environmentId}:${row.shell.id}`}>
            <button
              type="button"
              className="flex w-full items-start justify-between gap-4 px-3 py-2.5 text-left hover:bg-accent focus-visible:bg-accent"
              onClick={() => open(row)}
            >
              <span className="min-w-0 text-sm">
                <span className="block truncate font-medium">{row.shell.title}</span>
                {row.detail ? (
                  <span className="block truncate text-muted-foreground">{row.detail}</span>
                ) : null}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {title === "Finished"
                  ? formatOverviewTime(row.at)
                  : formatOverviewElapsed(row.at, now)}
              </span>
            </button>
          </li>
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

export function OverviewStuckChat({ row }: { readonly row: OverviewScopedStuckRow }) {
  const open = useOpenOverviewChat();
  const stop = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const start = useOrchestrationCommand(threadEnvironment.startTurn);
  const [busy, setBusy] = useState(false);
  const { shell, environmentId, kind } = row;
  const change = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (kind === "no-progress" && shell.activeRunId !== null) {
        await stop({ environmentId, input: { threadId: shell.id, runId: shell.activeRunId } });
      } else if (kind === "failed") {
        await start({
          environmentId,
          input: {
            threadId: shell.id,
            ...(shell.lastErrorClass === "usage_limit" && shell.latestRunId
              ? { manualContinuationOfRunId: shell.latestRunId }
              : {}),
            message: {
              messageId: newMessageId(),
              role: "user",
              text: NEEDS_YOU_CONTINUE_TEXT,
              attachments: [],
            },
            runtimeMode: shell.runtimeMode,
            interactionMode: shell.interactionMode,
            dispatchMode: "start",
          },
        });
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
      <div className="min-w-0 flex-1 text-sm">
        <p className="truncate font-medium">{shell.title}</p>
        <p className="truncate text-muted-foreground">{row.detail}</p>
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
