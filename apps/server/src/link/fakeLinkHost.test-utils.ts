// @effect-diagnostics nodeBuiltinImport:off - test fixture runs a local TLS HTTPS + WebSocket fake host speaking sshcode-link/1.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import { NodeWS } from "@effect/platform-node-shared/NodeSocket";
import type { LinkFrame } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { PublicAddressChecker } from "../net/publicAddresses.ts";
import type { LinkRequireGate, LinkRequireState } from "./LinkRuntime.ts";
import { LinkSocketSendError, type LinkWireSocket } from "./LinkDialerTransport.ts";

export const TEST_HOST_NAME = "host.example.test";

// Test-only self-signed P-256 certificate for DNS:host.example.test (not a secret).
export const TEST_HOST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgMEwTgmNfaVAmIUqA
a28ERJCSL1dBx70gZGwBpHwZm52hRANCAAR3A4PxBobUaDExGmOCNFAotQCliRj2
Z+on91iFNhAAdyWk43KfGLMZeDCDtv9qRYQXZAcSvhOIMvOl83DnwohH
-----END PRIVATE KEY-----
`;

export const TEST_HOST_CERT = `-----BEGIN CERTIFICATE-----
MIIBiTCCATCgAwIBAgIUN5TcSMLRdYRLJjdNgjhucXN8a1EwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRaG9zdC5leGFtcGxlLnRlc3QwHhcNMjYxMjAxMDAwMTEyWhcN
MzYxMTI4MDAwMTEyWjAcMRowGAYDVQQDDBFob3N0LmV4YW1wbGUudGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABHcDg/EGhtRoMTEaY4I0UCi1AKWJGPZn6if3
WIU2EAB3JaTjcp8Ysxl4MIO2/2pFhBdkBxK+E4gy86XzcOfCiEejUDBOMB0GA1Ud
DgQWBBTUiNf00tA+sC8u8dgcYuGVDNUxojAPBgNVHRMBAf8EBTADAQH/MBwGA1Ud
EQQVMBOCEWhvc3QuZXhhbXBsZS50ZXN0MAoGCCqGSM49BAMCA0cAMEQCIFkzqC3b
FmRtOFssAHvuc8Y2aYuI+lk7Wda+3lOzzU/fAiBJ5q8cS13cKxmWmkGK0nJTy+aI
WLXQSGO3ZpUe5bq9RQ==
-----END CERTIFICATE-----
`;

export const makeMemorySecretStore = () => {
  const store = new Map<string, Uint8Array>();
  const service = ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      Effect.sync(() => {
        const value = store.get(name);
        return value ? Option.some(new Uint8Array(value)) : Option.none();
      }),
    set: (name, value) =>
      Effect.sync(() => {
        store.set(name, new Uint8Array(value));
      }),
    create: (name, value) =>
      Effect.sync(() => {
        store.set(name, new Uint8Array(value));
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = store.get(name);
        if (existing) return new Uint8Array(existing);
        const created = new Uint8Array(bytes);
        store.set(name, created);
        return new Uint8Array(created);
      }),
    remove: (name) =>
      Effect.sync(() => {
        store.delete(name);
      }),
  });
  return {
    service,
    has: (name: string) => store.has(name),
    getUtf8: (name: string) => {
      const value = store.get(name);
      return value ? new TextDecoder().decode(value) : undefined;
    },
  };
};

export const makeControllableRequireGate = (initial: LinkRequireState = "off") =>
  Effect.gen(function* () {
    const state = yield* Ref.make<LinkRequireState>(initial);
    const changes = yield* Queue.unbounded<LinkRequireState>();
    const gate: LinkRequireGate = {
      requireState: Ref.get(state),
      changes: Stream.fromQueue(changes),
    };
    const set = (next: LinkRequireState) =>
      Ref.set(state, next).pipe(Effect.andThen(Queue.offer(changes, next)), Effect.asVoid);
    return { gate, set };
  });

export const makeLoopbackAddressChecker =
  (allowedHost: string = TEST_HOST_NAME): PublicAddressChecker =>
  async (host) =>
    host === allowedHost ? [{ address: "127.0.0.1", family: 4 }] : undefined;

export interface FakeHostConnection {
  readonly ws: NodeWS.WebSocket;
  readonly wire: LinkWireSocket;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly receivedFrames: Array<string>;
  readonly sendFrame: (frame: LinkFrame | Record<string, unknown>) => void;
  readonly sendRaw: (raw: string | Buffer) => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly waitForMessage: () => Effect.Effect<string>;
  readonly waitForClose: () => Effect.Effect<{ readonly code: number; readonly reason: string }>;
}

export interface FakeLinkHostOptions {
  readonly tokenResponse?: {
    readonly statusCode?: number;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly accessToken?: string;
  };
  readonly wsUpgradeResponse?: {
    readonly statusCode: number;
    readonly headers?: Record<string, string>;
  };
  readonly validSecret?: string;
  readonly validToken?: string;
  readonly autoWelcome?: {
    readonly status: "pending" | "active";
    readonly matchCode?: string;
    readonly caps?: ReadonlyArray<string>;
  };
}

export const makeFakeLinkHost = (initialOptions: FakeLinkHostOptions = {}) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      let options: FakeLinkHostOptions = { ...initialOptions };
      const validToken = options.validToken ?? "link-bearer-token-1";
      const validSecret = options.validSecret ?? "invite-secret-1";
      const tokenRequests: Array<{
        readonly path: string;
        readonly hostHeader: string | undefined;
        readonly originHeader: string | undefined;
        readonly body: string;
      }> = [];
      const upgradeRequests: Array<{
        readonly path: string;
        readonly hostHeader: string | undefined;
        readonly originHeader: string | undefined;
        readonly authorization: string | undefined;
      }> = [];
      const connections: Array<FakeHostConnection> = [];
      const connectionQueue = yield* Queue.unbounded<FakeHostConnection>();

      const wss = new NodeWS.WebSocketServer({ noServer: true });
      const server = NodeHttps.createServer({ key: TEST_HOST_KEY, cert: TEST_HOST_CERT });

      server.on("request", (req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          tokenRequests.push({
            path: req.url ?? "",
            hostHeader: req.headers.host,
            originHeader: req.headers.origin,
            body,
          });
          if (req.url === "/oauth/token" && req.method === "POST") {
            const override = options.tokenResponse;
            if (override?.statusCode && override.statusCode !== 200) {
              res.writeHead(override.statusCode, override.headers ?? {});
              res.end(override.body ?? "");
              return;
            }
            const form = new URLSearchParams(body);
            if (
              form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
              form.get("subject_token") !== validSecret
            ) {
              res.writeHead(401, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_grant" }));
              return;
            }
            const token = override?.accessToken ?? validToken;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              override?.body ??
                JSON.stringify({
                  access_token: token,
                  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                  token_type: "Bearer",
                  expires_in: 86400,
                  scope: "orchestration:read",
                }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      server.on("upgrade", (req, socket, head) => {
        upgradeRequests.push({
          path: req.url ?? "",
          hostHeader: req.headers.host,
          originHeader: req.headers.origin,
          authorization: req.headers.authorization,
        });
        if (options.wsUpgradeResponse) {
          const status = options.wsUpgradeResponse.statusCode;
          const extra = Object.entries(options.wsUpgradeResponse.headers ?? {})
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join("");
          socket.write(`HTTP/1.1 ${status} Rejected\r\n${extra}Connection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
        if (req.url !== "/api/link/v1/ws") {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        const expected = `Bearer ${options.tokenResponse?.accessToken ?? validToken}`;
        if (req.headers.authorization !== expected) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        if (req.headers.origin !== undefined) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          const receivedFrames: Array<string> = [];
          const messageWaiters: Array<(msg: string) => void> = [];
          const bufferedMessages: Array<string> = [];
          let closedInfo: { readonly code: number; readonly reason: string } | undefined;
          const closeWaiters: Array<
            (info: { readonly code: number; readonly reason: string }) => void
          > = [];
          const messageHandlers: Array<(data: string | Uint8Array, isBinary: boolean) => void> = [];
          const pendingWireMessages: Array<{
            readonly payload: string | Uint8Array;
            readonly isBinary: boolean;
          }> = [];
          const closeHandlers: Array<(code: number, reason: string) => void> = [];

          ws.on("message", (data, isBinary) => {
            const payload = isBinary
              ? Buffer.isBuffer(data)
                ? new Uint8Array(data)
                : new Uint8Array(Buffer.from(data as ArrayBuffer))
              : typeof data === "string"
                ? data
                : Buffer.isBuffer(data)
                  ? data.toString("utf8")
                  : Buffer.concat(
                      Array.isArray(data) ? data : [Buffer.from(data as ArrayBuffer)],
                    ).toString("utf8");
            if (messageHandlers.length === 0) {
              pendingWireMessages.push({ payload, isBinary });
            } else {
              for (const handler of messageHandlers) handler(payload, isBinary);
            }
            if (!isBinary && typeof payload === "string") {
              receivedFrames.push(payload);
              const waiter = messageWaiters.shift();
              if (waiter) waiter(payload);
              else bufferedMessages.push(payload);
              if (options.autoWelcome) {
                try {
                  const parsed = JSON.parse(payload) as { readonly t?: string };
                  if (parsed.t === "hello") {
                    ws.send(
                      JSON.stringify({
                        t: "welcome",
                        v: 1,
                        caps: options.autoWelcome.caps ?? ["msg/1", "facts/1", "files.read/1"],
                        status: options.autoWelcome.status,
                        ...(options.autoWelcome.matchCode
                          ? { matchCode: options.autoWelcome.matchCode }
                          : {}),
                      }),
                    );
                  }
                } catch {
                  // Ignore malformed in test helper
                }
              }
            }
          });
          ws.on("close", (code, reasonBuf) => {
            const info = { code, reason: reasonBuf.toString("utf8") };
            closedInfo = info;
            for (const handler of closeHandlers) handler(info.code, info.reason);
            while (closeWaiters.length > 0) closeWaiters.shift()!(info);
          });

          const wire: LinkWireSocket = {
            send: (text) =>
              Effect.callback<void, LinkSocketSendError>((resume) => {
                if (ws.readyState !== NodeWS.WebSocket.OPEN) {
                  resume(
                    Effect.fail(new LinkSocketSendError({ message: "WebSocket is not open" })),
                  );
                  return;
                }
                ws.send(text, (err) => {
                  if (err) resume(Effect.fail(new LinkSocketSendError({ message: err.message })));
                  else resume(Effect.void);
                });
              }),
            close: (code = 1000, reason = "") =>
              Effect.sync(() => {
                if (
                  ws.readyState === NodeWS.WebSocket.OPEN ||
                  ws.readyState === NodeWS.WebSocket.CONNECTING
                ) {
                  ws.close(code, reason);
                }
              }),
            onMessage: (handler) => {
              messageHandlers.push(handler);
              if (pendingWireMessages.length > 0) {
                const flushed = pendingWireMessages.splice(0, pendingWireMessages.length);
                for (const item of flushed) handler(item.payload, item.isBinary);
              }
            },
            onClose: (handler) => {
              if (closedInfo !== undefined) {
                handler(closedInfo.code, closedInfo.reason);
                return;
              }
              closeHandlers.push(handler);
            },
            isOpen: () => ws.readyState === NodeWS.WebSocket.OPEN,
          };

          const conn: FakeHostConnection = {
            ws,
            wire,
            headers: req.headers,
            receivedFrames,
            sendFrame: (frame) => ws.send(JSON.stringify(frame)),
            sendRaw: (raw) => ws.send(raw),
            close: (code = 1000, reason = "") => ws.close(code, reason),
            waitForMessage: () =>
              Effect.callback<string>((resume) => {
                const next = bufferedMessages.shift();
                if (next !== undefined) {
                  resume(Effect.succeed(next));
                  return;
                }
                messageWaiters.push((msg) => resume(Effect.succeed(msg)));
              }),
            waitForClose: () =>
              Effect.callback<{ readonly code: number; readonly reason: string }>((resume) => {
                if (closedInfo !== undefined) {
                  resume(Effect.succeed(closedInfo));
                  return;
                }
                closeWaiters.push((info) => resume(Effect.succeed(info)));
              }),
          };
          connections.push(conn);
          Queue.offerUnsafe(connectionQueue, conn);
        });
      });

      const port = yield* Effect.callback<number, Error>((resume) => {
        server.once("error", (err) => resume(Effect.fail(err)));
        server.listen(0, "127.0.0.1", () => {
          const address = server.address() as NodeNet.AddressInfo;
          resume(Effect.succeed(address.port));
        });
      });

      return {
        port,
        server,
        wss,
        tokenRequests,
        upgradeRequests,
        connections,
        takeConnection: Queue.take(connectionQueue),
        setOptions: (patch: Partial<FakeLinkHostOptions>) => {
          options = { ...options, ...patch };
        },
        closeAllConnections: () =>
          Effect.sync(() => {
            for (const conn of connections) {
              if (conn.ws.readyState === NodeWS.WebSocket.OPEN) conn.ws.terminate();
            }
          }),
      };
    }),
    ({ server, wss, connections }) =>
      Effect.callback<void>((resume) => {
        for (const conn of connections) conn.ws.terminate();
        wss.close();
        server.close(() => resume(Effect.void));
      }),
  );

