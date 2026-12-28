/**
 * A review being written, held until it is sent.
 *
 * Nothing here reaches the host: a review is one request carrying every line comment and the
 * verdict together, so a half-written one is invisible to everyone else — including on the
 * hosts that have no pending review of their own. This is the only copy of it, so it is saved
 * on this device and outlives a reload, a restart and an update.
 */
import type { PullRequestRef, PullRequestReviewCommentDraft } from "@t3tools/contracts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { persistUnsentText } from "~/lib/storage";
import { randomUUID } from "~/lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  /** The head commit its line number counts in, where the host reports one. */
  readonly headSha?: string;
};

/**
 * Random rather than anything derived from the comment: two remarks on one line can be the
 * same length, and an id built from the draft's own contents would collide with a comment that
 * was already removed — which shares a React key with it and, worse, makes discarding one card
 * delete both. A counter would start over beside the comments saved before a restart.
 */
export function nextPendingReviewCommentId(): string {
  return `pending-review-comment-${randomUUID()}`;
}

/** A project's thread can review the same repository path and number on different hosts. */
export function pullRequestReviewKey(reference: PullRequestRef): string {
  return JSON.stringify([
    reference.projectId,
    reference.host?.toLowerCase() ?? null,
    reference.repository.toLowerCase(),
    reference.number,
  ]);
}

interface PullRequestReviewStoreState {
  readonly drafts: Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>;
  readonly summaries: Readonly<Record<string, string>>;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (key: string, commentIds: ReadonlyArray<string>) => void;
  readonly clear: (key: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

type SavedReviews = Pick<PullRequestReviewStoreState, "drafts" | "summaries">;

/** Reviews nobody came back to do not pile up: only the ones started last are saved. */
const MAX_SAVED_REVIEWS = 50;

const latest = <T extends { readonly length: number }>(byKey: Readonly<Record<string, T>>) =>
  Object.fromEntries(
    Object.entries(byKey)
      .filter(([, written]) => written.length > 0)
      .slice(-MAX_SAVED_REVIEWS),
  );

/** Two windows can add to one review, or send it while the other is still writing. */
function mergeReviewRecord(next: unknown, saved: unknown, previous: unknown) {
  if (!Array.isArray(next) && !Array.isArray(saved) && !Array.isArray(previous)) {
    // A late acknowledgement for the old summary must not erase its replacement.
    return next || saved;
  }
  const mine: readonly PendingReviewComment[] = Array.isArray(next) ? next : EMPTY;
  const theirs: readonly PendingReviewComment[] = Array.isArray(saved) ? saved : EMPTY;
  const before: readonly PendingReviewComment[] = Array.isArray(previous) ? previous : EMPTY;
  // Comments are immutable. Keep new IDs from either window and old IDs only if
  // neither window has submitted or discarded them.
  const old = new Set(before.map((entry) => entry.id));
  const remaining = new Set(mine.map((entry) => entry.id));
  const merged = new Map(
    theirs.filter(({ id }) => !old.has(id) || remaining.has(id)).map((entry) => [entry.id, entry]),
  );
  for (const entry of mine) if (!old.has(entry.id)) merged.set(entry.id, entry);
  return merged.size > 0 ? [...merged.values()] : undefined;
}

export const usePullRequestReviewStore = create<PullRequestReviewStoreState>()(
  persist(
    (set) => ({
      drafts: {},
      summaries: {},
      addComment: (key, comment) =>
        set((state) => ({
          drafts: { ...state.drafts, [key]: [...(state.drafts[key] ?? EMPTY), comment] },
        })),
      removeComment: (key, commentId) =>
        set((state) => {
          const remaining = (state.drafts[key] ?? EMPTY).filter((entry) => entry.id !== commentId);
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      removeComments: (key, commentIds) =>
        set((state) => {
          const submitted = new Set(commentIds);
          const remaining = (state.drafts[key] ?? EMPTY).filter(
            (entry) => !submitted.has(entry.id),
          );
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      clear: (key) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      setSummary: (key, body) =>
        set((state) => ({ summaries: { ...state.summaries, [key]: body } })),
      clearSummary: (key, submittedBody) =>
        set((state) => {
          // The textarea stays editable while the request is in flight. Only remove the exact draft
          // the host accepted; a revised summary for the same pull request is new work.
          if (state.summaries[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.summaries;
          return { summaries: rest };
        }),
    }),
    {
      ...persistUnsentText<PullRequestReviewStoreState, keyof SavedReviews>(
        "t3code:pull-request-reviews:v1",
        (state) => ({
          drafts: latest(state.drafts),
          summaries: latest(state.summaries),
        }),
        mergeReviewRecord,
      ),
      partialize: ({ drafts, summaries }): SavedReviews => ({ drafts, summaries }),
    },
  ),
);

/** The comments a pull request's draft holds, stable across renders while it is empty. */
export function usePendingReviewComments(
  reference: PullRequestRef,
): ReadonlyArray<PendingReviewComment> {
  return usePullRequestReviewStore(
    (store) => store.drafts[pullRequestReviewKey(reference)] ?? EMPTY,
  );
}
