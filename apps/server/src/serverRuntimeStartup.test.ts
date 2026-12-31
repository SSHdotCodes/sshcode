import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_MODEL,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { ThreadManagementProviderInstanceDisabledError } from "./orchestration-v2/ProviderInstancePolicy.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import { layerMemory as SqlitePersistenceMemory } from "./persistence/Sqlite.ts";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "./config.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";

it("uses the canonical Codex model for auto-bootstrap", () => {
  assert.deepEqual(ServerRuntimeStartup.getAutoBootstrapThreadModelSelection(), {
    instanceId: ProviderInstanceId.make("codex"),
    model: DEFAULT_MODEL,
  });
});

it.effect("starts without scanning or rebuilding projection history", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (label: string) => Ref.update(calls, (current) => [...current, label]);

    const result = yield* ServerRuntimeStartup.runOrderedV2StartupPhases({
      importLegacyShells: record("import"),
      recover: record("recover").pipe(Effect.as({ closedRequests: 2 })),
      recoverDelegatedTasks: record("delegated"),
      startEffectWorker: record("worker"),
      autoBootstrap: record("bootstrap").pipe(Effect.as({ projectId: "project-1" })),
    });

    // Delegated recovery reads the runs recovery terminalizes, and settles them
    // before the worker runs restart continuations that would otherwise race it.
    assert.deepEqual(yield* Ref.get(calls), [
      "import",
      "recover",
      "delegated",
      "worker",
      "bootstrap",
    ]);
    assert.deepEqual(result, {
      recovery: { closedRequests: 2 },
      bootstrap: { projectId: "project-1" },
    });
  }),
);

it.effect("interrupts the effect worker when awareness relay startup fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workerInterrupted = yield* Ref.make(false);
      const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

      const exit = yield* ServerRuntimeStartup.startEffectWorkerWithRelay({
        runWorker: Effect.never.pipe(Effect.ensuring(Ref.set(workerInterrupted, true))),
        startRelay: Effect.yieldNow.pipe(
          Effect.andThen(Effect.die("awareness relay startup failed")),
        ),
        workerFiberRef,
      }).pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(exit));
      assert.isTrue(yield* Ref.get(workerInterrupted));
      assert.isNull(yield* Ref.get(workerFiberRef));
    }),
  ),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const gate = yield* ServerRuntimeStartup.makeCommandGate;
      const count = yield* Ref.make(0);
      const queued = yield* gate
        .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
        .pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(count), 0);
      yield* gate.signalCommandReady;
      assert.equal(yield* Fiber.join(queued), 1);
    }),
  ),
);

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const commandGate = yield* ServerRuntimeStartup.makeCommandGate;
      const failure = yield* Deferred.make<void, never>();

      const queuedCommandFiber = yield* commandGate
        .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
        .pipe(Effect.forkScoped);

      yield* commandGate.failCommandReady(
        new ServerRuntimeStartup.ServerRuntimeStartupError({
          mode: "web",
          host: "127.0.0.1",
          port: 3773,
          cause: new Error("test startup failure"),
        }),
      );

      const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
      assert.equal(error.message, "Server runtime startup failed before command readiness.");
    }),
  ),
);

