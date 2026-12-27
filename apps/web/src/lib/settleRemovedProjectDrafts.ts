import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readProject } from "../state/entities";
import type { Project } from "../types";
import { releaseProjectDraftUploads } from "./composerDraftUploads";
import { forgetUnsentTextsOfProject } from "./forgetUnsentTexts";

type Checkout = Pick<Project, "environmentId" | "id">;

/**
 * Settles what was typed but not sent in checkouts that were just removed. New chats that were not
 * sent yet move to a checkout the project still has, on the same computer if there is one, and
 * everything else goes with the checkout. Call it once every removal is through: a new chat must
 * not move to a checkout that goes next.
 */
export function settleRemovedProjectDrafts(input: {
  readonly removed: ReadonlyArray<Checkout>;
  /** Every checkout of the project, the removed ones included. */
  readonly checkouts: ReadonlyArray<Checkout>;
  readonly threadRefsOf: (checkout: Checkout) => ReadonlyArray<ScopedThreadRef>;
}): void {
  const left = input.checkouts.filter(
    (checkout) =>
      !input.removed.some(
        (gone) => gone.environmentId === checkout.environmentId && gone.id === checkout.id,
      ) && readProject(scopeProjectRef(checkout.environmentId, checkout.id)) !== null,
  );
  const store = useComposerDraftStore.getState();
  for (const gone of input.removed) {
    const projectRef = scopeProjectRef(gone.environmentId, gone.id);
    const next = left.find((checkout) => checkout.environmentId === gone.environmentId) ?? left[0];
    if (next) {
      for (const [draftId, draft] of Object.entries(store.draftThreadsByThreadKey)) {
        if (
          draft.environmentId !== gone.environmentId ||
          draft.projectId !== gone.id ||
          draft.promotedTo
        ) {
          continue;
        }
        store.setDraftThreadContext(DraftId.make(draftId), {
          projectRef: scopeProjectRef(next.environmentId, next.id),
          // Stays where it moved to, instead of following the least busy computer.
          environmentSelection: "manual",
        });
      }
    }
    const threadRefs = input.threadRefsOf(gone);
    releaseProjectDraftUploads(projectRef, threadRefs);
    forgetUnsentTextsOfProject(projectRef, threadRefs);
    store.clearProjectDraftThreadId(projectRef);
  }
}
