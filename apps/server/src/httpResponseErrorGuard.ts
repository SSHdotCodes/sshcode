// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeHttp from "node:http";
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
