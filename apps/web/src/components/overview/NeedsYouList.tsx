import { useAtomValue } from "@effect/atom-react";
import {
  buildNeedsYouRows,
  NEEDS_YOU_CONTINUE_TEXT,
  needsYouAnswers,
  needsYouButtons,
  needsYouDetailText,
  needsYouLinkCommand,
  needsYouOpensFromRow,
  needsYouPlanThreadIds,
  needsYouRefreshKey,
  needsYouResumeRunId,
  waitedLabel,
  withoutResolved,
  type NeedsYouAction,
  type NeedsYouEnvironment,
  type NeedsYouRow,
} from "@t3tools/client-runtime/needsYou";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { supportsRemoteThreadLinks } from "@t3tools/client-runtime/thread-links";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  ThreadId,
  type EnvironmentId,
  type NeedsYouItem,
  type OutsideAgentSignIn,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn, newMessageId, randomUUID } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { OutsideAgentPromptDialog, useOutsideAgents } from "../OutsideAgentPrompt";
import { Button } from "../ui/button";

type EnvironmentSources = Pick<
  NeedsYouEnvironment,
  "items" | "scheduledTasks" | "outsideAgentSignIns"
> & { readonly ready: boolean };

const NO_TASKS: ReadonlyArray<ScheduledTask> = [];
const NO_SIGN_INS: ReadonlyArray<OutsideAgentSignIn> = [];
const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

/** Reads what one environment's server knows and reports it up; renders nothing. */
function NeedsYouSource(props: {
  readonly environmentId: EnvironmentId;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly onChange: (environmentId: EnvironmentId, sources: EnvironmentSources) => void;
}) {
  const { environmentId, shells, onChange } = props;
  const planThreadIds = useMemo(() => needsYouPlanThreadIds(shells), [shells]);
  const planKey = planThreadIds.join(",");
  const query = useEnvironmentQuery(
    useMemo(
      () =>
        serverEnvironment.needsYou({
          environmentId,
          input:
            planKey === ""
              ? {}
              : { planThreadIds: planKey.split(",").map((id) => ThreadId.make(id)) },
        }),
      [environmentId, planKey],
    ),
  );
  const refreshKey = useMemo(() => needsYouRefreshKey(shells), [shells]);
  const lastRefreshKey = useRef(refreshKey);
  const { refresh } = query;
  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    refresh();
  }, [refresh, refreshKey]);
  const tasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const scheduledTasks = Option.getOrNull(AsyncResult.value(tasksResult))?.tasks ?? NO_TASKS;
  const { pending } = useOutsideAgents(environmentId);
  // A server that predates the list fails the request; the rest still shows.
  const items: ReadonlyArray<NeedsYouItem> | null = query.data?.items ?? null;
  const ready = query.isSuccess || query.error !== null;
  useEffect(() => {
    onChange(environmentId, {
      items,
      ready,
      scheduledTasks,
      outsideAgentSignIns: pending.length === 0 ? NO_SIGN_INS : pending,
    });
  }, [environmentId, items, onChange, pending, ready, scheduledTasks]);
  return null;
}

function actionFailure(
  result: AtomCommandResult<unknown, unknown>,
  fallback: string,
): string | null {
  if (result._tag === "Success") return null;
  if (isAtomCommandInterrupted(result)) return fallback;
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error && cause.message.trim() ? cause.message : fallback;
}

/**
 * Overview's list of everything that waits on the person, across every
 * connected machine, with the buttons that resolve each one in place.
 */
