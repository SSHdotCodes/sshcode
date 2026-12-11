import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { rememberSearchQuery } from "@t3tools/client-runtime/search-query-history";
import { AsyncResult } from "effect/reactivity";
import { useCallback } from "react";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { usePrivacyMode } from "../../state/use-privacy-mode";

const EMPTY_HISTORY: ReadonlyArray<string> = [];

export function useChatSearchHistory() {
  const privateMode = usePrivacyMode();
  const queries = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result)
      ? (result.value.threadSearchHistory ?? EMPTY_HISTORY)
      : EMPTY_HISTORY,
  );
  const save = useAtomSet(updateMobilePreferencesAtom);
  const remember = useCallback(
    (query: string) => {
      if (privateMode || !query.trim()) return;
      save({
        transform: (current) => ({
          threadSearchHistory: rememberSearchQuery(
            current.threadSearchHistory ?? EMPTY_HISTORY,
            query,
          ),
        }),
      });
    },
    [privateMode, save],
  );
  const clear = useCallback(() => save({ threadSearchHistory: [] }), [save]);
  return { queries: privateMode ? EMPTY_HISTORY : queries, remember, clear };
}
