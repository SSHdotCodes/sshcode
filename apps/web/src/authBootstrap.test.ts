import {
  EnvironmentAuthInvalidError,
  type AuthBrowserSessionResult,
  type AuthCreatePairingCredentialInput,
  type AuthSessionState,
  type DesktopBridge,
} from "@t3tools/contracts";
import { createBrowserHistory } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../test/environmentHttpTest";
import { __setPrimaryHttpRunnerForTests, type PrimaryHttpEffectRunner } from "./lib/runtime";

type TestWindow = {
  location: URL;
  history: {
    state: unknown;
    replaceState: (_data: unknown, _unused: string, url?: string) => void;
  };
  desktopBridge?: DesktopBridge;
};

const LOOPBACK_AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESKTOP_AUTH = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const SESSION_EXPIRES_AT = DateTime.makeUnsafe("2026-04-05T00:00:00.000Z");
const unauthenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: false,
  auth,
});

const authenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

const browserSession = (scopes: AuthBrowserSessionResult["scopes"]): AuthBrowserSessionResult => ({
  authenticated: true,
  scopes,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      state: null,
      replaceState: (data, _unused, nextUrl) => {
        testWindow.history.state = data;
        if (nextUrl !== undefined) {
          testWindow.location = new URL(nextUrl, testWindow.location.href);
        }
      },
    },
  };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "SSHCode" });

  return testWindow;
}

function installDesktopBootstrap() {
  const testWindow = installTestBrowser("http://localhost/");
  testWindow.desktopBridge = {
    getLocalEnvironmentBootstraps: () => [
      {
        id: "primary",
        label: "Local environment",
        httpBaseUrl: "http://localhost:3773",
        wsBaseUrl: "ws://localhost:3773",
        bootstrapToken: "desktop-bootstrap-token",
      },
    ],
  } as unknown as DesktopBridge;
  return testWindow.desktopBridge;
}

function sequence<A>(...values: ReadonlyArray<A>) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

