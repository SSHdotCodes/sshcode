import type { EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";

import { useForegroundRefresh } from "~/hooks/useForegroundRefresh";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

/** Loads only requested directories; collapsing a folder keeps its children cached. */
export function useDirectoryEntries(
  environmentId: EnvironmentId,
  cwd: string,
  onReread?: () => void,
) {
  const [directories, setDirectories] = useState(new Map<string, readonly ProjectEntry[]>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const [pending, setPending] = useState(0);
  // First loads only: a refresh keeps showing the cached children, so it gets no row spinner.
  const [loadingDirectories, setLoadingDirectories] = useState<ReadonlySet<string>>(new Set());
  const requests = useRef(new Map<string, Promise<void>>());
  const followUpRefreshes = useRef(new Map<string, Promise<void>>());
  const loaded = useRef(new Set<string>());
  const stale = useRef(new Map<string, boolean>());
  const requested = useRef(new Set<string>());
  const active = useRef(true);
  const running = useRef(0);
  const waiting = useRef<Array<() => void>>([]);

  const load = useCallback(
    function loadDirectory(directoryPath: string, refresh = false, quiet = false): Promise<void> {
      const existing = requests.current.get(directoryPath);
      if (existing) {
        if (!refresh) return existing;
        let followUp = followUpRefreshes.current.get(directoryPath);
        if (!followUp) {
          followUp = existing.then(() => {
            followUpRefreshes.current.delete(directoryPath);
            if (active.current) return loadDirectory(directoryPath, true);
          });
          followUpRefreshes.current.set(directoryPath, followUp);
        }
        return followUp;
      }
      if (!refresh && loaded.current.has(directoryPath)) return Promise.resolve();
      loaded.current.add(directoryPath);
      requested.current.add(directoryPath);
      stale.current.delete(directoryPath);
      const atom = projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } });
      if (!quiet) setPending((count) => count + 1);
      if (!refresh) setLoadingDirectories((previous) => new Set(previous).add(directoryPath));
      const request = (async () => {
        if (running.current >= 4)
          await new Promise<void>((resolve) => waiting.current.push(resolve));
        else running.current++;
        try {
          if (!active.current) return undefined;
          return await executeAtomQuery(appAtomRegistry, atom, {
            refresh: true,
            reportFailure: false,
            reportDefect: false,
          });
        } finally {
          const next = waiting.current.shift();
          if (next) next();
          else running.current--;
        }
      })()
        .then((result) => {
          if (!active.current || !result) return;
          if (result._tag === "Success") {
            const children = result.value.entries.filter(
              (entry) =>
                entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === directoryPath,
            );
            setDirectories((previous) => {
              const known = previous.get(directoryPath);
              if (
                known?.length === children.length &&
                children.every((entry, index) => {
                  const current = known[index]!;
                  return (
                    entry.path === current.path &&
                    entry.kind === current.kind &&
                    entry.ignored === current.ignored
                  );
                })
              )
                return previous;
              return new Map(previous).set(directoryPath, children);
            });
            setErrors((previous) => {
              if (!previous.has(directoryPath)) return previous;
              const next = new Map(previous);
              next.delete(directoryPath);
              return next;
            });
          } else {
            loaded.current.delete(directoryPath);
            const cause = Cause.squash(result.cause);
            setErrors((previous) =>
              new Map(previous).set(
                directoryPath,
                cause instanceof Error ? cause.message : "Could not load folder.",
              ),
            );
          }
        })
        .finally(() => {
          requests.current.delete(directoryPath);
          if (!active.current) return;
          if (!quiet) setPending((count) => count - 1);
          if (!refresh)
            setLoadingDirectories((previous) => {
              const next = new Set(previous);
              next.delete(directoryPath);
              return next;
            });
        });
      requests.current.set(directoryPath, request);
      return request;
    },
    [cwd, environmentId],
  );

  // A hidden chat keeps its file list and stops its effects, except this kind. What it asked for
  // must still arrive, or the list goes on loading once the chat is back.
  useInsertionEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    void load("");
  }, [load]);

  const entries = useMemo(() => {
    // Two names on disk can arrive as one: "art" beside " art", or names that are not valid text.
    // The tree throws when it is given a path twice, and that takes the whole window down.
    const result = new Map<string, ProjectEntry>();
    const visit = (path: string) => {
      for (const entry of directories.get(path) ?? []) {
        if (result.has(entry.path)) continue;
        result.set(entry.path, entry);
        if (entry.kind === "directory") visit(entry.path);
      }
    };
    visit("");
    return [...result.values()];
  }, [directories]);

  const reachableDirectories = useMemo(
    () =>
      new Set([
        "",
        ...entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
      ]),
    [entries],
  );

  const refresh = useCallback(
    (quiet = false) => {
      if (!active.current) return;
      for (const path of requested.current) if (path !== "") stale.current.set(path, quiet);
      void load("", true, quiet);
    },
    [load],
  );

  useForegroundRefresh(15_000, () => {
    // An automatic check never queues behind another read or flashes the Refresh button.
    if (requests.current.size > 0) return;
    refresh(true);
    onReread?.();
  });

  // The tree reports rendered rows. Re-read each stale ancestor only once per refresh.
  const revalidate = useCallback(
    (directoryPath: string) => {
      if (!active.current) return;
      for (
        let end = directoryPath.length;
        end > 0 && stale.current.size > 0;
        end = directoryPath.lastIndexOf("/", end - 1)
      ) {
        const path = directoryPath.slice(0, end);
        const quiet = stale.current.get(path);
        if (stale.current.delete(path)) void load(path, true, quiet);
      }
    },
    [load],
  );

  return {
    entries,
    load,
    refresh,
    revalidate,
    isPending: pending > 0,
    loadingDirectories,
    ready: directories.has(""),
    error: [...errors].find(([path]) => reachableDirectories.has(path))?.[1] ?? null,
  };
}
