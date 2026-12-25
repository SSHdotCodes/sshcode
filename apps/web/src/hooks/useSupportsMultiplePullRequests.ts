import type { EnvironmentId } from "@t3tools/contracts";
import { useServerConfigsValue } from "~/state/entities";

export function useSupportsMultiplePullRequests(environmentId: EnvironmentId | null): boolean {
  return useServerConfigsValue(
    (configs) =>
      environmentId !== null &&
      configs.get(environmentId)?.environment.capabilities.threadPullRequests === true,
  );
}