function createSignal() {
  let resolve = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let disposeHttpTest: (() => Promise<void>) | undefined;

async function installAuthApi(input: {
  readonly session?: () => AuthSessionState;
  readonly browserSession?: (
    credential: string,
  ) => Effect.Effect<AuthBrowserSessionResult, EnvironmentAuthInvalidError>;
  readonly pairingCredential?: (payload: AuthCreatePairingCredentialInput) => Effect.Effect<{
    readonly id: string;
    readonly credential: string;
    readonly label?: string;
    readonly expiresAt: DateTime.Utc;
  }>;
}) {
  const testApi = await installEnvironmentHttpTest({
    ...(input.session ? { session: () => Effect.succeed(input.session!()) } : {}),
    ...(input.browserSession
      ? { browserSession: (payload) => input.browserSession!(payload.credential) }
      : {}),
    ...(input.pairingCredential
      ? { pairingCredential: (payload) => input.pairingCredential!(payload) }
      : {}),
  });
  disposeHttpTest = testApi.dispose;
  return testApi;
}

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(async () => {
    await disposeHttpTest?.();
    disposeHttpTest = undefined;
    const { __resetServerAuthBootstrapForTests } = await import("./environments/primary");
    __resetServerAuthBootstrapForTests();
    __setPrimaryHttpRunnerForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses an in-flight silent bootstrap attempt", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("uses https urls when the primary environment uses wss", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(LOOPBACK_AUTH) });
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    const { resolveInitialServerAuthGateState, resolvePrimaryEnvironmentHttpUrl } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/auth/session")).toBe(
      "https://remote.example.com/api/auth/session",
    );
  });

  it("uses the current origin as an auth proxy base for local dev environments", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(LOOPBACK_AUTH) });
    installTestBrowser("http://localhost:5735/");

    const { resolveInitialServerAuthGateState, resolvePrimaryEnvironmentHttpUrl } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/auth/session")).toBe(
      "http://localhost:5735/api/auth/session",
    );
  });

  it("uses the vite proxy for desktop-managed loopback auth requests during local dev", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(DESKTOP_AUTH) });
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://127.0.0.1:5733");

    const testWindow = installTestBrowser("http://127.0.0.1:5733/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState, resolvePrimaryEnvironmentHttpUrl } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: DESKTOP_AUTH,
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/auth/session")).toBe(
      "http://127.0.0.1:5733/api/auth/session",
    );
  });

  it("returns a requires-auth state instead of throwing when no bootstrap credential exists", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(LOOPBACK_AUTH) });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
  });

  it("retries transient auth session bootstrap failures after restart", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const request = HttpClientRequest.get("http://localhost/api/auth/session");
    const response = HttpClientResponse.fromWeb(
      request,
      new Response("Bad Gateway", { status: 502 }),
    );
    const runner: PrimaryHttpEffectRunner = async <A>() => {
      attempts += 1;
      if (attempts < 4) {
        throw new HttpClientError.HttpClientError({
          reason: new HttpClientError.StatusCodeError({ request, response }),
        });
      }
      return unauthenticatedSession(LOOPBACK_AUTH) as A;
    };
    __setPrimaryHttpRunnerForTests(runner);

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(gateStatePromise).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(attempts).toBe(4);
  });

  it("waits for a Mac server that isn't listening yet instead of failing", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const request = HttpClientRequest.get("http://localhost:3773/api/auth/session");
    const runner: PrimaryHttpEffectRunner = async <A>() => {
      attempts += 1;
      if (attempts < 7) {
        throw new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "refused" }),
        });
      }
      return authenticatedSession(DESKTOP_AUTH) as A;
    };
    __setPrimaryHttpRunnerForTests(runner);
    installDesktopBootstrap();

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(4_000);

    await expect(gateStatePromise).resolves.toEqual({ status: "authenticated" });
    expect(attempts).toBe(7);
  });

  it("keeps waiting for a Mac server for as long as the app knows why it can't start", async () => {
    vi.useFakeTimers();
    let listening = false;
    const request = HttpClientRequest.get("http://localhost:3773/api/auth/session");
    const runner: PrimaryHttpEffectRunner = async <A>() => {
      if (!listening) {
        throw new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "refused" }),
        });
      }
      return authenticatedSession(DESKTOP_AUTH) as A;
    };
    __setPrimaryHttpRunnerForTests(runner);
    installDesktopBootstrap().getServerTrouble = async () =>
      listening ? null : { kind: "not-starting", title: "The disk is full", detail: "Make room." };

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    gateStatePromise.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    listening = true;
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(gateStatePromise).resolves.toEqual({ status: "authenticated" });
  });

  it("takes a pairing token from the location hash and strips it immediately", async () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it("accepts query-string pairing tokens as a backward-compatible fallback", async () => {
    const testWindow = installTestBrowser("http://localhost/?token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it.each([
    { suffix: "#token=replacement-token", cached: false },
    { suffix: "#token=replacement-token", cached: true },
    { suffix: "?token=replacement-token", cached: true },
    { suffix: "/#token=replacement-token", cached: true },
  ])(
    "re-pairs an authenticated browser with $suffix when cached=$cached",
    async ({ suffix, cached }) => {
      let scopes: AuthBrowserSessionResult["scopes"] = ["orchestration:read"];
      const testApi = await installAuthApi({
        session: () => ({ ...authenticatedSession(LOOPBACK_AUTH), scopes }),
        browserSession: () =>
          Effect.sync(() => {
            scopes = ["orchestration:read", "orchestration:operate"];
            return browserSession(scopes);
          }),
      });
      const testWindow = installTestBrowser("http://localhost/");
      const { resolveInitialServerAuthGateState, submitServerAuthCredential } =
        await import("./environments/primary");
      const { fetchSessionState } = await import("./environments/primary/auth");

      if (cached) {
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
          status: "authenticated",
        });
      }

      testWindow.location = new URL(`http://localhost/pair${suffix}`);
      const gate = await resolveInitialServerAuthGateState();
      expect(gate).toEqual({
        status: "requires-auth",
        auth: LOOPBACK_AUTH,
        urlPairing: {
          token: "replacement-token",
          alreadyAuthenticated: true,
          autoSubmit: false,
        },
      });
      // Token left the address bar and history at once, without submitting.
      expect(testWindow.location.hash).toBe("");
      expect(testWindow.location.searchParams.get("token")).toBeNull();
      expect(testApi.calls.browserSession).toEqual([]);

      await submitServerAuthCredential("replacement-token");

      expect(testApi.calls.browserSession).toEqual([{ credential: "replacement-token" }]);
      await expect(fetchSessionState()).resolves.toMatchObject({
        authenticated: true,
        scopes: ["orchestration:read", "orchestration:operate"],
      });
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
    },
  );

  it.each([false, true])(
    "keeps rejected replacement pairing open when cached=%s",
    async (cached) => {
      const existingSession = {
        ...authenticatedSession(LOOPBACK_AUTH),
        scopes: ["orchestration:read"] as const,
      };
      const exchangeStarted = createSignal();
      const finishExchange = createSignal();
      const testApi = await installAuthApi({
        session: () => existingSession,
        browserSession: () =>
          Effect.gen(function* () {
            exchangeStarted.resolve();
            yield* Effect.promise(() => finishExchange.promise);
            return yield* new EnvironmentAuthInvalidError({
              code: "auth_invalid",
              reason: "invalid_credential",
              traceId: "trace-invalid-replacement",
            });
          }),
      });
      const testWindow = installTestBrowser("http://localhost/");
      const { resolveInitialServerAuthGateState, submitServerAuthCredential } =
        await import("./environments/primary");
      const { fetchSessionState } = await import("./environments/primary/auth");
      if (cached) {
        await resolveInitialServerAuthGateState();
      }
      testWindow.location = new URL("http://localhost/pair#token=invalid-replacement");
      const history = createBrowserHistory({
        window: {
          get location() {
            return testWindow.location;
          },
          history: testWindow.history,
          addEventListener() {},
          removeEventListener() {},
        },
      });
      const gateLoads: Array<ReturnType<typeof resolveInitialServerAuthGateState>> = [];
      const unsubscribe = history.subscribe(() => {
        gateLoads.push(resolveInitialServerAuthGateState());
      });
      try {
        const requiresAuth = {
          status: "requires-auth",
          auth: LOOPBACK_AUTH,
          urlPairing: {
            token: "invalid-replacement",
            alreadyAuthenticated: true,
            autoSubmit: false,
          },
        };
        // Stripping the token on gate entry triggers TanStack history synchronously;
        // both loads share the same confirmation state without submitting.
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
        expect(testWindow.location.hash).toBe("");
        expect(gateLoads).toHaveLength(1);
        await expect(gateLoads[0]).resolves.toEqual(requiresAuth);
        expect(testApi.calls.browserSession).toEqual([]);

        const rejected = expect(
          submitServerAuthCredential("invalid-replacement"),
        ).rejects.toMatchObject({
          _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
          message:
            "This link does not work any more. Each one works once and for a short time: run `t3 pair` on the computer for a new one.",
        });
        await exchangeStarted.promise;
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
        finishExchange.resolve();
        await rejected;
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
        expect(testApi.calls.browserSession).toEqual([{ credential: "invalid-replacement" }]);
        await expect(fetchSessionState()).resolves.toEqual(existingSession);

        testWindow.history.replaceState({}, "", "/");
        await expect(gateLoads[1]).resolves.toEqual({ status: "authenticated" });
        testWindow.history.replaceState({}, "", "/pair");
        await expect(gateLoads[2]).resolves.toEqual({ status: "authenticated" });
      } finally {
        finishExchange.resolve();
        unsubscribe();
        history.destroy();
      }
    },
  );

  it("allows manual token submission after the initial auth check requires pairing", async () => {
    const nextSession = sequence(
      unauthenticatedSession(LOOPBACK_AUTH),
      authenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const { resolveInitialServerAuthGateState, submitServerAuthCredential } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    await expect(submitServerAuthCredential("retry-token")).resolves.toBeUndefined();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "retry-token" }]);
    expect(testApi.calls.session).toBe(2);
  });

  it("keeps manual token submission pending until the session is authenticated", async () => {
    vi.useFakeTimers();
    let authenticated = false;
    let settled = false;
    try {
      const testApi = await installAuthApi({
        session: () =>
          authenticated
            ? authenticatedSession(LOOPBACK_AUTH)
            : unauthenticatedSession(LOOPBACK_AUTH),
        browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
      });
      const { submitServerAuthCredential } = await import("./environments/primary");

      const submission = submitServerAuthCredential("retry-token").finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(testApi.calls.browserSession).toEqual([{ credential: "retry-token" }]);
      expect(testApi.calls.session).toBe(1);
      expect(settled).toBe(false);

      authenticated = true;
      await vi.advanceTimersByTimeAsync(100);
      await expect(submission).resolves.toBeUndefined();
      expect(testApi.calls.session).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails manual token submission when the session is not established", async () => {
    vi.useFakeTimers();
    try {
      const testApi = await installAuthApi({
        session: () => unauthenticatedSession(LOOPBACK_AUTH),
        browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
      });
      const { PrimaryEnvironmentAuthSessionTimeoutError, submitServerAuthCredential } =
        await import("./environments/primary/auth");

      const submission = submitServerAuthCredential("retry-token");
      const failure = submission.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(failure).resolves.toBeInstanceOf(PrimaryEnvironmentAuthSessionTimeoutError);
      expect(testApi.calls.browserSession).toEqual([{ credential: "retry-token" }]);
      expect(testApi.calls.session).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a blank pairing token with a structured validation error", async () => {
    const { PrimaryEnvironmentPairingCredentialRequiredError, submitServerAuthCredential } =
      await import("./environments/primary/auth");

    const error = await submitServerAuthCredential("   ").then(
      () => null,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(PrimaryEnvironmentPairingCredentialRequiredError);
    expect(error).toMatchObject({
      _tag: "PrimaryEnvironmentPairingCredentialRequiredError",
      providedLength: 3,
      message: "Enter a pairing token to continue.",
    });
  });

  it("surfaces a friendly error message when an invalid pairing token is submitted", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-credential",
    });
    const testApi = await installAuthApi({
      browserSession: () => Effect.fail(cause),
    });

    const { isPrimaryEnvironmentPairingCredentialRejectedError, submitServerAuthCredential } =
      await import("./environments/primary");

    const error = await submitServerAuthCredential("bad-token").then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({
      _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
      providedLength: 9,
      message:
        "This link does not work any more. Each one works once and for a short time: run `t3 pair` on the computer for a new one.",
    });
    expect(isPrimaryEnvironmentPairingCredentialRejectedError(error)).toBe(true);
    if (!isPrimaryEnvironmentPairingCredentialRejectedError(error)) {
      throw new Error("Expected a structured rejected pairing credential error.");
    }
    expect(error.cause).toMatchObject({
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-credential",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "bad-token" }]);
  });

  it("derives primary request messages from structural request context", async () => {
    const cause = new Error("private transport detail");
    const { PrimaryEnvironmentRequestError } = await import("./environments/primary");
    const error = PrimaryEnvironmentRequestError.fromCause({
      operation: "list-pairing-links",
      cause,
    });

    expect(error.status).toBe(500);
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "This computer did not answer. Check that SSHCode runs there, then try again.",
    );
    expect(error.message).not.toContain(cause.message);
  });

  it("waits for the authenticated session to become observable after silent desktop bootstrap", async () => {
    vi.useFakeTimers();
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(100);

    await expect(gateStatePromise).resolves.toEqual({ status: "authenticated" });
    expect(testApi.calls.session).toBe(3);
  });

  it("preserves the timeout message when a bootstrapped session never becomes observable", async () => {
    vi.useFakeTimers();
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(DESKTOP_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    installDesktopBootstrap();

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(gateStatePromise).resolves.toEqual({
      status: "requires-auth",
      auth: DESKTOP_AUTH,
      errorMessage:
        "This computer did not confirm the sign-in in time. Reload the page to try again.",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("shows a Mac launch that signed in before at once and confirms it once the server answers", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(DESKTOP_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    installDesktopBootstrap();
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      ...(globalThis.window as object),
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      },
    });
    const {
      confirmedDesktopSignIn,
      resolveInitialServerAuthGateState,
      __resetServerAuthBootstrapForTests,
    } = await import("./environments/primary");

    // The first launch waits for the server and remembers the sign-in.
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
    expect(confirmedDesktopSignIn()).toBeNull();
    expect(testApi.calls.session).toBe(1);

    // The next launch shows the app before the server has answered.
    __resetServerAuthBootstrapForTests();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
    const confirmation = confirmedDesktopSignIn();
    expect(confirmation).not.toBeNull();
    await expect(confirmation).resolves.toBeUndefined();
    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([]);
  });

  it("loads the sign-in screen when a remembered Mac sign-in has lapsed", async () => {
    vi.useFakeTimers();
    await installAuthApi({
      session: () => unauthenticatedSession(DESKTOP_AUTH),
      browserSession: () =>
        Effect.fail(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-lapsed-desktop-sign-in",
          }),
        ),
    });
    installDesktopBootstrap();
    const storage = new Map([["t3code:desktop-primary-signed-in", "1"]]);
    const reload = vi.fn();
    const testWindow = globalThis.window as unknown as TestWindow;
    vi.stubGlobal("window", {
      ...testWindow,
      location: Object.assign(testWindow.location, { reload }),
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      },
    });
    const { confirmedDesktopSignIn, resolveInitialServerAuthGateState } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
    const confirmation = confirmedDesktopSignIn();
    await vi.advanceTimersByTimeAsync(2_000);
    await confirmation;
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.has("t3code:desktop-primary-signed-in")).toBe(false);
  });

  it("memoizes the authenticated gate state after the first successful read", async () => {
    const testApi = await installAuthApi({
      session: sequence(authenticatedSession(LOOPBACK_AUTH), unauthenticatedSession(LOOPBACK_AUTH)),
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.session).toBe(1);
  });

  it("asks to pair again once the sign-in ended while the window was open", async () => {
    let signedIn = true;
    const testApi = await installAuthApi({
      session: () =>
        signedIn ? authenticatedSession(LOOPBACK_AUTH) : unauthenticatedSession(LOOPBACK_AUTH),
    });
    const { primarySignInEnded, resolveInitialServerAuthGateState } =
      await import("./environments/primary");
    await resolveInitialServerAuthGateState();
    // A server that is only away keeps the window.
    await expect(primarySignInEnded()).resolves.toBe(false);
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });

    signedIn = false;
    const asked = testApi.calls.session;
    await expect(Promise.all([primarySignInEnded(), primarySignInEnded()])).resolves.toEqual([
      true,
      true,
    ]);
    expect(testApi.calls.session).toBe(asked + 1);
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "requires-auth",
      errorMessage: expect.any(String),
    });
  });

  it("keeps the ended-sign-in notice across a reload onto /pair and clears it after pairing", async () => {
    const store = new Map<string, string>();
    const sessionStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    };
    const testWindow = installTestBrowser("http://localhost/");
    Object.assign(testWindow, { sessionStorage });

    let signedIn = true;
    await installAuthApi({
      session: () =>
        signedIn ? authenticatedSession(LOOPBACK_AUTH) : unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () => {
        signedIn = true;
        return Effect.succeed(browserSession(["orchestration:read"]));
      },
    });
    const {
      __resetServerAuthBootstrapForTests,
      primarySignInEnded,
      resolveInitialServerAuthGateState,
      submitServerAuthCredential,
    } = await import("./environments/primary");
    await resolveInitialServerAuthGateState();
    signedIn = false;
    await expect(primarySignInEnded()).resolves.toBe(true);

    // Reloading onto /pair clears in-memory auth state; the notice must still come from storage.
    __resetServerAuthBootstrapForTests({ preserveSessionStorage: true });
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "requires-auth",
      errorMessage: expect.stringContaining("no longer signed in"),
    });

    await submitServerAuthCredential("fresh-code");
    expect(store.size).toBe(0);
  });

  it("does not exchange a URL token when the browser already has a session", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    const testWindow = installTestBrowser("http://localhost/#token=reusable-token");
    const { dismissPendingPairingToken, resolveInitialServerAuthGateState } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      urlPairing: {
        token: "reusable-token",
        alreadyAuthenticated: true,
        autoSubmit: false,
      },
    });

    expect(testApi.calls.browserSession).toEqual([]);
    expect(testWindow.location.hash).toBe("");

    // Choosing to keep the current sign-in clears the pending token and returns to the session.
    dismissPendingPairingToken();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.browserSession).toEqual([]);
  });

  it("never auto-submits a URL token on a non-/pair route even when signed out", async () => {
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const testWindow = installTestBrowser("http://localhost/settings#token=stray-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    // Token leaves the address bar immediately and does not auto-submit.
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      urlPairing: {
        token: "stray-token",
        alreadyAuthenticated: false,
        autoSubmit: false,
      },
    });
    expect(testWindow.location.hash).toBe("");
    expect(testApi.calls.browserSession).toEqual([]);

    // After redirecting to /pair, autoSubmit stays false so the form only fills the field.
    testWindow.location = new URL("http://localhost/pair");
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      urlPairing: {
        token: "stray-token",
        alreadyAuthenticated: false,
        autoSubmit: false,
      },
    });
    expect(testApi.calls.browserSession).toEqual([]);
  });

  it("allows auto-submit on /pair when the browser is not signed in", async () => {
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const testWindow = installTestBrowser("http://localhost/pair#token=fresh-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      urlPairing: {
        token: "fresh-token",
        alreadyAuthenticated: false,
        autoSubmit: true,
      },
    });
    expect(testWindow.location.hash).toBe("");
    expect(testApi.calls.browserSession).toEqual([]);
  });

  it("strips the token immediately and does not submit if the session check fails", async () => {
    const request = HttpClientRequest.get("http://localhost/api/auth/session");
    const response = HttpClientResponse.fromWeb(
      request,
      new Response("Server Error", { status: 500 }),
    );
    let browserSessionCalled = false;
    __setPrimaryHttpRunnerForTests(async () => {
      throw new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({ request, response }),
      });
    });
    const testWindow = installTestBrowser("http://localhost/pair#token=secret-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const promise = resolveInitialServerAuthGateState();
    // Token is stripped synchronously before the session check settles.
    expect(testWindow.location.hash).toBe("");
    await expect(promise).rejects.toThrow();
    expect(browserSessionCalled).toBe(false);
  });

  it("does not exchange a root URL token after caching an authenticated state", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    const testWindow = installTestBrowser("http://localhost/");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    testWindow.location = new URL("http://localhost/#token=reusable-token");

    const results = await Promise.all([
      resolveInitialServerAuthGateState(),
      resolveInitialServerAuthGateState(),
    ]);

    expect(results).toEqual([
      {
        status: "requires-auth",
        auth: LOOPBACK_AUTH,
        urlPairing: {
          token: "reusable-token",
          alreadyAuthenticated: true,
          autoSubmit: false,
        },
      },
      {
        status: "requires-auth",
        auth: LOOPBACK_AUTH,
        urlPairing: {
          token: "reusable-token",
          alreadyAuthenticated: true,
          autoSubmit: false,
        },
      },
    ]);
    expect(testApi.calls.browserSession).toEqual([]);
    expect(testWindow.location.hash).toBe("");
  });

  it("does not exchange a token during an ordinary authenticated load", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    expect(testApi.calls.browserSession).toEqual([]);
  });

  it("waits for main to verify the local backend and publish bootstrapToken before sending it", async () => {
    let authenticated = false;
    let bootstrapToken: string | undefined;
    const listeners = new Set<() => void>();
    const testApi = await installAuthApi({
      session: () =>
        authenticated ? authenticatedSession(DESKTOP_AUTH) : unauthenticatedSession(DESKTOP_AUTH),
      browserSession: () =>
        Effect.sync(() => {
          authenticated = true;
          return browserSession(["orchestration:read", "access:write"]);
        }),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Local environment",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
          ...(bootstrapToken ? { bootstrapToken } : {}),
        },
      ],
      onLocalEnvironmentBootstrapsChanged: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");
    const gatePromise = resolveInitialServerAuthGateState();
    await Promise.resolve();
    await Promise.resolve();

    // Nothing has been sent to the port while the backend has not yet proven readiness.
    expect(testApi.calls.session).toBe(0);
    expect(testApi.calls.browserSession).toEqual([]);

    bootstrapToken = "verified-desktop-token";
    for (const listener of listeners) listener();

    await expect(gatePromise).resolves.toEqual({ status: "authenticated" });
    expect(testApi.calls.browserSession).toEqual([{ credential: "verified-desktop-token" }]);
  });

  it("signs the desktop app in again when another device signed it out", async () => {
    let session = authenticatedSession(DESKTOP_AUTH);
    const testApi = await installAuthApi({ session: () => session });
    let held = "first-token";
    const getLocalEnvironmentBearerToken = vi.fn(async (refused?: string) => {
      if (refused === held) held = "second-token";
      return held;
    });
    installTestBrowser("http://127.0.0.1:3773/").desktopBridge = {
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;
    const { desktopTokenToConnect } = await import("./environments/primary/auth");

    expect(await desktopTokenToConnect()).toBe("first-token");
    expect(testApi.calls.session).toBe(0);
    expect(await desktopTokenToConnect()).toBe("first-token");
    expect(testApi.calls.session).toBe(1);

    session = unauthenticatedSession(DESKTOP_AUTH);
    expect(await desktopTokenToConnect()).toBe("second-token");
    expect(getLocalEnvironmentBearerToken).toHaveBeenLastCalledWith("first-token");

    session = authenticatedSession(DESKTOP_AUTH);
    expect(await desktopTokenToConnect()).toBe("second-token");
  });

  it("connects with the token it has while the server does not answer", async () => {
    const testApi = await installAuthApi({
      session: () => {
        throw new Error("server is down");
      },
    });
    const getLocalEnvironmentBearerToken = vi.fn(async () => "first-token");
    installTestBrowser("http://127.0.0.1:3773/").desktopBridge = {
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;
    const { desktopTokenToConnect } = await import("./environments/primary/auth");
    await desktopTokenToConnect();
    expect(await desktopTokenToConnect()).toBe("first-token");
    expect(testApi.calls.session).toBe(1);
    expect(getLocalEnvironmentBearerToken).not.toHaveBeenCalledWith("first-token");
  });

  it("never signs in or checks session when the local server is turned off", async () => {
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(DESKTOP_AUTH),
    });
    const getLocalEnvironmentBearerToken = vi.fn(async () => "first-token");
    installTestBrowser("http://127.0.0.1:3773/").desktopBridge = {
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;
    const { desktopTokenToConnect } = await import("./environments/primary/auth");

    expect(await desktopTokenToConnect()).toBeNull();
    expect(getLocalEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(testApi.calls.session).toBe(0);
  });

  it("never uses or refreshes a local desktop token when primary is not desktop-managed", async () => {
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(DESKTOP_AUTH),
    });
    const getLocalEnvironmentBearerToken = vi.fn(async () => "first-token");
    installTestBrowser("https://remote.example/").desktopBridge = {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;
    const { desktopTokenToConnect } = await import("./environments/primary/auth");

    expect(await desktopTokenToConnect()).toBeNull();
    expect(getLocalEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(testApi.calls.session).toBe(0);
  });

  it("never re-signs in a non-desktop browser after sign-out", async () => {
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(DESKTOP_AUTH),
    });
    installTestBrowser("https://remote.example/");
    const { desktopTokenToConnect } = await import("./environments/primary/auth");

    expect(await desktopTokenToConnect()).toBeNull();
    expect(testApi.calls.session).toBe(0);
  });

  it("creates a pairing credential from the authenticated auth endpoint", async () => {
    const testApi = await installAuthApi({
      pairingCredential: (payload) =>
        Effect.succeed({
          id: "pairing-link-1",
          credential: "pairing-token",
          ...(payload.label === undefined ? {} : { label: payload.label }),
          expiresAt: SESSION_EXPIRES_AT,
        }),
    });
    const { createServerPairingCredential } = await import("./environments/primary");

    const credential = await createServerPairingCredential({
      label: "Julius iPhone",
      scopes: ["orchestration:read"],
    });
    expect(credential).toMatchObject({
      id: "pairing-link-1",
      credential: "pairing-token",
      label: "Julius iPhone",
    });
    expect(DateTime.formatIso(credential.expiresAt)).toBe("2026-04-05T00:00:00.000Z");
    expect(testApi.calls.pairingCredential).toEqual([
      { label: "Julius iPhone", scopes: ["orchestration:read"] },
    ]);
  });
});
