import type * as Effect from "effect/Effect";
import type { ProviderDriverKind } from "@t3tools/contracts";

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
  /**
   * Latest version reported by the installer that owns the executable.
   * `undefined` means the installer has no channel of its own and the npm
   * registry entry for `packageName` is authoritative; `null` means the
   * installer was asked and did not know.
   */
  readonly latestVersion?: string | null;
  /**
   * Where the installer that owns the executable publishes its newest version
   * as plain text, for installers whose channel trails npm. Used when
   * `latestVersion` is unset.
   */
  readonly latestVersionUrl?: string;
  /** Copyable instructions when this installation cannot be updated in-app. */
  readonly manualUpdateCommand?: string;
  /** Optional installed CLI version for SDK-backed drivers with a separate CLI. */
  readonly installedVersion?: string | null;
  /** Compare native release revisions when the provider does not use plain semver. */
  readonly compareVersions?: (current: string, latest: string) => number;
}

/** Bounded evidence reported only after the owning installer verified this release. */
export const providerSourceChecks = {
  npm: "npm signature, publisher and repo",
  provenance: "npm provenance, publisher and repo",
  digest: "Vendor checksum",
  pypi: "PyPI provenance and checksum",
  commit: "Vendor repository and commit",
  team: "Mac signature and Team ID",
  adhoc: "Mac ad hoc signature",
} as const;
export type ProviderSourceCheck = keyof typeof providerSourceChecks;

/** Checked local installation. Paths and commands come only from the owning
 * installer. The optional stage returns an immutable, separately built launcher.
 * Managed registry installers publish a verified pointer themselves. */
export interface ProviderInstallation {
  readonly key: string;
  readonly root: string;
  readonly entry: string;
  readonly stage?: (
    slot: string,
    version: string,
    signal: AbortSignal,
    previousVersion: string,
  ) => Promise<string>;
  /** Selected by a fresh installer for each rollout. Empty means no evidence. */
  readonly sourceChecks?: () => ReadonlyArray<ProviderSourceCheck>;
  readonly check: (file: string, version: string, signal: AbortSignal) => Promise<void>;
  /**
   * For an installer without `stage`, whose one step downloads, checks and switches: whether what
   * ended it says nothing about the release, so that automatic updates try it again later.
   */
  readonly retryLater?: (error: unknown) => boolean;
  readonly restorePreferences?: (signal: AbortSignal) => Promise<void>;
}

export interface ProviderMaintenanceCommandAction {
  readonly installation?: ProviderInstallation;
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
  /** Only an atomic, side-by-side installer can run with a live chat. */
  readonly allowDuringUse?: boolean;
  /** Long native installations own a bounded build deadline. */
  readonly timeoutMs?: number;
  /**
   * Extra environment for the spawned updater, on top of the server's own.
   * A native updater finds its install through the same variables the
   * provider runs with (e.g. `CODEX_HOME`), so an instance with a custom home
   * must update that home and not the default one.
   */
  readonly env?: NodeJS.ProcessEnv;
  /** Managed installers run inside the same click-only lock and verification flow. */
  readonly run?: Effect.Effect<void, Error>;
}
