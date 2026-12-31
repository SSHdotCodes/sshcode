import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { isChatWindow } from "../chatWindow/chatWindowRole";
import ChatView from "./ChatView";
import { ModelComparisonView } from "./ModelComparisonView";
import { resolveDraftPromotionNavigationTarget, threadHasStarted } from "./ChatView.logic";
import { waitForDraftHeroTransition } from "./chat/draftHeroTransition";
import {
  EnvironmentRecoveryScreen,
  LookingForChat,
  UnknownComputerScreen,
} from "./chat/EnvironmentRecovery";
import { useSubagentResults } from "../subagentResults";
import { SubagentStepper } from "./chat/SubagentStepper";
import { SubagentStartView } from "./chat/SubagentStartView";
import { SidebarInset } from "./ui/sidebar";
import { toastManager } from "./ui/toast";
import {
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  useBackgroundDraftSubmissionPending,
  useComposerDraftStore,
} from "../composerDraftStore";
import { handBackWordsOfVanishedChat } from "../lib/vanishedChat";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import {
  useEnvironmentThreadRefs,
  useThreadRefs,
  useThreadBootstrap,
  useThreadStatus,
} from "../state/entities";
import { environmentShell } from "../state/shell";
import {
  isKnownNotToHaveRun,
  useHeldSubagentStart,
  useSubagentStart,
} from "../state/subagentStart";
import { environmentCatalog } from "../connection/catalog";
import { useConnectionIssue, useEnvironmentPresentation } from "../state/presentation";
import { usePrivacyLabel, usePrivacyMode } from "../hooks/usePrivacyMode";
import { isElectron } from "../env";
import { useAtomCommand } from "../state/use-atom-command";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
  type ThreadRouteTarget,
} from "../threadRoutes";

const shellNotReadyAtom = Atom.make(false);
// Every kept route only needs to know when its environment can confirm a missing chat.
const shellReadyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(environmentId), (state) =>
    isThreadRouteSnapshotAuthoritative(state.status),
  ).pipe(Atom.setIdleTTL(0)),
);

/**
 * The single chat surface behind both `/draft/$draftId` and
 * `/$environmentId/$threadId`. Each draft gets its own ChatView instance (so
 * a background send's state stays with the draft it came from), and that
 * instance carries the draft through its promotion to a server thread: the
 * thread route keeps keying by the draft id while the draft record exists,
 * so the route swap only changes props and the timeline never paints an
 * empty frame. Plain server threads are unkeyed, so navigating between them
 * reuses one instance as ChatView expects.
 *
 * Rendered by the `_chat` layout rather than by the two leaf routes, since
 * an element only survives a route swap when the same parent renders it.
 */
