// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

/**
 * Node surfaces late socket write failures (EPIPE, ECONNRESET,
 * ERR_STREAM_DESTROYED) as "error" events. An "error" event without a
 * listener escalates into an uncaught exception and terminates the whole
 * server process, taking every other client and all in-flight provider
 * work with it.
 *
 * Two emitters need coverage:
 *
 * - Upgrade sockets. Once a connection upgrades (the websocket RPC path,
 *   including its auth rejection responses), Node's http server detaches
 *   its own socket error handling, so the raw socket has no listener at
 *   all until the websocket server adopts it.
 * - Server responses. Response streams have no default error listener
 *   either.
 *
 * A disconnected client only affects its own request: the request fiber is
 * already interrupted through the response "close" event, so the write
 * failure needs no handling beyond being observed.
 */
export function guardHttpResponseWriteErrors<T extends NodeHttp.Server>(
  server: T,
  onError?: (error: unknown) => void,
): T {
  server.on("request", (_request, response) => {
    response.on("error", (error) => {
      onError?.(error);
    });
  });
  server.on("upgrade", (_request, socket) => {
    socket.on("error", (error) => {
      onError?.(error);
    });
  });
  return server;
}

export const TUNNEL_IDLE_TIMEOUT_MS = 5 * 60_000;
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Node closes an idle connection after 5 seconds. For a client behind a tunnel that ends on this
 * computer, each new one costs a round trip through it before the request even starts, so those
 * stay open for minutes. They cannot go stale: a tunnel that ends closes them here. One straight
 * from another device can, when that device changes networks, and keeps the 5 seconds.
 */
export function keepIdleTunnelConnections<T extends NodeHttp.Server>(server: T): T {
  server.on("request", (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const { socket } = request;
    if (!LOOPBACK_PEERS.has(socket.remoteAddress ?? "")) return;
    // Runs after Node's own listener, which sets the 5 seconds until the next request.
    response.once("finish", () => socket.setTimeout(TUNNEL_IDLE_TIMEOUT_MS));
  });
  return server;
}

export const KEEP_ALIVE_AFTER_MS = 60_000;

/**
 * A client that lost its network or its power sends no goodbye. With nothing to send it either,
 * the server never notices, and the connection stays open with everything kept for it. After a
 * quiet minute the system asks the other side, and closes a connection that does not answer.
 */
export function closeVanishedClients<T extends NodeHttp.Server>(server: T): T {
  server.on("connection", (socket: NodeNet.Socket) => {
    socket.setKeepAlive(true, KEEP_ALIVE_AFTER_MS);
  });
  return server;
}

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;
const longUploadSockets = new WeakSet<object>();

/**
 * Node ends a request whose body is not complete within `requestTimeout`, which a large upload
 * on a slow link exceeds. Node reports that as a `clientError` and closes the socket only when
 * nothing takes the event, so taking it for a socket `allowLongUpload` marked keeps that upload
 * open and leaves the limit on every other request.
 */
export function exemptLongUploadsFromRequestTimeout<T extends NodeHttp.Server>(server: T): T {
  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    const [error, socket] = args;
    return event === "clientError" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_HTTP_REQUEST_TIMEOUT" &&
      typeof socket === "object" &&
      socket !== null &&
      longUploadSockets.has(socket)
      ? true
      : emit(event, ...args);
  };
  return server;
}

/** Call once an upload is accepted. A socket that goes quiet is closed instead. */
export function allowLongUpload(request: {
  readonly socket: NodeStream.Duplex;
  setTimeout(msecs: number): unknown;
  once(event: "close", listener: () => void): unknown;
}): void {
  const { socket } = request;
  longUploadSockets.add(socket);
  request.setTimeout(UPLOAD_STALL_TIMEOUT_MS);
  // A kept-alive socket carries other requests next, which keep the usual limit.
  request.once("close", () => longUploadSockets.delete(socket));
}

/** What a stopping server leaves its clients to take the close, or the rest of an answer. */
export const CLOSE_GRACE_MS = 2_000;

/**
 * A server only finishes closing once every connection has ended, and a client that went silent
 * never ends its own: a sleeping phone, or a computer that lost its network. `ws` gives up on one
 * after 30 seconds and Node never does, so a stop took that long, or lasted until the system
 * killed the server. Whatever is still open after a short grace is dropped instead.
 */
export function dropSilentClientsOnClose<T extends NodeHttp.Server>(
  server: T,
  graceMs = CLOSE_GRACE_MS,
): T {
  const open = new Set<NodeNet.Socket>();
  // An upgraded socket leaves the server's own list (`closeAllConnections`), so keep one here.
  server.on("connection", (socket: NodeNet.Socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
  });
  const close = server.close.bind(server);
  server.close = (callback) => {
    setTimeout(() => {
      for (const socket of open) socket.destroy();
    }, graceMs).unref();
    return close(callback);
  };
  return server;
}
