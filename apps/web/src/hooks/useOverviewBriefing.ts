import { OVERVIEW_LAST_LOOKED_STORAGE_KEY } from "@t3tools/client-runtime/overview";
import {
  isRecentOverviewSummary,
  OVERVIEW_INITIAL_LOOKBACK_MS,
} from "@t3tools/client-runtime/overview-digest";
import type { EnvironmentId, OverviewSummary } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { getLocalStorageItem, setLocalStorageItem } from "./useLocalStorage";

export function useOverviewLook() {
  const [visit, setVisit] = useState<{ since: number | null; opened: number }>({
    since: null,
    opened: 0,
  });
  const mount = useRef(0);
  useEffect(() => {
    const generation = ++mount.current;
    let looking = false;
    const open = () => {
      if (looking) return;
      looking = true;
      const opened = Date.now();
      const fallback = opened - OVERVIEW_INITIAL_LOOKBACK_MS;
      try {
        setVisit({
          opened,
          since: getLocalStorageItem(OVERVIEW_LAST_LOOKED_STORAGE_KEY, Schema.Number) ?? fallback,
        });
      } catch {
        setVisit({ opened, since: fallback });
      }
    };
    const close = () => {
      if (!looking) return;
      looking = false;
      try {
        setLocalStorageItem(OVERVIEW_LAST_LOOKED_STORAGE_KEY, Date.now(), Schema.Number);
      } catch {
        // The next visit can still use the default lookback.
      }
    };
    const visibility = () => (document.visibilityState === "visible" ? open() : close());
    open();
    window.addEventListener("focus", open);
    window.addEventListener("blur", close);
    window.addEventListener("pagehide", close);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      // Strict Mode replaces the effect immediately while the page is still open.
      queueMicrotask(() => {
        if (mount.current === generation) close();
      });
      window.removeEventListener("focus", open);
      window.removeEventListener("blur", close);
      window.removeEventListener("pagehide", close);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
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
