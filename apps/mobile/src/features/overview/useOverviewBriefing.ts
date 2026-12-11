import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { OVERVIEW_INITIAL_LOOKBACK_MS } from "@t3tools/client-runtime/overview-digest";
import type { EnvironmentId, OverviewSummary } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function useOverviewLook() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(preferences);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const [since, setSince] = useState<number | null>(null);
  const mount = useRef(0);
  useFocusEffect(
    useCallback(() => {
      if (!ready) return;
      const generation = ++mount.current;
      let looking = false;
      const open = () => {
        if (looking) return;
        looking = true;
        const result = appAtomRegistry.get(mobilePreferencesAtom);
        const last = AsyncResult.isSuccess(result) ? result.value.overviewLastLookedAt : undefined;
        setSince(last ?? Date.now() - OVERVIEW_INITIAL_LOOKBACK_MS);
      };
      const close = () => {
        if (!looking) return;
        looking = false;
        save({ overviewLastLookedAt: Date.now() });
      };
      if (AppState.currentState === "active") open();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") open();
        else close();
      });
      return () => {
        queueMicrotask(() => {
          if (mount.current === generation) close();
        });
        subscription.remove();
      };
    }, [ready, save]),
  );
  return since;
}

export function useOverviewBriefing(
  environmentId: EnvironmentId | null,
  since: number | null,
  permitted: boolean,
) {
  const request = useAtomCommand(serverEnvironment.overviewSummary, {
    reportFailure: false,
  });
  const [scopedSummary, setSummary] = useState<{
    environmentId: EnvironmentId;
    value: OverviewSummary;
  } | null>(null);
  const summary = scopedSummary?.environmentId === environmentId ? scopedSummary.value : null;
  const [reading, setReading] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const requestId = useRef(0);
  const load = useCallback(
    async (force: boolean) => {
      if (environmentId === null || !permitted) return;
      const id = ++requestId.current;
      let result = await request({ environmentId, input: { force } });
      if (requestId.current !== id) return;
      if (result._tag === "Success" && result.value.generating) {
        setSummary({ environmentId, value: result.value });
        result = await request({ environmentId, input: { wait: true } });
      }
      if (requestId.current !== id) return;
      if (result._tag === "Success") setSummary({ environmentId, value: result.value });
      setRequestFailed(result._tag === "Failure");
      setReading(false);
    },
    [environmentId, permitted, request],
  );

  useEffect(() => {
    if (since === null) return;
    const id = ++requestId.current;
    queueMicrotask(() => {
      if (requestId.current === id) void load(false);
    });
    return () => {
      requestId.current++;
    };
  }, [load, since]);
  const refresh = useCallback(() => {
    setReading(true);
    setRequestFailed(false);
    void load(true);
  }, [load]);

  return {
    refresh,
    reading:
      reading ||
      summary?.generating === true ||
      (since !== null && permitted && !requestFailed && summary === null),
    failed: requestFailed || summary?.failed === true,
    text: summary?.text ?? null,
    generatedAt: summary?.generatedAt ?? null,
  };
}
