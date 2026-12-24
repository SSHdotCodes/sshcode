import type { CommandId, MessageId } from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";

import type {
  PersistedComposerThreadDraftState,
  PersistedDraftThreadState,
} from "./composerDraftStore";

/** The ids a message left with. Sending it again under them cannot add it twice. */
export interface SentDraftIds {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
}

/**
 * The saved copy of a message that left the composer and is not confirmed yet. Once it is back in
 * the composer only its ids are kept, with `restored` naming the content they stand for.
 */
interface SentDraftEntry extends SentDraftIds {
  readonly composerKey: string;
  readonly sentAt: number;
  readonly draft?: PersistedComposerThreadDraftState;
  readonly draftThread?: PersistedDraftThreadState;
  readonly restored?: string;
}

export interface RestoredSentDraft extends SentDraftIds {
  readonly composerKey: string;
}

/** Names what the user wrote and attached. The same ids must never carry another message. */
const contentFingerprint = (draft: PersistedComposerThreadDraftState): string =>
  draftFingerprint(
    JSON.stringify([
      draft.prompt,
      draft.attachments.map((image) => image.id),
      draft.files?.map((file) => file.id) ?? [],
      draft.terminalContexts?.map((context) => context.id) ?? [],
      draft.previewAnnotations?.map((annotation) => annotation.id) ?? [],
      draft.reviewComments?.map((comment) => comment.id) ?? [],
      draft.threadContexts?.map((record) => record.contextId) ?? [],
    ]),
  );

/** Text typed after the message left stays below it. */
const withNewerDraft = (
  sent: PersistedComposerThreadDraftState,
  newer: PersistedComposerThreadDraftState,
): PersistedComposerThreadDraftState => ({
  ...newer,
  prompt: [sent.prompt, newer.prompt].filter(Boolean).join("\n\n"),
  attachments: [...sent.attachments, ...newer.attachments],
  files: [...(sent.files ?? []), ...(newer.files ?? [])],
  terminalContexts: [...(sent.terminalContexts ?? []), ...(newer.terminalContexts ?? [])],
  previewAnnotations: [...(sent.previewAnnotations ?? []), ...(newer.previewAnnotations ?? [])],
  reviewComments: [...(sent.reviewComments ?? []), ...(newer.reviewComments ?? [])],
  threadContexts: [...(sent.threadContexts ?? []), ...(newer.threadContexts ?? [])],
});

/**
 * Messages between leaving the composer and the server confirming them, one storage entry each. A
 * window that closes in between puts them back into the composer when the app opens again.
 */
export function createSentDraftStorage(input: {
  readonly storage: Storage;
  readonly prefix: string;
  readonly hasUserContent: (draft: PersistedComposerThreadDraftState) => boolean;
}) {
  const { storage, prefix, hasUserContent } = input;
  const keyOf = (messageId: MessageId) => `${prefix}${messageId}`;

  const read = (key: string): SentDraftEntry | null => {
    try {
      const entry = JSON.parse(storage.getItem(key) ?? "null") as SentDraftEntry | null;
      return typeof entry?.composerKey === "string" ? entry : null;
    } catch {
      return null;
    }
  };
  const entries = () =>
    Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => key?.startsWith(prefix) === true)
      .map((key) => ({ key, entry: read(key) }));

  const markRestored = (entry: SentDraftEntry, draft: PersistedComposerThreadDraftState) => {
    const { composerKey, sentAt, commandId, messageId } = entry;
    storage.setItem(
      keyOf(messageId),
      JSON.stringify({
        composerKey,
        sentAt,
        commandId,
        messageId,
        restored: contentFingerprint(draft),
      } satisfies SentDraftEntry),
    );
  };

  return {
    /** Throws when storage is full, like any write to it. */
    hold: (entry: Omit<SentDraftEntry, "restored">) =>
      storage.setItem(keyOf(entry.messageId), JSON.stringify(entry)),
    forget: (messageId: MessageId) => storage.removeItem(keyOf(messageId)),
    /** The message is a draft again, and the server may still have it. */
    markRestored: (messageId: MessageId, draft: PersistedComposerThreadDraftState) => {
      const entry = read(keyOf(messageId));
      if (entry) markRestored(entry, draft);
    },
    /** Whether a saved draft is this very message, put back by a window opened meanwhile. */
    isMessage: (messageId: MessageId, draft: PersistedComposerThreadDraftState): boolean => {
      const entry = read(keyOf(messageId));
      const content = entry?.draft ? contentFingerprint(entry.draft) : entry?.restored;
      return content === contentFingerprint(draft);
    },
    messageIdOf: (key: string | null): MessageId | null =>
      key?.startsWith(prefix) ? (key.slice(prefix.length) as MessageId) : null,
    forgetWhere: (
      matches: (owner: Pick<SentDraftEntry, "composerKey" | "draftThread">) => boolean,
    ) => {
      for (const { key, entry } of entries()) {
        if (entry && matches(entry)) storage.removeItem(key);
      }
    },
    /**
     * Adds what was still being sent to `drafts`, saving each through `save`. Returns the messages
     * that are now a whole draft, so sending that draft unchanged is sending them again.
     */
    restoreInto: (
      drafts: Record<string, PersistedComposerThreadDraftState>,
      draftThreads: Record<string, PersistedDraftThreadState>,
      save: (composerKey: string) => void,
    ): RestoredSentDraft[] => {
      const restored = new Map<string, RestoredSentDraft>();
      // Newest first, so each earlier message goes above the later ones.
      const pending = entries().toSorted(
        (left, right) => (right.entry?.sentAt ?? 0) - (left.entry?.sentAt ?? 0),
      );
      for (const { key, entry } of pending) {
        const current = entry ? drafts[entry.composerKey] : undefined;
        const newer = current && hasUserContent(current) ? current : undefined;
        if (!entry || (!entry.draft && entry.restored !== (newer && contentFingerprint(newer)))) {
          // The user has changed, cleared or sent what was put back.
          storage.removeItem(key);
          continue;
        }
        const { composerKey, commandId, messageId } = entry;
        if (entry.draft) {
          drafts[composerKey] = newer
            ? withNewerDraft(entry.draft, newer)
            : { ...current, ...entry.draft };
          if (entry.draftThread) draftThreads[composerKey] ??= entry.draftThread;
          try {
            // Storage may not have room for the same pictures twice.
            if (newer) storage.removeItem(key);
            else markRestored(entry, entry.draft);
            save(composerKey);
          } catch (error) {
            console.error("[composer-draft] could not save a restored message", error);
          }
          if (newer) {
            restored.delete(composerKey);
            continue;
          }
        }
        restored.set(composerKey, { composerKey, commandId, messageId });
      }
      return [...restored.values()];
    },
  };
}
