import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PREVIEW_STREAM_UPLOAD_MAX_BYTES,
  PREVIEW_STREAM_UPLOAD_MAX_FILES,
  PreviewStreamHostSetup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpPlatform, HttpServerRequest, HttpServerResponse, Multipart } from "effect/http";
import * as Socket from "effect/socket/Socket";

import type { PreviewChannel } from "../e2e/E2eSocket.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { authenticateMediaRequest } from "../auth/http.ts";
import { canUseOwnerBrowser } from "./OwnerMediaRoute.ts";
import { assetResponseHeaders } from "../http.ts";
import { addRoute, defineDispatch, useRouter } from "../http/routeRegistry.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import * as E2eRequestSession from "../auth/E2eRequestSession.ts";
import * as ServerBrowser from "./ServerBrowser.ts";

const PREVIEW_STREAM_ROUTE_PREFIX = "/api/preview-stream";
/** Matches `PREVIEW_STREAM_TAB_GONE_CODE` in the client. */
const TAB_GONE_CODE = 4404;

const DEFAULT_QUALITY = 70;
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_UNACKNOWLEDGED_FRAMES = 64;
const textDecoder = new TextDecoder();

const intParam = (params: URLSearchParams, name: string, fallback: number, max: number) => {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), max) : fallback;
};

const isAck = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "ack";

const parseMessage = (chunk: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof chunk === "string" ? chunk : textDecoder.decode(chunk));
  } catch {
    return null;
  }
};

/**
 * The stream route's dispatch, which the handler branches on and the route
 * guard reads. The socket's thread and tab are the values the handler uses.
 */
export const dispatchPreviewStream = (
  request: Pick<HttpServerRequest.HttpServerRequest, "method" | "headers">,
  url: URL,
) => {
  if (url.pathname === `${PREVIEW_STREAM_ROUTE_PREFIX}/download`) {
    return { branch: "download", entry: "previewStream.download" } as const;
  }
  if (url.pathname === `${PREVIEW_STREAM_ROUTE_PREFIX}/upload`) {
    return request.method === "POST"
      ? ({ branch: "upload", entry: "previewStream.upload" } as const)
      : ({ branch: "method-not-allowed", entry: null } as const);
  }
  if (
    url.pathname !== `${PREVIEW_STREAM_ROUTE_PREFIX}/ws` ||
    request.headers.upgrade?.toLowerCase() !== "websocket"
  ) {
    return { branch: "not-found", entry: null } as const;
  }
  return {
    branch: "socket",
    entry: "previewStream.ws",
    threadId: url.searchParams.get("threadId") ?? "",
    tabId: url.searchParams.get("tabId") ?? "",
  } as const;
};

const makeHandler = (browser: ServerBrowser.ServerBrowser["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
    const dispatch = dispatchPreviewStream(request, url.value);
    if (dispatch.branch === "download") {
      return yield* serveDownload(browser, url.value.searchParams);
    }
    if (dispatch.branch === "upload") return yield* receiveUpload(browser, url.value.searchParams);
    if (dispatch.branch === "method-not-allowed") {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
    if (dispatch.branch === "not-found") {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
    const sessions = yield* SessionStore.SessionStore;
    return yield* serveSocket(browser, request, session, dispatch, url.value.searchParams).pipe(
      Effect.raceFirst(
        sessions
          .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
          .pipe(Effect.ignore, Effect.as(HttpServerResponse.empty())),
      ),
    );
  });

/** Called only after the channel matched this exact route, thread and tab.
 * The outer socket owns revocation. No outer headers or URL credentials apply. */
export const servePreviewChannel = (
  browser: ServerBrowser.ServerBrowser["Service"],
  channel: PreviewChannel,
) =>
  Effect.gen(function* () {
    const { session } = yield* E2eRequestSession.E2eRequestSession;
    const url = new URL(channel.path, "https://channel.e2e.invalid");
    const request = HttpServerRequest.fromWeb(
      new Request(url, { headers: { upgrade: "websocket", connection: "upgrade" } }),
    );
    const dispatch = dispatchPreviewStream(request, url);
    const response =
      dispatch.branch === "socket" && channel.scopes.includes(AuthOrchestrationReadScope)
        ? yield* serveSocket(browser, request, session, dispatch, url.searchParams, channel)
        : HttpServerResponse.empty({ status: 403 });
    if (response.status >= 400)
      yield* Effect.promise(() =>
        channel.stream.respond({ s: response.status }, true).catch(() => undefined),
      );
  });

const upgradeSocket = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    // JPEGs are already compressed. Keep pending writes in the bounded socket buffer.
    delete incoming.headers["sec-websocket-extensions"];
    const socket = yield* request.upgrade;
    yield* Effect.addFinalizer(() => Effect.sync(() => incoming.socket.destroy()));
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    return { reader, writer, transport: incoming.socket };
  });

