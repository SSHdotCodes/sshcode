import { act } from "react";
import { create, type ReactTestInstance } from "react-test-renderer";
import type { AuthSessionState } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../../../test/environmentHttpTest";
import { __setPrimaryHttpRunnerForTests } from "../../lib/runtime";
import { __resetServerAuthBootstrapForTests } from "../../environments/primary";
import { clearOpenedHostedPairingRequest, openedHostedPairingRequest } from "../../hostedPairing";
import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";

const LOOPBACK_AUTH: AuthSessionState["auth"] = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const SESSION_EXPIRES_AT = DateTime.makeUnsafe("2026-04-05T00:00:00.000Z");

let disposeHttpTest: (() => Promise<void>) | undefined;

function installBrowser(url: string) {
  let currentUrl = new URL(url);
  const target = new EventTarget();
  const location = {
    get href() {
      return currentUrl.href;
    },
    set href(next: string) {
      currentUrl = new URL(next, currentUrl.href);
    },
    get origin() {
      return currentUrl.origin;
    },
    get pathname() {
      return currentUrl.pathname;
    },
    get search() {
      return currentUrl.search;
    },
    get hash() {
      return currentUrl.hash;
    },
    replace: (next: string) => {
      currentUrl = new URL(next, currentUrl.href);
    },
    reload: vi.fn(),
  };
  const testWindow = Object.assign(target, {
    location,
    history: {
      state: null as unknown,
      replaceState: (data: unknown, _unused: string, nextUrl?: string) => {
        testWindow.history.state = data;
        if (nextUrl !== undefined) {
          currentUrl = new URL(nextUrl, currentUrl.href);
        }
      },
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "SSHCode" });
  return testWindow;
}

function findButton(root: ReactTestInstance, label: string) {
  return root.findAllByType("button").find((node) => node.children.join("") === label);
}

describe("PairingRouteSurface", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await disposeHttpTest?.();
    disposeHttpTest = undefined;
    clearOpenedHostedPairingRequest();
    __resetServerAuthBootstrapForTests();
    __setPrimaryHttpRunnerForTests();
    vi.unstubAllGlobals();
  });

  it("asks before replacing an active sign-in and submits only when the user chooses the link", async () => {
    const testWindow = installBrowser("http://localhost/pair#token=replacement-token");
    const api = await installEnvironmentHttpTest({
      session: () =>
        Effect.succeed({
          authenticated: true,
          auth: LOOPBACK_AUTH,
          sessionMethod: "browser-session-cookie",
          expiresAt: SESSION_EXPIRES_AT,
        }),
      browserSession: () =>
        Effect.succeed({
          authenticated: true,
          scopes: ["orchestration:read"],
          sessionMethod: "browser-session-cookie",
          expiresAt: SESSION_EXPIRES_AT,
        }),
    });
    disposeHttpTest = api.dispose;

    const onAuthenticated = vi.fn();
    const onKeepCurrentSignIn = vi.fn();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        <PairingRouteSurface
          auth={LOOPBACK_AUTH}
          urlPairing={{
            token: "replacement-token",
            alreadyAuthenticated: true,
            autoSubmit: false,
          }}
          onAuthenticated={onAuthenticated}
          onKeepCurrentSignIn={onKeepCurrentSignIn}
        />,
      );
    });

    expect(testWindow.location.hash).toBe("");
    expect(api.calls.browserSession).toEqual([]);
    const buttons = renderer.root.findAllByType("button");
    expect(buttons.map((node) => node.children.join(""))).toEqual([
      "Keep the current sign-in",
      "Use the link instead",
    ]);

    const useLink = findButton(renderer.root, "Use the link instead")!;
    await act(async () => {
      useLink.props.onClick();
    });
    expect(api.calls.browserSession).toEqual([{ credential: "replacement-token" }]);
    expect(onAuthenticated).toHaveBeenCalledOnce();
    expect(onKeepCurrentSignIn).not.toHaveBeenCalled();

    await act(async () => renderer.unmount());
  });

  it("keeps the current sign-in without sending the link token when the primary choice is clicked", async () => {
    installBrowser("http://localhost/pair");
    const api = await installEnvironmentHttpTest({
      session: () =>
        Effect.succeed({
          authenticated: true,
          auth: LOOPBACK_AUTH,
          sessionMethod: "browser-session-cookie",
          expiresAt: SESSION_EXPIRES_AT,
        }),
      browserSession: () =>
        Effect.succeed({
          authenticated: true,
          scopes: ["orchestration:read"],
          sessionMethod: "browser-session-cookie",
          expiresAt: SESSION_EXPIRES_AT,
        }),
    });
    disposeHttpTest = api.dispose;

    const onAuthenticated = vi.fn();
    const onKeepCurrentSignIn = vi.fn();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        <PairingRouteSurface
          auth={LOOPBACK_AUTH}
          urlPairing={{
            token: "replacement-token",
            alreadyAuthenticated: true,
            autoSubmit: false,
          }}
          onAuthenticated={onAuthenticated}
          onKeepCurrentSignIn={onKeepCurrentSignIn}
        />,
      );
    });

    const keep = findButton(renderer.root, "Keep the current sign-in")!;
    await act(async () => {
      keep.props.onClick();
    });
    expect(onKeepCurrentSignIn).toHaveBeenCalledOnce();
    expect(api.calls.browserSession).toEqual([]);
    expect(onAuthenticated).not.toHaveBeenCalled();

    await act(async () => renderer.unmount());
  });

  it("auto-submits on /pair when signed out with no extra click", async () => {
    const testWindow = installBrowser("http://localhost/pair#token=fresh-token");
    let authenticated = false;
    const api = await installEnvironmentHttpTest({
      session: () =>
        Effect.succeed(
          authenticated
            ? {
                authenticated: true,
                auth: LOOPBACK_AUTH,
                sessionMethod: "browser-session-cookie",
                expiresAt: SESSION_EXPIRES_AT,
              }
            : { authenticated: false, auth: LOOPBACK_AUTH },
        ),
      browserSession: () =>
        Effect.sync(() => {
          authenticated = true;
          return {
            authenticated: true,
            scopes: ["orchestration:read"],
            sessionMethod: "browser-session-cookie",
            expiresAt: SESSION_EXPIRES_AT,
          };
        }),
    });
    disposeHttpTest = api.dispose;

    const onAuthenticated = vi.fn();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        <PairingRouteSurface
          auth={LOOPBACK_AUTH}
          urlPairing={{
            token: "fresh-token",
            alreadyAuthenticated: false,
            autoSubmit: true,
          }}
          onAuthenticated={onAuthenticated}
        />,
      );
    });

    expect(testWindow.location.hash).toBe("");
    expect(api.calls.browserSession).toEqual([{ credential: "fresh-token" }]);
    expect(onAuthenticated).toHaveBeenCalledOnce();

    await act(async () => renderer.unmount());
  });

  it("fills the field without submitting when a token came from a non-/pair route while signed out", async () => {
    installBrowser("http://localhost/pair");
    const api = await installEnvironmentHttpTest({
      session: () => Effect.succeed({ authenticated: false, auth: LOOPBACK_AUTH }),
      browserSession: () =>
        Effect.succeed({
          authenticated: true,
          scopes: ["orchestration:read"],
          sessionMethod: "browser-session-cookie",
          expiresAt: SESSION_EXPIRES_AT,
        }),
    });
    disposeHttpTest = api.dispose;

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        <PairingRouteSurface
          auth={LOOPBACK_AUTH}
          urlPairing={{
            token: "stray-token",
            alreadyAuthenticated: false,
            autoSubmit: false,
          }}
          onAuthenticated={vi.fn()}
        />,
      );
    });

    expect(api.calls.browserSession).toEqual([]);
    const input = renderer.root.findByType("input");
    expect(input.props.value).toBe("stray-token");

    await act(async () => renderer.unmount());
  });

  it("does not submit a direct URL token if the session check fails", async () => {
    const testWindow = installBrowser("http://localhost/pair#token=offline-token");
    const request = HttpClientRequest.get("http://localhost/api/auth/session");
    const response = HttpClientResponse.fromWeb(request, new Response("Down", { status: 500 }));
    const calls: string[] = [];
    __setPrimaryHttpRunnerForTests(async () => {
      calls.push("call");
      throw new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({ request, response }),
      });
    });

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<PairingRouteSurface auth={LOOPBACK_AUTH} onAuthenticated={vi.fn()} />);
    });

    // Token stripped immediately; only the failed session check ran, never browserSession.
    expect(testWindow.location.hash).toBe("");
    expect(calls).toHaveLength(1);
    const input = renderer.root.findByType("input");
    expect(input.props.value).toBe("offline-token");

    await act(async () => renderer.unmount());
  });
});

