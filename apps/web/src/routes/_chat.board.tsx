import {
  compareSessionBoxes,
  presentSessionBoxCached,
  sessionBoxConnectionPresentation,
  sessionBoxFacesFor,
  sessionBoxGroup,
  sessionBoxSiblingShare,
  type SessionBoxGroup,
  type SessionBoxPresentation,
} from "@t3tools/client-runtime/state/session-boxes";
import { connectionWorkLabel } from "@t3tools/client-runtime/connection";
import { harnessMascotIdentity } from "@t3tools/shared/harnessThemes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import { chatIsUnread, chatNeedsYou } from "@t3tools/client-runtime/state/chat-order";
import { holdOrderedItems } from "@t3tools/client-runtime/state/thread-sort";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { LayoutGridIcon } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";

import {
  belongsInSidebarSettledShelf,
  filterSidebarV2VisibleThreads,
} from "../components/Sidebar.logic";
import { NewChatBackdrop } from "../components/chat/NewChatDashboard";
import { ThreadMutedMark } from "../components/ThreadMutedMark";
import { SessionBox } from "../components/sessionBoxes/SessionBox";
import { Button } from "../components/ui/button";
import { ListState } from "../components/ui/list-state";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { useChatAttentionNow } from "../hooks/useChatAttentionNow";
import { useClockTimeFormatter } from "../hooks/useClockTimeFormatter";
import { useUiMode } from "../hooks/useTheme";
import { usePrivacyLabel } from "../hooks/usePrivacyMode";
import { useClientSettings } from "../hooks/useSettings";
import {
  useAllEnvironmentShellsBootstrapped,
  useServerConfigs,
  useThreadShells,
} from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { allReachableShellsLiveAtom } from "../state/shell";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import {
  useHiddenWorkflowChatKeys,
  withoutWorkflowRunChats,
} from "../components/workflows/WorkflowRunChatsTracker";

type BoardGroup = SessionBoxGroup | "settled";
const GROUPS: ReadonlyArray<BoardGroup> = ["needsYou", "working", "recent", "settled"];

const GROUP_LABELS: Record<BoardGroup, string> = {
  needsYou: "Needs you",
  working: "Working",
  recent: "Recent",
  settled: "Settled",
};

const SETTLED_PAGE = 24;

/** How long a computer that answers slowly may hold back the boxes of the others. */
const BOARD_WAIT_MS = 1_000;

interface BoardEntry {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly box: SessionBoxPresentation;
  readonly updatedAt: string;
}

/**
 * Every chat as a box on one screen: what needs you first, then what is working, then
 * the rest, each ranked by the needs-you model. Snoozed chats stay off the board.
 */
