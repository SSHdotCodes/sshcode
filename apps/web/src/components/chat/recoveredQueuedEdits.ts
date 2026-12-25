import type {
  ChatAttachment,
  MessageId,
  OrchestrationMessageContext,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { typedMessageText } from "@t3tools/client-runtime/user-message";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { resolveStorage } from "../../lib/storage";
import type { ComposerThreadDraftState, DraftId } from "../../composerDraftStore";

export interface RecoveredQueuedEdit {
  readonly draftId: DraftId;
  readonly threadKey: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  /** What the message had when the edit began. Edits saved before this was kept lack it. */
  readonly originalAttachmentIds?: ReadonlyArray<string> | undefined;
  readonly context?: OrchestrationMessageContext | undefined;
}

/**
 * Whether a saved edit still says what the queued message said, so dropping it loses nothing.
 * `messageAttachments` is what the message has now; an edit can only take attachments away.
 */
export function isUnchangedQueuedEdit(
  entry: Pick<
    RecoveredQueuedEdit,
    "originalText" | "existingAttachments" | "originalAttachmentIds"
  >,
  draft: ComposerThreadDraftState | null | undefined,
  messageAttachments: ReadonlyArray<unknown> | undefined,
): boolean {
  const original = entry.originalAttachmentIds ?? messageAttachments;
  if (original !== undefined && entry.existingAttachments.length !== original.length) return false;
  if (!draft) return true;
  return (
    draft.prompt.trim() === entry.originalText.trim() &&
    draft.images.length === 0 &&
    draft.files.length === 0 &&
    draft.persistedAttachments.length === 0 &&
    draft.terminalContexts.length === 0 &&
    draft.previewAnnotations.length === 0 &&
    draft.reviewComments.length === 0 &&
    draft.threadContexts.length === 0
  );
}

/**
 * Another device can save newer words while an edit is open or put aside here. An edit nobody has
 * typed in then starts again from those words; `null` when it is still right or has its own changes.
 */
export function queuedEditFromNewerMessage(
  entry: RecoveredQueuedEdit,
  draft: ComposerThreadDraftState | null | undefined,
  message: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
    readonly context?: OrchestrationMessageContext | undefined;
  },
): RecoveredQueuedEdit | null {
  const attachments = message.attachments ?? [];
  const attachmentIds = attachments.map((attachment) => attachment.id);
  const original =
    entry.originalAttachmentIds ?? entry.existingAttachments.map((attachment) => attachment.id);
  const text = typedMessageText(message.text, attachments);
  if (text === entry.originalText && attachmentIds.join() === original.join()) return null;
  if (!isUnchangedQueuedEdit(entry, draft, attachments)) return null;
  return {
    ...entry,
    originalText: text,
    existingAttachments: attachments,
    originalAttachmentIds: attachmentIds,
    context: message.context,
  };
}

/** Metadata accompanies the separately persisted draft while its queue entry exists or is recovered. */
export const useRecoveredQueuedEdits = create<{
  readonly entries: Readonly<Record<string, RecoveredQueuedEdit>>;
  readonly put: (entry: RecoveredQueuedEdit) => void;
  readonly remove: (draftId: DraftId) => void;
}>()(
  persist(
    (set) => ({
      entries: {},
      put: (entry) => set((state) => ({ entries: { ...state.entries, [entry.draftId]: entry } })),
      remove: (draftId) =>
        set((state) => {
          const entries = { ...state.entries };
          delete entries[draftId];
          return { entries };
        }),
    }),
    {
      name: "t3code:recovered-queued-edits:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof localStorage === "undefined" ? undefined : localStorage),
      ),
      partialize: (state) => ({ entries: state.entries }) as typeof state,
    },
  ),
);
