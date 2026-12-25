import { expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const driver = ProviderDriverKind.make("acpRegistry");
const instanceId = ProviderInstanceId.make("acpRegistry_qwen");
const projectId = ProjectId.make("project");
const now = DateTime.makeUnsafe("2026-12-24T10:00:00.000Z");

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const persistence = Layer.mergeAll(stores, EventSink.layer.pipe(Layer.provide(stores)));

const makeSessions = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const projectionError = (threadId: ThreadId) => (cause: unknown) =>
    new Orchestrator.OrchestratorProjectionError({ threadId, cause });
  const launch: ThreadLaunchService.ThreadLaunchService["Service"]["launch"] = (input) =>
    Effect.gen(function* () {
      const threadId = input.threadId!;
      const native = input.importedNativeThread!;
      // As the orchestrator: a deleted chat keeps its id.
      if (Option.isSome(yield* Effect.option(projections.getThread(threadId))))
        return yield* new Orchestrator.OrchestratorThreadAlreadyExistsError({
          commandId: input.commandId,
          threadId,
        });
      const providerThreadId = IdAllocator.deriveProviderThread({
        driver,
        providerInstanceId: instanceId,
        nativeThreadId: native.ref.nativeId!,
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make(`created:${threadId}`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: input.title,
              providerInstanceId: instanceId,
              modelSelection: input.modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThreadId,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          {
            id: EventId.make(`provider-thread:${threadId}`),
            type: "provider-thread.updated",
            threadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: native.ref,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              contextUsage: null,
              nativeMetadata: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      return { threadId } as never;
    }) as never;
  return yield* AcpRegistrySessions.AcpRegistrySessions.pipe(
    Effect.provide(
      AcpRegistrySessions.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            AcpRegistryRuntimeCoordinator.layer,
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome({ workspaceRoot: "/workspace" } as never),
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () =>
                Effect.succeed({
                  driverKind: driver,
                  acpSessionManagement: {},
                  snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
                } as never),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                projections.getThreadShell(id).pipe(Effect.mapError(projectionError(id))),
              getThreadRecords: (id, fields) =>
                projections.getThreadRecords(id, fields).pipe(Effect.mapError(projectionError(id))),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({ launch }),
            Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
              enqueueCommand: (command) => command,
            }),
            Layer.mock(AgentSessionImporter.AgentSessionImporter)({
              importNativeHistory: () => Effect.succeed(0),
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("imports an agent's session again after its chat was deleted", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const sessions = yield* makeSessions;
    const open = sessions.importSession({ instanceId, projectId, sessionId: "native-1" });
    const deleteChat = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const thread = yield* projections.getThread(threadId);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`deleted:${threadId}`),
              type: "thread.deleted",
              threadId,
              occurredAt: now,
              payload: { ...thread, deletedAt: now },
            },
          ],
        });
      });

    const first = yield* open;
    expect(first.imported).toBe(true);
    yield* deleteChat(first.threadId);

    const second = yield* open;
    expect(second.imported).toBe(true);
    expect(second.threadId).not.toBe(first.threadId);
    expect((yield* projections.getThread(second.threadId)).deletedAt).toBeNull();
    // From then on it is an imported chat like any other: found by its session, not made twice.
    expect(yield* sessions.findOwner({ driver, instanceId, sessionId: "native-1" })).toBe(
      second.threadId,
    );
    expect((yield* open).threadId).toBe(second.threadId);

    yield* deleteChat(second.threadId);
    const third = yield* open;
    expect(new Set([first.threadId, second.threadId, third.threadId]).size).toBe(3);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);
