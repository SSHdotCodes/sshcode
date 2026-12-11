import { OVERVIEW_LAST_LOOKED_STORAGE_KEY } from "@t3tools/client-runtime/overview";
import { OVERVIEW_INITIAL_LOOKBACK_MS } from "@t3tools/client-runtime/overview-digest";
import type { EnvironmentId, OverviewSummary } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { getLocalStorageItem, setLocalStorageItem } from "./useLocalStorage";

export function useOverviewLook(): number | null {
  const [since, setSince] = useState<number | null>(null);
  const mount = useRef(0);
  useEffect(() => {
    const generation = ++mount.current;
    let looking = false;
    const open = () => {
      if (looking) return;
      looking = true;
      const fallback = Date.now() - OVERVIEW_INITIAL_LOOKBACK_MS;
      try {
        setSince(getLocalStorageItem(OVERVIEW_LAST_LOOKED_STORAGE_KEY, Schema.Number) ?? fallback);
      } catch {
        setSince(fallback);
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
