import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { type HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

// Large downloads can take most of the installer's 45 minutes. A connection
// that stops answering should let the user try again much sooner.
const DOWNLOAD_IDLE_TIMEOUT = "90 seconds";
export function downloadManagedRelease(http: HttpClient.HttpClient, url: string) {
  return http.execute(HttpClientRequest.get(url)).pipe(
    Effect.timeout(DOWNLOAD_IDLE_TIMEOUT),
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.map((response) => ({
      headers: response.headers,
      stream: response.stream.pipe(
        Stream.timeoutOrElse({
          duration: DOWNLOAD_IDLE_TIMEOUT,
          orElse: () => Stream.fail(new Cause.TimeoutError()),
        }),
      ),
    })),
  );
}

// Older pins recorded non-semver versions such as `agy_acp_server_1.1.1`; any
// other release is an update from those.
const isNewer = (candidate: string, current: string) =>
  parseSemver(candidate) && parseSemver(current)
    ? compareSemverVersions(candidate, current) > 0
    : candidate !== current;

/**
 * Picks the release a managed installation's `start` downloads. A fresh install
 * gets SSHCode's pinned release; an existing one moves to the newest known
 * release above it. Null means nothing newer is known, so `start` re-checks the
 * installed runtime instead of downgrading it.
 */
export function selectManagedRelease<Release extends { readonly version: string }>(
  installedVersion: string | null,
  pinned: Release | null,
  upstream: Release | null,
): Release | null {
  if (installedVersion === null) return pinned;
  let selected: Release | null = null;
  for (const candidate of [pinned, upstream]) {
    if (candidate && isNewer(candidate.version, selected?.version ?? installedVersion)) {
      selected = candidate;
    }
  }
  return selected;
}
