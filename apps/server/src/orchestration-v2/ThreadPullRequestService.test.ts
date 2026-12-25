import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GitManager from "../git/GitManager.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadPullRequestService from "./ThreadPullRequestService.ts";

describe("ThreadPullRequestServiceV2 project guard", () => {
  it.effect("discovers a repository from a project shell without enrichment", () =>
    Effect.gen(function* () {
      const project: OrchestrationProjectShell = {
        id: ProjectId.make("project-1"),
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        repositoryIdentity: null,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      let resolvedRoot: string | null = null;
      const result = yield* ThreadPullRequestService.resolveProjectForPullRequestDiscovery(
        project,
        {
          resolve: (root) => {
            resolvedRoot = root;
            return Effect.succeed({
              canonicalKey: "github.com/pingdotgg/t3code",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:pingdotgg/t3code.git",
              },
              provider: "github" as const,
              displayName: "pingdotgg/t3code",
              owner: "pingdotgg",
              name: "t3code",
            });
          },
        },
      );
      expect(resolvedRoot).toBe("/workspace/project");
      expect(result.repository).toBe("pingdotgg/t3code");
      expect(result.project.repositoryIdentity?.canonicalKey).toBe("github.com/pingdotgg/t3code");
    }),
  );

  it.effect("refreshes the cached repository identity only when asked", () =>
    Effect.gen(function* () {
      const project: OrchestrationProjectShell = {
        id: ProjectId.make("project-1"),
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        repositoryIdentity: null,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const refreshes: Array<boolean | undefined> = [];
      const resolver = {
        resolve: (_root: string, options?: { readonly refresh?: boolean }) => {
          refreshes.push(options?.refresh);
          return Effect.succeed(null);
        },
      };
      yield* ThreadPullRequestService.resolveProjectForPullRequestDiscovery(project, resolver);
      yield* ThreadPullRequestService.resolveProjectForPullRequestDiscovery(project, resolver, {
        refresh: true,
      });
      expect(refreshes).toEqual([false, true]);
    }),
  );

  it.each([
    ["gitlab.com/team/repo", "altssh.gitlab.com/team/repo", true],
    ["dev.azure.com/org/app/_git/repo", "ssh.dev.azure.com/v3/org/app/repo", true],
    ["github.com/team/repo", "github.com/fork/repo", false],
    [null, "github.com/team/repo", false],
  ])("compares %s with a project at %s", (repositoryKey, canonicalKey, matches) => {
    expect(
      ThreadPullRequestService.pullRequestMatchesProject(
        { repositoryKey },
        { repositoryIdentity: { canonicalKey } },
      ),
    ).toBe(matches);
  });

  it("takes a branch's Forgejo pull request for the project's own", () => {
    const url = "https://codeberg.org/team/project/pulls/42";
    expect(
      ThreadPullRequestService.pullRequestMatchesProject(
        { repositoryKey: GitManager.pullRequestRepositoryKey(url) },
        { repositoryIdentity: { canonicalKey: "codeberg.org/team/project" } },
      ),
    ).toBe(true);
  });

  it("rejects a pull-request result when the project root changes before dispatch", () => {
    const currentProject = Option.some({
      workspaceRoot: "/workspace/replaced",
    } satisfies Pick<OrchestrationProjectShell, "workspaceRoot">);

    expect(
      ThreadPullRequestService.projectWorkspaceMatchesSnapshot(
        currentProject,
        "/workspace/original",
      ),
    ).toBe(false);
  });

  it("rejects a pull-request result when the project was deleted before dispatch", () => {
    expect(
      ThreadPullRequestService.projectWorkspaceMatchesSnapshot(
        Option.none<Pick<OrchestrationProjectShell, "workspaceRoot">>(),
        "/workspace/original",
      ),
    ).toBe(false);
  });

  it("accepts a pull-request result while the project root is unchanged", () => {
    const currentProject = Option.some({
      workspaceRoot: "/workspace/original",
    } satisfies Pick<OrchestrationProjectShell, "workspaceRoot">);

    expect(
      ThreadPullRequestService.projectWorkspaceMatchesSnapshot(
        currentProject,
        "/workspace/original",
      ),
    ).toBe(true);
  });
});

describe("ThreadPullRequestServiceV2 reads", () => {
  const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
  const threadShell = (id: string): OrchestrationV2ThreadShell => {
    const threadId = ThreadId.make(id);
    return {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      activeRunId: null,
      latestRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
  };

  it.effect("an event for one thread reads that thread's shell, not every thread's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = { ...threadShell("updated-thread"), branch: "feature" };
        const projectReads: Array<readonly ProjectId[] | undefined> = [];
        const other = threadShell("other-thread");
        const activation = yield* Deferred.make<void>();
        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        // Each read: the thread id for a one-thread read, or the full read's options.
        const reads = yield* Queue.unbounded<
          ThreadId | { readonly location?: string; readonly unsettledOnly?: boolean }
        >();
        const layerDependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromPubSub(events),
            getPullRequestSnapshot: (options) =>
              Queue.offer(reads, options.threadId ?? options).pipe(
                Effect.as({
                  schemaVersion: 2,
                  snapshotSequence: 1,
                  threads:
                    options.threadId === undefined
                      ? [thread, other]
                      : [thread, other].filter((candidate) => candidate.id === options.threadId),
                  archivedThreads: [],
                }),
              ),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: (options) =>
              Effect.sync(() => {
                projectReads.push(options?.projectIds);
                return [];
              }),
          }),
          Layer.mock(GitManager.GitManager)({}),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            Crypto.Crypto,
            Crypto.make({
              randomBytes: (size) => new Uint8Array(size).fill(1),
              digest: (_algorithm, data) => Effect.succeed(data),
            }),
          ),
          FileSystem.layerNoop({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          // Startup backfill reads every active thread.
          expect(yield* Queue.take(reads)).toEqual({
            excludeUnlinkedSubagents: true,
            unsettledOnly: false,
          });
          yield* service.drain;
          yield* PubSub.publish(events, {
            type: "thread.metadata-updated",
            id: EventId.make("event:metadata"),
            threadId: thread.id,
            occurredAt: NOW,
            payload: {
              createdBy: thread.createdBy,
              creationSource: thread.creationSource,
              id: thread.id,
              projectId: thread.projectId,
              title: thread.title,
              providerInstanceId: thread.providerInstanceId,
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              activeProviderThreadId: thread.activeProviderThreadId,
              lineage: thread.lineage,
              forkedFrom: null,
              createdAt: thread.createdAt,
              updatedAt: thread.updatedAt,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
          expect(yield* Queue.take(reads)).toBe(thread.id);
          yield* service.drain;
          expect(yield* Queue.size(reads)).toBe(0);
          expect(projectReads).toEqual([undefined, [thread.projectId]]);
        }).pipe(Effect.provide(layerDependencies));
      }),
    ),
  );

  it.effect("a finished turn looks its pull request up once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = { ...threadShell("finished-thread"), branch: "feature" };
        const activation = yield* Deferred.make<void>();
        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const reads = yield* Queue.unbounded<ThreadId | "sweep">();
        // Holds the first lookup of the turn open while the turn's other events arrive.
        const release = yield* Deferred.make<void>();
        const layerDependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromPubSub(events),
            getPullRequestSnapshot: (options) =>
              Queue.offer(reads, options.threadId ?? "sweep").pipe(
                Effect.andThen(
                  options.threadId === undefined ? Effect.void : Deferred.await(release),
                ),
                Effect.as({
                  schemaVersion: 2,
                  snapshotSequence: 1,
                  threads: [],
                  archivedThreads: [],
                }),
              ),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
          Layer.mock(GitManager.GitManager)({}),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            Crypto.Crypto,
            Crypto.make({
              randomBytes: (size) => new Uint8Array(size).fill(1),
              digest: (_algorithm, data) => Effect.succeed(data),
            }),
          ),
          FileSystem.layerNoop({}),
        );
        const event = (type: "run.updated" | "checkpoint.captured", status: string) =>
          ({
            type,
            id: EventId.make(`event:${type}:${status}`),
            threadId: thread.id,
            occurredAt: NOW,
            payload: { status },
          }) as unknown as OrchestrationV2DomainEvent;

        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          expect(yield* Queue.take(reads)).toBe("sweep");
          yield* service.drain;

          // What one turn's end writes: the run, then the capture's checkpoints and run.
          yield* PubSub.publish(events, event("run.updated", "completed"));
          expect(yield* Queue.take(reads)).toBe(thread.id);
          yield* PubSub.publishAll(events, [
            event("checkpoint.captured", "ready"),
            event("checkpoint.captured", "ready"),
            event("run.updated", "completed"),
            event("run.updated", "completed"),
          ]);
          yield* Deferred.succeed(release, undefined);
          // The events that came during the first lookup share the next one.
          expect(yield* Queue.take(reads)).toBe(thread.id);
          yield* service.drain;
          expect(yield* Queue.size(reads)).toBe(0);

          yield* PubSub.publish(events, event("checkpoint.captured", "ready"));
          // A rollback can move the branch, so it is looked up again.
          yield* PubSub.publish(events, event("checkpoint.captured", "stale"));
          expect(yield* Queue.take(reads)).toBe(thread.id);
          yield* service.drain;
          expect(yield* Queue.size(reads)).toBe(0);
        }).pipe(Effect.provide(layerDependencies));
      }),
    ),
  );

  it.effect("periodic sweeps read only unsettled threads once backfill is done", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settled = {
          ...threadShell("settled-thread"),
          branch: "feature/settled",
          settledOverride: "settled" as const,
          settledAt: NOW,
        };
        const activation = yield* Deferred.make<void>();
        const reads = yield* Queue.unbounded<{
          readonly location?: string;
          readonly unsettledOnly?: boolean;
        }>();
        const layerDependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            getPullRequestSnapshot: (options) =>
              Queue.offer(reads, options ?? {}).pipe(
                Effect.as({
                  schemaVersion: 2,
                  snapshotSequence: 1,
                  // The fake honors unsettledOnly like the store does.
                  threads: options?.unsettledOnly ? [] : [settled],
                  archivedThreads: [],
                }),
              ),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([]),
          }),
          Layer.mock(GitManager.GitManager)({}),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            Crypto.Crypto,
            Crypto.make({
              randomBytes: (size) => new Uint8Array(size).fill(1),
              digest: (_algorithm, data) => Effect.succeed(data),
            }),
          ),
          FileSystem.layerNoop({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          // Backfill finds the settled branch thread and must read it again.
          expect(yield* Queue.take(reads)).toEqual({
            excludeUnlinkedSubagents: true,
            unsettledOnly: false,
          });
          yield* service.drain;
          // Its project is gone, so backfill finishes it on the first pass.
          yield* TestClock.adjust("1 minute");
          expect(yield* Queue.take(reads)).toEqual({
            excludeUnlinkedSubagents: true,
            unsettledOnly: true,
          });
          yield* service.drain;
        }).pipe(Effect.provide(layerDependencies));
      }),
    ),
  );

  it.effect(
    "resolves each project repository identity once per sweep across many branch groups",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const project: OrchestrationProjectShell = {
            id: ProjectId.make("project-1"),
            title: "Project",
            workspaceRoot: "/workspace/project",
            defaultModelSelection: null,
            scripts: [],
            repositoryIdentity: null,
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          };
          const branchThreads = Array.from({ length: 5 }, (_, index) => ({
            ...threadShell(`branch-thread-${index}`),
            branch: `feature/branch-${index}`,
          }));
          const activation = yield* Deferred.make<void>();
          const snapshotStarted = yield* Deferred.make<void>();
          let resolveCalls = 0;
          let branchCalls = 0;
          const layerDependencies = Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              getPullRequestSnapshot: () =>
                Deferred.succeed(snapshotStarted, undefined).pipe(
                  Effect.as({
                    schemaVersion: 2,
                    snapshotSequence: 1,
                    threads: branchThreads,
                    archivedThreads: [],
                  }),
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () => Effect.succeed([project]),
            }),
            Layer.mock(GitManager.GitManager)({
              branchPullRequest: () =>
                Effect.sync(() => {
                  branchCalls += 1;
                  return null;
                }),
            }),
            Layer.mock(PullRequestService.PullRequestService)({}),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: () =>
                Effect.sync(() => {
                  resolveCalls += 1;
                  return {
                    canonicalKey: "github.com/pingdotgg/t3code",
                    locator: {
                      source: "git-remote" as const,
                      remoteName: "origin",
                      remoteUrl: "git@github.com:pingdotgg/t3code.git",
                    },
                    provider: "github" as const,
                    displayName: "pingdotgg/t3code",
                    owner: "pingdotgg",
                    name: "t3code",
                  };
                }),
            }),
            Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
            Layer.succeed(
              Crypto.Crypto,
              Crypto.make({
                randomBytes: (size) => new Uint8Array(size).fill(1),
                digest: (_algorithm, data) => Effect.succeed(data),
              }),
            ),
            FileSystem.layerNoop({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* ThreadPullRequestService.make;
            yield* service.start();
            yield* Deferred.succeed(activation, undefined);
            yield* Deferred.await(snapshotStarted);
            yield* service.drain;
            expect(branchCalls).toBe(5);
            expect(resolveCalls).toBe(1);
          }).pipe(Effect.provide(layerDependencies));
        }),
      ),
  );

  it.effect("skips only the groups of a project whose identity lookup fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = (name: string): OrchestrationProjectShell => ({
          id: ProjectId.make(name),
          title: name,
          workspaceRoot: `/workspace/${name}`,
          defaultModelSelection: null,
          scripts: [],
          repositoryIdentity: null,
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        });
        const broken = project("project-broken");
        const healthy = project("project-healthy");
        const threads = [broken, healthy].map((owner) => ({
          ...threadShell(`thread-${owner.id}`),
          projectId: owner.id,
          branch: "feature/shared",
        }));
        const activation = yield* Deferred.make<void>();
        const snapshotStarted = yield* Deferred.make<void>();
        const lookedUpBranchesIn: Array<string> = [];
        const layerDependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            getPullRequestSnapshot: () =>
              Deferred.succeed(snapshotStarted, undefined).pipe(
                Effect.as({ schemaVersion: 2, snapshotSequence: 1, threads, archivedThreads: [] }),
              ),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([broken, healthy]),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: ({ cwd }) =>
              Effect.sync(() => {
                lookedUpBranchesIn.push(cwd);
                return null;
              }),
          }),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: (workspaceRoot) =>
              workspaceRoot === broken.workspaceRoot
                ? Effect.die(new Error("identity lookup defect"))
                : Effect.succeed({
                    canonicalKey: "github.com/pingdotgg/t3code",
                    locator: {
                      source: "git-remote" as const,
                      remoteName: "origin",
                      remoteUrl: "git@github.com:pingdotgg/t3code.git",
                    },
                    provider: "github" as const,
                    displayName: "pingdotgg/t3code",
                    owner: "pingdotgg",
                    name: "t3code",
                  }),
          }),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            Crypto.Crypto,
            Crypto.make({
              randomBytes: (size) => new Uint8Array(size).fill(1),
              digest: (_algorithm, data) => Effect.succeed(data),
            }),
          ),
          FileSystem.layerNoop({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(snapshotStarted);
          yield* service.drain;
          expect(lookedUpBranchesIn).toEqual([healthy.workspaceRoot]);
        }).pipe(Effect.provide(layerDependencies));
      }),
    ),
  );
});
