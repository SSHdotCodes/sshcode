import { useFocusEffect } from "@react-navigation/native";
import { useMemo, type DependencyList, type EffectCallback } from "react";

/**
 * `useFocusEffect` that also re-runs when `deps` change, like `useEffect`. Use it over
 * `useFocusEffect(useCallback(effect, deps))` when a dep only says when to re-run: the React
 * Compiler drops `useCallback` deps the callback never reads, so that effect would stop re-running.
 */
export function useFocusEffectWithDeps(effect: EffectCallback, deps: DependencyList): void {
  // Never compiled: the compiler would drop the deps the effect does not read.
  "use no memo";
  // oxlint-disable-next-line react/use-memo -- The caller's deps decide when the effect re-runs.
  const onFocus = useMemo(() => () => effect(), deps);
  useFocusEffect(onFocus);
}
