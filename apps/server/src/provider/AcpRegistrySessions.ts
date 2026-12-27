import {
  AcpRegistryOperationError,
  CommandId,
  ThreadId,
  type AcpRegistrySetProviderInput,
  type AcpRegistrySetProviderResult,
  type AcpRegistryDisableProviderInput,
  type AcpRegistryDisableProviderResult,
  type AcpRegistryImportSessionInput,
  type AcpRegistryImportSessionResult,
  type Project,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

export const importedThreadId = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
}) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: input.driver,
    providerInstanceId: input.instanceId,
    nativeThreadId: input.sessionId,
  });

export class AcpRegistrySessions extends Context.Service<
  AcpRegistrySessions,
  {
    readonly project: (projectId: ProjectId) => Effect.Effect<Project, AcpRegistryOperationError>;
    readonly sessionManager: (instanceId: ProviderInstanceId) => Effect.Effect<
      {
        readonly instance: ProviderInstance;
        readonly manager: NonNullable<ProviderInstance["acpSessionManagement"]>;
      },
      AcpRegistryOperationError
    >;
    readonly setProvider: (
      input: AcpRegistrySetProviderInput,
    ) => Effect.Effect<AcpRegistrySetProviderResult, AcpRegistryOperationError>;
    readonly disableProvider: (
      input: AcpRegistryDisableProviderInput,
    ) => Effect.Effect<AcpRegistryDisableProviderResult, AcpRegistryOperationError>;
    readonly findOwner: (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly sessionId: string;
    }) => Effect.Effect<ThreadId | null, AcpRegistryOperationError>;
    /**
     * Binds a native ACP session to a SSHCode thread and copies its history in. Importing a
     * session whose thread still lacks its history repairs that thread instead.
     */
    readonly importSession: (
      input: AcpRegistryImportSessionInput,
    ) => Effect.Effect<AcpRegistryImportSessionResult, AcpRegistryOperationError>;
  }
>()("t3/provider/AcpRegistrySessions") {}