function BoardPage() {
  const router = useRouter();
  const allThreads = useThreadShells();
  const now = useChatAttentionNow(allThreads);
  const formatClockTime = useClockTimeFormatter();
  const [uiMode] = useUiMode();
  // Until every computer's chats have arrived, an empty board means "not loaded yet".
  const chatsLoaded = useAllEnvironmentShellsBootstrapped();
  // After a reload each computer's chats arrive on their own, first as they were last time. What
  // needs you leads, so showing them one by one pushed the boxes below down as they were aimed at.
  const chatsLive = useAtomValue(allReachableShellsLiveAtom);
  const [shown, setShown] = useState(false);
  if (!shown && chatsLive) setShown(true);
  useEffect(() => {
    if (shown) return;
    const timer = setTimeout(() => setShown(true), BOARD_WAIT_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  const privateLabel = usePrivacyLabel();
  const hiddenWorkflowChats = useHiddenWorkflowChatKeys();
  const serverConfigs = useServerConfigs();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const lastVisitedById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [settledShown, setSettledShown] = useState(SETTLED_PAGE);
  const chatBackdropEnabled = useClientSettings((settings) => settings.chatBackdropEnabled);

  const labelById = useMemo(
    () =>
      new Map(environments.map((environment) => [environment.environmentId, environment.label])),
    [environments],
  );
  const phaseById = useMemo(
    () =>
      new Map(
        environments.map(({ environmentId, connection }) => [environmentId, connection.phase]),
      ),
    [environments],
  );
  const checkingById = useMemo(
    () =>
      new Map(
        environments.map(({ environmentId, connection }) => [
          environmentId,
          connection.checking === true,
        ]),
      ),
    [environments],
  );
  const { groups, hasSnoozed } = useMemo(() => {
    const preciseNow = new Date(now).toISOString();
    const visible = filterSidebarV2VisibleThreads(
      withoutWorkflowRunChats(allThreads, hiddenWorkflowChats),
      null,
    );
    const siblingShare = sessionBoxSiblingShare(visible.map((thread) => thread.title));
    const faces = sessionBoxFacesFor(visible);
    const result: Record<BoardGroup, BoardEntry[]> = {
      needsYou: [],
      working: [],
      recent: [],
      settled: [],
    };
    let hasSnoozed = false;
    for (const thread of visible) {
      const capabilities = serverConfigs.get(thread.environmentId)?.environment.capabilities;
      if (capabilities?.threadSnooze === true && effectiveSnoozed(thread, { now: preciseNow })) {
        hasSnoozed = true;
        continue;
      }
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const known = presentSessionBoxCached(thread, {
        now,
        siblingShare,
        face: faces.get(thread.id),
        unseen: chatIsUnread(thread, lastVisitedById[key], now, uiMode === "discord"),
        formatClockTime,
      });
      const group: BoardGroup = belongsInSidebarSettledShelf(
        thread,
        capabilities?.threadSettlement === true,
      )
        ? "settled"
        : sessionBoxGroup(known, chatNeedsYou(thread, lastVisitedById[key], now));
      result[group].push({ key, thread, box: known, updatedAt: thread.updatedAt });
    }
    // The Board keeps offline cards in their section. Rank them before applying
    // the connection label and the score used when other lists move them to Recent.
    for (const entries of Object.values(result)) {
      entries.sort(compareSessionBoxes);
      entries.forEach((entry, index) => {
        const id = entry.thread.environmentId;
        const box = sessionBoxConnectionPresentation(
          entry.box,
          phaseById.get(id),
          checkingById.get(id) === true,
        );
        if (box !== entry.box) entries[index] = { ...entry, box };
      });
    }
    return { groups: result, hasSnoozed };
  }, [
    allThreads,
    hiddenWorkflowChats,
    lastVisitedById,
    checkingById,
    formatClockTime,
    now,
    phaseById,
    serverConfigs,
    uiMode,
  ]);

  // Like the sidebar boxes, keep each existing chat in its section and slot
  // while someone is aiming. The header and the cards themselves stay live.
  const [held, setHeld] = useState<ReadonlyMap<string, BoardGroup> | null>(null);
  useEffect(() => {
    if (!held) return;
    const release = () => setHeld(null);
    window.addEventListener("blur", release);
    return () => window.removeEventListener("blur", release);
  }, [held]);
  const { shownGroups, shownCounts } = useMemo(() => {
    const result: typeof groups = { needsYou: [], working: [], recent: [], settled: [] };
    const counts = new Map<BoardGroup, Map<string, number>>();
    for (const group of GROUPS) {
      for (const entry of groups[group]) {
        const section = held?.get(entry.key) ?? group;
        const { box, thread } = entry;
        const away = group === "working" ? box.connectionStatus : undefined;
        const finished =
          section === "working" &&
          group === "recent" &&
          (thread.runtime?.status ?? thread.latestRun?.status ?? "completed") === "completed";
        const label = finished
          ? "Finished"
          : away
            ? connectionWorkLabel(away)
            : GROUP_LABELS[group];
        const here = counts.get(section) ?? new Map<string, number>();
        here.set(label, (here.get(label) ?? 0) + 1);
        counts.set(section, here);
        if (finished && !box.reason) {
          const status = `Finished · ${box.status}`;
          result[section].push({ ...entry, box: { ...box, status, statusShort: status } });
        } else result[section].push(entry);
      }
    }
    if (!held) return { shownGroups: groups, shownCounts: counts };
    const order = [...held.keys()];
    for (const group of GROUPS)
      result[group] = holdOrderedItems(result[group], order, (entry) => entry.key);
    return { shownGroups: result, shownCounts: counts };
  }, [groups, held]);

  const visibleEntries = (group: BoardGroup) =>
    group === "settled" ? shownGroups.settled.slice(0, settledShown) : shownGroups[group];

  const holdOrder = (event: React.PointerEvent, key: string) => {
    if (event.pointerType !== "mouse" || held?.has(key)) return;
    // Only hold cards actually shown. A request from beyond Show more must
    // surface, and a new card needs its own place once the mouse reaches it.
    const positions = new Map<string, BoardGroup>();
    for (const section of GROUPS)
      for (const entry of visibleEntries(section)) positions.set(entry.key, section);
    setHeld(positions);
  };

  const providerFor = (thread: EnvironmentThreadShell) => {
    const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
    return (
      serverConfigs
        .get(thread.environmentId)
        ?.providers.find((provider) => provider.instanceId === instanceId) ?? null
    );
  };
  const total = groups.needsYou.length + groups.working.length + groups.recent.length;
  const working = groups.working.filter(({ box }) => box.connectionStatus === undefined).length;

  return (
    <SidebarInset className="relative h-dvh min-h-0 overflow-hidden">
      {/* The same dimmed arc as behind conversations, where the boxes leave the page empty. */}
      {chatBackdropEnabled ? <NewChatBackdrop docked /> : null}
      <WorkspacePageHeader electron={isElectron} className="relative">
        <LayoutGridIcon className="size-4 text-muted-foreground" />
        <h1 className="text-sm font-medium">Board</h1>
        {shown ? (
          <span className="text-xs text-muted-foreground">
            {groups.needsYou.length > 0
              ? `${groups.needsYou.length} ${groups.needsYou.length === 1 ? "needs" : "need"} you · ${working} working`
              : `${working} working · ${total} ${total === 1 ? "chat" : "chats"}`}
          </span>
        ) : null}
      </WorkspacePageHeader>
      <div
        className="relative min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-10"
        onPointerLeave={() => setHeld(null)}
        onPointerCancel={() => setHeld(null)}
      >
        {(shown ? GROUPS : []).map((group) => {
          const entries = visibleEntries(group);
          if (entries.length === 0) return null;
          // The page total follows the chats. A section counts the cards still shown here.
          return (
            <section key={group} className="mb-6">
              <h2 className="mb-2 text-xs font-medium text-muted-foreground">
                {Array.from(shownCounts.get(group) ?? [], ([label, count], index) => (
                  <Fragment key={label}>
                    {index > 0 ? " · " : null}
                    {label}
                    <span className="ml-1.5 font-normal">{count}</span>
                  </Fragment>
                ))}
              </h2>
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11rem,204px),1fr))] gap-x-3">
                {entries.map(({ key, thread, box }) => {
                  const ref = scopeThreadRef(thread.environmentId, thread.id);
                  const provider = providerFor(thread);
                  const title = privateLabel("Chat", thread.id, thread.title);
                  return (
                    <li key={key} className="list-none">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={title}
                              onPointerEnter={(event) => holdOrder(event, key)}
                              className="group/sidebar-row block h-full w-full cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                              onClick={() =>
                                void router.navigate({
                                  to: "/$environmentId/$threadId",
                                  params: buildThreadRouteParams(ref),
                                })
                              }
                            >
                              <SessionBox
                                identity={thread.id}
                                box={box}
                                {...harnessMascotIdentity({
                                  driver: provider?.driver ?? null,
                                  instanceId: provider?.instanceId ?? null,
                                  model: thread.modelSelection.model,
                                  agentId: harnessMascotAgentId(
                                    provider?.driver,
                                    provider
                                      ? serverConfigs.get(thread.environmentId)?.settings
                                          .providerInstances[provider.instanceId]?.config
                                      : null,
                                  ),
                                })}
                                isActive={false}
                                isSelected={false}
                                isPinned={thread.pinnedAt !== null}
                                accessory={thread.notificationsMuted ? <ThreadMutedMark /> : null}
                                machineLabel={
                                  thread.environmentId === primaryEnvironmentId
                                    ? null
                                    : (labelById.get(thread.environmentId) ?? null)
                                }
                                size="board"
                              />
                            </button>
                          }
                        />
                        <TooltipPopup side="bottom">{title}</TooltipPopup>
                      </Tooltip>
                    </li>
                  );
                })}
              </ul>
              {group === "settled" && shownGroups.settled.length > settledShown ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2"
                  onClick={() => setSettledShown((count) => count + SETTLED_PAGE)}
                >
                  Show more
                </Button>
              ) : null}
            </section>
          );
        })}
        {shown && chatsLoaded && total + groups.settled.length === 0 ? (
          <div className="py-8">
            {hasSnoozed ? (
              <ListState
                align="center"
                title="All chats are snoozed"
                description="Find them under Snoozed in the sidebar."
              />
            ) : (
              <ListState
                align="center"
                title="No chats yet"
                description="Start one with New chat."
              />
            )}
          </div>
        ) : null}
      </div>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/board")({ component: BoardPage });
