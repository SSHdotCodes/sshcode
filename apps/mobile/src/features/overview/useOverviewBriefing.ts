import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  isRecentOverviewSummary,
  OVERVIEW_INITIAL_LOOKBACK_MS,
} from "@t3tools/client-runtime/overview-digest";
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
  const [visit, setVisit] = useState<{ since: number | null; opened: number }>({
    since: null,
    opened: 0,
  });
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
        const opened = Date.now();
        setVisit({ opened, since: last ?? opened - OVERVIEW_INITIAL_LOOKBACK_MS });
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
  return visit;
}

// A briefing links chats, so a look at one and back must not lose it.
let lastSummary: { environmentId: EnvironmentId; value: OverviewSummary } | null = null;

const isBeingWritten = (environmentId: EnvironmentId | null) =>
  lastSummary?.environmentId === environmentId && lastSummary?.value.generating === true;

/** The computer's last briefing. Only `refresh` has one written; opening Overview never does. */
export function useOverviewBriefing(environmentId: EnvironmentId | null, permitted: boolean) {
  const request = useAtomCommand(serverEnvironment.overviewSummary, {
    reportFailure: false,
  });
  const [scopedSummary, setSummary] = useState(() =>
    lastSummary && isRecentOverviewSummary(lastSummary.value, Date.now()) ? lastSummary : null,
  );
  const summary = scopedSummary?.environmentId === environmentId ? scopedSummary.value : null;
  const [reading, setReading] = useState(() => isBeingWritten(environmentId));
  const [requestFailed, setRequestFailed] = useState(false);
  const requestId = useRef(0);
  const keep = useCallback((next: NonNullable<typeof lastSummary>) => {
    lastSummary = next;
    setSummary(next);
  }, []);
  useEffect(() => {
    if (environmentId === null || !permitted) return;
    const id = ++requestId.current;
    const asked = isBeingWritten(environmentId);
    // Waits for one that is being written, from here or from another window.
    void request({ environmentId, input: { wait: true } }).then((result) => {
      if (requestId.current !== id) return;
      if (result._tag === "Success" && (asked || isRecentOverviewSummary(result.value, Date.now())))
        keep({ environmentId, value: result.value });
      setReading(false);
    });
  }, [environmentId, keep, permitted, request]);
  const refresh = useCallback(async () => {
    if (environmentId === null || !permitted) return;
    setReading(true);
    setRequestFailed(false);
    const id = ++requestId.current;
    let result = await request({ environmentId, input: { force: true } });
    if (requestId.current !== id) return;
    if (result._tag === "Success" && result.value.generating) {
      keep({ environmentId, value: result.value });
      result = await request({ environmentId, input: { wait: true } });
    }
    if (requestId.current !== id) return;
    if (result._tag === "Success") keep({ environmentId, value: result.value });
    setRequestFailed(result._tag === "Failure");
    setReading(false);
  }, [environmentId, keep, permitted, request]);

  return {
    refresh,
    reading,
    failed: requestFailed || summary?.failed === true,
    text: summary?.text ?? null,
    generatedAt: summary?.generatedAt ?? null,
  };
}