export function ThreadRouteView({
  target,
  embedded = false,
  redirectMissing = true,
}: {
  target: ThreadRouteTarget;
  embedded?: boolean;
  redirectMissing?: boolean;
}) {
  const navigate = useNavigate();
  const router = useRouter();
  const draftId = target.kind === "draft" ? target.draftId : null;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const threadRefs = useThreadRefs();
  // The server thread this view is about: the route's own ref, or the draft's
  // reserved ref once the server knows it.
  const inferredThreadRef = draftSession
    ? (threadRefs.find(
        (ref) =>
          ref.environmentId === draftSession.environmentId &&
          ref.threadId === draftSession.threadId,
      ) ?? null)
    : null;
  const serverThreadRef: ScopedThreadRef | null =
    target.kind === "server" ? target.threadRef : (draftSession?.promotedTo ?? inferredThreadRef);
  const draftThread = useComposerDraftStore((store) =>
    serverThreadRef ? store.getDraftThreadByRef(serverThreadRef) : null,
  );
  const { shell: serverThread, detailRef } = useThreadBootstrap(serverThreadRef, {
    waitForShell: target.kind === "draft" || draftThread !== null,
  });
  const missingThreadStatus = useThreadStatus(serverThread === null ? detailRef : null);
  const backgroundSubmissionPending = useBackgroundDraftSubmissionPending(
    target.kind === "draft" ? serverThreadRef : null,
  );
  const canonicalThreadRef =
    target.kind === "draft"
      ? resolveDraftPromotionNavigationTarget({
          serverThreadRef,
          serverThread,
          backgroundSubmissionPending,
        })
      : null;

  const bootstrapComplete = useAtomValue(
    serverThreadRef === null ? shellNotReadyAtom : shellReadyAtom(serverThreadRef.environmentId),
  );
  const serverThreadShell = serverThread;
  const missingThreadRef =
    target.kind === "server" && serverThreadShell === null ? target.threadRef : null;
  const subagentStart = useSubagentStart(missingThreadRef);
  // A chat this client never loaded has nothing cached to show while its environment is away.
  const { isReady: environmentsReady, presentation: unloadedEnvironment } =
    useEnvironmentPresentation(missingThreadRef?.environmentId ?? null);
  const issue = useConnectionIssue(missingThreadRef?.environmentId ?? null);
  const privateLabel = usePrivacyLabel();
  const hideConnectionDetails = usePrivacyMode();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow);
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled);
  const environmentThreadRefs = useEnvironmentThreadRefs(serverThreadRef?.environmentId ?? null);
  const promotedDraftId = useComposerDraftStore((store) =>
    target.kind === "server" ? store.getDraftIdByRef(target.threadRef) : null,
  );
  // The draft record is removed once the promoted thread has started, which
  // is after the route swap. Latch the key so the element that carried the
  // draft keeps its identity for as long as this thread stays on screen.
  const [chatViewKey, setChatViewKey] = useState<{ threadKey: string; key: string } | null>(null);
  const serverThreadKey = target.kind === "server" ? scopedThreadKey(target.threadRef) : null;
  const nextChatViewKey =
    serverThreadKey === null
      ? null
      : chatViewKey?.threadKey === serverThreadKey
        ? chatViewKey
        : promotedDraftId
          ? { threadKey: serverThreadKey, key: promotedDraftId }
          : null;
  if (nextChatViewKey !== chatViewKey) {
    setChatViewKey(nextChatViewKey);
  }
  const environmentHasDraftThreads = useComposerDraftStore((store) =>
    serverThreadRef ? store.hasDraftThreadsInEnvironment(serverThreadRef.environmentId) : false,
  );
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete:
      bootstrapComplete &&
      !(
        serverThreadShell === null &&
        (missingThreadStatus === "empty" || missingThreadStatus === "synchronizing")
      ),
    serverThreadExists: serverThreadShell !== null,
    serverThreadDeleted: serverThreadShell?.deletedAt != null,
    draftThreadExists: draftThread !== null,
  });
  const resultWithoutChat = useSubagentResults(
    target.kind === "server" && (renderState === "missing" || !serverThreadShell)
      ? serverThreadRef
      : null,
  );
  // Its chat opens the moment it exists and has its messages. Until then the lead's record of it
  // stands in, unless the subagent already ran and only its computer is out of reach.
  const startingSubagent = useHeldSubagentStart(
    target.kind === "server" ? target.threadRef : null,
    subagentStart !== null &&
      (isKnownNotToHaveRun(subagentStart.agent) || renderState === "missing")
      ? subagentStart
      : null,
    serverThreadShell !== null,
  );
  const serverThreadStarted = threadHasStarted(serverThreadShell);
  const environmentHasAnyThreads = environmentThreadRefs.length > 0 || environmentHasDraftThreads;

  useEffect(() => {
    if (!inferredThreadRef || draftSession?.promotedTo) {
      return;
    }
    markPromotedDraftThreadByRef(inferredThreadRef);
  }, [draftSession?.promotedTo, inferredThreadRef]);

  useEffect(() => {
    if (!canonicalThreadRef) {
      return;
    }
    let cancelled = false;
    void waitForDraftHeroTransition().then(() => {
      if (cancelled) {
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(canonicalThreadRef),
        replace: true,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [canonicalThreadRef, navigate]);

  useEffect(() => {
    if (target.kind !== "draft" || draftSession || canonicalThreadRef) {
      return;
    }
    void navigate({ to: "/", replace: true });
  }, [canonicalThreadRef, draftSession, navigate, target.kind]);

  // A chat that was on screen and got deleted needs a word only for unsent text; a link to none
  // always does.
  const shownThreadKey = useRef<string | null>(null);
  const threadIsShown = serverThreadShell !== null && serverThreadShell.deletedAt === null;
  useEffect(() => {
    if (threadIsShown) shownThreadKey.current = serverThreadKey;
  }, [serverThreadKey, threadIsShown]);

  useEffect(() => {
    if (target.kind !== "server" || !bootstrapComplete) {
      return;
    }
    // Navigation already resolved onto this path, so a drop aimed here
    // passed its landing check; once the thread reads as missing it can
    // never be attached, release it even when there is nowhere to redirect.
    if (renderState === "missing" && redirectMissing && startingSubagent === null) {
      const { clearPendingFileDropsForThread } = useSidebarPendingFileDropStore.getState();
      clearPendingFileDropsForThread(target.threadRef);
      if (resultWithoutChat) {
        if (shownThreadKey.current === serverThreadKey) {
          handBackWordsOfVanishedChat(target.threadRef);
          shownThreadKey.current = null;
        }
        return;
      }
      // A step or Back can already have changed the route while this pane is still mounted.
      const { location, resolvedLocation } = router.state;
      if (resolvedLocation && location.pathname !== resolvedLocation.pathname) return;
      // Its own window has nothing else to show and closes, however few chats are left.
      if (environmentHasAnyThreads || isChatWindow()) {
        if (shownThreadKey.current === serverThreadKey) {
          handBackWordsOfVanishedChat(target.threadRef);
        } else if (!isChatWindow()) {
          toastManager.add({
            // This can run again before the page has moved on; one note is enough.
            id: `chat-missing:${serverThreadKey}`,
            type: "info",
            title: "That chat isn't here",
            description: "It was deleted, or the link is from another computer.",
          });
        }
        void navigate({ to: "/", replace: true });
      }
    }
  }, [
    bootstrapComplete,
    environmentHasAnyThreads,
    resultWithoutChat,
    router,
    redirectMissing,
    navigate,
    renderState,
    serverThreadKey,
    startingSubagent,
    target,
  ]);

  useEffect(() => {
    if (target.kind !== "server" || !serverThreadStarted || !draftThread) {
      return;
    }
    finalizePromotedDraftThreadByRef(target.threadRef);
  }, [draftThread, serverThreadStarted, target]);

  let view: React.ReactNode = null;
  if (target.kind === "draft") {
    if (draftSession) {
      view = (
        <ChatView
          key={target.draftId}
          draftId={target.draftId}
          environmentId={draftSession.environmentId}
          threadId={draftSession.threadId}
          routeKind="draft"
          forceExpandedMobileComposer
        />
      );
    }
  } else if (resultWithoutChat && renderState === "missing") {
    view = (
      <div
        role="status"
        className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground"
      >
        This chat was deleted.
      </div>
    );
  } else if (startingSubagent !== null) {
    view = <SubagentStartView child={target.threadRef} start={startingSubagent} />;
  } else if (
    renderState !== "ready" &&
    serverThreadShell === null &&
    environmentsReady &&
    unloadedEnvironment === null
  ) {
    view = (
      <UnknownComputerScreen
        onOpenConnections={() => void navigate({ to: "/settings/connections" })}
      />
    );
  } else if (renderState === "loading" && serverThreadShell === null && unloadedEnvironment) {
    const { environmentId, label } = unloadedEnvironment.entry.target;
    const name = privateLabel("Computer", environmentId, label);
    view = (
      <EnvironmentRecoveryScreen
        label={name}
        hideDetails={hideConnectionDetails}
        issue={issue}
        local={isElectron && unloadedEnvironment.entry.target._tag === "PrimaryConnectionTarget"}
        onOpenConnections={() => void navigate({ to: "/settings/connections" })}
        connection={unloadedEnvironment.connection}
        serverUpdateRequired={unloadedEnvironment.entry.serverUpdateRequired === true}
        onRetry={() =>
          unloadedEnvironment.entry.enabled
            ? void retryEnvironment(environmentId)
            : void setEnvironmentEnabled({ environmentId, enabled: true })
        }
      />
    );
  } else if (renderState === "ready" || (renderState === "loading" && serverThreadShell !== null)) {
    view = serverThreadShell?.source.comparison ? (
      <ModelComparisonView
        key={serverThreadShell.source.comparison.id}
        environmentId={target.threadRef.environmentId}
        comparison={serverThreadShell.source.comparison}
      />
    ) : (
      <ChatView
        key={nextChatViewKey?.key}
        environmentId={target.threadRef.environmentId}
        threadId={target.threadRef.threadId}
        routeKind="server"
      />
    );
  } else if (renderState === "loading") {
    view = <LookingForChat />;
  }

  if (resultWithoutChat && target.kind === "server") {
    view = (
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex justify-center py-2">
          <SubagentStepper
            {...target.threadRef}
            resultsOnly
            deleted={
              renderState === "missing" &&
              (missingThreadStatus === "deleted" || serverThreadShell?.deletedAt != null)
            }
          />
        </div>
        {view}
      </div>
    );
  }

  if (embedded) return view;

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      {view}
    </SidebarInset>
  );
}
