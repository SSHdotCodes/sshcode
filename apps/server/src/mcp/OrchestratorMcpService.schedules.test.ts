import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type OrchestratorMcpScheduleTaskInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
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
  Layer.mock(Threads.ThreadManagementService)({
    // Saving a schedule checks that its chat is in its project.
    getProjectThreadRecords: () => Effect.succeed({} as never),
  }),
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

it.effect("a schedule retry survives a provider restart but belongs to the calling chat", () =>
  Effect.gen(function* () {
    const schedules = yield* Schedules.ScheduledTaskService;
    const threads = Layer.mock(Threads.ThreadManagementService)({
      getThreadRecords: (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id)) as never),
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
      mayHaveThreadLink: () => Effect.succeed(false),
    });
    const schedule = (id: string, session: string, prompt = "Review") =>
      Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) =>
          mcp.scheduleTask(
            {
              ...client,
              client: undefined,
              requestNamespace: session,
              thread: {
                threadId: ThreadId.make(id),
                providerSessionId: session,
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            },
            {
              prompt,
              schedule: { type: "interval", everyMs: 60_000 },
              clientRequestId: "nightly",
            },
          ),
        ),
        Effect.provide(Mcp.layer.pipe(Layer.provide(threads))),
        Effect.provideService(Projects.ProjectService, {
          getById: (id: ProjectId) => Effect.succeed(Option.some({ id })),
        } as never),
      );
    const first = yield* schedule("left", "session-1");
    expect((yield* schedule("left", "session-2")).scheduledTaskId).toBe(first.scheduledTaskId);
    expect((yield* schedule("left", "session-3", "Change").pipe(Effect.flip)).code).toBe(
      "invalid_request",
    );
    expect((yield* schedule("right", "session-4")).scheduledTaskId).not.toBe(first.scheduledTaskId);
    expect((yield* schedules.list()).tasks).toHaveLength(2);
  }).pipe(Effect.provide(layer)),
);

