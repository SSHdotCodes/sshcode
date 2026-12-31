import * as Schema from "effect/Schema";
import { ThreadId, ProjectId } from "./baseSchemas.ts";

export const MAX_SYNCED_DRAFT_LENGTH = 128_000;
const text = Schema.String.check(Schema.isMaxLength(MAX_SYNCED_DRAFT_LENGTH));

// A normal chat has a thread id. A new chat is independently identified even
// when the same project already has other drafts on one or both devices.
export const NewComposerDraft = Schema.Struct({
  draftId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/)),
  projectId: ProjectId,
  createdAt: Schema.String.check(Schema.isMaxLength(64)),
});
export type NewComposerDraft = typeof NewComposerDraft.Type;
export const ComposerDraftTarget = Schema.Union([ThreadId, NewComposerDraft]);
export type ComposerDraftTarget = typeof ComposerDraftTarget.Type;
export function composerSyncKey(target: ComposerDraftTarget): string {
  return typeof target === "string"
    ? JSON.stringify(target)
    : JSON.stringify({
        draftId: target.draftId,
        projectId: target.projectId,
        createdAt: target.createdAt,
      });
}

export const SyncedDraft = Schema.Struct({ target: ComposerDraftTarget, text });
export type SyncedDraft = typeof SyncedDraft.Type;
export const DraftFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), drafts: Schema.Array(SyncedDraft) }),
  Schema.Struct({ type: Schema.Literal("change"), draft: SyncedDraft }),
]);
export type DraftFrame = typeof DraftFrame.Type;
export const WriteDraft = Schema.Struct({
  target: ComposerDraftTarget,
  text,
  base: Schema.String.check(Schema.isMaxLength(64)),
});
export type WriteDraft = typeof WriteDraft.Type;

/** Words the owner types, counted from their own sent messages, for composer autocorrect. */
export const ComposerPersonalWords = Schema.Struct({
  /** A quick count. Ask once without preview for the complete dictionary. */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
  words: Schema.Array(Schema.Struct({ word: Schema.String, count: Schema.Number })),
});
export type ComposerPersonalWords = typeof ComposerPersonalWords.Type;

export class DraftSyncError extends Schema.TaggedError<DraftSyncError>()("DraftSyncError", {
  message: Schema.String,
}) {}
