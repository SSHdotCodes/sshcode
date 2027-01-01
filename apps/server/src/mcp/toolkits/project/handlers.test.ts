import { testThreadLink } from "../../McpToolAccess.testkit.ts";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type Project as ProjectRecord,
  type ProjectCreateNewInput,
  type ProjectCreateNewResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makePostedOnce } from "../../../postedOnce.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

it.effect("attributes a launched thread's first message to the calling thread", () =>
  Effect.gen(function* () {
    const sourceThreadId = ThreadId.make("source-thread");
    const projectId = ProjectId.make("project");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const caller = {
      id: sourceThreadId,
      projectId,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      lineage: { rootThreadId: sourceThreadId, parentThreadId: null, relationshipToParent: null },
      activeRunId: "active-run",
      archivedAt: null,
      deletedAt: null,
    } as OrchestrationV2ThreadShell;
    let launchedSender: ThreadId | undefined;
    const layerDependencies = Layer.mergeAll(
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: {
          threadId: sourceThreadId,
          providerSessionId: "session",
          providerInstanceId,
        },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(caller),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          launchedSender = input.initialMessage?.senderThreadId;
          return Effect.succeed({
            threadId: input.threadId,
            projection: {
              thread: { id: input.threadId, projectId, modelSelection },
              runs: [],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult);
        },
      }),
      Layer.mock(Project.ProjectService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-link-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", { title: "Audit", message: "Review the change" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
    expect(result.at(-1)?.result).toMatchObject({ projectId, modelSelection });
    expect(launchedSender).toBe(sourceThreadId);
  }),
);

it.effect("launches a scratch thread into the Scratch project", () =>
  Effect.gen(function* () {
    const sourceThreadId = ThreadId.make("source-thread");
    const scratchProjectId = ProjectId.make("project:scratch");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const caller = {
      id: sourceThreadId,
      projectId: ProjectId.make("project:caller"),
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      lineage: { rootThreadId: sourceThreadId, parentThreadId: null, relationshipToParent: null },
      activeRunId: "active-run",
      archivedAt: null,
      deletedAt: null,
    } as OrchestrationV2ThreadShell;
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const layerDependencies = Layer.mergeAll(
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: {
          threadId: sourceThreadId,
          providerSessionId: "session",
          providerInstanceId,
        },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(caller),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          launched.push(input);
          return Effect.succeed({
            threadId: input.threadId,
            projection: {
              thread: { id: input.threadId, projectId: input.projectId, modelSelection },
              runs: [],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult);
        },
      }),
      Layer.mock(Project.ProjectService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratch-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
    );
    const handle = (params: Parameters<typeof toolkit.handle<"t3_thread_launch">>[1]) =>
      toolkit
        .handle("t3_thread_launch", params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));

    const result = yield* handle({ title: "Notes", scratch: true, message: "Draft a list" });
    expect(result.at(-1)?.result).toMatchObject({ projectId: scratchProjectId });
    expect(launched.map((input) => [input.projectId, input.workspaceStrategy])).toEqual([
      [scratchProjectId, { type: "root" }],
    ]);

    const rejected = yield* handle({
      title: "Notes",
      scratch: true,
      projectId: caller.projectId,
    });
    expect(rejected.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("starts a project from just a title when workspaceRoot is omitted", () =>
  Effect.gen(function* () {
    const sourceThreadId = ThreadId.make("source-thread");
    const createdProjectId = ProjectId.make("project:named");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const caller = {
      id: sourceThreadId,
      projectId: ProjectId.make("project:caller"),
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      lineage: { rootThreadId: sourceThreadId, parentThreadId: null, relationshipToParent: null },
      activeRunId: "active-run",
      archivedAt: null,
      deletedAt: null,
    } as OrchestrationV2ThreadShell;
    const named: Array<string> = [];
    const registered: Array<string> = [];
    let failAfterCreate: false | "operation" | "refused" = false;
    let registeredId: ProjectId | undefined;
    const createdProject = {
      id: createdProjectId,
      title: "Pinball Stats",
      workspaceRoot: "/projects/pinball-stats",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    const layerDependencies = Layer.mergeAll(
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: {
          threadId: sourceThreadId,
          providerSessionId: "session",
          providerInstanceId,
        },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(caller),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(Project.ProjectService)({
        create: (input) =>
          Effect.sync(() => {
            registered.push(input.workspaceRoot);
            registeredId = input.projectId;
            return { ...createdProject, id: input.projectId, workspaceRoot: input.workspaceRoot };
          }),
        update: ({ projectId, defaultModelSelection = null }) =>
          failAfterCreate === "operation"
            ? Effect.fail(
                new Project.ProjectOperationError({
                  operation: "dispatch-project-command",
                  projectId,
                  cause: new Error("disk full"),
                }),
              )
            : failAfterCreate === "refused"
              ? Effect.fail(new Project.ProjectNotFoundError({ projectId }))
              : Effect.succeed({ ...createdProject, id: projectId, defaultModelSelection }),
        getById: (projectId) =>
          Effect.succeed(
            !failAfterCreate && projectId === createdProjectId
              ? Option.some(createdProject)
              : Option.none(),
          ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        createNamedProject: makePostedOnce<never, ProjectCreateNewResult>()(
          "create",
          (input: ProjectCreateNewInput) =>
            Effect.sync(() => {
              named.push(input.name);
              return {
                projectId: createdProjectId,
                workspaceRoot: createdProject.workspaceRoot,
                commitError: "Git has no name or email on this machine.",
              };
            }),
        ),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-named-project-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
    );
    const handle = (params: Parameters<typeof toolkit.handle<"t3_project_create">>[1]) =>
      toolkit
        .handle("t3_project_create", params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));

    const result = yield* handle({ title: "Pinball Stats" });
    expect(result.at(-1)?.result).toMatchObject({
      id: createdProjectId,
      workspaceRoot: "/projects/pinball-stats",
      commitError: "Git has no name or email on this machine.",
    });
    expect(named).toEqual(["Pinball Stats"]);

    // A path still registers that folder, and never makes a named project.
    yield* handle({ title: "Existing", workspaceRoot: "/work/existing" });
    expect(registered).toEqual(["/work/existing"]);

    // Creating records no model, so the one the agent named is set right after.
    const defaultModelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const chosen = yield* handle({
      title: "Chosen",
      workspaceRoot: "/work/chosen",
      defaultModelSelection,
    });
    expect(chosen.at(-1)?.result).toMatchObject({ defaultModelSelection });

    // Fields this mode cannot apply are rejected, not dropped.
    for (const extra of [
      { scripts: [] },
      { defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5" } },
    ]) {
      const rejected = yield* handle({ title: "Configured", ...extra });
      expect(rejected.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    }
    expect(named).toEqual(["Pinball Stats"]);

    // The first answer was lost. Only a new request should claim a second folder.
    const request = { title: "Replay", clientRequestId: "first" };
    const first = yield* handle(request);
    const again = yield* handle(request);
    expect(again.at(-1)?.result).toEqual(first.at(-1)?.result);
    expect(named).toEqual(["Pinball Stats", "Replay"]);
    yield* handle({ ...request, clientRequestId: "second" });
    expect(named).toEqual(["Pinball Stats", "Replay", "Replay"]);

    // Neither a read after registration nor a second write can undo the create.
    failAfterCreate = "operation";
    const partial = yield* handle({
      title: "Partial",
      workspaceRoot: "/work/partial",
      defaultModelSelection,
    });
    expect.soft(partial.at(-1)?.result).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining(`Created ${registeredId}. Check the default model`),
    });
    failAfterCreate = "refused";
    const modelRefused = yield* handle({
      title: "ModelRefused",
      workspaceRoot: "/work/model-refused",
      defaultModelSelection,
    });
    expect.soft(modelRefused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(
        new RegExp(`Created ${registeredId}.*not found.*t3_project_read`, "i"),
      ),
    });
    failAfterCreate = "operation";
    const vanished = yield* handle({ title: "Vanished" });
    expect.soft(vanished.at(-1)?.result).toMatchObject({
      message: expect.stringContaining(`Created ${createdProjectId}. Could not read it`),
    });
  }),
);

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling:
    | "read-only"
    | "approval-required"
    | "auto-accept-edits"
    | "auto"
    | "full-access";
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly onEnsureScratch?: () => void;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const scratchProjectId = ProjectId.make("project:scratch");
  // "claudeAgent" is the real default instance id for the Claude driver
  // (see `defaultInstanceIdForDriver`), so it resolves as enabled by default
  // under the project-scoped provider instance gate the launch path now runs.
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  let scratchCreated = false;
  const layerDependencies = Layer.mergeAll(
    ServerSettings.layerTest({ defaultModelSelection: modelSelection }),
    NodeCrypto.layer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread: undefined,
      client: {
        sessionId: "session-1",
        label: "Claude Code",
        access: input.runtimeModeCeiling,
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({}),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: modelSelection,
              } as unknown as ProjectRecord)
            : id === scratchProjectId && scratchCreated
              ? Option.some({
                  id,
                  title: "No project",
                  workspaceRoot: "/scratch",
                  defaultModelSelection: null,
                } as unknown as ProjectRecord)
              : Option.none(),
        ),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      ensureScratchProject: Effect.sync(() => {
        input.onEnsureScratch?.();
        scratchCreated = true;
        return { projectId: scratchProjectId };
      }),
    }),
    NodeServices.layer,
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
  return { projectId, scratchProjectId, modelSelection, dependencies: layerDependencies };
};

it.effect(
  "tells a project caller which folder inputs need correcting without exposing internal errors",
  () =>
    Effect.gen(function* () {
      const paths = { workspaceRoot: "/work/project", normalizedWorkspaceRoot: "/work/project" };
      let cause: unknown;
      const dependencies = Layer.merge(
        clientLaunchHarness({ launched: [], runtimeModeCeiling: "full-access" }).dependencies,
        Layer.mock(Project.ProjectService)({
          create: () =>
            Effect.fail(
              new Project.ProjectOperationError({ operation: "normalize-workspace", cause }),
            ),
        }),
      );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const create = () =>
        toolkit
          .handle("t3_project_create", { title: "Example", workspaceRoot: paths.workspaceRoot })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
            Effect.provide(dependencies),
          );

      cause = new WorkspacePaths.WorkspaceRootNotExistsError(paths);
      expect(yield* create()).toMatchObject({
        code: "invalid_request",
        message: "The project folder does not exist.",
      });
      cause = new WorkspacePaths.WorkspaceRootNotDirectoryError(paths);
      expect(yield* create()).toMatchObject({
        code: "invalid_request",
        message: "The project path is not a folder.",
      });
      cause = new Error("internal detail");
      expect(yield* create()).toMatchObject({
        code: "orchestration_error",
        message: expect.not.stringContaining("internal detail"),
      });
    }),
);

it.effect(
  "a client launches at its ceiling, defaults to scratch without projectId, and rejects unknown ids clearly",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, scratchProjectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto-accept-edits",
        launched,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const handle = (params: Parameters<typeof toolkit.handle<"t3_thread_launch">>[1]) =>
        toolkit
          .handle("t3_thread_launch", params)
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const result = yield* handle({ title: "Fix", projectId, message: "Fix the bug" });
      expect(result.at(-1)?.result).toMatchObject({ projectId, modelSelection });
      expect(launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(launched[0]?.initialMessage?.senderThreadId).toBeUndefined();

      const escalated = yield* handle({ title: "Fix", projectId, runtimeMode: "full-access" });
      expect(escalated.at(-1)?.result).toMatchObject({ code: "runtime_mode_escalation_denied" });

      const unknown = yield* handle({
        title: "Fix",
        projectId: ProjectId.make("project:does-not-exist"),
      });
      expect(unknown.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          "Unknown project. Omit projectId to start a chat with no project, or call t3_project_list.",
      });

      const scratchLaunch = yield* handle({ title: "Quick test", message: "Spin up an agent" });
      expect(scratchLaunch.at(-1)?.result).toMatchObject({
        projectId: scratchProjectId,
        modelSelection,
      });
      expect(launched).toHaveLength(2);
      expect(launched[1]?.projectId).toBe(scratchProjectId);
      expect(launched[1]?.runtimeMode).toBe("auto-accept-edits");
      expect(launched[1]?.workspaceStrategy).toEqual({ type: "root" });

      let readOnlyEnsures = 0;
      const readOnlyLaunched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const readOnly = clientLaunchHarness({
        runtimeModeCeiling: "read-only",
        launched: readOnlyLaunched,
        onEnsureScratch: () => {
          readOnlyEnsures += 1;
        },
      });
      const readOnlyToolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(readOnly.dependencies),
          ),
        ),
      );
      const readOnlyDenied = yield* readOnlyToolkit
        .handle("t3_thread_launch", { title: "Denied" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(readOnly.dependencies));
      expect(readOnlyDenied.at(-1)?.result).toMatchObject({ code: "capability_denied" });
      expect(readOnlyEnsures).toBe(0);
      expect(readOnlyLaunched).toHaveLength(0);
    }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" });
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({ projectId });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
    ]);

    // A removed worktree stays listed as prunable until `git worktree prune`;
    // whatever directory is later made at its path is not one of the project's.
    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type === "worktree" && workspaceStrategy.baseRef === "t3/renamed"
          ? Effect.fail(
              new ThreadLaunch.ThreadLaunchBaseRefError({
                projectId,
                projectTitle: "Client target",
                workspaceRoot: "/projects/client-target",
                baseRef: workspaceStrategy.baseRef,
              }),
            )
          : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: false },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created.',
    );
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("refuses to delete the built-in No project", () =>
  Effect.gen(function* () {
    const sourceThreadId = ThreadId.make("source-thread");
    const scratchProjectId = ProjectId.make("project:scratch");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const caller = {
      id: sourceThreadId,
      projectId: scratchProjectId,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      lineage: { rootThreadId: sourceThreadId, parentThreadId: null, relationshipToParent: null },
      activeRunId: "active-run",
      archivedAt: null,
      deletedAt: null,
    } as OrchestrationV2ThreadShell;
    const deleted: Array<ProjectId> = [];
    const layerDependencies = Layer.mergeAll(
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: { threadId: sourceThreadId, providerSessionId: "session", providerInstanceId },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(caller),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(Project.ProjectService)({
        delete: (input) =>
          Effect.sync(() => {
            deleted.push(input.projectId);
          }) as never,
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: (projectId) => Effect.succeed(projectId === scratchProjectId),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratch-delete-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
    );
    const result = yield* toolkit
      .handle("t3_project_delete", { projectId: scratchProjectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
    expect(result.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining('"No project" is the built-in scratch project'),
    });
    expect(deleted).toEqual([]);
  }),
);

it.effect(
  "refuses project mutations and cross-project reads/listings for shared chats while preserving unshared chats",
  () =>
    Effect.gen(function* () {
      const sharedThreadId = ThreadId.make("thread:project-shared");
      const ownProjectId = ProjectId.make("project:own");
      const privateProjectId = ProjectId.make("project:private");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const caller = {
        id: sharedThreadId,
        projectId: ownProjectId,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        lineage: { rootThreadId: sharedThreadId, parentThreadId: null, relationshipToParent: null },
        activeRunId: "active-run",
        archivedAt: null,
        deletedAt: null,
      } as OrchestrationV2ThreadShell;
      const ownProject = {
        id: ownProjectId,
        title: "Own",
        workspaceRoot: "/workspace/own",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-03T00:00:00.000Z",
        updatedAt: "2026-12-03T00:00:00.000Z",
        deletedAt: null,
      } as unknown as ProjectRecord;
      const privateProject = {
        ...ownProject,
        id: privateProjectId,
        title: "Private",
        workspaceRoot: "/workspace/private",
      } as unknown as ProjectRecord;
      let mutations = 0;

      const buildToolkit = (shared: boolean) => {
        const deps = Layer.mergeAll(
          ServerSettings.layerTest(),
          NodeCrypto.layer,
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("environment"),
            requestNamespace: "session",
            thread: { threadId: sharedThreadId, providerSessionId: "session", providerInstanceId },
            client: undefined,
            issuedAt: 0,
            capabilities: new Set(["orchestration" as const]),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed(
                shared ? { ...caller, threadLink: testThreadLink(sharedThreadId) } : caller,
              ),
            mayHaveThreadLink: () => Effect.succeed(shared),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(Project.ProjectService)({
            snapshot: Effect.succeed({ projects: [ownProject, privateProject] } as never),
            getById: (id) =>
              Effect.succeed(
                id === ownProjectId
                  ? Option.some(ownProject)
                  : id === privateProjectId
                    ? Option.some(privateProject)
                    : Option.none(),
              ),
            create: () =>
              Effect.sync(() => {
                mutations += 1;
                return ownProject;
              }),
            update: () =>
              Effect.sync(() => {
                mutations += 1;
                return ownProject;
              }),
            delete: () =>
              Effect.sync(() => {
                mutations += 1;
                return ownProject;
              }),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
            createNamedProject: () =>
              Effect.sync(() => {
                mutations += 1;
                return { projectId: ownProjectId };
              }) as never,
          }),
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
            cloneRepository: () =>
              Effect.sync(() => {
                mutations += 1;
                return { cwd: "/tmp/cloned" };
              }) as never,
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          NodeServices.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-sec14-proj-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        );
        return ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(deps)),
          ),
          Effect.map((toolkit) => ({
            call: <Name extends keyof typeof ProjectToolkit.tools>(
              name: Name,
              params: Parameters<typeof toolkit.handle<Name>>[1],
            ) =>
              toolkit.handle(name, params).pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((chunk) => chunk.at(-1)?.result),
                Effect.provide(deps),
              ),
          })),
        );
      };

      const sharedClient = yield* buildToolkit(true);
      expect(yield* sharedClient.call("t3_project_list", {})).toMatchObject({
        projects: [{ id: ownProjectId }],
      });
      expect(
        yield* sharedClient.call("t3_project_read", { projectId: privateProjectId }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* sharedClient.call("t3_project_read", { projectId: ownProjectId }),
      ).toMatchObject({ id: ownProjectId });
      expect(
        yield* sharedClient.call("t3_project_create", {
          title: "Injected",
          workspaceRoot: "/tmp/injected",
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* sharedClient.call("t3_project_update", {
          projectId: privateProjectId,
          title: "Hijacked",
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* sharedClient.call("t3_project_delete", {
          projectId: privateProjectId,
          force: true,
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* sharedClient.call("t3_project_clone", {
          remoteUrl: "https://example.com/repo.git",
          destinationPath: "/tmp/cloned",
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(mutations).toBe(0);

      // Unshared caller keeps full project visibility and read access.
      const unsharedClient = yield* buildToolkit(false);
      expect(yield* unsharedClient.call("t3_project_list", {})).toMatchObject({
        projects: [{ id: ownProjectId }, { id: privateProjectId }],
      });
      expect(
        yield* unsharedClient.call("t3_project_read", { projectId: privateProjectId }),
      ).toMatchObject({ id: privateProjectId });
    }),
);

it.effect("a clone that takes long says how far it is, and the next call gets its result", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("cloning-thread");
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let clones = 0;
    const deps = Layer.mergeAll(
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: {
          threadId,
          providerSessionId: "session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        mayHaveThreadLink: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(Project.ProjectService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        cloneRepository: (input, options) =>
          Effect.gen(function* () {
            clones += 1;
            yield* (
              options?.onProgress?.({ stage: "receiving", percent: 43, detail: null }) ??
                Effect.void
            );
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
            return { cwd: input.destinationPath, remoteUrl: input.remoteUrl!, repository: null };
          }),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-slow-clone-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* ProjectToolkit;
      const clone = toolkit
        .handle("t3_project_clone", {
          remoteUrl: "https://example.com/big.git",
          destinationPath: "/work/big",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunk) => chunk.at(-1)?.result),
          Effect.provide(deps),
        );
      const first = yield* Effect.forkChild(clone);
      yield* Deferred.await(started);
      yield* TestClock.adjust("50 seconds");
      expect(first.pollUnsafe()).toMatchObject({
        value: { message: expect.stringContaining("Still cloning (receiving objects, 43%)") },
      });
      // Nobody waits while it ends. Asked again, it is not cloned a second time.
      yield* Deferred.succeed(finish, undefined);
      yield* TestClock.adjust("5 minutes");
      expect(yield* clone).toMatchObject({ cwd: "/work/big" });
      expect(clones).toBe(1);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(deps)),
      ),
    );
  }),
);

it.effect("t3_thread_launch skips a hidden environment default model", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-hidden-default");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: ["claude-opus", "claude-sonnet"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    };
    let launchedModel: ModelSelection | undefined;
    const deps = Layer.mergeAll(
      ServerSettings.layerTest({
        defaultModelSelection: { instanceId, model: "claude-opus" },
        providerModelPreferences: {
          [instanceId]: { hiddenModels: ["claude-opus"], modelOrder: [] },
        },
      }),
      NodeCrypto.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "client",
        thread: undefined,
        client: { sessionId: "client", label: "Test", access: "full-access" },
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          launchedModel = input.modelSelection;
          return Effect.succeed({
            threadId: input.threadId,
            projection: {
              thread: { id: input.threadId, projectId, modelSelection: input.modelSelection },
              runs: [],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult);
        },
      }),
      Layer.mock(Project.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            Option.some({
              id,
              title: "Target",
              workspaceRoot: "/projects/target",
              defaultModelSelection: null,
              deletedAt: null,
            } as unknown as ProjectRecord),
          ),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-hidden-default-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(deps)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Hidden default" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
    expect(launchedModel).toEqual({ instanceId, model: "claude-sonnet" });
  }),
);
