// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - dialer needs pinned lookup, SNI, redirect refusal, exact WebSocket upgrade status codes, and pre-consumer pending-buffer timeout.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { NodeWS } from "@effect/platform-node-shared/NodeSocket";
import { LINK_LIMITS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  createPinnedLookup,
  publicAddresses,
  type PublicAddressChecker,
} from "../net/publicAddresses.ts";
import { parseLinkOrigin, type ParsedLinkInvite } from "./inviteUrl.ts";

const MAX_TOKEN_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const LINK_USER_AGENT = "SSHCode-Link/1";
const BACKPRESSURE_POLL_MS = 25;

/** Max inbound messages buffered in `wrapNodeWebSocket` before `onMessage` attaches (H5). */
export const LINK_PENDING_WIRE_MESSAGES_CAP = 64;
/** Above this `bufferedAmount`, outbound sends stop and wait for drain (H5). */
export const LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
/** Max time without drain progress before closing with 1008 (H5). */
export const LINK_BACKPRESSURE_TIMEOUT_MS = 10_000;
/** Visible printable ASCII token characters only — no whitespace, CR/LF, or control chars (L2). */
export const LINK_BEARER_TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;

const tlsServernameOption = (host: string): { readonly servername?: string } =>
  NodeNet.isIP(host) === 0 ? { servername: host } : {};

const formatUrlHost = (address: string): string =>
  address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;

const LINK_MATCH_CODE_PATTERN = /^\d{4}$/;

const TokenExchangeResponse = Schema.Struct({
  access_token: Schema.String.check(Schema.isPattern(LINK_BEARER_TOKEN_PATTERN)),
  token_type: Schema.String,
  match_code: Schema.optionalKey(Schema.String),
});
const decodeTokenResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(TokenExchangeResponse),
);

export class LinkDialError extends Schema.TaggedError<LinkDialError>()("LinkDialError", {
  reason: Schema.Literals([
    "blocked-address",
    "redirect",
    "unauthorized",
    "http-error",
    "invalid-response",
    "network",
    "invalid-origin",
  ]),
  message: Schema.String,
  statusCode: Schema.optionalKey(Schema.Number),
}) {}

export class LinkSocketSendError extends Schema.TaggedError<LinkSocketSendError>()(
  "LinkSocketSendError",
  {
    message: Schema.String,
  },
) {}

export interface LinkWireSocket {
  readonly send: (text: string) => Effect.Effect<void, LinkSocketSendError>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly onMessage: (handler: (data: string | Uint8Array, isBinary: boolean) => void) => void;
  readonly onClose: (handler: (code: number, reason: string) => void) => void;
  readonly isOpen: () => boolean;
  readonly pause?: () => void;
  readonly resume?: () => void;
  readonly bufferedAmount?: () => number;
}

export interface WrapNodeWebSocketOptions {
  readonly maxPendingMessages?: number;
  readonly outboundHighWaterBytes?: number;
  readonly backpressureTimeoutMs?: number;
}

/**
 * Wraps a Node `ws` WebSocket (client or server side) into a `LinkWireSocket`:
 * - bounds pre-consumer `pendingMessages`, pausing the socket at cap and closing 1008 on overflow or timeout (H5)
 * - checks `ws.bufferedAmount` on outbound sends: above 1 MiB stops sending and closes 1008 after 10 s without progress (H5)
 */