export interface InMemoryWireSide {
  readonly socket: LinkWireSocket;
  readonly msgHandlers: Array<(data: string | Uint8Array, isBinary: boolean) => void>;
  readonly deliverClose: (code: number, reason: string) => void;
  readonly isOpen: () => boolean;
  readonly isPaused: () => boolean;
  readonly setBufferedAmount: (bytes: number) => void;
  readonly waitForClose: Effect.Effect<{ readonly code: number; readonly reason: string }>;
  readonly injectRaw: (data: string | Uint8Array, isBinary?: boolean) => void;
  readonly connectPeer: (other: InMemoryWireSide) => void;
  readonly deliverFromPeer: (data: string | Uint8Array, isBinary: boolean) => void;
}

/** In-memory paired LinkWireSockets for deterministic bidirectional protocol tests without TCP. */
export const makeInMemoryWirePair = (): {
  readonly a: InMemoryWireSide;
  readonly b: InMemoryWireSide;
} => {
  const createSide = (): InMemoryWireSide => {
    let open = true;
    let paused = false;
    let bufferedBytes = 0;
    const pausedQueue: Array<{ readonly data: string | Uint8Array; readonly isBinary: boolean }> =
      [];
    const msgHandlers: Array<(data: string | Uint8Array, isBinary: boolean) => void> = [];
    const closeHandlers: Array<(code: number, reason: string) => void> = [];
    let peer: InMemoryWireSide | undefined;
    const closeDeferred = Deferred.makeUnsafe<{ readonly code: number; readonly reason: string }>();

    const deliverFromPeer = (data: string | Uint8Array, isBinary: boolean) => {
      if (!open) return;
      if (paused) {
        pausedQueue.push({ data, isBinary });
        return;
      }
      for (const h of msgHandlers) h(data, isBinary);
    };

    const deliverClose = (code: number, reason: string) => {
      if (!open) return;
      open = false;
      pausedQueue.length = 0;
      Deferred.doneUnsafe(closeDeferred, Exit.succeed({ code, reason }));
      for (const h of closeHandlers) h(code, reason);
    };

    const socket: LinkWireSocket = {
      send: (text) =>
        Effect.suspend(() => {
          if (!open) return Effect.fail(new LinkSocketSendError({ message: "Socket closed" }));
          return Effect.sync(() => {
            queueMicrotask(() => {
              if (!peer || !peer.isOpen()) return;
              peer.deliverFromPeer(text, false);
            });
          });
        }),
      close: (code = 1000, reason = "") =>
        Effect.sync(() => {
          deliverClose(code, reason);
          queueMicrotask(() => {
            peer?.deliverClose(code, reason);
          });
        }),
      onMessage: (handler) => {
        msgHandlers.push(handler);
      },
      onClose: (handler) => {
        closeHandlers.push(handler);
      },
      isOpen: () => open,
      pause: () => {
        paused = true;
      },
      resume: () => {
        if (!paused) return;
        paused = false;
        while (pausedQueue.length > 0) {
          if (paused || !open) break;
          const next = pausedQueue.shift()!;
          for (const h of msgHandlers) h(next.data, next.isBinary);
        }
      },
      bufferedAmount: () => bufferedBytes,
    };

    return {
      socket,
      msgHandlers,
      deliverClose,
      isOpen: () => open,
      isPaused: () => paused,
      setBufferedAmount: (bytes: number) => {
        bufferedBytes = bytes;
      },
      waitForClose: Deferred.await(closeDeferred),
      injectRaw: (data: string | Uint8Array, isBinary = false) => {
        for (const h of msgHandlers) h(data, isBinary);
      },
      connectPeer: (other: InMemoryWireSide) => {
        peer = other;
      },
      deliverFromPeer,
    };
  };

  const a = createSide();
  const b = createSide();
  a.connectPeer(b);
  b.connectPeer(a);
  return { a, b };
};
