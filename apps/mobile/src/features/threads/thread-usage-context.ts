import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

/** Shows context for the provider conversation this chat will resume. */
export function resolveThreadUsageContext(
  projection: {
    readonly providerTurns: ReadonlyArray<
      Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage">
    >;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ProviderThread, "id" | "contextUsage">
    >;
  },
  activeProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"],
) {
  let latest: OrchestrationV2ProviderTurn["tokenUsage"];
  let latestUpdatedAt = Number.NEGATIVE_INFINITY;
  for (const { providerThreadId, tokenUsage } of projection.providerTurns) {
    if (
      !tokenUsage ||
      (activeProviderThreadId !== null && providerThreadId !== activeProviderThreadId)
    )
      continue;
    const updatedAt = Date.parse(tokenUsage.updatedAt);
    if (!latest || updatedAt >= latestUpdatedAt) {
      latest = tokenUsage;
      latestUpdatedAt = updatedAt;
    }
  }
  return (
    latest ??
    projection.providerThreads.find((thread) => thread.id === activeProviderThreadId)
      ?.contextUsage ??
    null
  );
}
