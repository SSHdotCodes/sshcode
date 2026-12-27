import type { ProviderUsageLimitsUpdate, ServerProvider } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "./maintenance.ts";

export interface ManagedServerProvider {
  /**
   * Ownership-derived update capabilities. Cached between reads; pass
   * `{ fresh: true }` before executing an update so it never trusts a
   * resolution older than the click.
   */
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  /** Notify existing listeners after an account label or badge changes without a new probe. */
  readonly republish?: Effect.Effect<void>;
  readonly refresh: Effect.Effect<ServerProvider>;
  /**
   * Background refresh that preserves periodic unchanged-check backoff.
   * Falls back to `refresh` when a provider does not implement it.
   */
  readonly refreshBackground?: Effect.Effect<ServerProvider>;
  /**
   * Refresh only usage limits when the provider reads them separately from its
   * main health probe, awaiting the reading without restarting enrichment.
   */
  readonly refreshUsageLimits?: Effect.Effect<ServerProvider>;
  /** Mark any in-flight refresh stale so the next refresh does not coalesce with it. */
  readonly invalidate?: Effect.Effect<void>;
  /** Recheck rate-limited usage on an explicit refresh of the limits view. */
  readonly refreshUsage?: Effect.Effect<void>;
  readonly streamChanges: Stream.Stream<ServerProvider>;
  /**
   * Fold a runtime rate-limit update into the published snapshot without
   * waiting for the next status probe. Sparse: windows merge by id and an
   * update with no usable window leaves the snapshot untouched.
   */
  readonly applyUsageLimits: (
    update: ProviderUsageLimitsUpdate & { readonly checkedAt: string },
  ) => Effect.Effect<void>;
}
