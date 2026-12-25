import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as ScheduleState from "../scheduledTasks/ScheduledTaskState.testkit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Usage from "../usage/UsageLimitSources.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const dependencies = Layer.mergeAll(
  NodeServices.layer,
  Layer.mock(LocalFiles.LocalFileAttachments)({}),
  ScheduleState.layer,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
  Layer.mock(Projects.ProjectService)({}),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(Launch.ThreadLaunchService)({ isNonGitProject: () => Effect.succeed(true) }),
  Layer.mock(Git.GitVcsDriver)({}),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
  Layer.mock(Usage.UsageLimitSources)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);
const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    accountPinned: true,
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});
const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("editing the prompt keeps the provider account the user pinned", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, prompt: "Edited" }),
      ),
      Effect.provide(Mcp.layer),
    );
    expect((yield* schedules.list()).tasks[0]).toMatchObject({
      prompt: "Edited",
      accountPinned: true,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("a second schedule under a used clientRequestId says it was not saved", () =>
  Effect.gen(function* () {
    const schedules = yield* Schedules.ScheduledTaskService;
    const schedule = (prompt: string) =>
      Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) =>
          mcp.scheduleTask(client, {
            projectId: ProjectId.make("project"),
            prompt,
            schedule: { type: "interval", everyMs: 60_000 },
            clientRequestId: "nightly",
          }),
        ),
        Effect.provide(Mcp.layer),
        Effect.provideService(Projects.ProjectService, {
          getById: (id: ProjectId) =>
            Effect.succeed(
              Option.some({
                id,
                defaultModelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "test",
                },
              }),
            ),
        } as never),
      );
    const { scheduledTaskId } = yield* schedule("Review");
    expect((yield* schedule("Review")).scheduledTaskId).toBe(scheduledTaskId);
    const refused = yield* schedule("Clean up").pipe(Effect.flip);
    expect(refused.message).toBe(
      `clientRequestId already scheduled ${scheduledTaskId} with another prompt, so nothing was scheduled. Use a new one.`,
    );
    expect((yield* schedules.list()).tasks.map((task) => task.prompt)).toEqual(["Review"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("an edit that names another project is refused, not half done", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const edit = (projectId: string) =>
      Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) =>
          mcp.updateScheduledTask(client, {
            scheduledTaskId: id,
            projectId: ProjectId.make(projectId),
            prompt: `For ${projectId}`,
          }),
        ),
        Effect.provide(Mcp.layer),
      );
    yield* edit("project");
    const refused = yield* edit("elsewhere").pipe(Effect.flip);
    expect(refused.message).toBe("A scheduled task can't change projects. Create one there.");
    expect((yield* schedules.list()).tasks[0]?.prompt).toBe("For project");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "filters restricted list_scheduled_tasks once per call without per-row getThreadShell lookups",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-sched-perf");
      const leftId = ThreadId.make("thread:sched-left");
      const rightId = ThreadId.make("thread:sched-right");
      const childId = ThreadId.make("thread:sched-left-child");
      const grandId = ThreadId.make("thread:sched-left-grand");
      const linkId = CommandId.make("link:sched-perf");

      const left: OrchestrationV2ThreadShell = {
        ...liveThreadShell(leftId),
        projectId,
        threadLink: { id: linkId, memberIds: [leftId, rightId], anchorThreadId: leftId },
      };
      const right: OrchestrationV2ThreadShell = {
        ...liveThreadShell(rightId),
        projectId,
        threadLink: { id: linkId, memberIds: [leftId, rightId], anchorThreadId: leftId },
      };
      const child: OrchestrationV2ThreadShell = {
        ...liveThreadShell(childId),
        projectId,
        lineage: { rootThreadId: leftId, parentThreadId: leftId, relationshipToParent: "subagent" },
      };
      const grand: OrchestrationV2ThreadShell = {
        ...liveThreadShell(grandId),
        projectId,
        lineage: {
          rootThreadId: leftId,
          parentThreadId: childId,
          relationshipToParent: "subagent",
        },
      };
      const outsiders = Array.from({ length: 20 }, (_, i) => ({
        ...liveThreadShell(ThreadId.make(`thread:sched-outsider-${i}`)),
        projectId,
      }));
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>(
        [left, right, child, grand, ...outsiders].map((s) => [s.id, s]),
      );

      const schedules = yield* Schedules.ScheduledTaskService;
      const upsertFor = (title: string, threadId: ThreadId | null) =>
        schedules
          .upsert({
            title,
            prompt: title,
            projectId,
            ...(threadId === null ? {} : { threadId }),
            schedule: { type: "interval", everyMs: 60_000 },
            enabled: true,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode: "full-access",
            interactionMode: "default",
          })
          .pipe(Effect.map(({ task }) => task.id));

      const ownId = yield* upsertFor("own", leftId);
      const childTaskId = yield* upsertFor("child", childId);
      const grandTaskId = yield* upsertFor("grand", grandId);
      yield* upsertFor("peer", rightId);
      yield* upsertFor("unbound", null);
      for (const outsider of outsiders) {
        yield* upsertFor(`outsider:${outsider.id}`, outsider.id);
      }

      let shellReads = 0;
      let snapshotReads = 0;
      const threads = Layer.mock(Threads.ThreadManagementService)({
        getThreadRecords: (id) => {
          const shell = shells.get(id);
          if (!shell) return Effect.die(`missing shell ${id}`);
          const projection = idleThreadProjection(shell);
          return Effect.succeed({
            ...projection,
            thread: {
              ...projection.thread,
              ...(shell.threadLink === undefined ? {} : { threadLink: shell.threadLink }),
              ...(shell.threadLinks === undefined ? {} : { threadLinks: shell.threadLinks }),
            },
          } as never);
        },
        getThreadShell: (id) =>
          Effect.sync(() => {
            shellReads += 1;
            return shells.get(id) ?? null;
          }),
        mayHaveThreadLink: () => Effect.succeed(true),
        getShellSnapshot: (options) =>
          Effect.sync(() => {
            snapshotReads += 1;
            const rootId = options?.subagentFamilyOf
              ? shells.get(options.subagentFamilyOf)?.lineage.rootThreadId
              : undefined;
            const matching = Array.from(shells.values()).filter(
              (s) =>
                s.lineage.relationshipToParent === "subagent" &&
                (rootId === undefined || s.lineage.rootThreadId === rootId),
            );
            return {
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: matching,
              archivedThreads: [],
            };
          }),
      });

      const callerScope: McpInvocationScope = {
        environmentId: EnvironmentId.make("schedule-perf-test"),
        requestNamespace: "session:sched-left",
        thread: {
          threadId: leftId,
          providerSessionId: "ps:sched-left",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const result = yield* Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) => mcp.listScheduledTasks(callerScope, { projectId })),
        Effect.provide(Mcp.layer.pipe(Layer.provide(threads))),
      );

      expect(result.tasks.map((t) => t.scheduledTaskId).toSorted()).toEqual(
        [ownId, childTaskId, grandTaskId].toSorted(),
      );
      // 0 per-row getThreadShell lookups for the 25 tasks.
      expect(shellReads).toBe(0);
      expect(snapshotReads).toBe(1);
    }).pipe(Effect.provide(layer)),
);
