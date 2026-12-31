import { localDateTimeFormatter } from "@t3tools/shared/dayTime";
import type { PlanWork, PlanWorkRow } from "@t3tools/client-runtime/state/plan-work";
import { formatReadTime } from "@t3tools/shared/usageLimits";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";

import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Rows shown before asking for more. */
const FIRST_ROWS = 6;
const longDay = localDateTimeFormatter("en-US", {
  weekday: "long",
  month: "short",
  day: "numeric",
});
const noon = (day: string) => Date.parse(`${day}T12:00:00`);
const points = (value: number) => `${value < 1 && value > 0 ? "<1" : Math.round(value)}%`;

/** Where a weekly limit went: its chats with their subagents, the models, and each day. */
export function PlanWorkList({
  title,
  used,
  work,
  now,
}: {
  readonly title: string;
  /** The limit's own reading, when the rows add up to it. */
  readonly used: string | null;
  readonly work: PlanWork;
  readonly now: number;
}) {
  const [all, setAll] = useState(false);
  const empty =
    work.rows.length === 0 &&
    !used &&
    work.models.length === 0 &&
    work.days.length < 2 &&
    !work.note;
  if (work.status === "loading" || empty)
    return (
      <div className="flex flex-wrap items-baseline gap-x-4">
        <h3 className="mb-1 min-w-34 font-medium text-foreground">{title}</h3>
        <p className="text-muted-foreground">
          {work.status === "loading" ? "Loading activity…" : work.empty}
        </p>
      </div>
    );
  const rows = all ? work.rows : work.rows.slice(0, FIRST_ROWS);
  const widest = Math.max(1, work.rows[0]?.percent ?? 0);
  const hidden = work.rows.length - rows.length;
  return (
    <div>
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="font-medium text-foreground">{title}</h3>
        {used ? <span className="text-muted-foreground tabular-nums">{used}</span> : null}
      </div>
      {work.models.length > 0 ? (
        <p className="mb-2 text-muted-foreground tabular-nums">
          {work.models.map(({ name, value }) => `${name} ${value}`).join(" · ")}
        </p>
      ) : null}
      {work.days.length > 1 ? <DayBars days={work.days} /> : null}
      {rows.length === 0 ? (
        <p className="text-muted-foreground">{work.empty}</p>
      ) : (
        <ol className="space-y-0.5">
          {rows.map((row) => (
            <WorkRow key={row.threadId} row={row} widest={widest} now={now} />
          ))}
          {hidden === 0 && work.rest ? (
            <li className="flex justify-between gap-x-3 px-2 py-1 text-muted-foreground">
              <span>{work.rest.label}</span>
              <span className="tabular-nums">{work.rest.value}</span>
            </li>
          ) : null}
        </ol>
      )}
      {work.rows.length > FIRST_ROWS ? (
        <button
          type="button"
          onClick={() => setAll(!all)}
          className="mt-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent"
        >
          {all ? "Show fewer" : `Show all ${work.rows.length} chats`}
        </button>
      ) : null}
      {work.note ? <p className="mt-1 text-muted-foreground">{work.note}</p> : null}
    </div>
  );
}

function DayBars({ days }: { readonly days: PlanWork["days"] }) {
  const most = Math.max(1, ...days.map(({ percent }) => percent));
  return (
    <ol className="mb-2 flex h-16 max-w-sm items-stretch gap-1.5" aria-label="Use per day">
      {days.map(({ day, label, percent, together }) => (
        <Tooltip key={day}>
          <TooltipTrigger
            render={
              <li className="flex min-w-0 flex-1 flex-col items-center justify-end gap-0.5 text-2xs text-muted-foreground" />
            }
          >
            <span className="tabular-nums">{percent > 0 ? points(percent) : ""}</span>
            <span
              className={cn(
                "w-full max-w-7 rounded-xs bg-foreground/25",
                percent === 0 && "bg-foreground/8",
              )}
              style={{ height: `${Math.max(2, Math.round((percent / most) * 28))}px` }}
              aria-hidden
            />
            <span className="whitespace-nowrap">{label}</span>
          </TooltipTrigger>
          <TooltipPopup side="top">
            {together
              ? `Through ${longDay.format(noon(day))}, before SSHCode began to count each day`
              : longDay.format(noon(day))}
          </TooltipPopup>
        </Tooltip>
      ))}
    </ol>
  );
}

function WorkRow({
  row,
  widest,
  now,
}: {
  readonly row: PlanWorkRow;
  readonly widest: number;
  readonly now: number;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const privateLabel = usePrivacyLabel();
  const unlisted = row.subagentCount - row.subagents.length;
  return (
    <li>
      <div className="relative flex items-start gap-1 rounded-md">
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 rounded-md bg-foreground/5"
          style={{ width: `${Math.min(100, (row.percent / widest) * 100)}%` }}
        />
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: row.environmentId, threadId: row.threadId }}
          className="relative min-w-0 flex-1 rounded-md px-2 py-1.5 hover:bg-accent focus-visible:bg-accent"
        >
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-foreground/90">
              {privateLabel("Chat", row.threadId, row.title)}
            </span>
            <span className="shrink-0 text-foreground tabular-nums">{row.value}</span>
          </span>
          <span className="block truncate text-2xs text-muted-foreground">
            {[
              row.subagentCount
                ? `${row.subagentCount} ${row.subagentCount === 1 ? "subagent" : "subagents"}`
                : null,
              row.models.slice(0, 3).join(", ") || null,
              `last used ${formatReadTime(Date.parse(row.lastAt), now)}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Link>
        {row.subagents.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            aria-label={open ? "Hide subagents" : "Show subagents"}
            onClick={() => setOpen(!open)}
            className="relative grid size-8 shrink-0 place-items-center self-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent"
          >
            <ChevronRightIcon className={cn("size-3.5", open && "rotate-90")} aria-hidden />
          </button>
        ) : (
          <span className="w-8 shrink-0" aria-hidden />
        )}
      </div>
      {open ? (
        <div id={listId} className="mb-1.5 ml-3 border-l border-border/65 pl-2">
          <p className="px-2 py-1 text-2xs text-muted-foreground">{row.amount}</p>
          <ol>
            {row.subagents.map((subagent) => (
              <li key={`${subagent.environmentId}:${subagent.threadId}`}>
                <Link
                  to="/$environmentId/$threadId"
                  params={{
                    environmentId: subagent.environmentId,
                    threadId: subagent.threadId,
                  }}
                  className="flex items-baseline gap-3 rounded-md px-2 py-1 hover:bg-accent focus-visible:bg-accent"
                >
                  <span className="min-w-0 flex-1 truncate text-foreground/80">
                    {privateLabel("Chat", subagent.threadId, subagent.title)}
                  </span>
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {subagent.models.slice(0, 2).join(", ")}
                  </span>
                  <span className="w-9 shrink-0 text-right text-muted-foreground tabular-nums">
                    {subagent.value}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
          {unlisted > 0 ? (
            <p className="px-2 py-1 text-2xs text-muted-foreground">
              {`and ${unlisted} smaller ${unlisted === 1 ? "one" : "ones"}`}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
