import {
  pullRequestHostOf,
  type PullRequestRef,
  type RepositoryIdentity,
  SourceControlProviderKind,
  type ThreadPullRequestKey,
} from "@t3tools/contracts";
import { sourceControlRepositorySelector } from "@t3tools/shared/sourceControl";
import { normalizeThreadPullRequestKey } from "@t3tools/shared/threadPullRequests";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectService from "../project/ProjectService.ts";

/** Convert checkout-scoped references to the host-level identity used by linked threads. */
export function pullRequestSyncKey(
  reference: PullRequestRef,
  identity?: RepositoryIdentity | null,
): ThreadPullRequestKey | null {
  if (identity?.provider === "azure-devops" && !reference.repository.includes("/")) {
    if (
      reference.repository.toLowerCase() !==
        sourceControlRepositorySelector(identity)?.toLowerCase() ||
      (reference.host !== undefined &&
        reference.host.toLowerCase() !==
          pullRequestHostOf(identity, SourceControlProviderKind.make("azure-devops")))
    )
      return null;
    const [host, ...repository] = identity.canonicalKey.split("/");
    if (!host || repository.length === 0) return null;
    return normalizeThreadPullRequestKey({
      host,
      repository: repository.join("/"),
      number: reference.number,
    });
  }
  const host =
    reference.host ??
    (identity
      ? pullRequestHostOf(identity, identity.provider as SourceControlProviderKind)
      : undefined);
  return host === undefined
    ? null
    : normalizeThreadPullRequestKey({
        host,
        repository: reference.repository,
        number: reference.number,
      });
}

/** The key of a reference that may leave the host, or all but the repository's name, to its project. */
export const readPullRequestSyncKey = (
  projects: Pick<ProjectService.ProjectService["Service"], "getShell">,
  reference: PullRequestRef,
) =>
  reference.host !== undefined && reference.repository.includes("/")
    ? Effect.succeed(pullRequestSyncKey(reference))
    : reference.projectId === undefined
      ? Effect.succeed(null)
      : projects.getShell(reference.projectId, { awaitRepositoryIdentity: true }).pipe(
          Effect.map((project) =>
            pullRequestSyncKey(reference, Option.getOrUndefined(project)?.repositoryIdentity),
          ),
          Effect.orElseSucceed(() => null),
        );
