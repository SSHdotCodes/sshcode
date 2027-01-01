import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastCommandFailure } from "~/state/commandFailureToast";
import { isPullRequestTextChanged } from "./pullRequestDetail.logic";
import {
  countViewedFiles,
  isFileViewed,
  isStaleViewedState,
  revertFileViewedOverlay,
  settleFileViewedOverlay,
  toFileViewedBatch,
  toFileViewedStates,
  type FileViewedOverlay,
  type FileViewedStates,
} from "./pullRequestFilesViewed.logic";
import { pullRequestReviewKey } from "./pullRequestReviewStore";

/**
 * How long presses gather before the host is told. Long enough that ticking down a file list
 * costs one request rather than one per file, short enough that a reader who ticks one file and
 * closes the tab has already been recorded.
 */
const FLUSH_DELAY_MS = 400;

const NO_OVERLAY: FileViewedOverlay = new Map();

export interface PullRequestFilesViewedView {
  /** Whether anything remembers this at all, which is what hides the whole control. */
  readonly enabled: boolean;
  /** Whether the marks have been read, so that no mark means not viewed. */
  readonly loaded: boolean;
  readonly isViewed: (path: string) => boolean;
  /** This file has been pushed to since it was cleared. */
  readonly isStale: (path: string) => boolean;
  readonly setViewed: (path: string, viewed: boolean) => void;
  /** How many of the files on screen are ticked off. */
  readonly viewedCount: number;
  /** The host had more files than the read covered, so the count above may be short. */
  readonly truncated: boolean;
  /**
   * Why the marks could not be read, when they could not. The boxes fall back to the last answer
   * there was, or to empty when there has not been one, and neither of those says so on its own:
   * a reader who sees every box unticked has no way to tell a fresh review from a failed read.
   */
  readonly error: string | null;
  /** Re-ask the host, for the page's refresh button, which goes around the host's cache. */
  readonly refresh: () => void;
}

/**
 * Which files this reader has already cleared. The marks live on the server rather than in this
 * tab, so a review carried on from another machine picks up where it was left. Presses show
 * immediately and are held over the server's answer until a read that could have seen them comes
 * back, so the checkbox never waits on a round trip and never outlasts the record behind it.
 */
