import type {
  AuthBrowserSessionResult,
  AuthClientMetadata,
  AuthEnvironmentScope,
  AuthGrantScope,
  AuthPairingCredentialResult,
  ServerAuthSessionMethod,
  AuthSessionId,
  AuthSessionState,
} from "@t3tools/contracts";
import { EnvironmentHttpCommonError, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import type { EnvironmentHttpCommonError as EnvironmentHttpCommonErrorType } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClientError } from "effect/http";

import {
  getPairingTokenFromUrl,
  stripPairingTokenFromUrl as stripPairingTokenUrl,
} from "../../pairingUrl";

import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { PrimaryEnvironmentHttpClient } from "./httpClient";
import { runPrimaryHttp } from "../../lib/runtime";
import { readDesktopPrimaryBearerToken } from "./desktopAuth";
import {
  isLoopbackHostname,
  readPrimaryEnvironmentTarget,
  resolvePrimaryEnvironmentHttpUrl,
} from "./target";

const PrimaryEnvironmentRequestOperation = Schema.Literals([
  "fetch-session-state",
  "exchange-bootstrap-credential",
  "fetch-environment-descriptor",
  "create-pairing-credential",
  "list-pairing-links",
  "revoke-pairing-link",
  "list-client-sessions",
  "revoke-client-session",
  "revoke-other-client-sessions",
]);
type PrimaryEnvironmentRequestOperation = typeof PrimaryEnvironmentRequestOperation.Type;

