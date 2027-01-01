import {
  overviewModelCandidates,
  overviewAskModel,
  type OverviewEntry,
} from "@t3tools/client-runtime/overview";
import {
  formatOverviewTime,
  overviewDigestByEnvironment,
  overviewListRows,
  OVERVIEW_INITIAL_LOOKBACK_MS,
  overviewAttention,
} from "@t3tools/client-runtime/overview-digest";
import type { NeedsYouRow } from "@t3tools/client-runtime/needsYou";
import { RefreshCwIcon } from "lucide-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { OverviewComposer } from "../components/OverviewComposer";
import ChatMarkdown from "../components/ChatMarkdown";
import { LiveToolLabel } from "../components/chat/LiveActivity";
import { HarnessMascot } from "../components/HarnessMascot";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { OverviewActionCard } from "../components/overview/OverviewActionCard";
import { NeedsYouList } from "../components/overview/NeedsYouList";
import { AGENTS_SETTINGS_EXTENSIONS } from "../components/settings/agentsExtensions";
import {
  OVERVIEW_LIST_CLASS,
  OverviewDigestSection,
  OverviewStuckChat,
} from "../components/overview/OverviewDigestSections";
import { overviewNamesComputers } from "../components/overview/overviewRows.logic";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";
import { cn } from "../lib/utils";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useOverview, useOverviewEnabled } from "../hooks/useOverview";
import { useOverviewBriefing, useOverviewLook } from "../hooks/useOverviewBriefing";
import { useEnvironmentShellLoaded, useServerConfigs, useThreadShells } from "../state/entities";
import { usePrivacyMode } from "../hooks/usePrivacyMode";
import {
  useConnectedEnvironmentIds,
  useEnvironment,
  usePrimaryEnvironmentId,
  usePrimaryEnvironmentPending,
} from "../state/environments";
import { useEnvironmentScope } from "../state/session";

const OVERVIEW_DRIVER = "claudeAgent";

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
        <div className={OVERVIEW_LIST_CLASS + " mt-2"}>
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

/** How long the list waits for what needs the owner. */
const LIST_WAIT_MS = 250;