describe("HostedPairingRouteSurface", () => {
  afterEach(() => {
    clearOpenedHostedPairingRequest();
    vi.unstubAllGlobals();
  });

  it("shows only the normalized origin with odd ports in full and clears the request on cancel", async () => {
    const testWindow = installBrowser(
      "https://app.t3.codes/pair?host=https%3A%2F%2FMy-Box.Example.com%3A8443%2Fspoofed%3Fx%3D1#token=hosted-token",
    );
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<HostedPairingRouteSurface />);
    });

    expect(testWindow.location.hash).toBe("");
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("https://my-box.example.com:8443");
    expect(text).not.toContain("spoofed");

    const cancel = findButton(renderer.root, "Cancel")!;
    await act(async () => {
      cancel.props.onClick();
    });
    expect(openedHostedPairingRequest(new URL("https://app.t3.codes/pair"))).toBeNull();

    await act(async () => renderer.unmount());
  });

  it("refuses links with userinfo without showing the raw host", async () => {
    const testWindow = installBrowser(
      "https://app.t3.codes/pair?host=https%3A%2F%2Ftrusted.local%40evil.example#token=hosted-token",
    );
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<HostedPairingRouteSurface />);
    });

    expect(testWindow.location.hash).toBe("");
    const text = JSON.stringify(renderer.toJSON());
    expect(text).not.toContain("trusted.local");
    expect(text).not.toContain("evil.example");
    expect(findButton(renderer.root, "Add computer")).toBeUndefined();
    // The router looks again once the token left the address: the refusal has to stay readable.
    expect(openedHostedPairingRequest(new URL("https://app.t3.codes/pair"))).not.toBeNull();

    await act(async () => renderer.unmount());
  });

  it("refuses non-https links to public hosts", async () => {
    installBrowser(
      "https://app.t3.codes/pair?host=http%3A%2F%2Fpublic.example.com%3A3773#token=hosted-token",
    );
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<HostedPairingRouteSurface />);
    });

    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("unencrypted");
    expect(findButton(renderer.root, "Add computer")).toBeUndefined();
    // The router looks again once the token left the address: the refusal has to stay readable.
    expect(openedHostedPairingRequest(new URL("https://app.t3.codes/pair"))).not.toBeNull();

    await act(async () => renderer.unmount());
  });
});
