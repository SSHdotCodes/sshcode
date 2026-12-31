import { useAccountName } from "../../hooks/useAccountName";
import {
  activeProviderFailure,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { formatProviderResetTime, signedOutByRun } from "@t3tools/client-runtime/providerHealth";
import { expiredPlanNotice } from "./expiredPlanNotice";
import { memo } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { useNowMinute } from "../../hooks/useNowMinute";
import { ExpandableText } from "../settings/ExpandableText";
import { isAntigravitySignInUnchecked, isProviderCheckPending } from "../settings/providerStatus";

/** Unsupported and broken versions fail mid-turn, so they warn even when ready. */
function getIncompatibleVersion(status: ServerProvider) {
  const compatibility = status.compatibilityAdvisory;
  if (status.status === "error" && status.auth.status === "unauthenticated") return null;
  return compatibility?.status === "broken" ||
    (status.status === "ready" && compatibility?.status === "unsupported")
    ? compatibility
    : null;
}

/**
 * A usage limit a run hit, while it lasts. Not shown in a chat already showing its own
 * failure: there the chat's limit notice says it with the resume controls.
 */
function getUsageLimitHit(
  status: ServerProvider,
  showRecentFailure: boolean,
  now: number,
  model?: string,
) {
  if (status.status !== "ready") return null;
  const failure = activeProviderFailure(status, now, model);
  if (failure?.outOfCredit) return failure;
  if (!showRecentFailure) return null;
  return failure?.kind === "usage_limit" ? failure : null;
}

/**
 * A sign-out the program's own check has not noticed. A chat that shows it as its own failure
 * gets this too when there is a page to sign in on: its row has no way there.
 */
function getSignedOut(status: ServerProvider, showRecentFailure: boolean) {
  return status.status === "ready" && (showRecentFailure || hasProviderSetup(status))
    ? signedOutByRun(status)
    : null;
}

export function getProviderStatusBannerKey(
  status: ServerProvider | null,
  options: {
    readonly showRecentFailure?: boolean;
    readonly model?: string | undefined;
    readonly now?: number;
  } = {},
): string | null {
  if (!status || status.status === "disabled") return null;
  const limitHit = getUsageLimitHit(
    status,
    options.showRecentFailure ?? false,
    options.now ?? Date.now(),
    options.model,
  );
  const incompatible = getIncompatibleVersion(status);
  if (incompatible) {
    return [
      status.instanceId,
      incompatible.status,
      status.version ?? "",
      incompatible.message ?? "",
    ].join("\u0000");
  }
  if (limitHit) {
    return [status.instanceId, "usage_limit", limitHit.occurredAt].join("\u0000");
  }
  const signedOut = getSignedOut(status, options.showRecentFailure ?? false);
  if (signedOut) return [status.instanceId, "signed_out", signedOut.occurredAt].join("\u0000");
  // The first snapshot reports installed: false until the program answers.
  if (status.status === "ready" || isProviderCheckPending(status)) return null;
  if (isAntigravitySignInUnchecked(status)) return null;
  return [status.instanceId, status.status, status.auth.status, status.message ?? ""].join(
    "\u0000",
  );
}

export function shouldShowProviderStatusBanner(
  status: ServerProvider | null,
  dismissedBannerKey: string | null,
  options: {
    readonly showRecentFailure?: boolean;
    readonly model?: string | undefined;
    readonly now?: number;
  } = {},
): boolean {
  const bannerKey = getProviderStatusBannerKey(status, options);
  return bannerKey !== null && bannerKey !== dismissedBannerKey;
}

export function hasProviderSetup(status: ServerProvider): boolean {
  return (
    status.driver === "antigravity" ||
    status.setup?.canAuthenticate === true ||
    status.setup?.canInstall === true
  );
}

/** Broken-version guidance takes precedence over startup failures it can cause. */
export function getProviderStatusMessage(status: ServerProvider): string {
  if (
    status.auth.status !== "unauthenticated" &&
    status.compatibilityAdvisory?.status === "broken" &&
    status.compatibilityAdvisory.message
  ) {
    return status.compatibilityAdvisory.message;
  }
  if (status.message) return status.message;
  if (!status.installed && hasProviderSetup(status)) {
    return `Open provider setup to install ${formatProviderDriverKindLabel(status.driver)} on this computer.`;
  }
  if (status.auth.status === "unauthenticated") {
    if (hasProviderSetup(status)) {
      return status.driver === "antigravity"
        ? "Open provider setup to sign in with Google."
        : "Open provider setup to sign in.";
    }
    return "Sign in with its own program in a terminal on that computer.";
  }
  return status.status === "ready"
    ? "It offers no models right now."
    : status.status === "error"
      ? "It did not start. Check it in Settings › Providers."
      : "It answered its last check only in part. Check it in Settings › Providers.";
}

export const ProviderStatusBanner = memo(function ProviderStatusBanner({
  onDismiss,
  onOpenProviderSetup,
  showRecentFailure = false,
  model,
  setUpInWelcome = false,
  status,
}: {
  onDismiss: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  /** The welcome steps install or sign in this account, so the banner links there. */
  setUpInWelcome?: boolean;
  /** Also warn about a usage limit a run hit (see `getUsageLimitHit`). */
  showRecentFailure?: boolean;
  model?: string | undefined;
  status: ServerProvider | null;
}) {
  const accountName = useAccountName();
  const now = Date.parse(`${useNowMinute()}Z`);
  if (!status || getProviderStatusBannerKey(status, { showRecentFailure, model, now }) === null) {
    return null;
  }

  const providerName = accountName(
    status.instanceId,
    status.displayName?.trim() || formatProviderDriverKindLabel(status.driver),
    status.driver,
  );
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const setupLabel = !setUpInWelcome
    ? "Open provider setup"
    : status.installed
      ? "Sign in"
      : "Install";
  const incompatible = getIncompatibleVersion(status);
  const limitHit = incompatible ? null : getUsageLimitHit(status, showRecentFailure, now, model);
  const signedOut = incompatible || limitHit ? null : getSignedOut(status, showRecentFailure);
  const title = limitHit?.outOfCredit
    ? (expiredPlanNotice(limitHit.message) ??
      `Out of credit since ${formatProviderResetTime(limitHit.occurredAt, now)}`)
    : isUnauthenticated || signedOut
      ? `${providerName} is signed out`
      : incompatible
        ? `${providerName} ${status.version ?? ""} ${incompatible.status === "broken" ? "does not work with SSHCode" : "is not supported"}`
        : limitHit
          ? limitHit.resetAt
            ? `${providerName} is at its usage limit until ${formatProviderResetTime(limitHit.resetAt, now)}`
            : `${providerName} is at its usage limit`
          : !status.installed
            ? `${providerName} is not set up yet`
            : status.status === "warning"
              ? `${providerName} may not work`
              : `${providerName} is not working`;
  const message =
    incompatible?.message ??
    limitHit?.message ??
    signedOut?.message.replace(/^Signed out\. /u, "") ??
    getProviderStatusMessage(status);
  const isWarning =
    incompatible?.status !== "broken" &&
    (status.status === "warning" || incompatible !== null || limitHit !== null);

  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <Alert
        variant={isWarning ? "warning" : "error"}
        role={incompatible && incompatible.status !== "broken" ? "status" : "alert"}
        surface="glass"
        controlAlignment="first-line"
      >
        <InfoIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>
          <ExpandableText text={message} className="select-text" />
          {onOpenProviderSetup && (setUpInWelcome || hasProviderSetup(status)) ? (
            <InlineButton onClick={() => onOpenProviderSetup(status.instanceId)}>
              {setupLabel}
            </InlineButton>
          ) : null}
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={`Dismiss ${providerName} provider ${status.status}`}
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
});