export class PrimaryEnvironmentRequestError extends Schema.TaggedError<PrimaryEnvironmentRequestError>()(
  "PrimaryEnvironmentRequestError",
  {
    operation: PrimaryEnvironmentRequestOperation,
    status: Schema.Number,
    pairingLinkId: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  static fromCause(input: {
    readonly operation: PrimaryEnvironmentRequestOperation;
    readonly cause: unknown;
    readonly pairingLinkId?: string;
    readonly sessionId?: string;
  }): PrimaryEnvironmentRequestError {
    const status = readHttpApiStatus(input.cause) ?? 500;
    return new PrimaryEnvironmentRequestError({
      operation: input.operation,
      status,
      ...(input.pairingLinkId !== undefined ? { pairingLinkId: input.pairingLinkId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      cause: input.cause,
    });
  }

  override get message(): string {
    if (this.status === 401 || this.status === 403)
      return "This browser may not do that here. Open a new pairing link from this computer.";
    if (this.status === 429) return "That was too many tries. Wait a minute, then try again.";
    return "This computer did not answer. Check that SSHCode runs there, then try again.";
  }
}

const isPrimaryEnvironmentRequestError = Schema.is(PrimaryEnvironmentRequestError);

export class PrimaryEnvironmentPairingCredentialRejectedError extends Schema.TaggedError<PrimaryEnvironmentPairingCredentialRejectedError>()(
  "PrimaryEnvironmentPairingCredentialRejectedError",
  {
    providedLength: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "This link does not work any more. Each one works once and for a short time: run `t3 pair` on the computer for a new one.";
  }
}

export const isPrimaryEnvironmentPairingCredentialRejectedError = Schema.is(
  PrimaryEnvironmentPairingCredentialRejectedError,
);

export class PrimaryEnvironmentAuthSessionTimeoutError extends Schema.TaggedError<PrimaryEnvironmentAuthSessionTimeoutError>()(
  "PrimaryEnvironmentAuthSessionTimeoutError",
  {
    timeoutMs: Schema.Number,
    elapsedMs: Schema.Number,
  },
) {
  override get message(): string {
    return "This computer did not confirm the sign-in in time. Reload the page to try again.";
  }
}

export class PrimaryEnvironmentPairingCredentialRequiredError extends Schema.TaggedError<PrimaryEnvironmentPairingCredentialRequiredError>()(
  "PrimaryEnvironmentPairingCredentialRequiredError",
  {
    providedLength: Schema.Number,
  },
) {
  override get message(): string {
    return "Enter a pairing token to continue.";
  }
}

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);

export interface ServerPairingLinkRecord {
  readonly id: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface ServerClientSessionRecord {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt: string | null;
  readonly connected: boolean;
  readonly current: boolean;
}

export interface PendingUrlPairingState {
  readonly token: string;
  readonly alreadyAuthenticated: boolean;
  readonly autoSubmit: boolean;
}

export type ServerAuthGateState =
  | { status: "authenticated" }
  | {
      status: "requires-auth";
      auth: AuthSessionState["auth"];
      errorMessage?: string;
      urlPairing?: PendingUrlPairingState;
    };

interface PendingUrlPairing {
  readonly token: string;
  readonly fromPairRoute: boolean;
  readonly reachedPairRoute: boolean;
}

let bootstrapPromise: Promise<ServerAuthGateState> | null = null;
let resolvedAuthenticatedGateState: ServerAuthGateState | null = null;
let pendingUrlPairing: PendingUrlPairing | null = null;
let pendingUrlPairingPromise: Promise<ServerAuthGateState> | null = null;
const AUTH_SESSION_ESTABLISH_TIMEOUT_MS = 2_000;
const AUTH_SESSION_ESTABLISH_STEP_MS = 100;

function isPairPathname(pathname: string): boolean {
  return pathname.replace(/\/+$/, "") === "/pair";
}

/** Discards a URL pairing token after the user chooses to keep their current sign-in. */
export function dismissPendingPairingToken(): void {
  pendingUrlPairing = null;
  pendingUrlPairingPromise = null;
}

export function peekPairingTokenFromUrl(): string | null {
  return getPairingTokenFromUrl(new URL(window.location.href));
}

export function stripPairingTokenFromUrl() {
  const url = new URL(window.location.href);
  const next = stripPairingTokenUrl(url);
  if (next.toString() === url.toString()) {
    return;
  }
  window.history.replaceState({}, document.title, next.toString());
}

export function takePairingTokenFromUrl(): string | null {
  const token = peekPairingTokenFromUrl();
  if (!token) {
    return null;
  }
  stripPairingTokenFromUrl();
  return token;
}

function getDesktopPrimaryBootstrap() {
  const bootstraps = window.desktopBridge?.getLocalEnvironmentBootstraps?.() ?? [];
  return bootstraps.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID) ?? null;
}

function hasDesktopPrimaryBootstrap(): boolean {
  return getDesktopPrimaryBootstrap() !== null;
}

function canUseDesktopPrimaryToken(): boolean {
  if (typeof window === "undefined" || !window.desktopBridge || isLocalEnvironmentDisabled()) {
    return false;
  }
  if (typeof window.desktopBridge.getLocalEnvironmentBootstraps === "function") {
    try {
      return (
        hasDesktopPrimaryBootstrap() && readPrimaryEnvironmentTarget()?.source === "desktop-managed"
      );
    } catch {
      return false;
    }
  }
  try {
    return isLoopbackHostname(new URL(resolvePrimaryEnvironmentHttpUrl("/")).hostname);
  } catch {
    return false;
  }
}

function getDesktopBootstrapCredential(): string | null {
  // Both backends share the same bootstrap token (DesktopBackendConfiguration
  // mints one tokenRef and feeds it to both resolvers), so picking the
  // primary entry is fine even when the WSL backend is also registered.
  const primary = getDesktopPrimaryBootstrap();
  return typeof primary?.bootstrapToken === "string" && primary.bootstrapToken.length > 0
    ? primary.bootstrapToken
    : null;
}

// Wait until main has verified that its own child owns the backend port and
// released the bootstrap token, so an early renderer never talks to a rogue
// local listener on that port.
async function waitForDesktopBootstrapCredential(): Promise<string | null> {
  const existing = getDesktopBootstrapCredential();
  if (existing !== null) return existing;
  const subscribe = window.desktopBridge?.onLocalEnvironmentBootstrapsChanged;
  if (!subscribe || !hasDesktopPrimaryBootstrap()) return null;

  let startedAt = Date.now();
  while (true) {
    const current = getDesktopBootstrapCredential();
    if (current !== null) return current;
    const remainingMs = DESKTOP_BOOTSTRAP_RETRY_TIMEOUT_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      const trouble = await window.desktopBridge?.getServerTrouble?.().catch(() => null);
      if (!trouble) return null;
      startedAt = Date.now();
      continue;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const unsubscribe = subscribe(() => {
        if (getDesktopBootstrapCredential() !== null) finish();
      });
      const timer = setTimeout(finish, Math.min(remainingMs, BOOTSTRAP_RETRY_MAX_STEP_MS));
      if (getDesktopBootstrapCredential() !== null) finish();
    });
  }
}

