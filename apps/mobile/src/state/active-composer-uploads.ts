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

// Only the pending bubble watches this. Avoid making the whole transcript
// or the persisted outbox update on every network chunk.
export const outboxUploadPercent = Atom.family((_messageId: MessageId) =>
  Atom.make<number | null>(null).pipe(Atom.keepAlive),
);

export function reportOutboxUpload(messageId: MessageId, fraction: number | null) {
  const atom = outboxUploadPercent(messageId);
  const percent = fraction === null ? null : Math.min(99, Math.floor(fraction * 20) * 5);
  if (appAtomRegistry.get(atom) !== percent) appAtomRegistry.set(atom, percent);
}