// Back from a chat returns to the last list, while a fresh visit starts at Needs you.
// Remember one history entry per window, without retaining any chat data.
let lastList: {
  key: string;
  environmentId: EnvironmentId;
  top: number;
  earlier: boolean;
  finished: boolean;
} | null = null;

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
  // During navigation the router can publish the next entry before this page unmounts.
  const entryKey = useLocation({ select: (location) => location.state.__TSR_key });
  const [locationKey] = useState(entryKey);
  const [returnTo] = useState(() =>
    lastList?.key === locationKey && lastList?.environmentId === environmentId ? lastList : null,
  );
  const now = useNowMinuteMs();
  const { since, opened } = useOverviewLook();
  const hidden = usePrivacyMode();
  const machine = useEnvironment(environmentId)?.label;
  const shells = useThreadShells();
  const shellsReady = useEnvironmentShellLoaded(environmentId);
  const [attention, setAttention] = useState<{ rows: ReadonlyArray<NeedsYouRow>; ready: boolean }>({
    rows: [],
    ready: false,
  });
  const onRowsChange = useCallback((rows: ReadonlyArray<NeedsYouRow>, ready: boolean) => {
    setAttention({ rows, ready });
  }, []);
  const connected = useConnectedEnvironmentIds();
  // What needs the owner loads a moment after the chats and leads them. The list waits for it, so
  // rows never jump down as one is about to be clicked; a slow computer holds it back no longer.
  const [listShown, setListShown] = useState(false);
  if (!listShown && shellsReady && attention.ready) setListShown(true);
  useEffect(() => {
    if (listShown || !shellsReady) return;
    const timer = setTimeout(() => setListShown(true), LIST_WAIT_MS);
    return () => clearTimeout(timer);
  }, [listShown, shellsReady]);
  const digest = useMemo(
    () =>
      overviewListRows(
        overviewDigestByEnvironment(
          shells,
          attention.rows,
          Math.min(since ?? now, now - OVERVIEW_INITIAL_LOOKBACK_MS),
          now,
          connected,
        ),
      ),
    [attention.rows, connected, now, shells, since],
  );
  const { current } = overviewAttention(attention.rows, now);
  // One answer for every section, so a computer is named on all its rows or none.
  const namesComputers = overviewNamesComputers(connected, [
    ...attention.rows,
    ...digest.working,
    ...digest.finished,
    ...digest.stuck,
  ]);
  const canBrief = !hidden && mayOperate && briefingAvailable;
  const briefing = useOverviewBriefing(environmentId, canBrief);
  const last = entries.at(-1);
  const answering =
    working && !overview.briefingWorking && !(last?.role === "assistant" && last.streaming);
  const followAnswer = useRef(false);
  const scrolledTo = useRef(0);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !listShown || !locationKey) return;
    if (returnTo) {
      element.scrollTop = returnTo.top;
      scrolledTo.current = returnTo.top;
    }
    return () => {
      lastList = {
        key: locationKey,
        environmentId,
        // The outgoing page can already have reflowed during the route change.
        top: scrolledTo.current,
        earlier:
          element.querySelector('[data-overview-jump="earlier"][aria-expanded=true]') !== null,
        finished: element.querySelector("[data-overview-all-results]") !== null,
      };
    };
  }, [environmentId, listShown, locationKey, returnTo]);

  // Open at what needs the owner, then the live jobs. Follow the conversation after the user
  // sends a question.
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
        onScroll={(event) => {
          // A finger, a key or the scrollbar sends no wheel. Following itself only scrolls down,
          // and a shorter answer leaves the page at its end.
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          if (scrollTop < scrolledTo.current && scrollHeight - clientHeight - scrollTop > 4) {
            followAnswer.current = false;
          }
          scrolledTo.current = scrollTop;
        }}
      >
        <div
          className={cn(
            "mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 pb-8 pt-2",
            !listShown && "invisible",
          )}
        >
          {since !== null &&
          shellsReady &&
          (attention.ready || connected.length === 0) &&
          !current.length &&
          !digest.stuck.some((row) => row.kind !== "failed") &&
          !digest.working.length &&
          !digest.finished.length ? (
            <p className="text-sm text-muted-foreground">No active chats or recent results.</p>
          ) : null}
          {/* What needs the owner leads; live work and recent results follow inside the list so
              older requests and stops stay last. */}
          <NeedsYouList
            initiallyShowEarlier={returnTo?.earlier ?? false}
            workingCount={digest.working.length}
            finishedCount={digest.finished.length}
            onRowsChange={onRowsChange}
            namesComputers={namesComputers}
            checks={digest.stuck
              .filter((row) => row.kind !== "failed")
              .map((row) => (
                <OverviewStuckChat
                  key={row.environmentId + ":" + row.shell.id + ":" + row.kind}
                  row={row}
                  namesComputers={namesComputers}
                />
              ))}
            stuckRows={digest.stuck
              .filter((row) => row.kind === "failed")
              .map((row) => (
                <OverviewStuckChat
                  key={row.environmentId + ":" + row.shell.id + ":" + row.kind}
                  row={row}
                  namesComputers={namesComputers}
                />
              ))}
          >
            <OverviewDigestSection
              title="In progress"
              rows={digest.working}
              now={now}
              since={since}
              opened={opened}
              namesComputers={namesComputers}
            />
            <OverviewDigestSection
              title="Recently finished"
              initiallyShowAll={returnTo?.finished ?? false}
              rows={digest.finished}
              now={now}
              since={since}
              opened={opened}
              namesComputers={namesComputers}
            />
          </NeedsYouList>
          {AGENTS_SETTINGS_EXTENSIONS.map((ext) =>
            ext.OverviewRow ? <ext.OverviewRow key={ext.id} environmentId={environmentId} /> : null,
          )}
          {canBrief ? (
            // The briefing's state and its refresh share one line, so a failed or first
            // read never leaves the button alone on a row of its own.
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              {briefing.reading ? (
                <div role="status">
                  <LiveToolLabel active>Reading your chats…</LiveToolLabel>
                </div>
              ) : briefing.failed ? (
                <p role="status">Couldn't write the briefing.</p>
              ) : briefing.generatedAt !== null ? (
                <span>Updated {formatOverviewTime(briefing.generatedAt)}</span>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                disabled={briefing.reading}
                onClick={() => void briefing.refresh()}
              >
                <RefreshCwIcon />
                {briefing.text ? "Brief me again" : "Brief me"}
                {machine ? " · " + machine : ""}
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
          {!hidden &&
            entries.map((entry) => (
              <OverviewMessage key={entry.id} entry={entry} threadRef={threadRef} />
            ))}
          {answering ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <HarnessMascot driver={OVERVIEW_DRIVER} state="working" size={24} />
              <LiveToolLabel active>Looking…</LiveToolLabel>
            </div>
          ) : null}
          {!hidden && error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {!hidden && failure && !error ? (
            <p className="text-sm text-muted-foreground">{failure}</p>
          ) : null}
        </div>
      </div>
      {!hidden ? (
        // The list above keeps a scrollbar's width free on both sides; so does this.
        <div className="px-(--app-scrollbar-width)" data-page-message-box>
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-6 pb-5 pt-3">
            {/* Keep the draft mounted through a sign-in change. */}
            {unavailable === null ? null : (
              <p role="status" className="text-xs text-muted-foreground">
                {unavailable}
              </p>
            )}
            <div hidden={unavailable !== null} inert={unavailable !== null}>
              <OverviewComposer
                key={environmentId}
                environmentId={environmentId}
                onSend={(text, context) => {
                  followAnswer.current = true;
                  void send(text, context);
                }}
                autoFocus={false}
                busy={working || !canAsk}
                onStop={mayOperate && overview.stop ? () => void overview.stop?.() : null}
              />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function OverviewPage() {
  const environmentId = usePrimaryEnvironmentId();
  const primaryPending = usePrimaryEnvironmentPending();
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
      ) : primaryPending ? null : environmentId === null ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center">
          <p className="text-sm text-muted-foreground">
            Connect to a computer to see what your chats are doing.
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