it.effect("resolveWelcomeBase derives cwd and project name from server config", () =>
  Effect.gen(function* () {
    const welcome = yield* ServerRuntimeStartup.resolveWelcomeBase.pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        cwd: "/tmp/startup-project",
      } as never),
    );

    assert.deepStrictEqual(welcome, {
      cwd: "/tmp/startup-project",
      projectName: "startup-project",
    });
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const git = {
      statusDetails: (cwd: string) =>
        Effect.succeed({
          isRepo: true,
          isDefaultBranch: cwd !== "/feature",
          hasUpstream: true,
          hasWorkingTreeChanges: cwd === "/dirty",
          aheadCount: cwd === "/ahead" ? 1 : 0,
          behindCount: cwd === "/current" ? 0 : 1,
        } as never),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return {
            status: "pulled" as const,
            refName: "main",
            upstreamRef: "origin/main",
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, ["/clean"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);

it.effect(
  "countHeartbeatThreads counts active and archived threads via SQL without loading shell snapshot",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let shellSnapshotCalls = 0;
      const threads = {
        getShellSnapshot: () =>
          Effect.sync(() => {
            shellSnapshotCalls += 1;
            return {
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [],
              archivedThreads: [],
            };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"];

      const now = "2026-01-01T00:00:00.000Z";
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        payload_json, created_at, updated_at, archived_at, deleted_at
      ) VALUES
        ('thread-active', 'project-1', 'Active', 'codex', 'full-access', 'default', '{}', ${now}, ${now}, NULL, NULL),
        ('thread-archived', 'project-1', 'Archived', 'codex', 'full-access', 'default', '{}', ${now}, ${now}, ${now}, NULL),
        ('thread-deleted', 'project-1', 'Deleted', 'codex', 'full-access', 'default', '{}', ${now}, ${now}, NULL, ${now})
    `;

      const count = yield* ServerRuntimeStartup.countHeartbeatThreads.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      );

      assert.equal(count, 2);
      assert.equal(shellSnapshotCalls, 0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("finds the first active, non-subagent bootstrap chat in the project", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("bootstrap-project");
    const early = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        payload_json, created_at, updated_at, archived_at, deleted_at
      ) VALUES
        ('other', 'another-project', '', 'codex', 'full-access', 'default', '{}', ${early}, ${early}, NULL, NULL),
        ('archived', ${projectId}, '', 'codex', 'full-access', 'default', '{}', ${early}, ${early}, ${early}, NULL),
        ('deleted', ${projectId}, '', 'codex', 'full-access', 'default', '{}', ${early}, ${early}, NULL, ${early}),
        ('subagent', ${projectId}, '', 'codex', 'full-access', 'default',
          '{"lineage":{"relationshipToParent":"subagent"}}', ${early}, ${early}, NULL, NULL),
        ('chat-z', ${projectId}, '', 'codex', 'full-access', 'default', '{}', ${early}, ${later}, NULL, NULL),
        ('chat-a', ${projectId}, '', 'codex', 'full-access', 'default', '{}', ${early}, ${later}, NULL, NULL)
    `;

    assert.equal(yield* ServerRuntimeStartup.findBootstrapThreadId(projectId), "chat-a");
    assert.isUndefined(
      yield* ServerRuntimeStartup.findBootstrapThreadId(ProjectId.make("missing")),
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("tells first-run setup which project and chat this start created", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("first-folder");
    const threadId = ThreadId.make("first-chat");
    const now = "2026-01-01T00:00:00.000Z";
    const welcome = (created: boolean) =>
      ServerRuntimeStartup.resolveAutoBootstrapWelcomeTargets.pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...config,
          autoBootstrapProjectFromCwd: true,
        }),
        Effect.provide(
          Layer.merge(
            Layer.mock(ProjectService.ProjectService)({
              bootstrap: (input) =>
                Effect.succeed({
                  created,
                  project: {
                    id: projectId,
                    title: input.title,
                    workspaceRoot: input.workspaceRoot,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: now,
                    updatedAt: now,
                    deletedAt: null,
                  },
                }),
            }),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: () =>
                Effect.succeed({ threadId, resumed: false } as ThreadLaunch.ThreadLaunchResult),
            }),
          ),
        ),
      );
    const ids = { bootstrapProjectId: projectId, bootstrapThreadId: threadId };
    assert.deepEqual(yield* welcome(true), {
      ...ids,
      bootstrapProjectCreated: true,
      bootstrapThreadCreated: true,
    });
    assert.deepEqual(yield* welcome(false), {
      ...ids,
      bootstrapProjectCreated: false,
      bootstrapThreadCreated: true,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        payload_json, created_at, updated_at, archived_at, deleted_at
      ) VALUES (${threadId}, ${projectId}, '', 'codex', 'full-access', 'default', '{}', ${now}, ${now}, NULL, NULL)
    `;
    assert.deepEqual(yield* welcome(false), {
      ...ids,
      bootstrapProjectCreated: false,
      bootstrapThreadCreated: false,
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-first-folder-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        SqlitePersistenceMemory,
        ServerSettings.layerTest(),
        NodeServices.layer,
      ),
    ),
  ),
);

it.effect("starts without a first chat when the start folder's provider is switched off", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("start-folder");
    const codex = ProviderInstanceId.make("codex");
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const config = yield* ServerConfig.ServerConfig;
    const launched = yield* Ref.make(0);
    const targets = yield* ServerRuntimeStartup.resolveAutoBootstrapWelcomeTargets.pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...config,
        autoBootstrapProjectFromCwd: true,
      }),
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistenceMemory,
          ServerSettings.layerTest(),
          Layer.mock(ProjectService.ProjectService)({
            bootstrap: (input) =>
              Effect.succeed({
                project: {
                  id: projectId,
                  title: input.title,
                  workspaceRoot: input.workspaceRoot,
                  repositoryIdentity: null,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: DateTime.formatIso(now),
                  updatedAt: DateTime.formatIso(now),
                  deletedAt: null,
                },
                created: true,
              } as never),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: () =>
              Ref.update(launched, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementProviderInstanceDisabledError({
                      projectId,
                      instanceId: codex,
                    }),
                  ),
                ),
              ),
          }),
        ),
      ),
    );
    assert.equal(yield* Ref.get(launched), 1);
    assert.deepEqual(targets, {});
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-start-folder-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
      ),
    ),
  ),
);

it.effect.each(["saved", "built-in", "all"])("skips hidden startup models (%s)", (kind) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("start-folder-hidden");
    const instanceId = ProviderInstanceId.make("codex");
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const config = yield* ServerConfig.ServerConfig;
    const launched: Array<ThreadLaunch.ThreadLaunchInput["modelSelection"]> = [];
    const hidden = kind === "saved" ? "hidden" : DEFAULT_MODEL;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [hidden, "shown"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    };
    const targets = yield* ServerRuntimeStartup.resolveAutoBootstrapWelcomeTargets.pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...config,
        autoBootstrapProjectFromCwd: true,
      }),
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistenceMemory,
          ServerSettings.layerTest({
            defaultModelSelection: kind === "built-in" ? null : { instanceId, model: hidden },
            providerModelPreferences: {
              [instanceId]: {
                hiddenModels: kind === "all" ? [hidden, "shown"] : [hidden],
                modelOrder: [],
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
          }),
          Layer.mock(ProjectService.ProjectService)({
            bootstrap: (input) =>
              Effect.succeed({
                project: {
                  id: projectId,
                  title: input.title,
                  workspaceRoot: input.workspaceRoot,
                  repositoryIdentity: null,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: DateTime.formatIso(now),
                  updatedAt: DateTime.formatIso(now),
                  deletedAt: null,
                },
                created: true,
              } as never),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (input) =>
              Effect.sync(() => {
                launched.push(input.modelSelection);
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementProviderInstanceDisabledError({
                      projectId,
                      instanceId,
                    }),
                  ),
                ),
              ),
          }),
        ),
      ),
    );
    if (kind === "all") {
      assert.isEmpty(launched);
      assert.deepEqual(targets, { bootstrapProjectId: projectId, bootstrapProjectCreated: true });
    } else {
      assert.deepEqual(launched, [{ instanceId, model: "shown" }]);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-start-folder-hidden-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
      ),
    ),
  ),
);
