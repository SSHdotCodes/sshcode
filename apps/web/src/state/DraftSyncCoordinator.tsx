import { useAtomValue } from "@effect/atom-react";
import {
  createComposerSyncAtoms,
  syncableDrafts,
} from "@t3tools/client-runtime/state/composer-sync";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";
import { applySyncedNewDraft, useComposerDraftStore } from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironments } from "./environments";
import { serverEnvironment } from "./server";

const sync = createComposerSyncAtoms(connectionAtomRuntime);

function EnvironmentDrafts({ environmentId }: { environmentId: EnvironmentId }) {
  const enabled = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.composerDraftSync;
  const allowed = useAtomValue(sync.permissionAtom(environmentId));
  useEffect(() => {
    if (!enabled || !allowed) return;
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
      conflictKey: (target) =>
        typeof target === "string" ? environmentId + ":" + target : target.draftId,
      apply: (target, text) => {
        if (typeof target === "string")
          useComposerDraftStore.getState().setPrompt({ environmentId, threadId: target }, text);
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
  }, [environmentId, enabled, allowed]);
  return null;
}

export function DraftSyncCoordinator() {
  const { environments } = useEnvironments();
  return environments.map(({ environmentId }) => (
    <EnvironmentDrafts key={environmentId} environmentId={environmentId} />
  ));
}