const askSessionState = (): Promise<AuthSessionState> =>
  runPrimaryHttp(
    PrimaryEnvironmentHttpClient.pipe(
      Effect.flatMap((client) => client.auth.session({ headers: {} })),
    ),
  );

const SIGN_IN_CHECK_LIMIT_MS = 3_000;
let connectedDesktopToken: string | null = null;

/**
 * The desktop app's token to connect to its own server with. Another device can sign the app out,
 * which ends its connection. The app then signs in again, as it does at every start, and not only
 * after a restart. So a token that has connected before is checked first.
 */
export async function desktopTokenToConnect(): Promise<string | null> {
  if (!canUseDesktopPrimaryToken()) return null;
  const token = await readDesktopPrimaryBearerToken();
  if (token !== null && token === connectedDesktopToken) {
    // A server that is down or slow to answer is for the connection itself to report.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refused = await Promise.race([
      askSessionState().then(
        (session) => !session.authenticated,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(resolve, SIGN_IN_CHECK_LIMIT_MS, false);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (refused && window.desktopBridge)
      return (connectedDesktopToken =
        await window.desktopBridge.getLocalEnvironmentBearerToken(token));
  }
  return (connectedDesktopToken = token);
}

export async function fetchSessionState(): Promise<AuthSessionState> {
  return retryTransientBootstrap(async () => {
    try {
      return await askSessionState();
    } catch (error) {
      throw PrimaryEnvironmentRequestError.fromCause({
        operation: "fetch-session-state",
        cause: error,
      });
    }
  });
}

function readHttpApiStatus(error: unknown): number | null {
  if (isEnvironmentHttpCommonError(error)) {
    return readEnvironmentHttpErrorStatus(error);
  }
  return HttpClientError.isHttpClientError(error) && error.response !== undefined
    ? error.response.status
    : null;
}

function readEnvironmentHttpErrorStatus(error: EnvironmentHttpCommonErrorType): number {
  switch (error._tag) {
    case "EnvironmentRequestInvalidError":
      return 400;
    case "EnvironmentAuthInvalidError":
      return 401;
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
      return 403;
    case "EnvironmentResourceNotFoundError":
      return 404;
    case "EnvironmentInternalError":
      return 500;
  }
}

async function exchangeBootstrapCredential(credential: string): Promise<AuthBrowserSessionResult> {
  return retryTransientBootstrap(async () => {
    try {
      return await runPrimaryHttp(
        PrimaryEnvironmentHttpClient.pipe(
          Effect.flatMap((client) => client.auth.browserSession({ payload: { credential } })),
        ),
      );
    } catch (error) {
      if (
        isEnvironmentHttpCommonError(error) &&
        error._tag === "EnvironmentAuthInvalidError" &&
        error.reason === "invalid_credential"
      ) {
        throw new PrimaryEnvironmentPairingCredentialRejectedError({
          providedLength: credential.length,
          cause: error,
        });
      }
      throw PrimaryEnvironmentRequestError.fromCause({
        operation: "exchange-bootstrap-credential",
        cause: error,
      });
    }
  });
}

async function waitForAuthenticatedSessionAfterBootstrap(): Promise<AuthSessionState> {
  const startedAt = Date.now();

  while (true) {
    const session = await fetchSessionState();
    if (session.authenticated) {
      return session;
    }

    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= AUTH_SESSION_ESTABLISH_TIMEOUT_MS) {
      throw new PrimaryEnvironmentAuthSessionTimeoutError({
        timeoutMs: AUTH_SESSION_ESTABLISH_TIMEOUT_MS,
        elapsedMs,
      });
    }

    await waitForBootstrapRetry(AUTH_SESSION_ESTABLISH_STEP_MS);
  }
}

const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);
const BOOTSTRAP_RETRY_TIMEOUT_MS = 15_000;
// The Mac app opens while its own server starts, which can take longer.
const DESKTOP_BOOTSTRAP_RETRY_TIMEOUT_MS = 60_000;
const BOOTSTRAP_RETRY_INITIAL_STEP_MS = 50;
const BOOTSTRAP_RETRY_MAX_STEP_MS = 500;

