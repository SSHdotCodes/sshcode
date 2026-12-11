import { useAtomValue } from "@effect/atom-react";
import {
  createComposerSyncAtoms,
  syncableDrafts,
} from "@t3tools/client-runtime/state/composer-sync";
import type { EnvironmentId } from "@t3tools/contracts";
import Storage from "expo-sqlite/kv-store";
import { useEffect } from "react";
import { AppState } from "react-native";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import {
  applySyncedDraftText,
  composerDraftsAtom,
  isNewTaskDraftKey,
  newTaskDraftKey,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import { useWorkspaceEnvironments } from "./workspace";

const sync = createComposerSyncAtoms(connectionAtomRuntime);

function EnvironmentDrafts({ environmentId }: { environmentId: EnvironmentId }) {
  const enabled = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.composerDraftSync;
  const allowed = useAtomValue(sync.permissionAtom(environmentId));
  useEffect(() => {
    if (!enabled || !allowed) return;
    let cancelled = false;
    let session: ReturnType<typeof sync.connect> | undefined;
    // A server snapshot must not mask a persisted local edit on cold start.
    const open = () => {
      if (cancelled || session) return;
      void waitForComposerDraftsLoaded().then(
        () => {
          if (cancelled || session) return;
          session = sync.connect(appAtomRegistry, environmentId, {
            read: () =>
              syncableDrafts(
                environmentId,
                appAtomRegistry.get(composerDraftsAtom),
                (draft) =>
                  draft.attachments.length || draft.context?.records.length ? null : draft.text,
                (key, draft) =>
                  isNewTaskDraftKey(key) && draft.project?.environmentId === environmentId
                    ? {
                        draftId: key.slice(newTaskDraftKey("").length),
                        projectId: draft.project.projectId,
                        createdAt: draft.project.createdAt,
                      }
                    : undefined,
              ),
            conflictKey: (target) =>
              typeof target === "string"
                ? environmentId + ":" + target
                : newTaskDraftKey(target.draftId),
            apply: (target, text) => {
              if (typeof target === "string")
                applySyncedDraftText(environmentId + ":" + target, text);
              else
                applySyncedDraftText(newTaskDraftKey(target.draftId), text, {
                  environmentId,
                  projectId: target.projectId,
                  createdAt: target.createdAt,
                });
            },
            watch: (change) => appAtomRegistry.subscribe(composerDraftsAtom, change),
            readReceipts: (key) => Storage.getItemSync(key),
            writeReceipts: (key, value) => Storage.setItemSync(key, value),
          });
        },
        () => {
          /* Local loading reports errors. Retry on foreground. */
        },
      );
    };
    open();
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") open();
      else session?.flush();
    });
    return () => {
      cancelled = true;
      listener.remove();
      session?.stop();
    };
  }, [enabled, allowed, environmentId]);
  return null;
}

export function DraftSyncCoordinator() {
  const environments = useWorkspaceEnvironments();
  return environments.map(({ environmentId }) => (
    <EnvironmentDrafts key={environmentId} environmentId={environmentId} />
  ));
}
