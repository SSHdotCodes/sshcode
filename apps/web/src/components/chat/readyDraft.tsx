import { useEffect, startTransition, useState } from "react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";

import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useStableCallback } from "../../hooks/useStableCallback";
import { whenIdle } from "../../lib/idleWork";

/** How long a chat stays on screen before the next new chat is prepared behind it. */
const PREPARE_AFTER_MS = 1_500;

/** How long a prepared chat runs behind the open one, so its editor and data are there. */
const WARM_UP_MS = 1_000;

/** Whether New chat would reuse this draft: unsent, and with nothing typed or attached. */
function isEmptyDraft(draftId: DraftId): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  return (
    session !== null &&
    session.promotedTo == null &&
    !composerDraftHasUserContent(store.getComposerDraft(draftId))
  );
}

/**
 * The empty new chat to keep mounted and hidden behind the open chat, so New chat only has to
 * reveal it: the last one on screen while it is still empty, then, once that was sent, one
 * `ReadyDraftPreparer` makes for the same project.
 */
export function useReadyDraft(shownDraftId: DraftId | null) {
  const [last, setLast] = useState<{
    readonly draftId: DraftId;
    /** Kept here because a sent draft leaves the store. */
    readonly projectRef: ScopedProjectRef | null;
    /** Never on screen yet: it runs unseen for a moment (`ReadyDraftWarmUp`). */
    readonly cold: boolean;
  } | null>(null);
  const draftId = shownDraftId ?? last?.draftId ?? null;
  const session = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const empty = useComposerDraftStore(() => draftId !== null && isEmptyDraft(draftId));
  const projectRef = last?.draftId === draftId ? last.projectRef : null;
  if (
    draftId !== null &&
    (last?.draftId !== draftId ||
      (session !== null &&
        (session.projectId !== projectRef?.projectId ||
          session.environmentId !== projectRef.environmentId)))
  ) {
    setLast({
      draftId,
      projectRef: session ? scopeProjectRef(session.environmentId, session.projectId) : null,
      cold: false,
    });
  } else if (last?.cold && shownDraftId !== null) setLast({ ...last, cold: false });
  return {
    readyDraftId: empty ? draftId : null,
    cold: last?.cold === true && shownDraftId === null,
    setWarm: () =>
      startTransition(() => setLast((current) => current && { ...current, cold: false })),
    /** Set once the last draft was sent. A draft with text in it stays the project's draft. */
    prepareFor:
      shownDraftId === null && (session === null || session.promotedTo != null) ? projectRef : null,
    setReadyDraft: (next: DraftId) =>
      // Its view renders in the background, a few milliseconds at a time.
      startTransition(() => setLast({ draftId: next, projectRef, cold: true })),
  };
}

/** Makes the next empty draft for `projectRef` once the window has been quiet for a moment. */
export function ReadyDraftPreparer(props: {
  projectRef: ScopedProjectRef;
  /** Restarts the wait: moving through chats must not compete with this. */
  shownChatKey: string;
  onReady: (draftId: DraftId) => void;
}) {
  const openNewThread = useNewThreadHandler();
  const prepare = useStableCallback(async (isCancelled: () => boolean) => {
    const prepared = await openNewThread(props.projectRef, { prepareOnly: true }).catch(() => null);
    if (prepared && !isCancelled()) props.onReady(prepared.draftId);
  });
  const { environmentId, projectId } = props.projectRef;
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(
      () =>
        whenIdle(() => {
          if (!cancelled) void prepare(() => cancelled);
        }),
      PREPARE_AFTER_MS,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [environmentId, prepare, projectId, props.shownChatKey]);
  return null;
}

/** Mounted beside a cold draft's view: ends its warm-up. */
export function ReadyDraftWarmUp(props: { onWarm: () => void }) {
  const finish = useStableCallback(props.onWarm);
  useEffect(() => {
    const timer = setTimeout(() => whenIdle(finish), WARM_UP_MS);
    return () => clearTimeout(timer);
  }, [finish]);
  return null;
}