export async function retryTransientBootstrap<T>(operation: () => Promise<T>): Promise<T> {
  let startedAt = Date.now();
  const timeoutMs = hasDesktopPrimaryBootstrap()
    ? DESKTOP_BOOTSTRAP_RETRY_TIMEOUT_MS
    : BOOTSTRAP_RETRY_TIMEOUT_MS;
  let nextDelayMs = BOOTSTRAP_RETRY_INITIAL_STEP_MS;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientBootstrapError(error)) {
        throw error;
      }

      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        // The app says what is wrong with its server and keeps starting it, so the page waits.
        const trouble = await window.desktopBridge?.getServerTrouble?.().catch(() => null);
        if (!trouble) throw error;
        startedAt = Date.now();
        continue;
      }

      await waitForBootstrapRetry(Math.min(nextDelayMs, remainingMs));
      nextDelayMs = Math.min(nextDelayMs * 2, BOOTSTRAP_RETRY_MAX_STEP_MS);
    }
  }
}

function waitForBootstrapRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isTransientBootstrapError(error: unknown): boolean {
  if (isPrimaryEnvironmentRequestError(error)) {
    return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status) || isUnansweredRequest(error.cause);
  }

  if (error instanceof TypeError) {
    return true;
  }

  return error instanceof DOMException && error.name === "AbortError";
}

// No response at all: the server isn't listening yet, as while the Mac app's
// own server starts. Its request error otherwise reads as an HTTP 500.
function isUnansweredRequest(cause: unknown): boolean {
  return (
    cause instanceof TypeError ||
    (HttpClientError.isHttpClientError(cause) && cause.reason._tag === "TransportError")
  );
}

async function bootstrapServerAuth(): Promise<ServerAuthGateState> {
  if (
    hasDesktopPrimaryBootstrap() &&
    getDesktopBootstrapCredential() === null &&
    window.desktopBridge?.onLocalEnvironmentBootstrapsChanged !== undefined
  ) {
    await waitForDesktopBootstrapCredential();
  }
  const currentSession = await fetchSessionState();
  if (currentSession.authenticated) {
    rememberPrimarySignInEnded(false);
    return { status: "authenticated" };
  }

  const bootstrapCredential = getDesktopBootstrapCredential();
  if (!bootstrapCredential) {
    return {
      status: "requires-auth",
      auth: currentSession.auth,
      ...(hasPrimarySignInEnded() ? { errorMessage: SIGN_IN_ENDED_MESSAGE } : {}),
    };
  }

  try {
    await exchangeBootstrapCredential(bootstrapCredential);
    await waitForAuthenticatedSessionAfterBootstrap();
    return { status: "authenticated" };
  } catch (error) {
    return {
      status: "requires-auth",
      auth: currentSession.auth,
      errorMessage: error instanceof Error ? error.message : "Authentication failed.",
    };
  }
}

const SIGN_IN_ENDED_MESSAGE =
  "This browser is no longer signed in. Pair it again to go on. Words you have not sent are kept.";
const PRIMARY_SIGN_IN_ENDED_KEY = "t3code:primary-sign-in-ended";
let signInEnded = false;
let signInCheck: Promise<boolean> | null = null;

function rememberPrimarySignInEnded(ended: boolean): void {
  try {
    if (ended) window.sessionStorage?.setItem(PRIMARY_SIGN_IN_ENDED_KEY, "1");
    else window.sessionStorage?.removeItem(PRIMARY_SIGN_IN_ENDED_KEY);
  } catch {
    // Storage is unavailable; the in-memory flag still covers the current page.
  }
}

