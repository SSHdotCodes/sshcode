export function resolveComposerMenuActiveItemId(input: {
  items: ReadonlyArray<{ id: string }>;
  highlightedItemId: string | null;
  currentSearchKey: string | null;
  highlightedSearchKey: string | null;
}): string | null {
  if (input.items.length === 0) {
    return null;
  }

  if (
    input.currentSearchKey === input.highlightedSearchKey &&
    input.highlightedItemId &&
    input.items.some((item) => item.id === input.highlightedItemId)
  ) {
    return input.highlightedItemId;
  }

  return input.items[0]?.id ?? null;
}

/**
 * What to remember as highlighted, or null to remember nothing yet. The matches of the word
 * before stay on screen while the next ones are looked up; their top one must not still be
 * highlighted when the new matches arrive in another order.
 */
export function composerMenuHighlightToKeep(
  input: Parameters<typeof resolveComposerMenuActiveItemId>[0] & {
    readonly showsOldMatches: boolean;
  },
): { readonly itemId: string | null; readonly searchKey: string | null } | null {
  if (input.showsOldMatches && input.currentSearchKey !== input.highlightedSearchKey) return null;
  return { itemId: resolveComposerMenuActiveItemId(input), searchKey: input.currentSearchKey };
}