export function NeedsYouList(props: {
  readonly onRowsChange: (rows: ReadonlyArray<NeedsYouRow>, ready: boolean) => void;
  readonly stuckRows: ReadonlyArray<React.ReactNode>;
}) {
  const environmentIds = useConnectedEnvironmentIds();
  const shells = useThreadShells();
  const configs = useServerConfigs();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00.000Z`);
  const [sources, setSources] = useState<ReadonlyMap<EnvironmentId, EnvironmentSources>>(
    () => new Map(),
  );
  const onSourceChange = useCallback((environmentId: EnvironmentId, next: EnvironmentSources) => {
    setSources((current) => {
      const previous = current.get(environmentId);
      if (
        previous?.items === next.items &&
        previous.ready === next.ready &&
        previous.scheduledTasks === next.scheduledTasks &&
        previous.outsideAgentSignIns === next.outsideAgentSignIns
      )
        return current;
      return new Map(current).set(environmentId, next);
    });
  }, []);
  const shellsByEnvironment = useMemo(() => {
    const grouped = new Map<EnvironmentId, EnvironmentThreadShell[]>();
    for (const shell of shells) {
      const list = grouped.get(shell.environmentId);
      if (list) list.push(shell);
      else grouped.set(shell.environmentId, [shell]);
    }
    return grouped;
  }, [shells]);

  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewing, setReviewing] = useState<EnvironmentId | null>(null);

  const allRows = useMemo(
    () =>
      buildNeedsYouRows(
        environmentIds.map((environmentId) => {
          const source = sources.get(environmentId);
          return {
            environmentId,
            includePausedLinks: true,
            includeRemoteLinks: supportsRemoteThreadLinks(
              configs.get(environmentId)?.environment.capabilities ?? {},
            ),
            shells: shellsByEnvironment.get(environmentId) ?? [],
            items: source?.items ?? null,
            providers: configs.get(environmentId)?.providers ?? NO_PROVIDERS,
            scheduledTasks: source?.scheduledTasks ?? NO_TASKS,
            outsideAgentSignIns: source?.outsideAgentSignIns ?? NO_SIGN_INS,
          };
        }),
        now,
      ),
    [configs, environmentIds, now, shellsByEnvironment, sources],
  );
  const rows = useMemo(() => withoutResolved(allRows, resolved), [allRows, resolved]);

  const { onRowsChange } = props;
  const ready = environmentIds.every((id) => sources.get(id)?.ready === true);
  useEffect(() => onRowsChange(rows, ready), [onRowsChange, ready, rows]);

  const entriesByEnvironment = useMemo(() => {
    const map = new Map<EnvironmentId, ReadonlyMap<string, ProviderInstanceEntry>>();
    for (const environmentId of environmentIds) {
      const entries = deriveProviderInstanceEntries(configs.get(environmentId)?.providers ?? []);
      map.set(environmentId, new Map(entries.map((entry) => [String(entry.instanceId), entry])));
    }
    return map;
  }, [configs, environmentIds]);

  const navigate = useNavigate();
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, { reportFailure: false });
  const changeLink = useAtomCommand(serverEnvironment.threadLinksCommand, { reportFailure: false });
  const remoteLink = useAtomCommand(serverEnvironment.threadLinksRemote, { reportFailure: false });

  const open = (row: NeedsYouRow) => {
    if (row.openThreadId !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: row.environmentId, threadId: row.openThreadId },
      });
    } else if (row.kind === "scheduled-task") {
      void navigate({ to: "/settings/scheduled-tasks" });
    }
  };

  // Row keys carry the request, run or task they are about, so a key never comes back.
  const act = async (row: NeedsYouRow, action: NeedsYouAction) => {
    if (action.type === "open") return open(row);
    if (action.type === "sign-in") return void navigate({ to: "/settings/providers" });
    if (action.type === "outside-agent") return setReviewing(row.environmentId);
    const { environmentId } = row;
    const threadId = row.threadId;
    let result: AtomCommandResult<unknown, unknown> | null = null;
    setBusy((current) => new Set(current).add(row.key));
    try {
      const linkInput = needsYouLinkCommand(row, action, CommandId.make(randomUUID()));
      if (linkInput !== null) {
        result = await changeLink({ environmentId, input: linkInput });
      } else if (
        (action.type === "remote-approve" || action.type === "remote-decline") &&
        threadId
      ) {
        result = await remoteLink({
          environmentId,
          input: {
            action: action.type === "remote-approve" ? "approve" : "decline",
            commandId: CommandId.make(randomUUID()),
            threadId,
            linkId: action.linkId,
          },
        });
      } else if (
        (action.type === "remote-deliver-held" || action.type === "remote-discard-held") &&
        threadId
      ) {
        const listed = await remoteLink({
          environmentId,
          input: {
            action: "list-held",
            commandId: CommandId.make(randomUUID()),
            threadId,
            linkId: action.linkId,
          },
        });
        const heldId = listed._tag === "Success" ? listed.value.held?.[0]?.heldId : undefined;
        result =
          heldId === undefined
            ? listed
            : await remoteLink({
                environmentId,
                input: {
                  action: action.type === "remote-deliver-held" ? "deliver-held" : "discard-held",
                  commandId: CommandId.make(randomUUID()),
                  threadId,
                  linkId: action.linkId,
                  heldId,
                },
              });
      } else if (action.type === "approval" && threadId && row.item?.requestId) {
        result = await respondToApproval({
          environmentId,
          input: { threadId, requestId: row.item.requestId, decision: action.decision },
        });
      } else if (action.type === "answer" && threadId && row.item?.requestId) {
        result = await respondToUserInput({
          environmentId,
          input: { threadId, requestId: row.item.requestId, answers: needsYouAnswers(action) },
        });
      } else if ((action.type === "retry" || action.type === "continue") && row.shell) {
        const runId = needsYouResumeRunId(row);
        if (runId === null && action.type === "retry") return open(row);
        result = await startTurn({
          environmentId,
          input: {
            threadId: row.shell.id,
            ...(runId === null ? {} : { manualContinuationOfRunId: runId }),
            message: {
              messageId: newMessageId(),
              role: "user",
              text: NEEDS_YOU_CONTINUE_TEXT,
              attachments: [],
            },
            runtimeMode: row.shell.runtimeMode,
            interactionMode: row.shell.interactionMode,
            dispatchMode: "start",
          },
        });
      } else if (action.type === "run-now" && row.scheduledTask) {
        result = await runNow({ environmentId, input: { id: row.scheduledTask.id } });
      }
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(row.key);
        return next;
      });
    }
    if (result === null) return;
    const failure = actionFailure(result, "That didn't go through. Try again.");
    setErrors((current) => {
      const next = new Map(current);
      if (failure === null) next.delete(row.key);
      else next.set(row.key, failure);
      return next;
    });
    if (failure === null) setResolved((current) => new Set(current).add(row.key));
  };

  const reviewingSignIns =
    reviewing === null ? NO_SIGN_INS : (sources.get(reviewing)?.outsideAgentSignIns ?? NO_SIGN_INS);

  return (
    <section
      aria-labelledby="needs-you-heading"
      data-overview-section="needs"
      className="scroll-mt-4 @container/needs-you flex flex-col gap-3 empty:hidden"
    >
      {environmentIds.map((environmentId) => (
        <NeedsYouSource
          key={environmentId}
          environmentId={environmentId}
          shells={shellsByEnvironment.get(environmentId) ?? EMPTY_SHELLS}
          onChange={onSourceChange}
        />
      ))}
      {rows.length + props.stuckRows.length > 0 ? (
        <>
          <h2
            id="needs-you-heading"
            className="flex items-baseline justify-between text-sm font-medium"
          >
            Needs you
            <span className="tabular-nums text-muted-foreground">
              {rows.length + props.stuckRows.length}
            </span>
          </h2>
          <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-card/60 dark:bg-card">
            {rows.map((row) => (
              <NeedsYouRowView
                key={row.key}
                row={row}
                now={now}
                entry={
                  row.providerInstanceId === null
                    ? undefined
                    : entriesByEnvironment
                        .get(row.environmentId)
                        ?.get(String(row.providerInstanceId))
                }
                error={errors.get(row.key) ?? null}
                busy={busy.has(row.key)}
                onAction={act}
              />
            ))}
            {props.stuckRows}
          </ul>
        </>
      ) : null}
      {reviewing !== null && reviewingSignIns.length > 0 ? (
        <OutsideAgentReview environmentId={reviewing} onDone={() => setReviewing(null)} />
      ) : null}
    </section>
  );
}

const EMPTY_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];

/** The existing outside-agent approval, opened from its row. */
function OutsideAgentReview(props: { environmentId: EnvironmentId; onDone: () => void }) {
  const { pending, answer } = useOutsideAgents(props.environmentId);
  if (pending.length === 0) return null;
  return (
    <OutsideAgentPromptDialog
      environmentId={props.environmentId}
      pending={pending}
      onAnswer={answer}
      onLater={props.onDone}
    />
  );
}

function resetLabel(resetsAt: number, now: number): string {
  if (resetsAt <= now) return "Limit has reset";
  return `Resets ${new Date(resetsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

const NeedsYouRowView = memo(function NeedsYouRowView(props: {
  row: NeedsYouRow;
  now: number;
  entry: ProviderInstanceEntry | undefined;
  error: string | null;
  busy: boolean;
  onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
}) {
  const { row, now, entry, error, busy, onAction } = props;
  const opens = needsYouOpensFromRow(row);
  const buttons = needsYouButtons(row);
  const canChangeLink = useAtomValue(
    serverEnvironment.threadLinksCommand.permissionAtom(
      row.kind === "link-paused" ? row.environmentId : null,
    ),
  );
  const openRow = () => void onAction(row, OPEN_ACTION);
  return (
    // The chevron is the keyboard way in; a click anywhere else on the row is a shortcut to it.
    // A grid, so the time and chevron close the title line at the same edge on every row.
    // Answer buttons go under the detail when narrow and beside it when wide.
    <li
      className={cn(
        "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 gap-y-0.5 px-4 py-3 [grid-template-areas:'title_meta'_'detail_detail'_'buttons_buttons']",
        "@lg/needs-you:gap-x-4 @lg/needs-you:[grid-template-areas:'title_meta'_'detail_buttons']",
        opens && "cursor-pointer hover:bg-accent/40",
      )}
      onClick={opens ? openRow : undefined}
    >
      <div className="flex min-w-0 items-center gap-2 text-sm [grid-area:title]">
        {entry ? (
          <ProviderInstanceIcon
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            accentColor={entry.accentColor}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            iconClassName="size-3.5 opacity-70"
          />
        ) : null}
        <span
          className={cn(
            "min-w-0 font-medium",
            row.kind === "link-paused" ? "break-words" : "truncate",
          )}
        >
          {row.title}
        </span>
        {row.leadTitle ? (
          <span className="min-w-0 shrink truncate text-muted-foreground">{row.leadTitle}</span>
        ) : null}
      </div>
      <div className="flex h-5 shrink-0 items-center gap-1 justify-self-end [grid-area:meta]">
        <span className="text-xs tabular-nums text-muted-foreground">
          {waitedLabel(row.since, now)}
        </span>
        {opens ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Open ${row.title}`}
            className="shrink-0"
            onClick={(event) => {
              event.stopPropagation();
              openRow();
            }}
          >
            <ChevronRightIcon />
          </Button>
        ) : null}
      </div>
      <div className="min-w-0 [grid-area:detail] @lg/needs-you:self-center">
        <p className="line-clamp-2 text-sm break-words text-muted-foreground">
          {needsYouDetailText(row)}
          {row.resetsAt !== null ? ` · ${resetLabel(row.resetsAt, now)}` : null}
        </p>
        {error ? (
          <p role="alert" className="mt-0.5 text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </div>
      {buttons.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5 [grid-area:buttons] @lg/needs-you:mt-0 @lg/needs-you:justify-end @lg/needs-you:self-center">
          {buttons.map((action, index) => (
            <Button
              key={`${action.type}:${action.label}`}
              size="sm"
              variant={index === 0 ? "default" : "outline"}
              disabled={busy || (row.kind === "link-paused" && !canChangeLink)}
              onClick={(event) => {
                event.stopPropagation();
                void onAction(row, action);
              }}
            >
              {action.label}
              {action.type === "answer" && action.recommended ? (
                <span className="sr-only"> (recommended)</span>
              ) : null}
            </Button>
          ))}
        </div>
      ) : null}
    </li>
  );
});

const OPEN_ACTION: NeedsYouAction = { type: "open", label: "Open" };
