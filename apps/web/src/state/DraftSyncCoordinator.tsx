import { useAtomValue } from "@effect/atom-react";
import {
  createComposerSyncAtoms,
  draftConflictAtom,
  syncableDrafts,
} from "@t3tools/client-runtime/state/composer-sync";
import type { ComposerDraftTarget, EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";
import {
  applySyncedNewDraft,
  applySyncedThreadDraft,
  receiveDraftChoice,
  refreshSavedComposerDraft,
  useComposerDraftStore,
} from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironments } from "./environments";
import { serverEnvironment } from "./server";

const sync = createComposerSyncAtoms(connectionAtomRuntime);

function EnvironmentDrafts({ environmentId }: { environmentId: EnvironmentId }) {
  const enabled = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.composerDraftSync;
  useEffect(() => {
    if (!enabled) return;
    const draftKey = (target: ComposerDraftTarget) =>
      typeof target === "string" ? environmentId + ":" + target : target.draftId;
    const session = sync.connect(appAtomRegistry, environmentId, {
      read: () =>
        syncableDrafts(
          environmentId,
          useComposerDraftStore.getState().draftsByThreadKey,
          (draft) =>
            draft.images.length ||
            draft.files.length ||
            draft.persistedAttachments.length ||
            draft.previewAnnotations.length ||
            draft.terminalContexts.length ||
            draft.reviewComments.length ||
            draft.threadContexts.length
              ? null
              : draft.prompt,
          (draftId) => {
            const session = useComposerDraftStore.getState().draftThreadsByThreadKey[draftId];
            return session?.environmentId === environmentId && !session.promotedTo
              ? { draftId, projectId: session.projectId, createdAt: session.createdAt }
              : undefined;
          },
        ),
      conflictKey: draftKey,
      refresh: (target) => refreshSavedComposerDraft(draftKey(target)),
      apply: (target, text) => {
        if (typeof target === "string")
          applySyncedThreadDraft({ environmentId, threadId: target }, text);
        else applySyncedNewDraft(environmentId, target, text);
      },
      watch: (change) =>
        useComposerDraftStore.subscribe((next, prev) => {
          if (
            next.draftsByThreadKey !== prev.draftsByThreadKey ||
            next.draftThreadsByThreadKey !== prev.draftThreadsByThreadKey
          )
            change();
        }),
      readReceipts: (key) => window.localStorage.getItem(key),
      writeReceipts: (key, value) => window.localStorage.setItem(key, value),
    });
    const hide = () => {
      if (document.hidden) session.flush();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", session.flush);
    window.addEventListener("blur", session.flush);
    return () => {
      window.removeEventListener("blur", session.flush);
      window.removeEventListener("pagehide", session.flush);
      document.removeEventListener("visibilitychange", hide);
      session.stop();
    };
  }, [environmentId, enabled]);
  return null;
}

export function DraftSyncCoordinator() {
  const { environments } = useEnvironments();
  useEffect(() => {
    const stored = (event: StorageEvent) =>
      receiveDraftChoice(event, (key) => appAtomRegistry.get(draftConflictAtom(key))?.other);
    window.addEventListener("storage", stored);
    return () => window.removeEventListener("storage", stored);
  }, []);
  return environments.map(({ environmentId }) => (
    <EnvironmentDrafts key={environmentId} environmentId={environmentId} />
  ));
}