const make = Effect.gen(function* () {
  const providerSessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projectService = yield* ProjectService.ProjectService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
  const sql = yield* SqlClient.SqlClient;

  const findOwner = Effect.fn("AcpRegistrySessions.findOwner")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionId: string;
  }) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT provider.thread_id
      FROM orchestration_v2_projection_provider_threads AS provider
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
      WHERE provider.driver = ${input.driver}
        AND provider.provider_instance_id = ${input.instanceId}
        AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') = ${input.sessionId}
        AND thread.deleted_at IS NULL
      ORDER BY thread.updated_at DESC
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "SSHCode could not tell which chats use these sessions. Try again.",
            cause,
          }),
      ),
    );
    return rows[0] ? ThreadId.make(rows[0].thread_id) : null;
  });

  const project = Effect.fn("AcpRegistrySessions.project")(function* (projectId: ProjectId) {
    const found = yield* projectService.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "project_not_found",
            message: "This project could not be opened. Try again.",
            cause,
          }),
      ),
    );
    return yield* Option.match(found, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.fail(
          new AcpRegistryOperationError({
            reason: "project_not_found",
            message: "This project is gone. It may have been removed in another window.",
          }),
        ),
    });
  });

  const sessionManager = Effect.fn("AcpRegistrySessions.sessionManager")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* providerInstances.getInstance(instanceId);
    if (instance === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "instance_not_found",
        message: "This account is gone. It may have been removed in another window.",
      });
    }
    if (instance.acpSessionManagement === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "This agent has no list of its sessions.",
      });
    }
    return { instance, manager: instance.acpSessionManagement };
  });

  // An agent can keep using its old endpoint until its process exits. Don't change
  // or disable it if a turn or background job still needs that process.
  const prepareProviderChange = Effect.fn("AcpRegistrySessions.prepareProviderChange")(function* (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceRegistry.ConfiguredProviderInstance,
  ) {
    yield* (
      providerSessionManager.closeIdleInstance?.(instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: "Could not close the agent's idle sessions. Try again.",
              cause,
            }),
        ),
      ) ?? Effect.void
    );
    if ((yield* providerInstances.getInstance(instanceId)) !== instance) {
      return yield* new AcpRegistryOperationError({
        reason: "provider_configuration_failed",
        message: "This account changed. Open its settings again.",
      });
    }
    if (!instance.hasOpenSessions || (yield* instance.hasOpenSessions)) {
      return yield* new AcpRegistryOperationError({
        reason: "provider_configuration_failed",
        message: "Wait for this agent to finish or stop its work, then try again.",
      });
    }
  });

  const setProvider = Effect.fn("AcpRegistrySessions.setProvider")(function* (
    input: AcpRegistrySetProviderInput,
  ) {
    const target = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    if (input.headers !== undefined && Object.keys(input.headers).length > 32) {
      return yield* new AcpRegistryOperationError({
        reason: "provider_configuration_failed",
        message: "Use at most 32 headers.",
      });
    }
    const listed = yield* manager.listProviders(target.workspaceRoot);
    const provider = listed.providers.find(
      (candidate) => candidate.providerId === input.providerId,
    );
    if (provider === undefined || !provider.supported.includes(input.apiType)) {
      return yield* new AcpRegistryOperationError({
        reason: "provider_configuration_failed",
        message: `Provider ${input.providerId} does not support ${input.apiType}.`,
      });
    }
    yield* prepareProviderChange(input.instanceId, instance);
    yield* manager.setProvider({
      cwd: target.workspaceRoot,
      providerId: input.providerId,
      apiType: input.apiType,
      baseUrl: input.baseUrl,
      ...(input.headers === undefined ? {} : { headers: input.headers }),
    });
    yield* providerRegistry.refreshInstance(input.instanceId);
    return { configured: true } as const;
  });

  const disableProvider = Effect.fn("AcpRegistrySessions.disableProvider")(function* (
    input: AcpRegistryDisableProviderInput,
  ) {
    const target = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    const listed = yield* manager.listProviders(target.workspaceRoot);
    const provider = listed.providers.find(
      (candidate) => candidate.providerId === input.providerId,
    );
    if (provider === undefined || provider.required) {
      return yield* new AcpRegistryOperationError({
        reason: "provider_configuration_failed",
        message:
          provider === undefined
            ? `Provider ${input.providerId} was not advertised by the ACP agent.`
            : `Provider ${input.providerId} is required and cannot be disabled.`,
      });
    }
    yield* prepareProviderChange(input.instanceId, instance);
    yield* manager.disableProvider({
      cwd: target.workspaceRoot,
      providerId: input.providerId,
    });
    yield* providerRegistry.refreshInstance(input.instanceId);
    return { disabled: true } as const;
  });

  /** A deleted chat keeps its id, so its session then opens in a chat with the next free one. */
  const openThreadId = Effect.fn("AcpRegistrySessions.openThreadId")(function* (first: ThreadId) {
    for (let chat = 1; ; chat++) {
      const threadId = chat === 1 ? first : ThreadId.make(`${first}:${chat}`);
      const records = yield* Effect.option(threadManagement.getThreadRecords(threadId, []));
      if (Option.isNone(records) || records.value.thread.deletedAt === null) return threadId;
    }
  });

  const importSession = Effect.fn("AcpRegistrySessions.importSession")(function* (
    input: AcpRegistryImportSessionInput,
  ) {
    const { workspaceRoot } = yield* project(input.projectId);
    const { instance } = yield* sessionManager(input.instanceId);
    const providerSnapshot = yield* instance.snapshot.getSnapshot;
    if (
      providerSnapshot.nativeSessions?.canLoad !== true &&
      providerSnapshot.nativeSessions?.canResume !== true
    ) {
      return yield* new AcpRegistryOperationError({
        reason: "session_resume_unsupported",
        message: "This agent cannot continue its saved sessions.",
      });
    }
    const threadId = yield* openThreadId(
      importedThreadId({
        driver: instance.driverKind,
        instanceId: input.instanceId,
        sessionId: input.sessionId,
      }),
    );
    const owner = yield* findOwner({
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    });
    if (owner !== null && owner !== threadId) return { threadId: owner, imported: false } as const;
    const existing = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "SSHCode could not check whether this session is already here. Try again.",
            cause,
          }),
      ),
    );
    if (existing !== null) {
      const repairing = AgentSessionImporter.isNativeHistoryPending({
        historyOrigin: existing.historyOrigin,
        hasRun: existing.latestRunId !== null,
      });
      yield* agentSessionImporter.importNativeHistory({ threadId, workspaceRoot }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "The messages of this session could not be read. Try again.",
              cause,
            }),
        ),
      );
      return { threadId, imported: repairing } as const;
    }

    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === input.instanceId,
    );
    const model =
      provider?.models.find((candidate) => candidate.isDefault)?.slug ??
      provider?.models[0]?.slug ??
      "default";
    const commandId = CommandId.make(yield* randomUuidV4);
    const launched = yield* Effect.result(
      startup.enqueueCommand(
        threadLaunch.launch({
          commandId,
          threadId,
          projectId: input.projectId,
          title: input.title ?? "Imported ACP session",
          modelSelection: { instanceId: input.instanceId, model },
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          importedNativeThread: {
            ref: {
              driver: instance.driverKind,
              nativeId: input.sessionId,
              strength: "strong",
            },
            metadata: {
              itemIdentityVersion: 2,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
            },
          },
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    );
    if (Result.isFailure(launched)) {
      const racedImport = yield* threadManagement.getThreadShell(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "This session could not be opened. Try again.",
              cause,
            }),
        ),
      );
      if (racedImport !== null) return { threadId, imported: false } as const;
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "No chat could be made for this session. Try again.",
        cause: launched.failure,
      });
    }
    // The thread is usable without its history, so a failed read only logs.
    yield* agentSessionImporter.importNativeHistory({ threadId, workspaceRoot }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not import ACP session history", {
          instanceId: input.instanceId,
          sessionId: input.sessionId,
          cause,
        }),
      ),
    );
    return { threadId, imported: true } as const;
  }, coordinator.withSessionMutation);

  return AcpRegistrySessions.of({
    project,
    sessionManager,
    findOwner,
    importSession,
    setProvider,
    disableProvider,
  });
});

export const layer = Layer.effect(AcpRegistrySessions, make);
