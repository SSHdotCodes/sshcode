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

/** What a message put back above newer text brought along: its words and the ids of the rest. */
export interface SentDraftPart {
  readonly prompt: string;
  readonly ids: ReadonlyArray<string>;
}

/**
 * The saved copy of a message that left the composer and is not confirmed yet. Once it is back in
 * the composer only its ids are kept, with `restored` naming the content they stand for, or `part`
 * when newer text stands below it.
 */
interface SentDraftEntry extends SentDraftIds {
  readonly composerKey: string;
  readonly sentAt: number;
  readonly draft?: PersistedComposerThreadDraftState;
  readonly draftThread?: PersistedDraftThreadState;
  readonly restored?: string;
  readonly part?: SentDraftPart;
}

export interface RestoredSentDraft extends SentDraftIds {
  readonly composerKey: string;
  readonly part?: SentDraftPart;
}

const partOf = (draft: PersistedComposerThreadDraftState): SentDraftPart => ({
  prompt: draft.prompt,
  ids: [
    ...draft.attachments.map((image) => image.id),
    ...(draft.files ?? []).map((file) => file.id),
    ...(draft.terminalContexts ?? []).map((context) => context.id),
    ...(draft.previewAnnotations ?? []).map((annotation) => annotation.id),
    ...(draft.reviewComments ?? []).map((comment) => comment.id),
    ...(draft.threadContexts ?? []).map((record) => record.contextId),
  ],
});

/** `prompt` without the message `withNewerDraft` put into it, or null once its words changed. */
export function withoutSentText(prompt: string, sent: string): string | null {
  if (sent === "") return prompt;
  if (prompt === sent) return "";
  if (prompt.startsWith(`${sent}\n\n`)) return prompt.slice(sent.length + 2);
  const at = `${prompt}\n\n`.indexOf(`\n\n${sent}\n\n`);
  return at < 0 ? null : prompt.slice(0, at) + prompt.slice(at + 2 + sent.length);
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

  const markPart = (
    entry: Pick<SentDraftEntry, "composerKey" | "sentAt" | keyof SentDraftIds>,
    part: SentDraftPart,
  ) => {
    const { composerKey, sentAt, commandId, messageId } = entry;
    storage.setItem(
      keyOf(messageId),
      JSON.stringify({ composerKey, sentAt, commandId, messageId, part } satisfies SentDraftEntry),
    );
  };

  return {
    /** Throws when storage is full, like any write to it. */
    hold: (entry: Omit<SentDraftEntry, "restored">) =>
      storage.setItem(keyOf(entry.messageId), JSON.stringify(entry)),
    forget: (messageId: MessageId) => storage.removeItem(keyOf(messageId)),
    /** The message is a draft again, and the server may still have it. */
    /** `composerKey` is where it is now: a new chat's draft can have become the chat meanwhile. */
    markRestored: (
      messageId: MessageId,
      draft: PersistedComposerThreadDraftState,
      composerKey: string,
    ) => {
      const entry = read(keyOf(messageId));
      if (entry) markRestored({ ...entry, composerKey }, draft);
    },
    /**
     * Whether a saved draft is this very message, put back by a window opened meanwhile. Without
     * one, a draft with the same words is a second message the user typed.
     */
    isMessage: (messageId: MessageId, draft: PersistedComposerThreadDraftState): boolean =>
      read(keyOf(messageId))?.restored === contentFingerprint(draft),
    /** Newer text was added below the message, which was the whole draft until now. */
    markPart: (messageId: MessageId, part: SentDraftPart) => {
      const entry = read(keyOf(messageId));
      if (entry) markPart(entry, part);
    },
    /** The message as part of a draft that newer text was added to, if it was put back there. */
    partOf: (messageId: MessageId): SentDraftPart | undefined => read(keyOf(messageId))?.part,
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
     * that are now a whole draft, so sending that draft unchanged is sending them again, and those
     * that are part of one.
     */
    restoreInto: (
      drafts: Record<string, PersistedComposerThreadDraftState>,
      draftThreads: Record<string, PersistedDraftThreadState>,
      save: (composerKey: string) => void,
    ): RestoredSentDraft[] => {
      const wholes = new Map<
        string,
        { readonly entry: SentDraftEntry; readonly draft: PersistedComposerThreadDraftState }
      >();
      const parts: RestoredSentDraft[] = [];
      const asPart = (entry: SentDraftEntry, part: SentDraftPart) => {
        const { composerKey, commandId, messageId } = entry;
        parts.push({ composerKey, commandId, messageId, part });
      };
      // What is in a draft already comes first, while the draft still shows it unchanged. Then
      // newest first, so each earlier message goes above the later ones.
      const pending = entries().toSorted(
        (left, right) =>
          Number(left.entry?.draft !== undefined) - Number(right.entry?.draft !== undefined) ||
          (right.entry?.sentAt ?? 0) - (left.entry?.sentAt ?? 0),
      );
      for (const { key, entry } of pending) {
        const current = entry ? drafts[entry.composerKey] : undefined;
        const newer = current && hasUserContent(current) ? current : undefined;
        const stillThere = entry?.part
          ? newer !== undefined && withoutSentText(newer.prompt, entry.part.prompt) !== null
          : entry?.draft !== undefined || entry?.restored === (newer && contentFingerprint(newer));
        if (!entry || !stillThere) {
          // The user has changed, cleared or sent what was put back.
          storage.removeItem(key);
          continue;
        }
        if (entry.part) {
          asPart(entry, entry.part);
          continue;
        }
        const { composerKey } = entry;
        if (entry.draft) {
          drafts[composerKey] = newer
            ? withNewerDraft(entry.draft, newer)
            : { ...current, ...entry.draft };
          if (entry.draftThread) draftThreads[composerKey] ??= entry.draftThread;
          try {
            // Storage may not have room for the same pictures twice.
            if (newer) markPart(entry, partOf(entry.draft));
            else markRestored(entry, entry.draft);
            save(composerKey);
          } catch (error) {
            console.error("[composer-draft] could not save a restored message", error);
          }
          if (newer) {
            asPart(entry, partOf(entry.draft));
            // A message that was the whole draft until now is the part below this one.
            const below = wholes.get(composerKey);
            if (below) {
              asPart(below.entry, partOf(below.draft));
              markPart(below.entry, partOf(below.draft));
              wholes.delete(composerKey);
            }
            continue;
          }
        }
        wholes.set(composerKey, { entry, draft: entry.draft ?? newer! });
      }
      return [
        ...parts,
        ...[...wholes.values()].map(({ entry: { composerKey, commandId, messageId } }) => ({
          composerKey,
          commandId,
          messageId,
        })),
      ];
    },
  };
}
