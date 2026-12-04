import { type PreparedConnection, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { E2eClient } from "@t3tools/client-runtime/e2e/client";
import { fetchEnvironmentSessionState } from "@t3tools/client-runtime/state/session";
import {
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
  EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { EncryptedStream, RequestHead } from "@t3tools/shared/e2e/streams";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

/**
 * The web and desktop gate of end-to-end by default: the app runtime has to provide the E2E
 * client, or the connection layer never considers an encrypted socket at all.
 */

class FakeChannel {
  postMessage() {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

/** What a browser has, as far as keeping keys goes; the database is opened only on use. */
function stubBrowser(window: object) {
  vi.stubGlobal("window", window);
  vi.stubGlobal("indexedDB", { open: () => ({ addEventListener() {} }) });
  vi.stubGlobal("navigator", { locks: { request: (_name: string, run: () => unknown) => run() } });
  vi.stubGlobal("BroadcastChannel", FakeChannel);
}

async function runtimeClient() {
  vi.resetModules();
  const { runtime } = await import("./runtime");
  return runtime.runPromise(Effect.serviceOption(E2eClient));
}

afterEach(() => vi.unstubAllGlobals());

describe("the app runtime's E2E client", () => {
  it("is provided in a browser, as web or as the desktop app", async () => {
    stubBrowser({});
    const web = Option.getOrThrow(await runtimeClient());
    expect(web.platform.client.surface).toBe("web");
    expect(web.platform.primitives).toBeDefined();
    // One instance: the connection layer and environmentFetch must share its sessions.
    const { runtime } = await import("./runtime");
    expect(Option.getOrThrow(await runtime.runPromise(Effect.serviceOption(E2eClient)))).toBe(web);

    stubBrowser({ desktopBridge: {} });
    const desktop = Option.getOrThrow(await runtimeClient());
    expect(desktop.platform.client.surface).toBe("desktop");
  });

  it("is absent where the browser cannot keep keys, so connections are made as before", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("indexedDB", undefined);
    expect(Option.isNone(await runtimeClient())).toBe(true);
  });

  it("has no crypto outside a secure context: the client stays, encrypted routes do not", async () => {
    stubBrowser({});
    vi.stubGlobal("crypto", { getRandomValues: globalThis.crypto.getRandomValues });
    const client = Option.getOrThrow(await runtimeClient());
    expect(client.platform.primitives).toBeUndefined();
  });
  it("sends an encrypted environment's requests through its session, never the browser's fetch", async () => {
    // The web and desktop side of the 12-03 phone bug (Send disabled with only the T3 Connect
    // route): the lookup of what a session may do is a typed HTTP request, and on an encrypted
    // route it has to ride the session like an image or an upload does.
    stubBrowser({});
    const browserFetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", browserFetch);
    vi.resetModules();
    const { runtime } = await import("./runtime");
    const { environmentFetch } = await import("./environmentFetch");
    const environmentId = EnvironmentId.make("studio-mac");
    const origin = pseudoOrigin(environmentId);
    // The Mac as session mode prepares it: requests go to the pseudo-origin, no login outside.
    const prepared: PreparedConnection = {
      environmentId,
      label: "Studio",
      httpBaseUrl: origin,
      displayBaseUrl: "https://tunnel.example.test",
      socketUrl: "https://tunnel.example.test",
      httpAuthorization: null,
      target: new RelayConnectionTarget({ environmentId, label: "Studio" }),
      e2e: true,
    };
    const upload = new Uint8Array(40_000).fill(7);
    const seen: Array<{ readonly head: RequestHead; readonly bodyBytes: number }> = [];

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const { sessions } = Option.getOrThrow(yield* Effect.serviceOption(E2eClient));
        // An open session for the Mac in the app's own E2E client. The handshake and records
        // are the shared client's and are tested there; here, which requests reach it.
        let nextId = 1;
        expect(sessions.connecting(environmentId)).toBe(true);
        sessions.opened(environmentId, {
          openStream: async (head, options) => {
            let bodyBytes = 0;
            const respond = () => {
              seen.push({ head, bodyBytes });
              const body =
                head.p === "/api/auth/session"
                  ? JSON.stringify({
                      authenticated: true,
                      auth: {
                        policy: "remote-reachable",
                        bootstrapMethods: ["one-time-token"],
                        sessionMethods: ["dpop-access-token"],
                        sessionCookieName: "t3_session",
                      },
                      scopes: AuthStandardClientScopes,
                      sessionMethod: "dpop-access-token",
                    })
                  : `answered ${head.m} ${head.p}`;
              sessions.dispatch(environmentId, {
                type: "response",
                stream,
                head: { s: 200, h: [["content-type", "application/json"]], z: false },
                fin: false,
              });
              sessions.dispatch(environmentId, {
                type: "body",
                stream,
                bytes: new TextEncoder().encode(body),
                fin: true,
              });
              sessions.dispatch(environmentId, {
                type: "stream-end",
                stream,
                end: { kind: "complete" },
              });
            };
            const stream = {
              id: nextId++,
              writeBody: async (bytes: Uint8Array, fin?: boolean) => {
                bodyBytes += bytes.length;
                if (fin) setTimeout(respond, 0);
              },
              consume: () => {},
              reset: () => {},
            } as unknown as EncryptedStream;
            // After the caller has started listening for this stream's events.
            if (options?.fin) setTimeout(respond, 0);
            return stream;
          },
        });
        const session = yield* fetchEnvironmentSessionState({ prepared, signer: Option.none() });
        const [image, uploaded] = yield* Effect.promise(() =>
          Promise.all([
            environmentFetch(`${origin}/api/assets/image-1`).then((response) => response.text()),
            environmentFetch(`${origin}/api/attachments/upload/upload-1`, {
              method: "POST",
              body: upload,
            }).then((response) => response.text()),
          ]),
        );
        return { session, image, uploaded };
      }),
    );

    expect(sessionGrantsScope(result.session, AuthOrchestrationOperateScope)).toBe(true);
    expect(result.image).toBe("answered GET /api/assets/image-1");
    expect(result.uploaded).toBe("answered POST /api/attachments/upload/upload-1");
    expect(seen.map((request) => `${request.head.m} ${request.head.p}`).toSorted()).toEqual([
      "GET /api/assets/image-1",
      "GET /api/auth/session",
      "POST /api/attachments/upload/upload-1",
    ]);
    expect(seen.find((request) => request.head.m === "POST")?.bodyBytes).toBe(upload.length);
    expect(browserFetch).not.toHaveBeenCalled();
  });
});