export function usePullRequestFilesViewed(options: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly enabled: boolean;
  /** The paths on screen, which is what the counter counts. */
  readonly paths: ReadonlyArray<string>;
  /** The head commit of the diff on screen, which a press is about. */
  readonly headSha?: string | undefined;
  /** Asked for when presses were refused because the diff on screen is no longer the newest. */
  readonly onOutdated?: (() => void) | undefined;
  /** Told which presses did not take effect, for what else the page did with them. */
  readonly onReverted?:
    | ((files: ReadonlyArray<{ readonly path: string; readonly viewed: boolean }>) => void)
    | undefined;
}): PullRequestFilesViewedView {
  const { environmentId, reference, enabled, paths, headSha, onOutdated, onReverted } = options;
  const query = useEnvironmentQuery(
    enabled ? pullRequestEnvironment.filesViewed({ environmentId, input: reference }) : null,
  );
  const refresh = query.refresh;
  // `query.data` holds the last answer through a failure, so the boxes stay where the host last
  // put them rather than emptying under the reader; the error travels with them, because ticks
  // that stopped being refreshed look exactly like ticks that are current.
  const states = useMemo(() => toFileViewedStates(query.data), [query.data]);
  const loaded = states !== null;
  const truncated = query.data?.truncated === true;
  const error = query.error;
  const [overlay, setOverlay] = useState<FileViewedOverlay>(NO_OVERLAY);
  const setFilesViewed = useAtomCommand(pullRequestEnvironment.setFilesViewed, {
    reportFailure: false,
  });

  // Presses waiting for the next flush, and, for every path a request is already carrying, which
  // request that is. A path pressed again while its request is out belongs to the later request
  // from then on, and the earlier one stops answering for it. Both are refs rather than state:
  // nothing on screen reads them, and the flush must see the latest.
  const queued = useRef<Map<string, boolean>>(new Map());
  const queuedHeadSha = useRef<string | undefined>(undefined);
  const headShaRef = useRef(headSha);
  headShaRef.current = headSha;
  const onOutdatedRef = useRef(onOutdated);
  onOutdatedRef.current = onOutdated;
  const onRevertedRef = useRef(onReverted);
  onRevertedRef.current = onReverted;
  const sentBy = useRef<Map<string, number>>(new Map());
  const requests = useRef(0);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A project can open the same repository and number on different hosts.
  const scopeKey = `${environmentId}:${pullRequestReviewKey(reference)}`;
  const scope = useRef(scopeKey);

  // The host's answer as it stood when a completed write was acknowledged, per path. The first
  // answer that differs from it is the first read that could have seen the write, which is what
  // retires the press rather than the host happening to agree with it.
  const answeredFrom = useRef<Map<string, FileViewedStates | null>>(new Map());
  const statesRef = useRef(states);
  statesRef.current = states;

  useEffect(() => {
    const pending = new Set([...queued.current.keys(), ...sentBy.current.keys()]);
    const answered = new Set<string>();
    for (const [path, from] of answeredFrom.current) {
      if (pending.has(path) || from === states) continue;
      answered.add(path);
      answeredFrom.current.delete(path);
    }
    setOverlay((current) => settleFileViewedOverlay(current, states, pending, answered));
  }, [states]);

  const flush = useCallback(() => {
    flushTimer.current = null;
    const batch = toFileViewedBatch(queued.current);
    if (batch.length === 0) return;
    queued.current = new Map();
    const sentFrom = scope.current;
    const sent = sentBy.current;
    const request = ++requests.current;
    for (const file of batch) sent.set(file.path, request);
    const expectedHeadSha = queuedHeadSha.current;
    void setFilesViewed({
      environmentId,
      input: {
        ...reference,
        files: batch,
        ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
      },
    }).then((result) => {
      // The saved map belongs to this page visit, even if the reader has since left
      // and opened the same pull request again. Only touch the old query in that case.
      const active = sentBy.current === sent;
      const mine = batch.map((file) => file.path).filter((path) => sent.get(path) === request);
      for (const path of mine) sent.delete(path);
      if (result._tag === "Failure") {
        // A newer press owns the box, even while waiting for the next flush.
        const owned = new Set(mine.filter((path) => !active || !queued.current.has(path)));
        if (active && isPullRequestTextChanged(squashAtomCommandFailure(result))) {
          onOutdatedRef.current?.();
        }
        if (owned.size === 0) return;
        toastCommandFailure(result, `Could not update viewed files in #${reference.number}`, {
          unconfirmed: `Check which files are marked as viewed in #${reference.number}.`,
        });
        if (active) {
          setOverlay((current) => revertFileViewedOverlay(current, batch, owned));
          onRevertedRef.current?.(batch.filter((file) => owned.has(file.path)));
        }
        // The host may have received some or all of the marks before the error.
        refresh();
        return;
      }
      if (scope.current !== sentFrom) return;
      if (!active) return refresh();
      // Answered for from the next read on, whatever it says. A push landing between the write
      // and that read comes back as `dismissed`, and the press must not stand over it.
      for (const path of mine) answeredFrom.current.set(path, statesRef.current);
      refresh();
    });
  }, [environmentId, reference, refresh, setFilesViewed]);

  // Read through a ref rather than closed over: `setViewed` is handed to every file header the
  // viewer draws, and a new identity per render would rebuild all of them.
  const flushRef = useRef(flush);
  flushRef.current = flush;

  // Leaving a change request, the environment it lives on, or the page itself records what was
  // pressed and then drops the rest. The flush kept here is the one bound to the scope being
  // left, which is what sends those last presses where they were meant to go.
  useEffect(() => {
    const flushScope = flushRef.current;
    scope.current = scopeKey;
    return () => {
      if (flushTimer.current !== null) {
        clearTimeout(flushTimer.current);
        flushScope();
      }
      queued.current = new Map();
      sentBy.current = new Map();
      answeredFrom.current = new Map();
      setOverlay(NO_OVERLAY);
    };
  }, [scopeKey]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const refreshFromHost = useCallback(() => refreshRef.current(), []);

  const setViewed = useCallback((path: string, viewed: boolean) => {
    setOverlay((current) => new Map(current).set(path, viewed));
    // Presses gathered over an older diff go out for that one, not for the one on screen now.
    if (queued.current.size > 0 && queuedHeadSha.current !== headShaRef.current) flushRef.current();
    queuedHeadSha.current = headShaRef.current;
    queued.current.set(path, viewed);
    if (flushTimer.current !== null) clearTimeout(flushTimer.current);
    flushTimer.current = setTimeout(() => flushRef.current(), FLUSH_DELAY_MS);
  }, []);

  const isViewed = useCallback(
    (path: string) => isFileViewed(path, states, overlay),
    [overlay, states],
  );
  const isStale = useCallback(
    (path: string) => !overlay.has(path) && isStaleViewedState(states?.get(path)),
    [overlay, states],
  );
  const viewedCount = useMemo(
    () => countViewedFiles(paths, states, overlay),
    [overlay, paths, states],
  );

  // One identity per change of what it says: the viewer keys every file it draws off this.
  return useMemo(
    () => ({
      enabled,
      loaded,
      isViewed,
      isStale,
      setViewed,
      viewedCount,
      truncated,
      error,
      refresh: refreshFromHost,
    }),
    [enabled, error, isStale, isViewed, loaded, refreshFromHost, setViewed, truncated, viewedCount],
  );
}
