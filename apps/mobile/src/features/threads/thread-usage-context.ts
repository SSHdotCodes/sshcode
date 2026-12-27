import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { latestProviderTurnTokenUsage } from "@t3tools/shared/orchestrationV2Timeline";

type UsageInput = Parameters<typeof latestProviderTurnTokenUsage>;

/** Shows context for the provider conversation this chat will resume. */
export function resolveThreadUsageContext(
  projection: {
    readonly providerTurns: UsageInput[0];
    readonly attempts?: UsageInput[2];
    readonly runs?: UsageInput[3];
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ProviderThread, "id" | "contextUsage"> &
        Partial<Pick<OrchestrationV2ProviderThread, "nativeThreadRef">>
    >;
  },
  activeProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"],
) {
  const active = projection.providerThreads.find((thread) => thread.id === activeProviderThreadId);
  return (
    latestProviderTurnTokenUsage(
      projection.providerTurns,
      active ?? (activeProviderThreadId === null ? null : { id: activeProviderThreadId }),
      projection.attempts,
      projection.runs,
    ) ??
    active?.contextUsage ??
    null
  );
}
