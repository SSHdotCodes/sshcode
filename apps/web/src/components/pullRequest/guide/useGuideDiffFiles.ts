import type { FileDiffMetadata } from "@pierre/diffs";
import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { getRenderablePatch, resolveFileDiffPath } from "~/lib/diffRendering";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { pullRequestReviewKey } from "../pullRequestReviewStore";

interface LoadedDiff {
  readonly key: string;
  /** The page asked for next; null is the first. */
  readonly cursor: string | null;
  /** No page left to ask for. */
  readonly done: boolean;
  readonly files: ReadonlyMap<string, FileDiffMetadata>;
  /** The head the first page was read at. After a push that is not the guide's any more. */
  readonly readHeadSha?: string | undefined;
}

const NO_FILES: ReadonlyMap<string, FileDiffMetadata> = new Map();

/**
 * The pull request's parsed file diffs, read through the same paged query the Code tab uses, so
 * the pages are shared. Paging stops once every wanted path has arrived: a stop's excerpts are
 * usually in the first page, and a large change should not be read whole to show one of them.
 * Pages already read are kept, so going back to an earlier stop costs nothing.
 */
export function useGuideDiffFiles({
  environmentId,
  reference,
  headSha,
  currentHeadSha,
  wantedPaths,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  /** The guide's head. A push writes a new guide, whose excerpts must read the new diff. */
  headSha: string;
  /** The head the host has now, which is the one a page that arrives now is about. */
  currentHeadSha: string | null;
  wantedPaths: ReadonlyArray<string>;
}) {
  const key = `${environmentId}:${pullRequestReviewKey(reference)}:${headSha}`;
  const [loaded, setLoaded] = useState<LoadedDiff>({
    key,
    cursor: null,
    done: false,
    files: NO_FILES,
  });
  const current: LoadedDiff =
    loaded.key === key ? loaded : { key, cursor: null, done: false, files: NO_FILES };
  const loading = !current.done && wantedPaths.some((path) => !current.files.has(path));
  // Keep the excerpts on screen until we need another page. After a push its cursor
  // may skip a file that moved earlier, and its lines count in a different commit.
  const restart =
    loading &&
    currentHeadSha !== null &&
    current.readHeadSha !== undefined &&
    current.readHeadSha !== currentHeadSha;
  const cursor = restart ? null : current.cursor;
  const query = useEnvironmentQuery(
    loading
      ? pullRequestEnvironment.diff({
          environmentId,
          input: {
            ...reference,
            ...(cursor === null ? {} : { cursor }),
            cacheHeadSha: currentHeadSha ?? headSha,
          },
        })
      : null,
  );

  const data = query.data;
  useEffect(() => {
    if (data === null) return;
    setLoaded((previous) => {
      const base =
        previous.key === key && !restart
          ? previous
          : { key, cursor: null, done: false, files: NO_FILES };
      // A page is absorbed once; the query hands the same answer back on every render.
      if (base.cursor !== cursor || base.done) return base;
      const parsed = getRenderablePatch(
        data.patch,
        `pull-request-guide:${key}:${cursor ?? "first"}`,
      );
      const files = new Map(base.files);
      if (parsed?.kind === "files") {
        for (const file of parsed.files) files.set(resolveFileDiffPath(file), file);
      }
      return {
        key,
        cursor: data.nextCursor,
        done: data.nextCursor === null,
        files,
        readHeadSha: base.readHeadSha ?? currentHeadSha ?? headSha,
      };
    });
  }, [currentHeadSha, cursor, data, headSha, key, restart]);

  return {
    files: current.files,
    /** What line numbers in these files count in. */
    readHeadSha: current.readHeadSha ?? headSha,
    loading: loading && query.error === null,
    error: loading ? query.error : null,
    retry: query.refresh,
  };
}
