import { Atom } from "effect/reactivity";
import type { MessageId } from "@t3tools/contracts";
import { appAtomRegistry } from "./atom-registry";
import type {
  ComposerAttachmentUploadState,
  createComposerAttachmentUploadQueue,
} from "../lib/composerAttachmentUploadQueue";

// The draft worker owns the queue. The outbox can join transfers even
// while the composer is unmounted, without importing the composer's UI.
export const activeComposerUploads: {
  current: ReturnType<typeof createComposerAttachmentUploadQueue> | null;
} = { current: null };

export const composerAttachmentUploadsAtom = Atom.make<
  Readonly<Record<string, ComposerAttachmentUploadState>>
>({}).pipe(Atom.keepAlive);

const outboxUploadPercentsAtom = Atom.make<ReadonlyMap<MessageId, number>>(new Map()).pipe(
  Atom.keepAlive,
);

// Only the pending bubble watches this. Avoid making the whole transcript
// or the persisted outbox update on every network chunk.
export const outboxUploadPercent = Atom.family((messageId: MessageId) =>
  Atom.map(outboxUploadPercentsAtom, (percents) => percents.get(messageId) ?? null),
);

export function reportOutboxUpload(messageId: MessageId, fraction: number | null) {
  const current = appAtomRegistry.get(outboxUploadPercentsAtom);
  if (fraction === null) {
    if (!current.has(messageId)) return;
    const next = new Map(current);
    next.delete(messageId);
    appAtomRegistry.set(outboxUploadPercentsAtom, next);
    return;
  }
  const percent = Math.min(99, Math.floor(fraction * 20) * 5);
  if (current.get(messageId) === percent) return;
  const next = new Map(current);
  next.set(messageId, percent);
  appAtomRegistry.set(outboxUploadPercentsAtom, next);
}
