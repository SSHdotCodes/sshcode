// @vitest-environment jsdom
import { ClerkProvider, useAuth } from "@clerk/expo";
import { act, createElement, type ReactNode, useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ClerkLoadRetry } from "./ClerkLoadRetry";

// The provider of `@clerk/expo` needs a phone. This is what it wraps: the real provider and the
// real Clerk, whose private parts the retry relies on.
vi.mock("@clerk/expo", async () => {
  const { createRequire } = await import("node:module");
  const expo = createRequire(createRequire(import.meta.url).resolve("@clerk/expo/package.json"));
  const { Clerk } = expo("@clerk/clerk-js");
  const { InternalClerkProvider } = expo("@clerk/react/internal");
  const { useAuth, useClerk } = expo("@clerk/react");
  const ClerkProvider = (props: { publishableKey: string; children: ReactNode }) =>
    createElement(InternalClerkProvider, {
      ...props,
      Clerk: useMemo(() => new Clerk(props.publishableKey), [props.publishableKey]),
      standardBrowser: false,
      experimental: { runtimeEnvironment: "headless" },
    });
  return { ClerkProvider, useAuth, useClerk };
});

let recover = () => {};
vi.mock("../../connection/network-recovery", () => ({
  subscribeNetworkRecovery: (retry: () => void) => {
    recover = retry;
    return () => {};
  },
}));

const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
const token = `${part({ alg: "RS256" })}.${part({ sub: "user_1", sid: "sess_1", iat: 1, exp: 4e9 })}.c2ln`;
const client = {
  object: "client",
  id: "client_1",
  sessions: [
    {
      object: "session",
      id: "sess_1",
      status: "active",
      expire_at: Date.now() + 86_400_000,
      last_active_at: Date.now(),
      user: { object: "user", id: "user_1", email_addresses: [] },
      last_active_token: { object: "token", jwt: token },
    },
  ],
  last_active_session_id: "sess_1",
};

let online = false;
let seen: ReturnType<typeof useAuth> | undefined;

function Probe() {
  const auth = useAuth({ treatPendingAsSignedOut: false });
  useEffect(() => {
    seen = auth;
  });
  return null;
}

beforeEach(() => {
  online = false;
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string) => {
      if (!online) throw new TypeError("Network request failed");
      return Response.json({ response: String(input).includes("/client") ? client : {} });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wait = (seconds: number) =>
  act(async () => {
    for (let second = 0; second < seconds; second++) await vi.advanceTimersByTimeAsync(1_000);
  });

it("an app opened without internet signs in to T3 Connect once it is back", async () => {
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <ClerkProvider publishableKey={`pk_test_${btoa("clerk.example.test$")}`}>
        <ClerkLoadRetry />
        <Probe />
      </ClerkProvider>,
    ),
  );
  await wait(300);
  expect(seen).toMatchObject({ isLoaded: false });

  online = true;
  recover();
  await wait(100);
  expect(seen).toMatchObject({ isLoaded: true, isSignedIn: true, userId: "user_1" });
  await act(async () => root.unmount());
});

it("a Clerk that a network blocks is asked less and less often", async () => {
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <ClerkProvider publishableKey={`pk_test_${btoa("clerk.example.test$")}`}>
        <ClerkLoadRetry />
      </ClerkProvider>,
    ),
  );
  await wait(600);
  const asked = vi.mocked(fetch).mock.calls.length;
  await wait(3_000);
  expect(vi.mocked(fetch).mock.calls.length - asked).toBeGreaterThan(0);
  // Five times as long, and not more often than before.
  expect(vi.mocked(fetch).mock.calls.length - asked).toBeLessThanOrEqual(asked);
  await act(async () => root.unmount());
});