export const wrapNodeWebSocket = (
  ws: NodeWS.WebSocket,
  options: WrapNodeWebSocketOptions = {},
): LinkWireSocket => {
  const maxPendingMessages = options.maxPendingMessages ?? LINK_PENDING_WIRE_MESSAGES_CAP;
  const outboundHighWaterBytes =
    options.outboundHighWaterBytes ?? LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES;
  const backpressureTimeoutMs = options.backpressureTimeoutMs ?? LINK_BACKPRESSURE_TIMEOUT_MS;

  const messageHandlers: Array<(data: string | Uint8Array, isBinary: boolean) => void> = [];
  const pendingMessages: Array<{
    readonly payload: string | Uint8Array;
    readonly isBinary: boolean;
  }> = [];
  const closeHandlers: Array<(code: number, reason: string) => void> = [];
  let closedInfo: { readonly code: number; readonly reason: string } | undefined;
  let pausedByWrapper = false;
  let pausedByConsumer = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;

  const safePause = () => {
    if (ws.readyState !== NodeWS.WebSocket.OPEN) return;
    try {
      ws.pause();
    } catch {
      // Ignore if socket transitioned out of OPEN.
    }
  };

  const safeResume = () => {
    if (ws.readyState !== NodeWS.WebSocket.OPEN) return;
    try {
      ws.resume();
    } catch {
      // Ignore if socket transitioned out of OPEN.
    }
  };

  const clearPendingTimer = () => {
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
  };

  const closeWithBackpressure = (reason: string) => {
    clearPendingTimer();
    pendingMessages.length = 0;
    if (ws.readyState === NodeWS.WebSocket.OPEN || ws.readyState === NodeWS.WebSocket.CONNECTING) {
      ws.close(1008, reason);
    }
  };

  ws.on("message", (raw, isBinary) => {
    const payload = isBinary
      ? Buffer.isBuffer(raw)
        ? new Uint8Array(raw)
        : Array.isArray(raw)
          ? new Uint8Array(Buffer.concat(raw))
          : new Uint8Array(Buffer.from(raw))
      : typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
    if (messageHandlers.length === 0) {
      if (pendingMessages.length >= maxPendingMessages) {
        closeWithBackpressure("Inbound pending buffer full");
        return;
      }
      pendingMessages.push({ payload, isBinary });
      if (pendingMessages.length >= maxPendingMessages) {
        pausedByWrapper = true;
        safePause();
        if (pendingTimer === undefined) {
          pendingTimer = setTimeout(() => {
            pendingTimer = undefined;
            if (messageHandlers.length === 0 && pendingMessages.length >= maxPendingMessages) {
              closeWithBackpressure("Inbound buffer backpressure timeout");
            }
          }, backpressureTimeoutMs);
          pendingTimer.unref?.();
        }
      }
      return;
    }
    for (const handler of messageHandlers) handler(payload, isBinary);
  });

  ws.on("close", (code, reasonBuf) => {
    clearPendingTimer();
    // Replay already received frames in order before reporting close to a late consumer.
    const reason = reasonBuf.toString("utf8");
    closedInfo = { code, reason };
    for (const handler of closeHandlers) handler(code, reason);
  });

  // Prevent unhandled EventEmitter errors after connection opens.
  ws.on("error", () => {});

  const awaitOutboundBackpressure = Effect.gen(function* () {
    let lastBuffered = ws.bufferedAmount;
    let lastProgressAt = yield* Clock.currentTimeMillis;
    while (ws.readyState === NodeWS.WebSocket.OPEN && ws.bufferedAmount > outboundHighWaterBytes) {
      const nowMs = yield* Clock.currentTimeMillis;
      const currentBuffered = ws.bufferedAmount;
      if (currentBuffered < lastBuffered) {
        lastBuffered = currentBuffered;
        lastProgressAt = nowMs;
      } else if (nowMs - lastProgressAt >= backpressureTimeoutMs) {
        closeWithBackpressure("Outbound buffer backpressure timeout");
        return yield* Effect.fail(
          new LinkSocketSendError({ message: "Outbound buffer backpressure timeout" }),
        );
      }
      yield* Effect.sleep(Duration.millis(BACKPRESSURE_POLL_MS));
    }
    if (ws.readyState !== NodeWS.WebSocket.OPEN) {
      return yield* Effect.fail(new LinkSocketSendError({ message: "WebSocket is not open" }));
    }
  });

  const monitorSendStall = Effect.gen(function* () {
    let lastBuffered = ws.bufferedAmount;
    let lastProgressAt = yield* Clock.currentTimeMillis;
    while (ws.readyState === NodeWS.WebSocket.OPEN) {
      yield* Effect.sleep(Duration.millis(BACKPRESSURE_POLL_MS));
      if (ws.readyState !== NodeWS.WebSocket.OPEN) {
        return yield* Effect.fail(new LinkSocketSendError({ message: "WebSocket is not open" }));
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const currentBuffered = ws.bufferedAmount;
      if (currentBuffered < lastBuffered) {
        lastBuffered = currentBuffered;
        lastProgressAt = nowMs;
      } else if (nowMs - lastProgressAt >= backpressureTimeoutMs) {
        closeWithBackpressure("Outbound buffer backpressure timeout");
        return yield* Effect.fail(
          new LinkSocketSendError({ message: "Outbound buffer backpressure timeout" }),
        );
      }
    }
    return yield* Effect.fail(new LinkSocketSendError({ message: "WebSocket is not open" }));
  });

  return {
    send: (text) =>
      Effect.gen(function* () {
        if (ws.readyState !== NodeWS.WebSocket.OPEN) {
          return yield* Effect.fail(new LinkSocketSendError({ message: "WebSocket is not open" }));
        }
        if (ws.bufferedAmount > outboundHighWaterBytes) {
          yield* awaitOutboundBackpressure;
        }
        const write = Effect.callback<void, LinkSocketSendError>((resume) => {
          if (ws.readyState !== NodeWS.WebSocket.OPEN) {
            resume(Effect.fail(new LinkSocketSendError({ message: "WebSocket is not open" })));
            return;
          }
          ws.send(text, (error) => {
            if (error) resume(Effect.fail(new LinkSocketSendError({ message: error.message })));
            else resume(Effect.void);
          });
        });
        yield* Effect.raceFirst(write, monitorSendStall);
      }),
    close: (code = 1000, reason = "") =>
      Effect.sync(() => {
        clearPendingTimer();
        pendingMessages.length = 0;
        if (
          ws.readyState === NodeWS.WebSocket.OPEN ||
          ws.readyState === NodeWS.WebSocket.CONNECTING
        ) {
          ws.close(code, reason);
        }
      }),
    onMessage: (handler) => {
      clearPendingTimer();
      messageHandlers.push(handler);
      if (pendingMessages.length > 0) {
        const flushed = pendingMessages.splice(0, pendingMessages.length);
        for (const item of flushed) handler(item.payload, item.isBinary);
      }
      if (pausedByWrapper) {
        pausedByWrapper = false;
        if (!pausedByConsumer) safeResume();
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
    pause: () => {
      pausedByConsumer = true;
      safePause();
    },
    resume: () => {
      pausedByConsumer = false;
      if (!pausedByWrapper) safeResume();
    },
    bufferedAmount: () => ws.bufferedAmount,
  };
};

export interface LinkRedeemResult {
  readonly accessToken: string;
  readonly matchCode?: string;
}

export interface LinkDialerTransport {
  readonly redeemInvite: (
    invite: ParsedLinkInvite,
  ) => Effect.Effect<LinkRedeemResult, LinkDialError>;
  readonly openSocket: (
    origin: string,
    token: string,
  ) => Effect.Effect<LinkWireSocket, LinkDialError>;
}

export interface LiveLinkDialerTransportOptions {
  /** Replaced in tests by dependency injection; defaults to the hardened `publicAddresses` checker. */
  readonly addressChecker?: PublicAddressChecker;
  /** Explicit test-only port override; production always dials port 443. */
  readonly port?: number;
  /** Explicit test-only TLS trust anchor for local fake-host fixtures. */
  readonly tls?: {
    readonly ca?: string | Buffer;
    readonly rejectUnauthorized?: boolean;
  };
  readonly handshakeTimeoutMs?: number;
}

/**
 * Production HTTPS + WSS dialer transport (§6.5):
 * - resolves the invite host once through `addressChecker` (default: hardened `publicAddresses`)
 * - pins the connection lookup strictly to those checked addresses (no DNS rebinding)
 * - sets TLS SNI (`servername`) and `Host` header to the invite host
 * - refuses redirects on both `/oauth/token` and `/api/link/v1/ws`
 * - sends no `Origin` header and no DPoP header
 * - surfaces exact HTTP status codes (e.g. 401 vs 302) on upgrade rejection
 */
export const makeLiveLinkDialerTransport = (
  options: LiveLinkDialerTransportOptions = {},
): LinkDialerTransport => {
  const addressChecker = options.addressChecker ?? publicAddresses;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const port = options.port ?? 443;

  const resolveChecked = (host: string) =>
    Effect.tryPromise({
      try: () => addressChecker(host),
      catch: () =>
        new LinkDialError({
          reason: "blocked-address",
          message:
            "The other computer's address could not be found. Check the connection, then try again.",
        }),
    }).pipe(
      Effect.flatMap((addresses) =>
        addresses && addresses.length > 0
          ? Effect.succeed(addresses)
          : Effect.fail(
              new LinkDialError({
                reason: "blocked-address",
                message:
                  "This address belongs to a private network, so SSHCode did not connect. Ask for a new link.",
              }),
            ),
      ),
    );

  const redeemInvite: LinkDialerTransport["redeemInvite"] = (invite) =>
    Effect.gen(function* () {
      const addresses = yield* resolveChecked(invite.host);
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: invite.secret,
      }).toString();
      const bodyBytes = Buffer.from(body, "utf8");

      return yield* Effect.callback<LinkRedeemResult, LinkDialError>((resume) => {
        const agent = new NodeHttps.Agent({
          keepAlive: false,
          lookup: createPinnedLookup(addresses),
          autoSelectFamily: true,
          ...tlsServernameOption(invite.host),
          ...(options.tls?.ca !== undefined ? { ca: options.tls.ca } : {}),
          rejectUnauthorized: options.tls?.rejectUnauthorized ?? true,
        });
        let settled = false;
        const done = (effect: Effect.Effect<LinkRedeemResult, LinkDialError>) => {
          if (settled) return;
          settled = true;
          agent.destroy();
          resume(effect);
        };

        // Node's net.connect skips `lookup` for IP literals; use the checked address directly so
        // injected address checkers (and pinned answers) always control the TCP destination.
        const connectHostname =
          NodeNet.isIP(invite.host) !== 0 ? addresses[0]!.address : invite.host;
        const reqOptions: NodeHttps.RequestOptions = {
          hostname: connectHostname,
          port,
          path: "/oauth/token",
          method: "POST",
          agent,
          headers: {
            Host: invite.hostHeader,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            "Content-Length": String(bodyBytes.byteLength),
            "User-Agent": LINK_USER_AGENT,
          },
        };
        const req = NodeHttps.request(reqOptions, (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            done(
              Effect.fail(
                new LinkDialError({
                  reason: "redirect",
                  statusCode: status,
                  message:
                    "The address of the other computer leads somewhere else, so SSHCode did not connect. Ask for a new link.",
                }),
              ),
            );
            return;
          }
          if (status === 401 || status === 403) {
            res.destroy();
            done(
              Effect.fail(
                new LinkDialError({
                  reason: "unauthorized",
                  statusCode: status,
                  message:
                    "The other computer did not take the invite. It may have expired: ask for a new one.",
                }),
              ),
            );
            return;
          }
          if (status !== 200) {
            res.destroy();
            done(
              Effect.fail(
                new LinkDialError({
                  reason: "http-error",
                  statusCode: status,
                  message: `The other computer did not take the invite (error ${status}). Ask for a new one.`,
                }),
              ),
            );
            return;
          }
          const chunks: Array<Buffer> = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > MAX_TOKEN_RESPONSE_BYTES) {
              res.destroy();
              done(
                Effect.fail(
                  new LinkDialError({
                    reason: "invalid-response",
                    message:
                      "The other computer's answer could not be read. Update SSHCode on both computers.",
                  }),
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const decoded = decodeTokenResponse(raw);
            if (Option.isNone(decoded) || decoded.value.token_type.toLowerCase() !== "bearer") {
              done(
                Effect.fail(
                  new LinkDialError({
                    reason: "invalid-response",
                    message:
                      "The other computer's answer could not be read. Update SSHCode on both computers.",
                  }),
                ),
              );
              return;
            }
            const rawMatchCode = decoded.value.match_code;
            const matchCode =
              rawMatchCode !== undefined && LINK_MATCH_CODE_PATTERN.test(rawMatchCode)
                ? rawMatchCode
                : undefined;
            done(
              Effect.succeed({
                accessToken: decoded.value.access_token,
                ...(matchCode === undefined ? {} : { matchCode }),
              }),
            );
          });
          res.on("error", () => {
            done(
              Effect.fail(
                new LinkDialError({
                  reason: "network",
                  message: "The other computer stopped answering. Try again.",
                }),
              ),
            );
          });
        });

        req.setTimeout(handshakeTimeoutMs, () => {
          req.destroy();
          done(
            Effect.fail(
              new LinkDialError({
                reason: "network",
                message:
                  "The other computer did not answer in time. Check that it is on and online.",
              }),
            ),
          );
        });
        req.on("error", () => {
          done(
            Effect.fail(
              new LinkDialError({
                reason: "network",
                message: "The other computer did not answer. Check that it is on and online.",
              }),
            ),
          );
        });
        req.end(bodyBytes);

        return Effect.sync(() => {
          if (!settled) req.destroy();
        });
      });
    }).pipe(
      // `setTimeout` above only counts silence: an address that keeps dripping bytes ends here.
      Effect.timeoutOrElse({
        duration: Duration.millis(2 * handshakeTimeoutMs),
        orElse: () =>
          Effect.fail(
            new LinkDialError({
              reason: "network",
              message: "The other computer did not answer in time. Check that it is on and online.",
            }),
          ),
      }),
    );

  const openSocket: LinkDialerTransport["openSocket"] = (origin, token) =>
    Effect.gen(function* () {
      const parsed = parseLinkOrigin(origin);
      if (!parsed) {
        return yield* Effect.fail(
          new LinkDialError({
            reason: "invalid-origin",
            message:
              "The saved link to this computer is damaged. Remove it, then link the computer again.",
          }),
        );
      }
      if (!LINK_BEARER_TOKEN_PATTERN.test(token)) {
        return yield* Effect.fail(
          new LinkDialError({
            reason: "invalid-response",
            message:
              "The saved link to this computer is damaged. Remove it, then link the computer again.",
          }),
        );
      }
      const addresses = yield* resolveChecked(parsed.host);
      const wsHostHeader =
        NodeNet.isIP(parsed.host) !== 0 ? formatUrlHost(addresses[0]!.address) : parsed.hostHeader;
      const socketUrl =
        options.port !== undefined
          ? `wss://${wsHostHeader}:${options.port}/api/link/v1/ws`
          : `wss://${wsHostHeader}/api/link/v1/ws`;

      return yield* Effect.callback<LinkWireSocket, LinkDialError>((resume) => {
        const agent = new NodeHttps.Agent({
          keepAlive: false,
          lookup: createPinnedLookup(addresses),
          autoSelectFamily: true,
          ...tlsServernameOption(parsed.host),
          ...(options.tls?.ca !== undefined ? { ca: options.tls.ca } : {}),
          rejectUnauthorized: options.tls?.rejectUnauthorized ?? true,
        });
        let settled = false;
        const done = (effect: Effect.Effect<LinkWireSocket, LinkDialError>) => {
          if (settled) return;
          settled = true;
          resume(effect);
        };

        const wsOptions = {
          agent,
          headers: {
            Authorization: `Bearer ${token}`,
            Host: parsed.hostHeader,
            "User-Agent": LINK_USER_AGENT,
          },
          followRedirects: false,
          maxPayload: LINK_LIMITS.frameBytes,
          handshakeTimeout: handshakeTimeoutMs,
          closeTimeout: 1000,
          perMessageDeflate: false,
        };
        let ws: NodeWS.WebSocket;
        try {
          ws = new NodeWS.WebSocket(socketUrl, [], wsOptions);
        } catch {
          agent.destroy();
          done(
            Effect.fail(
              new LinkDialError({
                reason: "invalid-response",
                message: "The link to the other computer did not open. Try again.",
              }),
            ),
          );
          return;
        }
        ws.once("close", () => agent.destroy());

        ws.once("unexpected-response", (_req, res) => {
          const status = res.statusCode ?? 0;
          res.destroy();
          ws.terminate();
          if (status === 401) {
            done(
              Effect.fail(
                new LinkDialError({
                  reason: "unauthorized",
                  statusCode: 401,
                  message: "The other side ended this link.",
                }),
              ),
            );
            return;
          }
          if (status >= 300 && status < 400) {
            done(
              Effect.fail(
                new LinkDialError({
                  reason: "redirect",
                  statusCode: status,
                  message:
                    "The address of the other computer leads somewhere else, so SSHCode did not connect. Ask for a new link.",
                }),
              ),
            );
            return;
          }
          done(
            Effect.fail(
              new LinkDialError({
                reason: "http-error",
                statusCode: status,
                message: `The other computer refused the link (error ${status}). Try again later.`,
              }),
            ),
          );
        });

        ws.once("open", () => {
          done(Effect.succeed(wrapNodeWebSocket(ws)));
        });

        ws.once("error", () => {
          done(
            Effect.fail(
              new LinkDialError({
                reason: "network",
                message:
                  "The link to the other computer did not open. Check that it is on and online.",
              }),
            ),
          );
        });

        return Effect.sync(() => {
          if (!settled) {
            ws.terminate();
            agent.destroy();
          }
        });
      });
    });

  return { redeemInvite, openSocket };
};
