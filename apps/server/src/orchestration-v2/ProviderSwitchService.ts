import {
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ProviderSessionId,
  type ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  decideProviderSessionTransition,
  type ProviderSessionTransition,
} from "./ProviderSessionTransitionPolicy.ts";

export interface ProviderSwitchPlanV2 {
  readonly currentInstanceId: ProviderInstanceId;
  readonly instanceChanged: boolean;
  readonly modelChanged: boolean;
  readonly targetProviderThreadId: ProviderThreadId | null;
  readonly releaseProviderSessionIds: ReadonlyArray<ProviderSessionId>;
  readonly transition: ProviderSessionTransition;
}

export class ProviderSwitchPlanError extends Schema.TaggedError<ProviderSwitchPlanError>()(
  "ProviderSwitchPlanError",
  {
    threadId: ThreadId,
    targetProviderInstanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProviderSwitchServiceV2Shape {
  readonly plan: (input: {
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "providerSessions" | "providerThreads"
    > &
      Partial<Pick<OrchestrationV2ThreadProjection, "runs">>;
    readonly targetModelSelection: ModelSelection;
    /** At execution, the active native thread can still belong to the previous selection. */
    readonly currentInstanceId?: ProviderInstanceId | undefined;
  }) => Effect.Effect<ProviderSwitchPlanV2, ProviderSwitchPlanError>;
}

export class ProviderSwitchServiceV2 extends Context.Service<
  ProviderSwitchServiceV2,
  ProviderSwitchServiceV2Shape
>()("t3/orchestration-v2/ProviderSwitchService/ProviderSwitchServiceV2") {}

// Stopped and errored records stay in session history but can no longer be
// restarted or released; only live sessions participate in a transition.
const isLiveProviderSession = (
  session: OrchestrationV2ThreadProjection["providerSessions"][number],
) => session.status !== "stopped" && session.status !== "error";

export const layer: Layer.Layer<
  ProviderSwitchServiceV2,
  never,
  ProviderAdapterRegistry.ProviderAdapterRegistryV2
> = Layer.effect(
  ProviderSwitchServiceV2,
  Effect.gen(function* () {
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    return ProviderSwitchServiceV2.of({
      plan: ({ projection, targetModelSelection, currentInstanceId }) =>
        Effect.gen(function* () {
          const selection = projection.thread.modelSelection;
          // The picker can change several times before the next send. The active
          // thread still belongs to the account that last ran it.
          const active = projection.providerThreads.find(
            (thread) => thread.id === projection.thread.activeProviderThreadId,
          );
          const instanceId =
            currentInstanceId ?? active?.providerInstanceId ?? selection.instanceId;
          // A model picked on a different account never ran on this one.
          const last =
            instanceId === selection.instanceId ? null : latestExecutedRun(projection.runs ?? []);
          const current =
            last?.providerInstanceId === instanceId
              ? last.modelSelection
              : { ...selection, instanceId };
          const instanceChanged = current.instanceId !== targetModelSelection.instanceId;
          const modelChanged = current.model !== targetModelSelection.model;
          const getMetadata = (instanceId: typeof current.instanceId) =>
            adapters.getMetadata !== undefined
              ? adapters.getMetadata(instanceId)
              : adapters.get(instanceId).pipe(
                  Effect.flatMap((adapter) =>
                    adapter.getCapabilities().pipe(
                      Effect.map((capabilities) => ({
                        driver: adapter.driver,
                        continuationKey: `${adapter.driver}:instance:${instanceId}`,
                        enabled: true,
                        capabilities,
                      })),
                    ),
                  ),
                );
          const currentInstance = yield* Effect.option(getMetadata(current.instanceId));
          const targetInstance = yield* Effect.option(getMetadata(targetModelSelection.instanceId));
          const targetAdapter = yield* Effect.option(adapters.get(targetModelSelection.instanceId));
          const currentSessions = projection.providerSessions
            .filter((session) => session.providerInstanceId === current.instanceId)
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            );
          const currentSession = currentSessions.find(isLiveProviderSession);
          // Negotiated capabilities describe the provider, not the dead
          // process; the newest record still reports what the instance
          // supports after its session stops.
          const negotiatedCapabilities =
            currentSession?.capabilities ?? currentSessions[0]?.capabilities;
          // Detaching a process removes its session binding, not its native history.
          const currentProviderThread =
            active?.providerInstanceId === current.instanceId && active.nativeThreadRef !== null
              ? active
              : undefined;
          const selectionTransition =
            current.instanceId === targetModelSelection.instanceId &&
            !modelSelectionsEqual(current, targetModelSelection) &&
            Option.isSome(targetAdapter) &&
            Option.isSome(currentInstance) &&
            (currentSession !== undefined || currentProviderThread !== undefined)
              ? negotiatedCapabilities === undefined
                ? // No session record left to switch in place; the next session starts with it.
                  ({ type: "apply_on_next_turn" } as const)
                : yield* targetAdapter.value.planSelectionTransition({
                    current,
                    target: targetModelSelection,
                    sessionCapabilities: negotiatedCapabilities,
                  })
              : undefined;
          // A selection change keeps the thread where it is. A shared session's cwd is the
          // workspace of whichever thread opened it, not a move of this thread.
          const workspace =
            projection.thread.worktreePath ?? currentSession?.cwd ?? "<unresolved-workspace>";
          const transition =
            Option.isNone(targetInstance) || Option.isNone(targetAdapter)
              ? ({
                  type: "reject",
                  reason: "The target provider instance is unavailable.",
                } as const)
              : decideProviderSessionTransition({
                  current:
                    Option.isNone(currentInstance) ||
                    (!instanceChanged &&
                      currentSession === undefined &&
                      currentProviderThread === undefined)
                      ? null
                      : {
                          driver: currentInstance.value.driver,
                          continuationIdentity: {
                            driverKind: currentInstance.value.driver,
                            continuationKey: currentInstance.value.continuationKey,
                          },
                          modelSelection: current,
                          runtimeMode: projection.thread.runtimeMode,
                          interactionMode: projection.thread.interactionMode,
                          workspace,
                          capabilities:
                            negotiatedCapabilities ?? currentInstance.value.capabilities,
                        },
                  target: {
                    driver: targetInstance.value.driver,
                    continuationIdentity: {
                      driverKind: targetInstance.value.driver,
                      continuationKey: targetInstance.value.continuationKey,
                    },
                    modelSelection: targetModelSelection,
                    runtimeMode: projection.thread.runtimeMode,
                    interactionMode: projection.thread.interactionMode,
                    workspace,
                    capabilities: targetInstance.value.capabilities,
                    available: targetInstance.value.enabled,
                  },
                  ...(selectionTransition === undefined ? {} : { selectionTransition }),
                });
          if (transition.type === "reject") {
            return yield* new ProviderSwitchPlanError({
              threadId: projection.thread.id,
              targetProviderInstanceId: targetModelSelection.instanceId,
              cause: transition.reason,
            });
          }
          const targetProviderThread = projection.providerThreads
            .filter(
              (thread) =>
                thread.appThreadId === projection.thread.id &&
                thread.ownerNodeId === null &&
                thread.providerInstanceId === targetModelSelection.instanceId,
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            )[0];
          const releaseProviderSessionIds = projection.providerSessions
            .filter((session) => {
              if (!isLiveProviderSession(session)) return false;
              if (transition.type === "restart_and_resume") {
                // Other live records may serve pooled or delegated bindings;
                // only the session being replaced is released.
                return session.id === currentSession?.id;
              }
              if (transition.type === "create_with_handoff") {
                return session.providerInstanceId !== targetModelSelection.instanceId;
              }
              return false;
            })
            .map((session) => session.id);
          return {
            currentInstanceId: current.instanceId,
            instanceChanged,
            modelChanged,
            targetProviderThreadId: targetProviderThread?.id ?? null,
            releaseProviderSessionIds,
            transition,
          };
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSwitchPlanError({
                threadId: projection.thread.id,
                targetProviderInstanceId: targetModelSelection.instanceId,
                cause,
              }),
          ),
        ),
    });
  }),
);
