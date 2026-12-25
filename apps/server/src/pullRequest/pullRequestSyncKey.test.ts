import { ProjectId, type OrchestrationProjectShell } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { pullRequestSyncKey, readPullRequestSyncKey } from "./pullRequestSyncKey.ts";

describe("pullRequestSyncKey", () => {
  const reference = { projectId: ProjectId.make("project"), repository: "web", number: 7 };
  it.each([
    "dev.azure.com/org/project/_git/web",
    "ssh.dev.azure.com/v3/org/project/web",
    "vs-ssh.visualstudio.com/v3/org/project/web",
    "org.visualstudio.com/defaultcollection/project/_git/web",
  ])("resolves hostless and checkout-host Azure references for %s", (canonicalKey) => {
    const identity = {
      canonicalKey,
      provider: "azure-devops",
      name: "web",
      displayName: canonicalKey.split("/").slice(1).join("/"),
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://${canonicalKey}`,
      },
    };
    const expected = { host: "dev.azure.com", repository: "org/project/_git/web", number: 7 };
    expect(pullRequestSyncKey(reference, identity)).toEqual(expected);
    expect(
      pullRequestSyncKey({ ...reference, host: canonicalKey.split("/")[0]! }, identity),
    ).toEqual(expected);
    expect(pullRequestSyncKey({ ...reference, repository: "other" }, identity)).toBeNull();
    expect(pullRequestSyncKey({ ...reference, host: "unrelated.test" }, identity)).toBeNull();
  });
  it("normalizes complete hosted aliases without requiring a checkout", () => {
    expect(
      pullRequestSyncKey({
        ...reference,
        host: "org.visualstudio.com",
        repository: "project/_git/web",
      }),
    ).toEqual({ host: "dev.azure.com", repository: "org/project/_git/web", number: 7 });
    expect(
      pullRequestSyncKey({ ...reference, host: "github.com", repository: "acme/web" }),
    ).toEqual({ host: "github.com", repository: "acme/web", number: 7 });
    expect(pullRequestSyncKey(reference)).toBeNull();
  });
  it.effect("finds the chats of an Azure pull request also after a quiet minute", () =>
    Effect.gen(function* () {
      const project: OrchestrationProjectShell = {
        id: reference.projectId,
        title: "Web",
        workspaceRoot: "/work/web",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const repositoryIdentity = {
        canonicalKey: "dev.azure.com/org/project/_git/web",
        provider: "azure-devops",
        name: "web",
        displayName: "org/project/_git/web",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://dev.azure.com/org/project/_git/web",
        },
      };
      // The repository was forgotten a minute after it was read: only who waits gets it.
      const key = yield* readPullRequestSyncKey(
        {
          getShell: (_projectId, read) =>
            Effect.succeedSome(
              read?.awaitRepositoryIdentity ? { ...project, repositoryIdentity } : project,
            ),
        },
        { ...reference, host: "dev.azure.com" },
      );
      expect(key).toEqual({
        host: "dev.azure.com",
        repository: "org/project/_git/web",
        number: 7,
      });
    }),
  );
});