it.effect("a second schedule under a used clientRequestId says it was not saved", () =>
  Effect.gen(function* () {
    const schedules = yield* Schedules.ScheduledTaskService;
    const schedule = (prompt: string, changes: Partial<OrchestratorMcpScheduleTaskInput> = {}) =>
      Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) =>
          mcp.scheduleTask(client, {
            projectId: ProjectId.make("project"),
            prompt,
            schedule: { type: "interval", everyMs: 60_000 },
            clientRequestId: "nightly",
            ...changes,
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
    const created = yield* schedule("Review");
    expect(created).not.toHaveProperty("editMark");
    const { scheduledTaskId } = created;
    expect((yield* schedule("Review")).scheduledTaskId).toBe(scheduledTaskId);
    const refused = yield* schedule("Clean up").pipe(Effect.flip);
    expect(refused.message).toBe(
      `clientRequestId already scheduled ${scheduledTaskId} with another prompt, so nothing was scheduled. Use a new one.`,
    );
    for (const changes of [
      { schedule: { type: "interval", everyMs: 120_000 } },
      { enabled: false },
      { projectId: ProjectId.make("elsewhere") },
      { title: "Daytime" },
    ] as const) {
      const error = yield* schedule("Review", changes).pipe(Effect.flip);
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(scheduledTaskId);
    }
    expect((yield* schedules.list()).tasks.map((task) => task.prompt)).toEqual(["Review"]);
    const daily = { type: "fixed_time", timeOfDay: "9:00", weekdays: [1, 2] } as const;
    const book = (scheduleInput: OrchestratorMcpScheduleTaskInput["schedule"]) =>
      schedule("Plan", { clientRequestId: "daily", schedule: scheduleInput });
    const first = yield* book(daily);
    const same = yield* book({ ...daily, timeOfDay: "09:00", weekdays: [2, 1] });
    expect(same.scheduledTaskId).toBe(first.scheduledTaskId);
    expect((yield* book({ ...daily, runMissed: true }).pipe(Effect.flip)).code).toBe(
      "invalid_request",
    );
    const webhook = { type: "webhook", maxDeliveryAgeMinutes: 10 } as const;
    const hook = (age: number) =>
      schedule("Notify", {
        clientRequestId: "hook",
        schedule: { ...webhook, maxDeliveryAgeMinutes: age },
      });
    const saved = yield* hook(10);
    expect((yield* hook(10)).scheduledTaskId).toBe(saved.scheduledTaskId);
    expect((yield* hook(20).pipe(Effect.flip)).code).toBe("invalid_request");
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
  "leaves out one-time tasks that were over a day ago, says so and adds them on request",
  () =>
    Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-finished");
      const save = (title: string, runAt: string | null, enabled = true) =>
        schedules
          .upsert({
            title,
            prompt: title,
            projectId,
            schedule:
              runAt === null
                ? { type: "interval", everyMs: 60_000 }
                : { type: "once", runAt, prepareWorkspace: false },
            enabled,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode: "full-access",
            interactionMode: "default",
          })
          .pipe(Effect.map(({ task }) => task.id));
      const old = yield* save("old", "1970-01-01T01:00:00.000Z");
      const recent = yield* save("recent", "1970-01-02T12:00:00.000Z");
      yield* save("missed", "1970-01-01T02:00:00.000Z");
      yield* save("later", "1970-02-01T00:00:00.000Z", false);
      // The computer was off at its time, so it ran late.
      const late = yield* save("late", "1970-01-01T03:00:00.000Z");
      yield* save("repeating", null);
      yield* sql`
      UPDATE scheduled_tasks SET next_run_at = NULL, last_run_status = 'succeeded'
      WHERE task_id IN ${sql.in([old, recent, late])}
    `;
      yield* sql`
      UPDATE scheduled_tasks SET last_run_at = '1970-01-02T20:00:00.000Z',
        schedule_json = json_set(schedule_json, '$.countedOnceRuns."1970-01-01T03:00:00.000Z"', 1)
      WHERE task_id = ${late}
    `;
      yield* TestClock.adjust("2 days");
      const list = (input: { finished?: boolean; scheduledTaskId?: ScheduledTaskId }) =>
        Mcp.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(client, { projectId, ...input })),
          Effect.map(({ tasks, note }) => ({
            titles: tasks.map((t) => t.title).toSorted(),
            note,
          })),
          Effect.provide(Mcp.layer),
        );
      expect(yield* list({})).toEqual({
        titles: ["late", "later", "missed", "recent", "repeating"],
        note: "1 older finished one-time tasks left out; finished=true adds them.",
      });
      expect((yield* list({ finished: true })).titles).toContain("old");
      expect(yield* list({ scheduledTaskId: old })).toEqual({ titles: ["old"] });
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

      for (const task of result.tasks) expect(task).not.toHaveProperty("editMark");
      expect(result.tasks.map((t) => t.scheduledTaskId).toSorted()).toEqual(
        [ownId, childTaskId, grandTaskId].toSorted(),
      );
      // 0 per-row getThreadShell lookups for the 25 tasks.
      expect(shellReads).toBe(0);
      expect(snapshotReads).toBe(1);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["ready", "error", "custom"] as const)("scheduleTask model (%s)", (scenario) =>
  Effect.gen(function* () {
    const restored = scenario === "custom";
    const status = restored ? "ready" : scenario;
    const schedules = yield* Schedules.ScheduledTaskService;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const projectId = ProjectId.make("project-hidden-default");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      status,
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: (restored ? ["claude-sonnet"] : ["claude-opus", "claude-sonnet"]).map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    };
    const fallback: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      status: "ready",
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    };
    yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.scheduleTask(client, {
          projectId,
          prompt: "Check the build",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      ),
      Effect.provide(
        Mcp.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                defaultModelSelection: { instanceId, model: "claude-opus" },
                ...(restored && {
                  providerInstances: {
                    [instanceId]: {
                      driver: provider.driver,
                      enabled: true,
                      config: { customModels: ["claude-opus"] },
                    },
                  },
                }),
                providerModelPreferences: {
                  [instanceId]: { hiddenModels: ["claude-opus"], modelOrder: [] },
                },
              }),
              Layer.mock(Providers.ProviderRegistry)({
                getProviders: Effect.succeed(
                  status === "ready" ? [provider] : [provider, fallback],
                ),
              }),
              Layer.mock(Projects.ProjectService)({
                getById: (id) =>
                  Effect.succeed(
                    Option.some({
                      id,
                      defaultModelSelection: null,
                    } as never),
                  ),
              }),
            ),
          ),
        ),
      ),
    );
    expect((yield* schedules.list()).tasks[0]?.modelSelection).toEqual(
      status === "ready"
        ? { instanceId, model: restored ? "claude-opus" : "claude-sonnet" }
        : { instanceId: fallback.instanceId, model: "gpt" },
    );
  }).pipe(Effect.provide(layer)),
);
