import { afterReset, isScopedLimitWindow } from "@t3tools/shared/accountBalance";
import { formatResetsIn, isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import { providerHealthNotice } from "@t3tools/client-runtime/providerHealth";
import {
  activeProviderFailure,
  failureModels,
  isProviderAvailable,
  lastingFailure,
  type ServerProvider,
  type ServerProviderVersionAdvisory,
  type ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";

/**
 * Visual treatment for each server-reported provider status. Centralized so
 * the default-driver card and per-instance cards share the same language.
 */
/** `badge` is the Badge variant the provider editor's header uses for the state. */
export const PROVIDER_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/50",
    badge: "outline",
  },
  error: {
    dot: "bg-destructive",
    badge: "error",
  },
  neutral: {
    dot: "bg-muted-foreground",
    badge: "outline",
  },
  ready: {
    dot: "bg-success",
    badge: "success",
  },
  warning: {
    dot: "bg-warning",
    badge: "warning",
  },
} as const;

export type ProviderStatusKey = keyof typeof PROVIDER_STATUS_STYLES;

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
export function isAntigravitySignInUnchecked(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

/**
 * No answer yet about a provider. A check that ended in an error is an answer, even when the
 * server means to look again; the error it saved last time carries this placeholder message.
 */
export function isProviderCheckPending(provider: ServerProvider): boolean {
  return (
    provider.refreshing === true &&
    provider.auth.status !== "unauthenticated" &&
    !lastingFailure(provider) &&
    (provider.status !== "error" ||
      provider.message === undefined ||
      provider.message === "Refreshing provider status…")
  );
}

/** A ready provider whose last run ended on an account failure asks for attention. */
export function providerStatusKey(provider: ServerProvider | undefined): ProviderStatusKey {
  if (!provider) return "warning";
  if (!isProviderAvailable(provider)) return "error";
  if (!provider.enabled) return "disabled";
  if (provider.status !== "ready" && isProviderCheckPending(provider)) return "neutral";
  if (isAntigravitySignInUnchecked(provider) && !lastingFailure(provider)) return "neutral";
  return provider.status === "ready" && lastingFailure(provider)
    ? "warning"
    : (provider.status as ProviderStatusKey);
}

/**
 * Derive the headline + detail copy shown under a provider's name in the
 * settings page. Prefers `provider.message` for server-supplied detail and
 * falls back to generic phrasing when the server has not yet reported any
 * state — which happens before the first probe or when an instance names a
 * driver this build does not ship. A ready provider without account metadata
 * remains available and does not imply an authentication failure.
 */
export function getProviderSummary(provider: ServerProvider | undefined, now = Date.now()) {
  if (!provider) {
    return {
      headline: "Checking provider status",
      detail: "Waiting for the server to report installation and authentication details.",
    };
  }
  // An account SSHCode could not set up arrives switched off. Only the reason tells it from one
  // the user turned off.
  if (!isProviderAvailable(provider)) {
    return {
      headline: "Unavailable",
      detail:
        provider.unavailableReason ??
        provider.message ??
        "SSHCode could not set up this account. Check its settings.",
    };
  }
  if (!provider.enabled || provider.status === "disabled") {
    return {
      headline: "Disabled",
      detail:
        provider.message ?? "This provider is installed but disabled for new sessions in SSHCode.",
    };
  }
  if (isProviderCheckPending(provider)) {
    return { headline: "Refreshing provider status", detail: null };
  }
  if (!provider.installed) {
    return {
      headline: "Not installed",
      detail: provider.message ?? "SSHCode could not find its program on this computer.",
    };
  }
  if (provider.auth.status === "unauthenticated") {
    const authLabel = provider.auth.label ?? provider.auth.type;
    return {
      headline: authLabel ? `Not signed in · ${authLabel}` : "Not signed in",
      detail: provider.message ?? null,
    };
  }
  // The provider's own check passed, yet its last run ended signed out or out
  // of credit and nothing has worked since: say that instead of "Signed in".
  const lasting = lastingFailure(provider);
  const accountFailure = lasting
    ? providerHealthNotice(provider, now, failureModels(lasting)?.[0])
    : null;
  if (accountFailure) {
    return { headline: accountFailure.title, detail: accountFailure.message };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return { headline: "Installed · Sign-in not checked", detail: provider.message ?? null };
  }
  if (provider.status === "warning") {
    return {
      headline: "Needs attention",
      detail:
        provider.message ?? "The provider is installed, but the server could not fully verify it.",
    };
  }
  if (provider.status === "error") {
    return {
      headline: "Unavailable",
      detail: provider.message ?? "The provider failed its startup checks.",
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = provider.auth.label ?? provider.auth.type;
    return {
      headline: authLabel ? `Signed in · ${authLabel}` : "Signed in",
      // A list of signed-in providers needs the plan, not the same word on every row.
      plan: authLabel?.replace(/ subscription$/i, "") ?? "Signed in",
      detail: provider.message ?? null,
    };
  }
  return {
    headline: "Available",
    detail: provider.message ?? null,
  };
}

/**
 * What a signed-in account can't do right now because a usage limit is used up, or null. Among
 * several limits the one that holds longest counts, and one for the whole account before one for
 * some models. `wholeAccount` tells the two apart.
 */
export function providerLimitNote(
  provider: ServerProvider | undefined,
  now: number,
): { readonly text: string; readonly wholeAccount: boolean } | null {
  if (!provider || provider.auth.status === "unauthenticated") return null;
  const windows = provider.usageLimits?.unavailable ? [] : (provider.usageLimits?.windows ?? []);
  const limited = windows
    .filter((window) => !window.informational)
    // A reading from before the reset describes the last period.
    .map((window) => afterReset(window, now))
    .filter(isUsageWindowLimited)
    .toSorted(
      (left, right) =>
        Number(isScopedLimitWindow(left)) - Number(isScopedLimitWindow(right)) ||
        Date.parse(right.resetsAt ?? "") - Date.parse(left.resetsAt ?? ""),
    )[0];
  if (limited) {
    const resets = formatResetsIn(limited, now);
    return {
      text: `${limited.label} limit reached${resets ? ` · ${resets}` : ""}`,
      wholeAccount: !isScopedLimitWindow(limited),
    };
  }
  // A refusal can come before the next reading, or from a provider that reports no limits.
  const failure = activeProviderFailure(provider, now);
  if (failure?.kind !== "usage_limit") return null;
  const resets =
    failure.resetAt === undefined
      ? null
      : formatResetsIn(
          { id: "", kind: "session", label: "", usedPercent: 100, resetsAt: failure.resetAt },
          now,
        );
  return { text: `Usage limit reached${resets ? ` · ${resets}` : ""}`, wholeAccount: true };
}

/**
 * Normalize a version string for display. Adds the `v` prefix when the
 * driver reported a bare version (e.g. `1.2.3`) so cards render
 * consistently regardless of driver.
 */
export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  // Antigravity reports a release tag such as `agy_acp_server_20260818_01_RC01`.
  // Show the date and candidate so the row title keeps room for the name.
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  // Only bare semver-like versions get a `v` prefix. Other tags are shown as-is.
  return /^\d/.test(version) ? `v${version}` : version;
}

const COMPATIBILITY_TITLES = {
  graceful: "Limited support",
  unsupported: "Unsupported version",
  broken: "Known broken version",
} as const;

/** Compatibility guidance shares the version popover, with safe install actions. */
export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
): {
  readonly title: string;
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  readonly targetVersion: string | null;
} | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    return {
      title: COMPATIBILITY_TITLES[compatibility.status],
      detail:
        compatibility.message ??
        (recommendation ? `Use ${recommendation} for full support.` : "Update for full support."),
      updateCommand:
        targetVersion || latestIsIncompatible ? null : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }

  const label = "Update available";
  const version = advisory.latestVersion;
  const versionLabel = getProviderVersionLabel(version);

  return {
    title: label,
    detail:
      advisory.message ??
      (versionLabel
        ? `${label}: install ${versionLabel}.`
        : `${label}: install the latest provider version.`),
    updateCommand: advisory.updateCommand,
    emphasis: "normal" as const,
    targetVersion: null,
  };
}
