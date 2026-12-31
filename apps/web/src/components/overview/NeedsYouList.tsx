import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { overviewAttention } from "@t3tools/client-runtime/overview-digest";
import { useAtomValue } from "@effect/atom-react";
import {
  buildNeedsYouRows,
  NEEDS_YOU_CONTINUE_TEXT,
  needsYouAnswers,
  needsYouButtons,
  needsYouDetailText,
  needsYouLinkCommand,
  needsYouOpensFromRow,
  needsYouPictures,
  needsYouPlanThreadIds,
  needsYouRefreshKey,
  needsYouResetLabel,
  needsYouContinuation,
  waitedLabel,
  withoutResolved,
  type NeedsYouAction,
  type NeedsYouEnvironment,
  type NeedsYouPictures,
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
  AuthOrchestrationOperateScope,
  CommandId,
  ThreadId,
  type AssetResource,
  type EnvironmentId,
  type NeedsYouItem,
  type OutsideAgentSignIn,
  type ScheduledTask,
  type ServerProvider,
  type UserInputImage,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { useChatAttentionNow } from "../../hooks/useChatAttentionNow";
import { observeResize } from "../../lib/observeResize";
import { ignoreSecondClick } from "../../lib/secondClick";
import { cn, randomUUID } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentShellLoaded, useServerConfigs, useThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { runScheduleOnce, sendOnce, sentMessageIds } from "../../state/sendOnce";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import { notifyClosedAnswer } from "../chat/closedAnswerNotice";
import { expandedImageKey, type ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import {
  buildQuestionImagePreview,
  questionImageResource,
  QuestionImageThumbnail,
} from "../chat/QuestionImages";
import { OutsideAgentPromptDialog, useOutsideAgents } from "../OutsideAgentPrompt";
import { Button } from "../ui/button";
import { OVERVIEW_LIST_CLASS, OverviewStateMark } from "./OverviewDigestSections";
import {
  needsYouLeadTitle,
  OVERVIEW_DENSE_FROM,
  overviewNamesComputers,
  withoutRepeatedRequests,
} from "./overviewRows.logic";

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
  // The chat list may still hold an answer from before Overview opened; that one is asked again.
  const answeredBefore = query.isSuccess || query.error !== null;
  const lastRefreshKey = useRef(answeredBefore ? null : refreshKey);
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
  // Before the chats load, the server is asked without the plans among them; that answer isn't it.
  const shellsLoaded = useEnvironmentShellLoaded(environmentId);
  const ready = shellsLoaded && (query.isSuccess || query.error !== null);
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
  readonly initiallyShowEarlier?: boolean;
  readonly workingCount?: number;
  readonly finishedCount?: number;
  readonly onRowsChange: (rows: ReadonlyArray<NeedsYouRow>, ready: boolean) => void;
  readonly children?: React.ReactNode;
  readonly checks?: ReadonlyArray<React.ReactElement>;
  readonly stuckRows: ReadonlyArray<React.ReactElement>;
  /** Overview decides once for all its sections; alone, the list decides from its own rows. */
  readonly namesComputers?: boolean;
}) {
  const connectedIds = useConnectedEnvironmentIds();
  const shells = useThreadShells();
  const configs = useServerConfigs();
  const now = useChatAttentionNow(shells);
  const [sources, setSources] = useState<ReadonlyMap<EnvironmentId, EnvironmentSources>>(
    () => new Map(),
  );
  const onSourceChange = useCallback((environmentId: EnvironmentId, next: EnvironmentSources) => {
    setSources((current) => {
      const previous = current.get(environmentId);
      // A computer that comes back is read again; until it answers, what it said before stands.
      if (previous?.ready === true && !next.ready) return current;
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

  // A computer that is away keeps its rows, or gets those its chats tell of when Overview opens
  // later, so the list neither says that nothing is waiting nor jumps up and down under the pointer.
  const environmentIds = useMemo(
    () => [
      ...connectedIds,
      ...[...shellsByEnvironment.keys()].filter((id) => !connectedIds.includes(id)),
    ],
    [connectedIds, shellsByEnvironment],
  );

  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewing, setReviewing] = useState<EnvironmentId | null>(null);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);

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
  // With no computer connected yet nothing has answered, which is not the same as nothing to do.
  const asked = environmentIds.filter((id) => connectedIds.includes(id) || sources.has(id));
  const ready = asked.length > 0 && asked.every((id) => sources.get(id)?.ready === true);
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
        params: row.remoteLead ?? { environmentId: row.environmentId, threadId: row.openThreadId },
      });
    } else if (row.kind === "scheduled-task") {
      void navigate({ to: "/settings/scheduled-tasks" });
    }
  };

  // Row keys carry the request, run or task they are about, so a key never comes back. Only the
  // count of held messages does, and `withoutResolved` knows that.
  const act = async (row: NeedsYouRow, action: NeedsYouAction) => {
    if (action.type === "open") return open(row);
    if (action.type === "sign-in") {
      return void navigate({
        to: "/settings/providers",
        search: {
          environmentId: row.environmentId,
          ...(row.providerInstanceId ? { instanceId: row.providerInstanceId } : {}),
        },
      });
    }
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
          input: {
            threadId,
            requestId: row.item.requestId,
            answers: needsYouAnswers(action),
            requireUnarchived: row.shell?.archivedAt === null,
            resendAfterSocketLoss: true,
          },
        });
      } else if ((action.type === "retry" || action.type === "continue") && row.shell) {
        const continuation = needsYouContinuation(row);
        if (continuation === null && action.type === "retry") return open(row);
        const { shell } = row;
        result = await sendOnce(["continue", row.key], (id) => {
          const { commandId, messageId } = sentMessageIds(id);
          return startTurn({
            environmentId,
            input: {
              commandId,
              threadId: shell.id,
              ...continuation,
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
      } else if (action.type === "run-now" && row.scheduledTask) {
        result = await runScheduleOnce(environmentId, row.scheduledTask.id, (input) =>
          runNow({ environmentId, input }),
        );
      }
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(row.key);
        return next;
      });
    }
    if (result === null) return;
    if ((action.type === "answer" || action.type === "approval") && notifyClosedAnswer(result)) {
      setResolved((current) => new Set(current).add(row.key));
      return;
    }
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

  const hidden = usePrivacyMode();
  const [showEarlier, setShowEarlier] = useState(props.initiallyShowEarlier ?? false);
  const shown = useMemo(() => withoutRepeatedRequests(rows), [rows]);
  const { current, earlier } = overviewAttention(shown, now);
  const requestCount = current.length + (props.checks?.length ?? 0);
  const olderCount = earlier.length + props.stuckRows.length;
  const list = useRef<HTMLElement>(null);
  const sections = [
    {
      key: "needs",
      label: "Needs you",
      count: hidden ? 0 : requestCount,
    },
    { key: "working", label: "In progress", count: props.workingCount ?? 0 },
    { key: "finished", label: "Finished", count: props.finishedCount ?? 0 },
    { key: "earlier", label: "Earlier", count: hidden ? 0 : olderCount },
  ].filter((section) => section.count > 0);
  const showJumps =
    sections.length > 1 &&
    sections.reduce((sum, section) => sum + section.count, 0) >= OVERVIEW_DENSE_FROM;
  const jump = (key: string) => {
    if (key === "earlier") setShowEarlier(true);
    // Let the earlier rows open before scrolling to them. Keyboard focus follows the jump.
    requestAnimationFrame(() => {
      const target = list.current?.querySelector<HTMLElement>(`[data-overview-jump="${key}"]`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
    });
  };
  const namesComputers = props.namesComputers ?? overviewNamesComputers(environmentIds, rows);
  const renderRequest = (row: NeedsYouRow) => (
    <NeedsYouRowView
      key={row.key}
      row={row}
      now={now}
      namesComputers={namesComputers}
      entry={
        row.providerInstanceId === null
          ? undefined
          : entriesByEnvironment.get(row.environmentId)?.get(String(row.providerInstanceId))
      }
      error={errors.get(row.key) ?? null}
      busy={busy.has(row.key)}
      onAction={act}
      onExpandImage={setExpandedImage}
    />
  );

  return (
    <section
      ref={list}
      aria-label="Chat activity"
      data-overview-section="needs"
      className="scroll-mt-4 @container/needs-you flex flex-col gap-6 empty:hidden"
    >
      {connectedIds.map((environmentId) => (
        <NeedsYouSource
          key={environmentId}
          environmentId={environmentId}
          shells={shellsByEnvironment.get(environmentId) ?? EMPTY_SHELLS}
          onChange={onSourceChange}
        />
      ))}
      {showJumps ? (
        <nav
          aria-label="Jump to section"
          className="sticky top-0 z-10 -mx-3 -mt-2 -mb-2 flex items-center gap-0.5 overflow-x-auto border-b border-border/60 bg-background px-1 py-1 @sm/needs-you:gap-1"
        >
          {sections.map(({ key, label, count }) => (
            <button
              key={key}
              type="button"
              onClick={() => jump(key)}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @sm/needs-you:gap-1.5 @sm/needs-you:px-2"
            >
              {label}
              <span className="font-normal text-muted-foreground tabular-nums">{count}</span>
            </button>
          ))}
        </nav>
      ) : null}
      {hidden && sections.length === 0 && requestCount > 0 ? (
        <p className="text-sm text-muted-foreground">
          Screen recording privacy hides requests in Overview.
        </p>
      ) : null}
      {!hidden ? (
        <RequestList
          heading={
            <h2
              id="needs-you-heading"
              tabIndex={-1}
              data-overview-jump="needs"
              className="scroll-mt-14 text-sm font-semibold text-warning-foreground"
            >
              Needs you
            </h2>
          }
          rows={[...current.map(renderRequest), ...(props.checks ?? [])]}
          resolved={resolved}
        />
      ) : null}
      {props.children}
      {!hidden && olderCount ? (
        <div>
          <button
            type="button"
            data-overview-jump="earlier"
            aria-expanded={showEarlier}
            onClick={() => setShowEarlier(!showEarlier)}
            className="flex min-h-10 w-full scroll-mt-14 items-center gap-2 rounded-lg py-2 pr-3 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronRightIcon aria-hidden className={cn("size-4", showEarlier && "rotate-90")} />
            Earlier requests and stops
            <span className="ml-auto tabular-nums">{olderCount}</span>
          </button>
          {showEarlier ? (
            <RequestList
              rows={[...earlier.map(renderRequest), ...props.stuckRows]}
              resolved={resolved}
            />
          ) : null}
        </div>
      ) : null}
      {reviewing !== null && reviewingSignIns.length > 0 ? (
        <OutsideAgentReview environmentId={reviewing} onDone={() => setReviewing(null)} />
      ) : null}
      {expandedImage ? (
        <ExpandedImageDialog
          key={expandedImageKey(expandedImage)}
          preview={expandedImage}
          onClose={() => setExpandedImage(null)}
        />
      ) : null}
    </section>
  );
}

const requestKey = (row: React.ReactElement) => row.key!;

/**
 * While someone aims at an answer, nothing moves under the pointer: arrivals wait at the end, and
 * a row that was answered, here or elsewhere, leaves its place empty until the pointer is gone.
 */
function RequestList({
  heading,
  rows,
  resolved,
}: {
  heading?: React.ReactNode;
  rows: ReadonlyArray<React.ReactElement>;
  /** Keys of the rows answered from this window. */
  resolved: ReadonlySet<string>;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [held, setHeld] = useState<readonly string[] | null>(null);
  const heights = useRef(new Map<string, number>());
  const waiting = new Map(rows.map((row) => [requestKey(row), row]));
  const keys = new Set(held);
  for (const key of waiting.keys()) keys.add(key);
  const shown = [...keys];
  if (held && held.length !== shown.length) setHeld(shown);

  // Measure only during a hover. Keep a space of the last visible height, without
  // remounting the retired row's controls, image requests or subscriptions.
  useLayoutEffect(() => {
    if (!held || !list.current) return;
    const live = new Map<Element, string>();
    Array.from(list.current.children).forEach((element, index) => {
      const key = held[index]!;
      if (!waiting.has(key)) return;
      live.set(element, key);
      if (!heights.current.has(key))
        heights.current.set(key, element.getBoundingClientRect().height);
    });
    return observeResize([...live.keys()], (entries) => {
      for (const { target } of entries) {
        const height = target.getBoundingClientRect().height;
        if (height > 0) heights.current.set(live.get(target)!, height);
      }
    });
  }, [held, waiting]);

  const hovering = held !== null;
  useEffect(() => {
    if (!hovering) return;
    const release = () => setHeld(null);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
      heights.current.clear();
    };
  }, [hovering]);

  if (shown.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      {heading}
      <ul
        ref={list}
        className={OVERVIEW_LIST_CLASS}
        onClickCapture={ignoreSecondClick}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") setHeld((current) => current ?? shown);
        }}
        onPointerLeave={() => setHeld(null)}
        onPointerCancel={() => setHeld(null)}
      >
        {shown.map(
          (key) =>
            waiting.get(key) ?? (
              <li
                key={key}
                className="relative list-none"
                ref={(node) => {
                  if (node) node.style.height = `${heights.current.get(key) ?? 0}px`;
                }}
              >
                <div inert className="h-full" />
                {resolved.has(key) ? (
                  <p className="absolute inset-y-0 left-8.5 flex items-center text-sm text-muted-foreground">
                    Done
                  </p>
                ) : null}
              </li>
            ),
        )}
      </ul>
    </div>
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

/** Characters that take more than two lines beside three answers. */
const LONG_QUESTION = 50;

const NeedsYouRowView = memo(function NeedsYouRowView(props: {
  row: NeedsYouRow;
  now: number;
  namesComputers: boolean;
  entry: ProviderInstanceEntry | undefined;
  error: string | null;
  busy: boolean;
  onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const { row, now, entry, error, busy, onAction } = props;
  const opens = needsYouOpensFromRow(row);
  const buttons = needsYouButtons(row);
  const pictures = needsYouPictures(row);
  const detail = needsYouDetailText(row);
  const stacked = pictures !== null || (buttons.length > 0 && detail.length > LONG_QUESTION);
  const lead = needsYouLeadTitle(row);
  const label = useEnvironment(row.environmentId)?.label;
  const machine = props.namesComputers ? label : undefined;
  const canOperate = useEnvironmentScope(
    row.kind === "failed" || row.kind === "restart-stopped" ? row.environmentId : null,
    AuthOrchestrationOperateScope,
  );
  const canChangeLink = useAtomValue(
    serverEnvironment.threadLinksCommand.permissionAtom(
      row.kind === "link-paused" ? row.environmentId : null,
    ),
  );
  const openRow = () => void onAction(row, OPEN_ACTION);
  return (
    // The chevron is the keyboard way in; a click anywhere else on the row is a shortcut to it.
    // A grid on the title's baseline, so the time and chevron close the title line at the same
    // edge on every row. Detail and answers start under the title, beside it when wide.
    <li
      className={cn(
        "grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 px-3 py-3 [grid-template-areas:'title_meta'_'detail_detail'_'buttons_buttons']",
        // Pictures and long questions need the row's width, so a row with them stays stacked.
        !stacked &&
          "@lg/needs-you:gap-x-4 @lg/needs-you:[grid-template-areas:'title_meta'_'detail_buttons']",
        opens && "cursor-pointer hover:bg-accent/40",
      )}
      onClick={opens ? openRow : undefined}
    >
      <div className="flex min-w-0 items-center gap-2 text-sm [grid-area:title]">
        <OverviewStateMark tone="act" entry={entry} modelSelection={row.shell?.modelSelection} />
        <span
          className={cn(
            "min-w-0 font-medium",
            row.kind === "link-paused" ? "break-words" : "truncate",
          )}
        >
          {row.title}
        </span>
        {lead ? (
          <span className="min-w-0 shrink truncate text-muted-foreground">{lead}</span>
        ) : null}
        {machine ? (
          <span className="max-w-[32%] shrink-0 wrap-anywhere text-xs text-muted-foreground">
            {machine}
          </span>
        ) : null}
      </div>
      {/* The chevron button's 5px inset is pulled into the row's padding so its glyph closes
          the line at the same edge as the bare chevrons of Recently finished. */}
      <div
        className={cn(
          "flex h-5 shrink-0 items-center gap-1 justify-self-end [grid-area:meta]",
          opens && "-me-1.25",
        )}
      >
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
      <div
        className={cn("min-w-0 pl-5.5 [grid-area:detail]", !stacked && "@lg/needs-you:self-center")}
      >
        {/* Whoever answers here reads the whole question first, as on the phone. */}
        <p
          className={cn(
            "text-sm wrap-anywhere",
            buttons.some((button) => button.type === "answer")
              ? "whitespace-pre-line"
              : buttons.length > 0
                ? "line-clamp-6"
                : "line-clamp-2",
          )}
        >
          {detail}
          {row.resetsAt !== null ? ` · ${needsYouResetLabel(row.resetsAt, now)}` : null}
        </p>
        {error ? (
          <p role="alert" className="mt-0.5 text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </div>
      {pictures !== null ? (
        <NeedsYouRowPictures
          row={row}
          pictures={pictures}
          buttons={buttons}
          busy={busy}
          onAction={onAction}
          onExpandImage={props.onExpandImage}
        />
      ) : buttons.length > 0 ? (
        <div
          className={cn(
            "mt-1.5 flex flex-wrap gap-1.5 pl-5.5 [grid-area:buttons]",
            !stacked &&
              "@lg/needs-you:mt-0 @lg/needs-you:justify-end @lg/needs-you:self-center @lg/needs-you:pl-0",
          )}
        >
          {buttons.map((action, index) => (
            <NeedsYouRowButton
              key={`${action.type}:${action.label}`}
              row={row}
              action={action}
              primary={index === 0}
              disabled={
                busy ||
                (row.kind === "link-paused" && !canChangeLink) ||
                ((action.type === "retry" || action.type === "continue") && !canOperate)
              }
              onAction={onAction}
            />
          ))}
        </div>
      ) : null}
    </li>
  );
});

function NeedsYouRowButton(props: {
  row: NeedsYouRow;
  action: NeedsYouAction;
  primary: boolean;
  disabled: boolean;
  onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
}) {
  const { row, action, onAction } = props;
  return (
    <Button
      size="sm"
      variant={props.primary ? "default" : "outline"}
      disabled={props.disabled}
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
  );
}

/**
 * A question row's pictures, small: the question's own above the options, each option's
 * above its answer button, or the first few on their own with "+N" when the row cannot
 * answer in place. Any picture opens the chat card's viewer.
 */
function NeedsYouRowPictures(props: {
  row: NeedsYouRow;
  pictures: NeedsYouPictures;
  buttons: ReadonlyArray<NeedsYouAction>;
  busy: boolean;
  onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const { row, pictures, buttons, onAction } = props;
  const { gallery } = pictures;
  // Stable by content: rows are rebuilt every minute, and a new list must not reload pictures.
  const resourcesKey = JSON.stringify(gallery.map(questionImageResource));
  const resources = useMemo(
    () => JSON.parse(resourcesKey) as ReadonlyArray<AssetResource>,
    [resourcesKey],
  );
  const urls = useAssetUrls(row.environmentId, resources);
  const thumbnail = (image: UserInputImage) => (
    <QuestionImageThumbnail
      image={image}
      url={urls[gallery.indexOf(image)] ?? null}
      onExpand={() => {
        const preview = buildQuestionImagePreview(
          gallery.map((entry, index) => ({ image: entry, url: urls[index] ?? null })),
          image,
          row.environmentId,
        );
        if (preview) props.onExpandImage(preview);
      }}
    />
  );
  return (
    <div className="mt-1.5 flex min-w-0 flex-col gap-1.5 pl-5.5 [grid-area:buttons]">
      {pictures.reference ? <div className="w-28">{thumbnail(pictures.reference)}</div> : null}
      {buttons.length > 0 ? (
        <div className="flex flex-wrap items-end gap-1.5">
          {buttons.map((action, index) => {
            const key = `${action.type}:${action.label}`;
            const button = (
              <NeedsYouRowButton
                key={key}
                row={row}
                action={action}
                primary={index === 0}
                disabled={props.busy}
                onAction={onAction}
              />
            );
            return action.type === "answer" && action.image ? (
              <div key={key} className="flex w-28 flex-col gap-1">
                {thumbnail(action.image)}
                {button}
              </div>
            ) : (
              button
            );
          })}
        </div>
      ) : null}
      {pictures.options.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {pictures.options.map((image) => (
            <div key={image.attachmentId} className="w-24">
              {thumbnail(image)}
            </div>
          ))}
          {pictures.more > 0 ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={`${pictures.more} more pictures: open the chat`}
              onClick={(event) => {
                event.stopPropagation();
                void onAction(row, OPEN_ACTION);
              }}
            >
              +{pictures.more}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const OPEN_ACTION: NeedsYouAction = { type: "open", label: "Open" };
