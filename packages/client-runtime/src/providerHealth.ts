import { localDateTimeFormatter } from "@t3tools/shared/dayTime";
import {
  activeProviderFailure,
  rememberedAccountFailure,
  type ServerProvider,
  type ServerProviderRecentFailure,
} from "@t3tools/contracts";

const DAY = localDateTimeFormatter(undefined, {
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const TIME = localDateTimeFormatter(undefined, { hour: "numeric", minute: "2-digit" });
const WEEKDAY_TIME = localDateTimeFormatter(undefined, {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
});

const DATE_TIME = localDateTimeFormatter(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
/** Further away than this, a weekday could be this week's or another's. */
const WEEKDAY_WITHIN_MS = 6 * 24 * 60 * 60_000;

/**
 * A reset as its label names it. Claude's own check gives it seconds early ("6:59:58"), which would
 * read as the minute before, and at midnight as the day before.
 */
export const namedReset = (at: number): number => at + 5_000;

/** A time today reads as "5:40 PM", one this week adds the weekday, any other the date. */
export function formatProviderResetTime(iso: string, now: number): string {
  const at = namedReset(Date.parse(iso));
  if (DAY.format(at) === DAY.format(now)) return TIME.format(at);
  return (Math.abs(at - now) < WEEKDAY_WITHIN_MS ? WEEKDAY_TIME : DATE_TIME).format(at);
}

/** One sentence shared by client notices and agent results. */
export function formatOutOfCredit(
  failure: Pick<ServerProviderRecentFailure, "occurredAt" | "message">,
  now: number,
): string {
  return `Out of credit since ${formatProviderResetTime(failure.occurredAt, now)}: ${failure.message}`;
}

export interface ProviderHealthNotice {
  readonly kind: ServerProviderRecentFailure["kind"];
  readonly outOfCredit?: boolean;
  /** One short line: "At its usage limit until 5:40 PM" or "Signed out since 2:57 PM". */
  readonly title: string;
  /** The provider's own words. */
  readonly message: string;
}

/**
 * What a picker or provider row says about a provider whose latest run failed, while it
 * still applies. Null for a healthy provider.
 */
export function providerHealthNotice(
  provider: Pick<ServerProvider, "recentFailure">,
  now: number,
  model?: string,
): ProviderHealthNotice | null {
  // An account failure stays until a run works, past the time a retry is fair.
  const failure =
    activeProviderFailure(provider, now, model) ?? rememberedAccountFailure(provider, model);
  if (!failure) return null;
  if (failure.outOfCredit) {
    return {
      kind: failure.kind,
      outOfCredit: true,
      title: "Out of credit",
      message: formatOutOfCredit(failure, now),
    };
  }
  if (failure.kind === "usage_limit") {
    return {
      kind: failure.kind,
      title: failure.resetAt
        ? `At its usage limit until ${formatProviderResetTime(failure.resetAt, now)}`
        : "At its usage limit",
      message: failure.message,
    };
  }
  const words = failure.keyRefused
    ? "API key refused since"
    : failure.kind === "authentication_error"
      ? "Signed out since"
      : "Last run failed at";
  return {
    kind: failure.kind,
    title: `${words} ${formatProviderResetTime(failure.occurredAt, now)}`,
    message: failure.message,
  };
}

/**
 * The run that found this account signed out, while nothing has worked since: the program's own
 * check can still read "signed in". A refused API key is not one, signing in does not help it.
 */
export function signedOutByRun(
  provider: Pick<ServerProvider, "recentFailure">,
): ServerProviderRecentFailure | null {
  const failure = rememberedAccountFailure(provider);
  return failure?.kind === "authentication_error" && !failure.keyRefused ? failure : null;
}

/** Whether an app can sign this provider in, instead of its own program in a terminal. */
export const providerSignsInHere = (provider: Pick<ServerProvider, "setup">): boolean =>
  provider.setup?.canAuthenticate === true;

/**
 * Why a provider can't run anything now, in one line for a small screen. Null while it may work, so
 * a warning that leaves it usable says nothing.
 */
export function providerProblem(
  provider: Pick<
    ServerProvider,
    | "status"
    | "installed"
    | "auth"
    | "setup"
    | "message"
    | "compatibilityAdvisory"
    | "recentFailure"
  >,
  name: string,
): { readonly text: string; readonly signIn: boolean } | null {
  if (provider.status === "disabled") return null;
  const signedOut = signedOutByRun(provider);
  if (signedOut || provider.auth.status === "unauthenticated") {
    const signIn = providerSignsInHere(provider);
    const text = `${name} is signed out.`;
    return { text: signIn ? text : (signedOut?.message ?? provider.message ?? text), signIn };
  }
  const { compatibilityAdvisory: version } = provider;
  if (version?.status === "broken" && version.message)
    return { text: version.message, signIn: false };
  if (provider.status !== "error") return null;
  return {
    text: provider.message ?? `${name} is ${provider.installed ? "unavailable" : "not installed"}.`,
    signIn: false,
  };
}