function hasPrimarySignInEnded(): boolean {
  if (signInEnded) return true;
  try {
    return window.sessionStorage?.getItem(PRIMARY_SIGN_IN_ENDED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Whether this browser's sign-in ended while the window was open: its access was removed, or it
 * ran out. A browser is not told why its socket is refused, so a failed connection asks here.
 * After `true` the gate asks to pair again and says why.
 */
export function primarySignInEnded(): Promise<boolean> {
  return (signInCheck ??= fetchSessionState()
    .then((session) => {
      if (session.authenticated || resolvedAuthenticatedGateState?.status !== "authenticated") {
        return false;
      }
      resolvedAuthenticatedGateState = null;
      signInEnded = true;
      rememberPrimarySignInEnded(true);
      return true;
    })
    .finally(() => {
      signInCheck = null;
    }));
}

export async function submitServerAuthCredential(credential: string): Promise<void> {
  const trimmedCredential = credential.trim();
  if (!trimmedCredential) {
    throw new PrimaryEnvironmentPairingCredentialRequiredError({
      providedLength: credential.length,
    });
  }

  resolvedAuthenticatedGateState = null;
  await exchangeBootstrapCredential(trimmedCredential);
  await waitForAuthenticatedSessionAfterBootstrap();
  resolvedAuthenticatedGateState = { status: "authenticated" };
  signInEnded = false;
  rememberPrimarySignInEnded(false);
  bootstrapPromise = null;
  pendingUrlPairing = null;
  pendingUrlPairingPromise = null;
  stripPairingTokenFromUrl();
}

export async function createServerPairingCredential(input?: {
  readonly label?: string;
  readonly scopes?: ReadonlyArray<AuthGrantScope>;
}): Promise<AuthPairingCredentialResult> {
  const trimmedLabel = input?.label?.trim();
  try {
    return await runPrimaryHttp(
      PrimaryEnvironmentHttpClient.pipe(
        Effect.flatMap((client) =>
          client.auth.pairingCredential({
            headers: {},
            payload: {
              ...(trimmedLabel ? { label: trimmedLabel } : {}),
              ...(input?.scopes ? { scopes: input.scopes } : {}),
            },
          }),
        ),
      ),
    );
  } catch (error) {
    throw PrimaryEnvironmentRequestError.fromCause({
      operation: "create-pairing-credential",
      cause: error,
    });
  }
}

export async function revokeServerPairingLink(id: string): Promise<void> {
  try {
    await runPrimaryHttp(
      PrimaryEnvironmentHttpClient.pipe(
        Effect.flatMap((client) => client.auth.revokePairingLink({ headers: {}, payload: { id } })),
      ),
    );
  } catch (error) {
    throw PrimaryEnvironmentRequestError.fromCause({
      operation: "revoke-pairing-link",
      pairingLinkId: id,
      cause: error,
    });
  }
}

export async function revokeServerClientSession(sessionId: AuthSessionId): Promise<void> {
  try {
    await runPrimaryHttp(
      PrimaryEnvironmentHttpClient.pipe(
        Effect.flatMap((client) =>
          client.auth.revokeClient({ headers: {}, payload: { sessionId } }),
        ),
      ),
    );
  } catch (error) {
    throw PrimaryEnvironmentRequestError.fromCause({
      operation: "revoke-client-session",
      sessionId,
      cause: error,
    });
  }
}

export async function revokeOtherServerClientSessions(): Promise<number> {
  try {
    const result = await runPrimaryHttp(
      PrimaryEnvironmentHttpClient.pipe(
        Effect.flatMap((client) => client.auth.revokeOtherClients({ headers: {} })),
      ),
    );
    return result.revokedCount;
  } catch (error) {
    throw PrimaryEnvironmentRequestError.fromCause({
      operation: "revoke-other-client-sessions",
      cause: error,
    });
  }
}

// The Mac app's own server keeps its sign-in across launches. A launch that
// was signed in before shows the app at once, from the saved chat list, while
// the server starts, and confirms the sign-in once the server answers.
const DESKTOP_SIGNED_IN_KEY = "t3code:desktop-primary-signed-in";
const DESKTOP_CONFIRM_ATTEMPTS = 3;
let desktopSignInConfirmation: Promise<void> | null = null;

function rememberDesktopSignIn(signedIn: boolean) {
  try {
    if (signedIn) window.localStorage.setItem(DESKTOP_SIGNED_IN_KEY, "1");
    else window.localStorage.removeItem(DESKTOP_SIGNED_IN_KEY);
  } catch {
    // Storage is unavailable; launches simply wait for the server.
  }
}

function desktopSignedInBefore(): boolean {
  try {
    return window.localStorage.getItem(DESKTOP_SIGNED_IN_KEY) === "1";
  } catch {
    return false;
  }
}

async function confirmDesktopSignIn(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let result: ServerAuthGateState;
    try {
      result = await bootstrapServerAuth();
    } catch (error) {
      // Each try already waits out a starting server; a slower start gets another.
      if (attempt >= DESKTOP_CONFIRM_ATTEMPTS) throw error;
      await waitForBootstrapRetry(1_000);
      continue;
    }
    if (result.status === "authenticated") return;
    // Signed out since the last launch: load again for the sign-in screen.
    rememberDesktopSignIn(false);
    resolvedAuthenticatedGateState = null;
    window.location.reload();
    return;
  }
}

/** Settles once the Mac app's server has confirmed a sign-in shown before it answered. */
export function confirmedDesktopSignIn(): Promise<void> | null {
  return desktopSignInConfirmation;
}

export async function resolveInitialServerAuthGateState(): Promise<ServerAuthGateState> {
  const onPairRoute = isPairPathname(window.location.pathname);
  // Strip any URL token from the address bar and history at once, before any
  // network call, and hold it in memory so `/pair` can confirm or use it.
  const peekedToken = peekPairingTokenFromUrl();
  if (peekedToken) {
    pendingUrlPairing = {
      token: peekedToken,
      fromPairRoute: onPairRoute,
      reachedPairRoute: onPairRoute,
    };
    pendingUrlPairingPromise = null;
    resolvedAuthenticatedGateState = null;
    stripPairingTokenFromUrl();
  } else if (!onPairRoute && pendingUrlPairing?.reachedPairRoute) {
    pendingUrlPairing = null;
    pendingUrlPairingPromise = null;
  }

  if (pendingUrlPairing !== null) {
    if (onPairRoute && !pendingUrlPairing.reachedPairRoute) {
      pendingUrlPairing = { ...pendingUrlPairing, reachedPairRoute: true };
    }
    if (pendingUrlPairingPromise !== null) {
      return pendingUrlPairingPromise;
    }
    const activePairing = pendingUrlPairing;
    const checkPromise = fetchSessionState().then((currentSession): ServerAuthGateState => ({
      status: "requires-auth",
      auth: currentSession.auth,
      urlPairing: {
        token: activePairing.token,
        alreadyAuthenticated: currentSession.authenticated,
        autoSubmit: !currentSession.authenticated && activePairing.fromPairRoute,
      },
    }));
    pendingUrlPairingPromise = checkPromise;
    return checkPromise.finally(() => {
      if (pendingUrlPairingPromise === checkPromise) {
        pendingUrlPairingPromise = null;
      }
    });
  }

  const previousPromise = bootstrapPromise;
  if (previousPromise) {
    return previousPromise;
  }

  if (resolvedAuthenticatedGateState?.status === "authenticated") {
    return resolvedAuthenticatedGateState;
  }

  if (hasDesktopPrimaryBootstrap() && desktopSignedInBefore()) {
    resolvedAuthenticatedGateState = { status: "authenticated" };
    desktopSignInConfirmation = confirmDesktopSignIn();
    // A server that never answers leaves the connection's own retries to report it.
    desktopSignInConfirmation.catch(() => undefined);
    return resolvedAuthenticatedGateState;
  }

  const nextPromise = bootstrapServerAuth();
  bootstrapPromise = nextPromise;
  return nextPromise
    .then((result) => {
      if (bootstrapPromise === nextPromise && result.status === "authenticated") {
        resolvedAuthenticatedGateState = result;
      }
      if (hasDesktopPrimaryBootstrap()) {
        rememberDesktopSignIn(result.status === "authenticated");
      }
      return result;
    })
    .finally(() => {
      if (bootstrapPromise === nextPromise) {
        bootstrapPromise = null;
      }
    });
}

export function __resetServerAuthBootstrapForTests(options?: {
  readonly preserveSessionStorage?: boolean;
}) {
  bootstrapPromise = null;
  resolvedAuthenticatedGateState = null;
  pendingUrlPairing = null;
  pendingUrlPairingPromise = null;
  desktopSignInConfirmation = null;
  connectedDesktopToken = null;
  signInEnded = false;
  if (!options?.preserveSessionStorage) {
    rememberPrimarySignInEnded(false);
  }
  signInCheck = null;
}
