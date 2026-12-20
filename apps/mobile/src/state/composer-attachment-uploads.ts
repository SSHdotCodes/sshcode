import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useRef } from "react";

import { prepareTurnAttachments } from "../lib/attachmentUpload";
import { retainComposerAttachmentFileForPreview } from "../lib/composerAttachmentPreviewRetention";
import { isFileBackedComposerAttachment } from "../lib/composerImages";
import {
  composerAttachmentUploadKey,
  composerDraftEnvironmentId,
  canUploadComposerAttachment,
  createComposerAttachmentUploadQueue,
} from "../lib/composerAttachmentUploadQueue";
import { activeComposerUploads, composerAttachmentUploadsAtom } from "./active-composer-uploads";
import { appAtomRegistry } from "./atom-registry";
import { workspaceConnections } from "./workspace";
import { useServerConfigs } from "./entities";
import { flattenQueuedThreadMessages, threadOutboxManager } from "./thread-outbox";
import { useThreadOutboxMessages } from "./use-thread-outbox";
import {
  ComposerDraftPersistenceError,
  composerAttachmentDraftsAtom,
  composerDraftsAtom,
  ensureComposerDraftsLoaded,
  flushComposerDrafts,
  setComposerDraftAttachmentUpload,
} from "./use-composer-drafts";
import { useRemoteConnectionStatus } from "./use-remote-environment-registry";
import { readEnvironmentScope, useEnvironmentsWithScope } from "./session";

export {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
} from "../lib/composerAttachmentUploadQueue";

export { composerAttachmentUploadsAtom };
const uploadStateAtom = Atom.family((key: string) =>
  Atom.map(composerAttachmentUploadsAtom, (states) => states[key]),
);
export function useComposerAttachmentUploadState(
  environmentId: EnvironmentId | undefined,
  attachmentId: string,
) {
  return useAtomValue(
    uploadStateAtom(environmentId ? composerAttachmentUploadKey(environmentId, attachmentId) : ""),
  );
}

export function retryComposerAttachmentUpload(environmentId: EnvironmentId, attachmentId: string) {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
  activeComposerUploads.current?.retry(environmentId, attachmentId);
}

/** Runs outside mounted composers so a transfer can finish after navigation. */
export function useComposerAttachmentUploadWorker() {
  const drafts = useAtomValue(composerAttachmentDraftsAtom);
  const queuedMessages = useThreadOutboxMessages();
  const serverConfigs = useServerConfigs();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const operableEnvironments = useEnvironmentsWithScope(
    connectedEnvironments,
    AuthOrchestrationOperateScope,
  );
  const queueRef = useRef<ReturnType<typeof createComposerAttachmentUploadQueue> | null>(null);

  useEffect(() => {
    ensureComposerDraftsLoaded();
    const queue = createComposerAttachmentUploadQueue({
      onChange: (states) => appAtomRegistry.set(composerAttachmentUploadsAtom, states),
      upload: async ({ environmentId, attachment }, signal, onProgress) => {
        const release = isFileBackedComposerAttachment(attachment)
          ? retainComposerAttachmentFileForPreview(attachment)
          : undefined;
        try {
          const result = await prepareTurnAttachments({
            environmentId,
            attachments: [attachment],
            supportsImageUploads: true,
            signal,
            onUploadProgress: (_, progress) => onProgress(progress),
            persistUploadedReferences: async ([uploaded]) => {
              if (signal.aborted || !uploaded) return "abandon";
              const queued = flattenQueuedThreadMessages(
                appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
              );
              const knownEnvironmentIds = appAtomRegistry
                .get(workspaceConnections.environmentsAtom)
                .map((environment) => environment.environmentId);
              let retained = false;
              for (const [key, draft] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
                if (
                  composerDraftEnvironmentId(key, knownEnvironmentIds, queued, draft) ===
                    environmentId &&
                  draft.attachments.some((candidate) => candidate.id === attachment.id)
                ) {
                  retained = setComposerDraftAttachmentUpload(key, uploaded) || retained;
                }
              }
              for (const message of queued) {
                if (
                  message.environmentId !== environmentId ||
                  !message.attachments.some((candidate) => candidate.id === attachment.id)
                )
                  continue;
                const saved = await threadOutboxManager.retainUpload(message.messageId, uploaded);
                retained = saved || retained;
              }
              if (!retained) return "abandon";
              // The reference is already in the in-memory draft, and Send copies it into the
              // outbox, which saves on its own. A failed draft save only costs a re-upload after
              // a restart, so it must not fail an upload the server already accepted.
              await flushComposerDrafts().catch((error: unknown) => {
                if (!(error instanceof ComposerDraftPersistenceError)) throw error;
                console.warn("[composer-attachments] could not save the uploaded reference", error);
              });
              return "persisted";
            },
          });
          return result.status === "ready";
        } finally {
          release?.();
        }
      },
    });
    queueRef.current = queue;
    activeComposerUploads.current = queue;
    return () => {
      queue.dispose();
      if (activeComposerUploads.current === queue) activeComposerUploads.current = null;
      queueRef.current = null;
    };
  }, []);

  useEffect(() => {
    const queued = flattenQueuedThreadMessages(queuedMessages);
    const connected = new Set(
      connectedEnvironments
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    );
    const knownEnvironmentIds = connectedEnvironments.map(
      (environment) => environment.environmentId,
    );
    const requests = drafts.flatMap((draft) => {
      const environmentId = composerDraftEnvironmentId(
        draft.key,
        knownEnvironmentIds,
        queued,
        draft,
      );
      if (
        environmentId === null ||
        !connected.has(environmentId) ||
        !operableEnvironments.has(environmentId)
      )
        return [];
      return draft.attachments
        .filter((attachment) =>
          canUploadComposerAttachment(attachment, serverConfigs.get(environmentId)),
        )
        .map((attachment) => ({ environmentId, attachment }));
    });
    // Clearing a sent draft transfers the active request to the outbox.
    // Removing the attachment from both owners still cancels the transfer.
    queueRef.current?.sync(
      requests,
      new Set(
        queued.flatMap((message) =>
          connected.has(message.environmentId) && operableEnvironments.has(message.environmentId)
            ? message.attachments.map((item) =>
                composerAttachmentUploadKey(message.environmentId, item.id),
              )
            : [],
        ),
      ),
    );
  }, [connectedEnvironments, drafts, operableEnvironments, queuedMessages, serverConfigs]);
}