const upgradeChannel = (channel: PreviewChannel) =>
  Effect.gen(function* () {
    const { stream, messages } = channel;
    yield* Effect.tryPromise(() => stream.respond({ s: 101 }));
    return {
      // Channel writes wait for stream credit and the outer socket's buffer gate.
      transport: undefined,
      reader: {
        pull: Queue.take(messages).pipe(
          Effect.map((event): readonly [string | Uint8Array] => {
            event.take();
            return [event.message];
          }),
        ),
      },
      writer: {
        write: (data: string | Uint8Array | Socket.CloseEvent) =>
          Effect.tryPromise({
            try: () =>
              Socket.isCloseEvent(data)
                ? stream.closeSocket(data.code, data.reason)
                : stream.writeMessage(data),
            catch: (cause) =>
              new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
          }),
      },
    };
  });

const serveSocket = (
  browser: ServerBrowser.ServerBrowser["Service"],
  request: HttpServerRequest.HttpServerRequest,
  session: AuthenticatedSession,
  dispatch: Extract<ReturnType<typeof dispatchPreviewStream>, { branch: "socket" }>,
  params: URLSearchParams,
  channel?: PreviewChannel,
) =>
  Effect.gen(function* () {
    const encrypted = yield* E2eRequestSession.isInside;
    if (!canUseOwnerBrowser(session, request, { encrypted }))
      return HttpServerResponse.empty({ status: 403 });
    // Watching needs read access; driving the page is a preview mutation.
    const canOperate =
      session.scopes.includes(AuthPreviewOperateScope) &&
      (!channel || channel.scopes.includes(AuthPreviewOperateScope)) &&
      params.get("interactive") !== "false";
    const { threadId, tabId } = dispatch;
    if (threadId.length === 0 || tabId.length === 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const attached = yield* browser
          .attachViewer({
            threadId,
            tabId,
            canOperate,
            maxWidth: intParam(params, "maxWidth", 1280, 7680),
            maxHeight: intParam(params, "maxHeight", 800, 4320),
            quality: intParam(params, "quality", DEFAULT_QUALITY, 100),
          })
          .pipe(
            Effect.map((viewer) => ({ _tag: "attached" as const, viewer })),
            Effect.catchTags({
              ServerBrowserTabNotFoundError: () => Effect.succeed({ _tag: "gone" as const }),
              ServerBrowserLaunchError: (error) => {
                const setup = hostSetup(error.cause);
                if (setup !== undefined)
                  return Effect.succeed({
                    _tag: "hostSetup" as const,
                    reason: encodeHostSetup(setup),
                  });
                return Effect.logWarning("server preview browser failed to start", {
                  cause: error.cause,
                }).pipe(Effect.as({ _tag: "unavailable" as const, ...unavailable(error) }));
              },
            }),
          );
        const { reader, writer, transport } = channel
          ? yield* upgradeChannel(channel)
          : yield* upgradeSocket(request);
        // A refused upgrade reads as an auth failure to ticket clients, so a
        // missing tab is a close code they stop on.
        const gone = writer.write(new Socket.CloseEvent(TAB_GONE_CODE, "tab closed"));
        if (attached._tag === "gone") {
          yield* gone;
          return HttpServerResponse.empty();
        }
        if (attached._tag === "hostSetup") {
          yield* writer.write(
            new Socket.CloseEvent(PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE, attached.reason),
          );
          return HttpServerResponse.empty();
        }
        if (attached._tag === "unavailable") {
          const { message, retrying } = attached;
          // The reason comes before the close, whose own reason holds 123 bytes. Clients that do
          // not know the message read the code: refused, or try again soon.
          yield* writer.write(encodeUnavailable({ type: "unavailable", message, retrying }));
          yield* writer.write(new Socket.CloseEvent(retrying ? 1013 : 1008, "unavailable"));
          return HttpServerResponse.empty();
        }
        const viewer = attached.viewer;
        // `write` returns once the frame is queued, so Chromium's ack for each
        // frame waits for the viewer's `ack` message instead.
        const unacknowledged: Array<Effect.Effect<void>> = [];
        const disconnectSlowViewer = Effect.sync(() => transport?.destroy()).pipe(
          Effect.andThen(Effect.interrupt),
        );
        const write = (data: Uint8Array | string) =>
          Effect.suspend(() => {
            const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
            // Include the WebSocket frame header in the budget.
            if ((transport?.writableLength ?? 0) + bytes + 14 > MAX_SOCKET_BUFFER_BYTES) {
              return disconnectSlowViewer;
            }
            return writer.write(data);
          });
        const sendOutput = Queue.take(viewer.output).pipe(
          Effect.flatMap((output) => {
            switch (output._tag) {
              case "frame":
                if (unacknowledged.length >= MAX_UNACKNOWLEDGED_FRAMES) {
                  return disconnectSlowViewer;
                }
                return write(output.data).pipe(
                  Effect.andThen(Effect.sync(() => unacknowledged.push(output.ack))),
                );
              case "viewport":
              case "control":
              case "clipboard":
              case "find":
              case "download":
              case "fileChooser":
              case "fileChooserClosed":
              case "popup":
              case "pointer":
              case "probe": {
                const { _tag: type, ...data } = output;
                return write(JSON.stringify({ type, ...data }));
              }
              case "gone":
                return gone.pipe(Effect.andThen(Effect.interrupt));
              case "reconnect":
                return writer
                  .write(new Socket.CloseEvent(1012, "reconnect"))
                  .pipe(Effect.andThen(Effect.interrupt));
            }
          }),
        );
        const receive = (chunk: Uint8Array | string) => {
          const message = parseMessage(chunk);
          // Ownership serializes actions in the service. Keep reading so dialog
          // replies and takeover can unblock an action already waiting on the page.
          if (!isAck(message))
            return canOperate
              ? viewer.input(message).pipe(Effect.forkScoped, Effect.asVoid)
              : Effect.void;
          const ack = unacknowledged.shift();
          // Forked: Chromium acks are paced and must not hold up input.
          return ack ? Effect.forkScoped(ack).pipe(Effect.asVoid) : Effect.void;
        };
        const receiveInput = Effect.gen(function* () {
          const chunks = yield* reader.pull;
          yield* Effect.forEach(chunks, receive, { discard: true });
        });
        return yield* Effect.raceFirst(Effect.forever(sendOutput), Effect.forever(receiveInput));
      }),
    ).pipe(
      // A dropped socket is a normal end of viewing.
      Effect.catch(() => Effect.succeed(HttpServerResponse.empty())),
    );
  });

