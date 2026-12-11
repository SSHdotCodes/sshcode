import type { EnvironmentId } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

type RefreshProvidersTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly refreshModels: true;
    readonly catalogOnly: true;
    readonly omitProviders: true;
  };
};

/** Pull-to-refresh in the model picker shares any pending discovery. */
export function createProviderCatalogRefreshRunner<Result>(
  refreshProviders: (target: RefreshProvidersTarget) => Promise<Result>,
) {
  const pending = new Map<EnvironmentId, Promise<Result>>();

  return (environmentId: EnvironmentId): Promise<Result> => {
    const active = pending.get(environmentId);
    if (active) return active;
    const request = refreshProviders({
      environmentId,
      input: { refreshModels: true, catalogOnly: true, omitProviders: true },
    }).finally(() => {
      pending.delete(environmentId);
    });
    pending.set(environmentId, request);
    return request;
  };
}

export function providerCatalogRefreshError(
  result: AtomCommandResult<unknown, unknown>,
): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : "Provider discovery failed.";
}
