import {
  overviewModelCandidates,
  overviewAskModel,
  type OverviewEntry,
} from "@t3tools/client-runtime/overview";
import {
  formatOverviewTime,
  overviewDigestByEnvironment,
  overviewSections,
} from "@t3tools/client-runtime/overview-digest";
import type { NeedsYouRow } from "@t3tools/client-runtime/needsYou";
import { RefreshCwIcon } from "lucide-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { OverviewComposer } from "../components/OverviewComposer";
import ChatMarkdown from "../components/ChatMarkdown";
import { HarnessMascot } from "../components/HarnessMascot";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { OverviewActionCard } from "../components/overview/OverviewActionCard";
import { NeedsYouList } from "../components/overview/NeedsYouList";
import {
  OverviewDigestSection,
  OverviewStuckChat,
} from "../components/overview/OverviewDigestSections";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";
import { cn } from "../lib/utils";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useOverview, useOverviewEnabled } from "../hooks/useOverview";
import { useOverviewBriefing, useOverviewLook } from "../hooks/useOverviewBriefing";
import { useEnvironmentShellLoaded, useServerConfigs, useThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";

const OVERVIEW_DRIVER = "claudeAgent";

function Shimmer({ children }: { children: ReactNode }) {
  return (
    <span className="relative overflow-hidden whitespace-nowrap">
      {children}
      <span
        aria-hidden
        className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
      >
        <span className="live-activity-focus-counter block">
          <span className="live-activity-focus-aligned block text-foreground">{children}</span>
        </span>
      </span>
    </span>
  );
}

function OverviewMessage({
  entry,
  threadRef,
}: {
  entry: OverviewEntry;
  threadRef: ScopedThreadRef | undefined;
}) {
  if (entry.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] rounded-2xl border border-border/60 bg-card/80 px-4 py-2 text-sm dark:bg-card dark:inset-shadow-card-highlight">
          <ChatMarkdown
            text={entry.text}
            cwd={undefined}
            threadRef={threadRef}
            lineBreaks
            parseRawHtml={false}
          />
        </div>
      </div>
    );
  }
  return (
    <div>
      <ChatMarkdown
        text={entry.text}
        cwd={undefined}
        threadRef={threadRef}
        plainValues
        isStreaming={entry.streaming}
      />
      {threadRef && !entry.streaming && entry.actions?.length ? (
        <div className="mt-2 flex flex-col gap-2">
          {entry.actions.map((offer) => (
            <OverviewActionCard
              key={offer.id}
              offer={offer}
              environmentId={threadRef.environmentId}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function OverviewConversation({
  briefingAvailable,
  environmentId,
  selection,
  fallback,
  unavailable,
}: {
  environmentId: EnvironmentId;
  briefingAvailable: boolean;
  selection: ModelSelection | null;
  fallback: ModelSelection | undefined;
  /** Why the ask box cannot run; the list above still works. */
  unavailable: string | null;
}) {
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canAsk = selection !== null && mayOperate;
  const overview = useOverview(environmentId, canAsk ? selection : null, fallback);
  const { threadId, entries, working, error, failure, send } = overview;
  const threadRef = threadId === null ? undefined : { environmentId, threadId };
  const scroller = useRef<HTMLDivElement>(null);
  const now = useNowMinuteMs();
  const since = useOverviewLook();
  const shells = useThreadShells();
  const shellsReady = useEnvironmentShellLoaded(environmentId);
  const [attention, setAttention] = useState<{ rows: ReadonlyArray<NeedsYouRow>; ready: boolean }>({
    rows: [],
    ready: false,
  });
  const onRowsChange = useCallback((rows: ReadonlyArray<NeedsYouRow>, ready: boolean) => {
    setAttention({ rows, ready });
  }, []);
  const digest = useMemo(
    () => overviewDigestByEnvironment(shells, attention.rows, since ?? now, now),
    [attention.rows, now, shells, since],
  );
  const sections = overviewSections(digest, attention.rows.length);
  const canBrief = mayOperate && briefingAvailable;
  const briefing = useOverviewBriefing(environmentId, since, canBrief);
  const last = entries.at(-1);
  const answering =
    working && !overview.briefingWorking && !(last?.role === "assistant" && last.streaming);
  const followAnswer = useRef(false);

  // Open at the briefing. Follow the conversation after the user sends a question.
  useEffect(() => {
    const element = scroller.current;
    if (element && followAnswer.current && (entries.at(-1)?.text || answering)) {
      element.scrollTop = element.scrollHeight;
    }
  }, [entries, answering]);

  return (
    <>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both"
        onWheel={() => {
          followAnswer.current = false;
        }}
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 pb-8 pt-2">
          {since !== null && shellsReady && attention.ready && sections.some((s) => s.count > 0) ? (
            <nav
              aria-label="Chat activity"
              className="flex items-stretch divide-x divide-border/70 rounded-xl border border-border/70 bg-card/50 py-2"
            >
              {sections.map(({ key, label, count }) => (
                <button
                  key={key}
                  type="button"
                  disabled={!count}
                  onClick={() => {
                    followAnswer.current = false;
                    scroller.current
                      ?.querySelector<HTMLElement>(`[data-overview-section="${key}"]`)
                      ?.scrollIntoView({ block: "start" });
                  }}
                  className="group flex flex-1 flex-col items-start gap-0.5 px-4 py-1 text-left enabled:hover:bg-accent/60 disabled:opacity-50"
                >
                  <span
                    className={cn(
                      "text-xl font-semibold tabular-nums",
                      count > 0 && key === "needs" && "text-warning-foreground",
                      count > 0 && key === "working" && "text-info-foreground",
                    )}
                  >
                    {count}
                  </span>
                  <span className="text-xs text-muted-foreground group-enabled:group-hover:text-foreground">
                    {label}
                  </span>
                </button>
              ))}
            </nav>
          ) : null}
          {canBrief ? (
            // The briefing's state and its refresh share one line, so a failed or first
            // read never leaves the button alone on a row of its own.
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              {briefing.reading ? (
                <div role="status">
                  <Shimmer>Reading your chats…</Shimmer>
                </div>
              ) : briefing.failed ? (
                <p role="status">Couldn't write the briefing.</p>
              ) : briefing.generatedAt !== null ? (
                <span>Updated {formatOverviewTime(briefing.generatedAt)}</span>
              ) : null}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Brief me again"
                title="Brief me again"
                disabled={briefing.reading}
                onClick={briefing.refresh}
              >
                <RefreshCwIcon />
              </Button>
            </div>
          ) : null}
          {canBrief && !briefing.reading && !briefing.failed && briefing.text ? (
            <section aria-label="Briefing" className="text-sm">
              <ChatMarkdown
                text={briefing.text}
                cwd={undefined}
                environmentId={environmentId}
                threadRef={threadRef}
                lineBreaks
                plainValues
                parseRawHtml={false}
              />
            </section>
          ) : null}
          <NeedsYouList
            onRowsChange={onRowsChange}
            stuckRows={digest.stuck.map((row) => (
              <OverviewStuckChat
                key={`${row.environmentId}:${row.shell.id}:${row.kind}`}
                row={row}
              />
            ))}
          />
          <div data-overview-section="working" className="scroll-mt-4 empty:hidden">
            <OverviewDigestSection title="Working" rows={digest.working} now={now} />
          </div>
          <div data-overview-section="finished" className="scroll-mt-4 empty:hidden">
            <OverviewDigestSection title="Finished" rows={digest.finished} now={now} />
          </div>
          {since !== null &&
          shellsReady &&
          attention.ready &&
          attention.rows.length === 0 &&
          digest.stuck.length === 0 &&
          digest.finished.length === 0 &&
          digest.working.length === 0 ? (
            <p className="text-sm text-muted-foreground">All quiet.</p>
          ) : null}
          {entries.map((entry) => (
            <OverviewMessage key={entry.id} entry={entry} threadRef={threadRef} />
          ))}
          {answering ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <HarnessMascot driver={OVERVIEW_DRIVER} state="working" size={24} />
              <Shimmer>Looking…</Shimmer>
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {failure && !error ? <p className="text-sm text-muted-foreground">{failure}</p> : null}
        </div>
      </div>
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-2 px-6 pb-6">
        {/* When asking cannot run, the reason sits on the ask box it explains, which stays in view but inert. */}
        {unavailable === null ? null : (
          <p role="status" className="text-xs text-muted-foreground">
            {unavailable}
          </p>
        )}
        <div inert={unavailable !== null} className={cn(unavailable !== null && "opacity-64")}>
          <OverviewComposer
            key={environmentId}
            environmentId={environmentId}
            onSend={(text, context) => {
              followAnswer.current = true;
              void send(text, context);
            }}
            autoFocus={canAsk && entries.length > 0}
            busy={working || !canAsk}
          />
        </div>
      </div>
    </>
  );
}

function OverviewPage() {
  const environmentId = usePrimaryEnvironmentId();
  const [enabled, setEnabled] = useOverviewEnabled();
  const configs = useServerConfigs();
  const config = environmentId === null ? undefined : configs.get(environmentId);
  const providers = config?.providers ?? null;
  const balanceAccounts = config?.settings.balanceAccounts ?? false;
  const now = useNowMinuteMs();
  const askModel = useMemo(
    () => overviewAskModel(providers, now, balanceAccounts),
    [providers, now, balanceAccounts],
  );

  const selection = askModel !== null && "selection" in askModel ? askModel.selection : null;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <HarnessMascot driver={OVERVIEW_DRIVER} size={18} still />
        <h1 className="text-sm font-medium">Overview</h1>
      </WorkspacePageHeader>
      {!enabled ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <p className="text-sm text-muted-foreground">Overview is turned off.</p>
          <Button variant="outline" size="sm" onClick={() => setEnabled(true)}>
            Turn it on
          </Button>
        </div>
      ) : environmentId === null ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center">
          <p className="text-sm text-muted-foreground">
            Connect to your Mac to see what your chats are doing.
          </p>
        </div>
      ) : (
        <OverviewConversation
          key={environmentId}
          environmentId={environmentId}
          briefingAvailable={
            providers !== null && overviewModelCandidates(providers, now, "briefing").length > 0
          }
          selection={selection}
          fallback={askModel !== null && "selection" in askModel ? askModel.fallback : undefined}
          unavailable={askModel !== null && "unavailable" in askModel ? askModel.unavailable : null}
        />
      )}
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/overview")({ component: OverviewPage });