/** What a viewer shows for a page that did not open, and whether waiting helps by itself. */
const unavailable = (error: ServerBrowser.ServerBrowserLaunchError) =>
  isInstallingError(error.cause)
    ? {
        message:
          "SSHCode is still downloading its browser. The page opens by itself once that is done.",
        retrying: true,
      }
    : error.explained
      ? // The viewer has a button for this.
        { message: error.message.replace(/ Try again\.$/, ""), retrying: false }
      : { message: "The page could not open. Trying again…", retrying: true };
const isInstallingError = Schema.is(PreviewBrowser.PreviewBrowserInstallingError);
const encodeUnavailable = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("unavailable"),
      message: Schema.String,
      retrying: Schema.Boolean,
    }),
  ),
);

/** Which host setup a launch failure is missing, and the command that fixes it. */
const hostSetup = (cause: unknown): PreviewStreamHostSetup | undefined =>
  isSandboxError(cause)
    ? { need: "sandbox", command: cause.setupCommand }
    : isLibrariesError(cause)
      ? { need: "libraries", command: cause.setupCommand }
      : undefined;
const isSandboxError = Schema.is(PreviewBrowserHost.PreviewBrowserSandboxError);
const isLibrariesError = Schema.is(PreviewBrowserHost.PreviewBrowserLibrariesError);
const encodeHostSetup = Schema.encodeSync(Schema.fromJsonString(PreviewStreamHostSetup));

