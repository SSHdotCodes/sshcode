import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type { ServerProviderUsageLimits } from "@t3tools/contracts";

import type { StoredClaudeLogin } from "../claudeLoginExpiry.ts";

/**
 * Which credential a Claude instance's new processes use. The regular
 * `claude auth login` comes first: only it can read usage and load claude.ai
 * connectors. A long-lived token saved as CLAUDE_CODE_OAUTH_TOKEN (from
 * `claude setup-token`) can only send messages, so it waits as the fallback
 * for when the login stops working (SignInRecoveryWorker switches). Claude
 * Code prefers the token whenever it is set, so the token stays out of every
 * process until then.
 *
 * Signing in again writes a fresh login with a new expiry; that is how the
 * instance notices it can go back, without spending any usage on a check.
 * Where no login is stored at all (a remote machine that gets only the token,
 * so it never refreshes the Mac's login out from under it), the token is used
 * from the first process on.
 *
 * Processes keep the credential they started with; switching affects the
 * next ones. The choice lives with the instance, so a restart or a settings
 * change starts on the login again.
 */
export interface ClaudeLoginFallback {
  readonly usingToken: Effect.Effect<boolean>;
  /** The environment new Claude processes start with. */
  readonly environment: (base: NodeJS.ProcessEnv) => Effect.Effect<NodeJS.ProcessEnv>;
  /** Switches new processes to the token. False when it was already in use. */
  readonly useToken: Effect.Effect<boolean>;
  readonly useLogin: Effect.Effect<void>;
  /** Whether a new login was stored since the switch to the token. */
  readonly loginRenewed: Effect.Effect<boolean>;
}

export const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

export type ClaudePlanUsage = Pick<
  SDKControlGetUsageResponse,
  "rate_limits_available" | "rate_limits"
>;

/** A key, a setup token or cloud credentials bypass the stored subscription login. */
export function usesClaudeLogin(environment: NodeJS.ProcessEnv): boolean {
  return (
    !environment[CLAUDE_TOKEN_ENV]?.trim() &&
    !environment.ANTHROPIC_API_KEY?.trim() &&
    !environment.ANTHROPIC_AUTH_TOKEN?.trim() &&
    environment.CLAUDE_CODE_USE_BEDROCK !== "1" &&
    environment.CLAUDE_CODE_USE_VERTEX !== "1" &&
    environment.CLAUDE_CODE_USE_FOUNDRY !== "1"
  );
}

/** An API key, external auth token, cloud backend or custom endpoint has no Claude plan limits. */
export function hasExternalClaudeAuth(environment: NodeJS.ProcessEnv): boolean {
  return Boolean(
    environment.ANTHROPIC_API_KEY?.trim() ||
    environment.ANTHROPIC_AUTH_TOKEN?.trim() ||
    environment.CLAUDE_CODE_USE_BEDROCK === "1" ||
    environment.CLAUDE_CODE_USE_VERTEX === "1" ||
    environment.CLAUDE_CODE_USE_FOUNDRY === "1" ||
    environment.ANTHROPIC_BASE_URL?.trim(),
  );
}

/**
 * Only a response from the plan endpoint can supersede a missing login.
 * Claude can return cached windows, but the SDK documents that model_scoped
 * (even an empty array) comes only from the endpoint itself.
 */
export function hasFreshClaudePlanUsage(usage: ClaudePlanUsage | undefined): boolean {
  return usage?.rate_limits_available === true && Array.isArray(usage.rate_limits?.model_scoped);
}

/** The environment without the token, and the token itself when one is set. */
export function splitClaudeToken(environment: NodeJS.ProcessEnv): {
  readonly environment: NodeJS.ProcessEnv;
  readonly token: string | undefined;
} {
  const { [CLAUDE_TOKEN_ENV]: token, ...rest } = environment;
  // Pasted tokens can carry a terminal's line breaks.
  const cleaned = token?.replace(/\s+/g, "");
  return { environment: rest, token: cleaned === "" ? undefined : cleaned };
}

/** `readLogin` reads the stored login (claudeLoginExpiry.ts), unset when there is none. */
export const makeClaudeLoginFallback = (
  token: string,
  readLogin: Effect.Effect<StoredClaudeLogin | undefined>,
  awaitRenewal: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    type State =
      | { readonly usingToken: false }
      | { readonly usingToken: true; readonly loginAtSwitch: number | undefined };
    // Launches and the recovery worker can all ask first. Share the initial
    // keychain read and don't freeze a mid-renewal absence into the instance.
    const initialLogin = yield* Effect.cached(awaitRenewal.pipe(Effect.andThen(readLogin)));
    const state = yield* Ref.make<State | undefined>(undefined);
    const current = Effect.gen(function* () {
      const known = yield* Ref.get(state);
      if (known !== undefined) return known;
      const initial: State =
        (yield* initialLogin) === undefined
          ? { usingToken: true, loginAtSwitch: undefined }
          : { usingToken: false };
      return yield* Ref.modify(state, (now) => [now ?? initial, now ?? initial] as const);
    });
    return {
      usingToken: current.pipe(Effect.map((now) => now.usingToken)),
      environment: (base) =>
        Effect.gen(function* () {
          // The initial read already waits. A known login may switch to its
          // fallback during a later probe, so choose after the wait.
          if ((yield* Ref.get(state))?.usingToken === false) yield* awaitRenewal;
          return (yield* current).usingToken ? { ...base, [CLAUDE_TOKEN_ENV]: token } : base;
        }),
      useToken: Effect.gen(function* () {
        if ((yield* current).usingToken) return false;
        const loginAtSwitch = (yield* readLogin)?.expiresAt;
        return yield* Ref.modify(state, (now) =>
          now?.usingToken
            ? ([false, now] as const)
            : ([true, { usingToken: true, loginAtSwitch }] as const),
        );
      }),
      useLogin: Ref.set(state, { usingToken: false }),
      loginRenewed: Effect.gen(function* () {
        const now = yield* current;
        if (!now.usingToken) return false;
        const expiry = (yield* readLogin)?.expiresAt;
        return expiry !== undefined && expiry !== now.loginAtSwitch;
      }),
    } satisfies ClaudeLoginFallback;
  });

/**
 * The limits an instance publishes while its new processes run on the saved token: the
 * status check still reads them with the login, which no longer works, and the token
 * cannot read them at all.
 */
export function limitsOnSavedToken(
  limits: ServerProviderUsageLimits | undefined,
  signInCommand: string,
): ServerProviderUsageLimits | undefined {
  if (limits?.unavailable?.reason !== "probeFailed") return limits;
  return {
    ...limits,
    unavailable: {
      reason: "probeFailed",
      message: `Its login is signed out, so it runs on its saved token. Run \`${signInCommand}\` to read limits again.`,
    },
  };
}
