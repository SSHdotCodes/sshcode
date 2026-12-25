import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  PROVIDER_WAIT_CODE,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { formatWorkDuration } from "@t3tools/shared/orchestrationTiming";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

type ProviderStartItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;

/** A program may stay silent for minutes before its start counts as failed. */
export const SLOW_PROVIDER_START = Duration.seconds(20);

export const providerStartItemId = (runId: OrchestrationV2Run["id"]) =>
  IdAllocator.derive.runSignalTurnItem({ runId, signal: "provider-start" });

const says = (message: string) =>
  makeProviderFailure({ class: "provider_error", message, code: PROVIDER_WAIT_CODE });

/** The row of a run whose agent program takes long to start. The run's failure takes it over. */
export const slowProviderStartItem = (input: {
  readonly run: OrchestrationV2Run;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly now: DateTime.Utc;
}): ProviderStartItem => ({
  id: providerStartItemId(input.run.id),
  threadId: input.run.threadId,
  runId: input.run.id,
  nodeId: input.rootNodeId,
  providerThreadId: input.run.providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: input.ordinal,
  status: "running",
  title: "Starting the provider",
  startedAt: input.startedAt,
  completedAt: null,
  updatedAt: input.now,
  type: "error",
  failure: says("The provider is still starting and has not answered yet."),
});

/** The run's row about a slow start, while that start still goes on. */
export const openProviderStartItem = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: OrchestrationV2Run["id"],
) => {
  const id = providerStartItemId(runId);
  return items.find(
    (item): item is ProviderStartItem =>
      item.id === id && item.type === "error" && item.status === "running",
  );
};

export const endProviderStartItem = (
  item: ProviderStartItem,
  status: "completed" | "interrupted",
  now: DateTime.Utc,
): ProviderStartItem => {
  const took = formatWorkDuration(
    DateTime.toEpochMillis(now) - DateTime.toEpochMillis(item.startedAt ?? now),
  );
  return {
    ...item,
    status,
    title: status === "completed" ? "Provider started" : "Provider had not started",
    failure: says(
      status === "completed"
        ? `The provider started after ${took}.`
        : `The provider had not started after ${took}.`,
    ),
    completedAt: now,
    updatedAt: now,
  };
};