/** `GET /api/preview-stream/download?threadId&tabId&id`: a file a server tab downloaded. */
const serveDownload = (browser: ServerBrowser.ServerBrowser["Service"], params: URLSearchParams) =>
  Effect.gen(function* () {
    const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Inside the encrypted socket, the owner's added phone key counts.
    const encrypted = yield* E2eRequestSession.isInside;
    if (!canUseOwnerBrowser(session, request, { encrypted }))
      return HttpServerResponse.empty({ status: 403 });
    const download = yield* browser.openDownload({
      threadId: params.get("threadId") ?? "",
      tabId: params.get("tabId") ?? "",
      downloadId: params.get("id") ?? "",
    });
    if (Option.isNone(download)) return HttpServerResponse.text("Not Found", { status: 404 });
    return yield* HttpServerResponse.file(download.value.path, {
      headers: assetResponseHeaders(download.value.path, {
        download: true,
        fileName: download.value.fileName,
      }),
    });
  });

const UPLOAD_TOO_LARGE = `A page can take up to ${PREVIEW_STREAM_UPLOAD_MAX_FILES} files and ${PREVIEW_STREAM_UPLOAD_MAX_BYTES / 1024 / 1024} MB at once.`;

/**
 * `POST /api/preview-stream/upload?threadId&tabId&chooser` with multipart `file`
 * parts: answers the page's open file picker. No parts cancels it.
 */
const receiveUpload = (browser: ServerBrowser.ServerBrowser["Service"], params: URLSearchParams) =>
  Effect.gen(function* () {
    const session = yield* authenticateMediaRequest(AuthPreviewOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Inside the encrypted socket, the owner's added phone key counts.
    const encrypted = yield* E2eRequestSession.isInside;
    if (!canUseOwnerBrowser(session, request, { encrypted }))
      return HttpServerResponse.empty({ status: 403 });
    const fs = yield* FileSystem.FileSystem;
    const parts = yield* request.multipart.pipe(
      Effect.provideContext(
        Multipart.limitsServices({
          maxParts: PREVIEW_STREAM_UPLOAD_MAX_FILES,
          maxFileSize: PREVIEW_STREAM_UPLOAD_MAX_BYTES,
          maxTotalSize: PREVIEW_STREAM_UPLOAD_MAX_BYTES,
        }),
      ),
    );
    const files = yield* Effect.forEach(
      Object.values(parts).flatMap((value) =>
        Array.isArray(value) ? value.filter(Multipart.isPersistedFile) : [],
      ),
      (file) =>
        fs.readFile(file.path).pipe(
          Effect.map((bytes) => ({
            name: file.name,
            mimeType: file.contentType,
            buffer: Buffer.from(bytes),
          })),
        ),
    );
    const answered = yield* browser.answerFileChooser({
      threadId: params.get("threadId") ?? "",
      tabId: params.get("tabId") ?? "",
      chooserId: params.get("chooser") ?? "",
      files,
    });
    return answered
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text("The page's file picker is no longer open.", { status: 409 });
  }).pipe(
    // Clients show this text; the default answer to a limit has none.
    Effect.catchIf(
      (error) =>
        error._tag === "MultipartError" &&
        error.reason._tag !== "Parse" &&
        error.reason._tag !== "InternalError",
      () => Effect.succeed(HttpServerResponse.text(UPLOAD_TOO_LARGE, { status: 413 })),
    ),
    Effect.scoped,
  );

const previewDispatch = (request: HttpServerRequest.HttpServerRequest) => {
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) return { entry: null };
  const dispatch = dispatchPreviewStream(request, url.value);
  return dispatch.branch === "socket"
    ? { entry: dispatch.entry, bound: { threadId: dispatch.threadId, tabId: dispatch.tabId } }
    : { entry: dispatch.entry };
};
defineDispatch("previewStreamGet", previewDispatch);
defineDispatch("previewStreamUpload", previewDispatch);

// Capture the browser because handlers only see request-scoped services.
export const routeLayer = useRouter((router) =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const platform = yield* Effect.context<
      HttpPlatform.HttpPlatform | FileSystem.FileSystem | Path.Path
    >();
    const handler = makeHandler(browser).pipe(Effect.provideContext(platform));
    yield* addRoute(router, "previewStreamGet", "GET", `${PREVIEW_STREAM_ROUTE_PREFIX}/*`, handler);
    yield* addRoute(
      router,
      "previewStreamUpload",
      "POST",
      `${PREVIEW_STREAM_ROUTE_PREFIX}/upload`,
      handler,
    );
  }),
);
