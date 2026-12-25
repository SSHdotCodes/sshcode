import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { taskReference } from "../orchestration-v2/taskReference.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const parentThreadId = ThreadId.make("thread-team-parent");
const otherThreadId = ThreadId.make("thread-team-other-lead");
const codex = ProviderInstanceId.make("codex");
const now = Date.parse("2026-08-04T12:00:00.000Z");
const minutesAgo = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
const BRIEF = "SYNTHETIC-BRIEF-TEXT";
const TITLE = "Check the cache";
const RESULT = "SYNTHETIC-RESULT-TEXT";

const scope = (
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-team"),
  requestNamespace: "provider-session-team",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-team",
    providerInstanceId: codex,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  ...overrides,
});

const task = (id: string, overrides: Partial<OrchestrationV2Subagent> = {}) =>
  ({
    id: NodeId.make(id),
    threadId: parentThreadId,
    runId: null,
    parentNodeId: NodeId.make("node-team-parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: codex,
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${id}`),
    nativeTaskRef: null,
    prompt: BRIEF,
    title: TITLE,
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: minutesAgo(5),
    completedAt: null,
    updatedAt: minutesAgo(1),
    ...overrides,
  }) as OrchestrationV2Subagent;

const done = (id: string, minutes: number) =>
  task(id, {
    status: "completed",
    result: RESULT,
    startedAt: minutesAgo(minutes + 10),
    completedAt: minutesAgo(minutes),
    updatedAt: minutesAgo(minutes),
  });

/** Runs `use` against the service with `subagents` on the parent, recording every thread read. */
const withService = <A, E>(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  use: (service: OrchestratorMcpService.OrchestratorMcpService["Service"]) => Effect.Effect<A, E>,
  options: {
    readonly reads?: Array<ThreadId>;
    readonly pending?: ReadonlySet<ThreadId>;
    readonly unreadable?: ReadonlySet<ThreadId>;
    readonly remoteOwned?: ReadonlySet<string>;
    readonly remoteQuestions?: ReadonlySet<NodeId>;
    readonly macOwned?: ReadonlySet<string>;
    /** Mac tasks whose record here holds a question; only the owning lead can read it. */
    readonly macQuestions?: ReadonlySet<string>;
    /** Owned Mac tasks whose status read fails, as when their record cannot be saved. */
    readonly macStatusFails?: ReadonlySet<string>;
    readonly calls?: { remoteOwns: number; macOwns: number; macStatus: number };
  } = {},
) =>
  OrchestratorMcpService.OrchestratorMcpService.pipe(
    Effect.flatMap(use),
    Effect.provide(
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        ),
        Layer.provide(
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
        ),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(
          Layer.mergeAll(
            // No dispatch: a team read that acknowledged or recovered a task would die here.
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (threadId) => {
                options.reads?.push(threadId);
                if (threadId === parentThreadId)
                  return Effect.succeed({
                    subagents,
                  } as unknown as OrchestrationV2ThreadProjection);
                if (options.unreadable?.has(threadId))
                  return Effect.fail(new OrchestratorProjectionError({ threadId }));
                return Effect.succeed({
                  runtimeRequests: options.pending?.has(threadId)
                    ? [{ id: "request-team", kind: "user_input", status: "pending" }]
                    : [],
                } as unknown as OrchestrationV2ThreadProjection);
              },
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks: [] }),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );

it.effect(
  "team status lists only direct children, blocked and running first, without text or remote reads",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const reads: Array<ThreadId> = [];
      const blocked = task("task-blocked", { startedAt: minutesAgo(90) });
      const running = task("task-running", { startedAt: minutesAgo(3) });
      const queued = task("task-queued", { status: "pending", startedAt: null, model: null });
      const finished = done("task-finished", 45);
      // A finished task the lead sent another turn: the turn's activity is what is live.
      const continued = task("task-continued", {
        status: "completed",
        result: RESULT,
        completedAt: minutesAgo(30),
        childActivity: {
          runId: RunId.make("run-continued"),
          status: "running",
          startedAt: now - 20_000,
          completedAt: null,
          result: null,
        },
      });
      const remote = task("task-remote", {
        status: "waiting",
        remote: { environmentId: EnvironmentId.make("environment-other-computer") },
      });
      const result = yield* withService(
        [
          finished,
          blocked,
          running,
          queued,
          continued,
          remote,
          // Neither a grandchild, another lead's task, a native subagent nor an unstarted record shows.
          task("task-grandchild", { threadId: ThreadId.make("child-task-running") }),
          task("task-other-lead", { threadId: otherThreadId }),
          task("task-native", { origin: "provider_native" }),
          task("task-unstarted", { childThreadId: null }),
        ],
        (service) => service.taskTeamStatus(scope(), 0),
        { reads, pending: new Set([blocked.childThreadId!]) },
      );

      assert.deepStrictEqual(result, {
        tasks: [
          {
            taskId: taskReference(blocked.id),
            title: TITLE,
            status: "running",
            model: "gpt-5.4",
            age: "1h",
            needsInput: true,
          },
          {
            taskId: taskReference(remote.id),
            title: TITLE,
            status: "waiting",
            model: "gpt-5.4",
            computer: "unknown",
            age: "5m",
          },
          {
            taskId: taskReference(continued.id),
            title: TITLE,
            status: "running",
            model: "gpt-5.4",
            age: "20s",
            hasResult: true,
          },
          { taskId: taskReference(queued.id), title: TITLE, status: "queued", age: "1m" },
          {
            taskId: taskReference(running.id),
            title: TITLE,
            status: "running",
            model: "gpt-5.4",
            age: "3m",
          },
          {
            taskId: taskReference(finished.id),
            title: TITLE,
            status: "completed",
            model: "gpt-5.4",
            age: "45m",
            hasResult: true,
          },
        ],
        total: 6,
      });
      const text = JSON.stringify(result);
      assert.notInclude(text, BRIEF);
      assert.notInclude(text, RESULT);
      assert.notInclude(text, "child-");
      // Only live local children's pending requests are read: no finished or remote child.
      assert.sameMembers(reads, [
        parentThreadId,
        blocked.childThreadId!,
        running.childThreadId!,
        queued.childThreadId!,
        continued.childThreadId!,
      ]);
    }),
);

it.effect("team status names an untitled child by the start of its brief, cut short", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const { tasks } = yield* withService(
      [
        task("task-untitled", { title: null, prompt: "Fix the lexer\nSee the notes." }),
        task("task-long", { title: "A".repeat(200) }),
      ],
      (service) => service.taskTeamStatus(scope(), 0),
    );
    assert.sameMembers(
      tasks.map(({ title }) => title),
      ["Fix the lexer", `${"A".repeat(59)}…`],
    );
  }),
);

it.effect("team status pages 12 at a time with a stable cursor", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const live = task("task-live");
    const finished = Array.from({ length: 14 }, (_, index) => done(`task-done-${index}`, index));
    const subagents = [...finished.slice(0, 7), live, ...finished.slice(7)];
    const [first, second, beyond] = yield* withService(subagents, (service) =>
      Effect.all([
        service.taskTeamStatus(scope(), 0),
        service.taskTeamStatus(scope(), 12),
        service.taskTeamStatus(scope(), 40),
      ]),
    );
    assert.strictEqual(first.total, 15);
    assert.strictEqual(first.nextCursor, 12);
    assert.strictEqual(first.tasks.length, 12);
    assert.strictEqual(first.tasks[0]?.taskId, taskReference(live.id));
    // Finished children follow, newest delegated first.
    assert.strictEqual(first.tasks[1]?.taskId, taskReference(finished[13]!.id));
    assert.isUndefined(second.nextCursor);
    assert.deepStrictEqual(
      second.tasks.map((entry) => entry.taskId),
      [finished[2]!, finished[1]!, finished[0]!].map((entry) => taskReference(entry.id)),
    );
    const seen = new Set([...first.tasks, ...second.tasks].map((entry) => entry.taskId));
    assert.strictEqual(seen.size, 15);
    assert.deepStrictEqual(beyond, { tasks: [], total: 15 });
  }),
);

it.effect("a lead of forty sees every open subagent, named, in one team status", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const open = Array.from({ length: 40 }, (_, index) =>
      task(`task-open-${index}`, { title: `Part ${index}` }),
    );
    const finished = Array.from({ length: 5 }, (_, index) => done(`task-done-${index}`, index));
    const [first, rest] = yield* withService([...finished, ...open], (service) =>
      Effect.all([service.taskTeamStatus(scope(), 0), service.taskTeamStatus(scope(), 40)]),
    );
    assert.deepStrictEqual(
      first.tasks.map((entry) => entry.title),
      open.map((entry) => entry.title!).toReversed(),
    );
    assert.strictEqual(first.nextCursor, 40);
    assert.strictEqual(rest.tasks.length, 5);
    assert.isUndefined(rest.nextCursor);
  }),
);

it.effect("team status keeps the task_status access checks", () =>
  Effect.gen(function* () {
    const reads: Array<ThreadId> = [];
    const [noCapability, noThread] = yield* withService(
      [task("task-guarded")],
      (service) =>
        Effect.all([
          service.taskTeamStatus(scope({ capabilities: new Set() }), 0).pipe(Effect.flip),
          service.taskTeamStatus(scope({ thread: undefined }), 0).pipe(Effect.flip),
        ]),
      { reads },
    );
    assert.strictEqual(noCapability.code, "capability_denied");
    assert.strictEqual(noThread.code, "thread_credential_required");
    assert.deepStrictEqual(reads, []);
  }),
);

it.effect(
  "team status over 1,500 finished children reads only live local questions without touching finished rows",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const remote = { environmentId: EnvironmentId.make("environment-remote") };
      const history = Array.from({ length: 1_500 }, (_, index) => {
        const finished = done(`task-history-${index}`, 1_600 - index);
        return index % 2 === 0 ? finished : { ...finished, remote };
      });
      const localAsking = task("task-local-asking");
      const localWorking = task("task-local-working");
      const remoteWorking = task("task-remote-working", { remote });
      const otherLead = task("task-other-lead-asking", { threadId: otherThreadId });
      const reads: Array<ThreadId> = [];
      const [first, afterFirstReads, last, afterLastReads] = yield* withService(
        [
          ...history.slice(0, 750),
          localAsking,
          ...history.slice(750),
          remoteWorking,
          localWorking,
          otherLead,
        ],
        (service) =>
          Effect.gen(function* () {
            const first = yield* service.taskTeamStatus(scope(), 0);
            const afterFirstReads = [...reads];
            const last = yield* service.taskTeamStatus(scope(), 1_500);
            return [first, afterFirstReads, last, reads.length] as const;
          }),
        {
          reads,
          pending: new Set([localAsking.childThreadId!, otherLead.childThreadId!]),
        },
      );

      assert.strictEqual(first.total, 1_503);
      assert.strictEqual(first.nextCursor, 12);
      const entry = (
        source: OrchestrationV2Subagent,
        fields: Omit<(typeof first.tasks)[number], "taskId" | "title" | "model">,
      ) => ({
        taskId: taskReference(source.id),
        title: TITLE,
        model: "gpt-5.4",
        ...fields,
      });
      const live = { status: "running", age: "5m" } as const;
      assert.deepStrictEqual(first.tasks, [
        // Blocked, then live, then finished; newest first within each.
        entry(localAsking, { ...live, needsInput: true }),
        entry(localWorking, live),
        entry(remoteWorking, { ...live, computer: "unknown" }),
        ...[1_499, 1_498, 1_497, 1_496, 1_495, 1_494, 1_493, 1_492, 1_491].map((index) =>
          entry(history[index]!, {
            status: "completed",
            age: "1h",
            hasResult: true,
            ...(index % 2 === 0 ? {} : { computer: "unknown" }),
          }),
        ),
      ]);
      assert.notInclude(JSON.stringify(first), "child-");
      assert.sameMembers(afterFirstReads, [
        parentThreadId,
        localAsking.childThreadId!,
        localWorking.childThreadId!,
      ]);

      assert.isUndefined(last.nextCursor);
      assert.deepStrictEqual(
        last.tasks.map((entry) => entry.taskId),
        history
          .slice(0, 3)
          .toReversed()
          .map((entry) => taskReference(entry.id)),
      );
      assert.strictEqual(afterLastReads, 6);
    }),
);
