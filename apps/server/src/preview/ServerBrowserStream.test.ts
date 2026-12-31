import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PreviewStreamHostSetup,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";

import * as SessionStore from "../auth/SessionStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { routeLayer } from "./ServerBrowserStream.ts";

const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

const makeAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  error?: EnvironmentAuth.ServerAuthCredentialError,
  invalidated: Effect.Effect<void> = Effect.never,
  owner = true,
) => {
  const requests: string[] = [];
  const layer = Layer.merge(
    Layer.mock(SessionStore.SessionStore, {
      cookieName: "test",
      legacyCookieName: undefined,
      awaitInvalidation: () => invalidated,
    }),
    Layer.mock(EnvironmentAuth.EnvironmentAuth, {
      authenticateWebSocketUpgrade: (request) => {
        requests.push(request.originalUrl);
        return error
          ? Effect.fail(error)
          : Effect.succeed({
              sessionId: AuthSessionId.make("stream-test"),
              subject: "stream-test",
              ...(owner ? { desktopBootstrap: true as const } : {}),
              method: "bearer-access-token",
              scopes: [...scopes, AuthSettingsWriteScope],
            });
      },
    }),
  );
  return { layer, requests };
};

const mutations = [
  { type: "resize", width: 390, height: 844 },
  { type: "mouse", action: "down", x: 10, y: 10, button: "left", buttons: 1 },
  { type: "key", action: "down", key: "Enter" },
  { type: "text", text: "reader must not type" },
  { type: "wheel", deltaY: 100 },
  { type: "navigate", url: "https://example.com" },
  { type: "history", delta: -1 },
  { type: "reload" },
  { type: "probe", x: 10, y: 10 },
  { type: "takeControl" },
  { type: "releaseControl" },
  { type: "dialog", accept: true },
  { type: "viewport", setting: { _tag: "fill" } },
];

it.effect.each([
  { hasOperateScope: false, interactive: true },
  { hasOperateScope: true, interactive: true },
  { hasOperateScope: true, interactive: false },
])("streams frames and acks while gating page mutations (%s)", ({ hasOperateScope, interactive }) =>
  Effect.gen(function* () {
    const canOperate = hasOperateScope && interactive;
    const scopes = hasOperateScope
      ? [AuthOrchestrationReadScope, AuthPreviewOperateScope]
      : [AuthOrchestrationReadScope];
    const revoked = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const auth = makeAuth(
      scopes,
      undefined,
      Effect.promise(() => revoked.promise),
    );
    const inputs: unknown[] = [];
    const attachments: Parameters<ServerBrowser.ServerBrowser["Service"]["attachViewer"]>[0][] = [];
    const acked = Promise.withResolvers<void>();
    const frame = new Uint8Array([255, 216, 255, 217]);
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    yield* Queue.offer(output, { _tag: "viewport", width: 1280, height: 800 });
    yield* Queue.offer(output, {
      _tag: "frame",
      data: frame,
      ack: Effect.sync(() => acked.resolve()),
    });
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      reportProfiles: () => Effect.void,
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: (input) =>
        Effect.sync(() => {
          attachments.push(input);
          return {
            output,
            input: (message: unknown) => Effect.sync(() => void inputs.push(message)),
          };
        }).pipe(Effect.tap(() => Effect.addFinalizer(() => Effect.sync(() => released.resolve())))),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(auth.layer)),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address)
      .replace(/^http/, "ws")
      .replace("0.0.0.0", "127.0.0.1")
      .replace("[::]", "[::1]");
    const resource = `/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=one-use-ticket${interactive ? "" : "&interactive=false"}`;
    const received = Promise.withResolvers<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(`${origin}${resource}`)),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.addEventListener("close", () => closed.resolve());
    socket.binaryType = "arraybuffer";
    const viewports: unknown[] = [];
    const frames: Uint8Array[] = [];
    socket.addEventListener("error", () => received.reject(new Error("stream failed")));
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        viewports.push(JSON.parse(event.data));
        return;
      }
      frames.push(new Uint8Array(event.data as ArrayBuffer));
      for (const message of mutations) socket.send(JSON.stringify(message));
      socket.send("malformed input");
      socket.send(JSON.stringify({ type: "ack" }));
      received.resolve();
    });
    yield* Effect.promise(() => received.promise);
    // The ack follows every mutation on the socket, so this is also a barrier
    // proving all preceding inputs were processed, without a timing sleep.
    yield* Effect.promise(() => acked.promise);
    expect(frames).toEqual([frame]);
    expect(viewports).toEqual([{ type: "viewport", width: 1280, height: 800 }]);
    expect(inputs).toEqual(canOperate ? [...mutations, null] : []);
    expect(attachments).toEqual([
      {
        threadId: "thread",
        tabId: "tab",
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
        canOperate,
      },
    ]);
    // In particular, a one-use ticket must never be authenticated a second
    // time to discover whether this read session also has operate scope.
    expect(auth.requests).toEqual([resource]);
    revoked.resolve();
    yield* Effect.promise(() => closed.promise);
    yield* Effect.promise(() => released.promise);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { scopes: [], error: undefined, status: 403 },
  { scopes: [AuthOrchestrationOperateScope], error: undefined, status: 403 },
  { scopes: [], error: new EnvironmentAuth.ServerAuthMissingCredentialError({}), status: 401 },
])("rejects unauthorized stream connections before attaching a viewer (%s)", (testCase) =>
  Effect.gen(function* () {
    const auth = makeAuth(testCase.scopes, testCase.error);
    let attachments = 0;
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      reportProfiles: () => Effect.void,
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () => {
        attachments++;
        return Effect.die("unauthorized viewer must not attach");
      },
    });
    const handler = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          routeLayer.pipe(
            Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
            Layer.provide(platformLayer),
            Layer.provideMerge(auth.layer),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const response = yield* Effect.promise(() =>
      handler.handler(
        new Request("http://t3.test/api/preview-stream/ws?threadId=thread&tabId=tab", {
          headers: { upgrade: "websocket" },
        }),
      ),
    );
    expect(response.status).toBe(testCase.status);
    expect(attachments).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect(
  "denies non-owner and forwarded clients before attaching a viewer or moving any files",
  () =>
    Effect.gen(function* () {
      const reached: string[] = [];
      const fail = (name: string) => {
        reached.push(name);
        return Effect.die("private operation");
      };
      const browser = ServerBrowser.ServerBrowser.of({
        clearProfile: () => fail("clear"),
        reportProfiles: () => fail("report"),
        openDownload: () => fail("download"),
        answerFileChooser: () => fail("upload"),
        attachViewer: () => fail("viewer"),
      });
      for (const owner of [true, false]) {
        const auth = makeAuth(
          [AuthOrchestrationReadScope, AuthPreviewOperateScope],
          undefined,
          Effect.never,
          owner,
        );
        const handler = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              routeLayer.pipe(
                Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
                Layer.provide(platformLayer),
                Layer.provideMerge(auth.layer),
              ),
              { disableLogger: true },
            ),
          ),
          ({ dispose }) => Effect.promise(dispose),
        );
        for (const action of ["ws", "upload", "download"]) {
          const response = yield* Effect.promise(() =>
            handler.handler(
              new Request(
                `http://t3.test/api/preview-stream/${action}?threadId=thread&tabId=tab&id=file&chooser=choice`,
                {
                  method: action === "upload" ? "POST" : "GET",
                  headers: {
                    ...(action === "ws" ? { upgrade: "websocket" } : {}),
                    ...(owner ? { "x-forwarded-for": "192.0.2.4" } : {}),
                  },
                },
              ),
            ),
          );
          expect(response.status).toEqual(403);
        }
        expect(auth.requests).toHaveLength(3);
      }
      expect(reached).toEqual([]);
    }).pipe(Effect.scoped),
);

// The owner check depends on both Host and the peer address. Exercise the
// actual HTTP transport instead of constructing a Request with no socket.
const mediaClient = (
  browser: ServerBrowser.ServerBrowser["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(makeAuth(scopes).layer)),
    );
    return Context.get(services, HttpClient.HttpClient);
  });

it.effect("serves a tab's download only to an authorized session", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped({ prefix: "t3-download-" })}/file`;
    yield* fs.writeFileString(path, "report contents");
    const requests: Array<unknown> = [];
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      reportProfiles: () => Effect.void,
      openDownload: (input) =>
        Effect.sync(() => {
          requests.push(input);
          return input.downloadId === "download-1"
            ? Option.some({ path, fileName: "Q3 report.csv" })
            : Option.none();
        }),
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () => Effect.die("unused"),
    });
    const serve = (scopes: ReadonlyArray<AuthEnvironmentScope>, url: string) =>
      Effect.gen(function* () {
        const client = yield* mediaClient(browser, scopes);
        return yield* client.get(url);
      });
    const base = "/api/preview-stream/download?threadId=thread&tabId=tab";
    const denied = yield* serve([], `${base}&id=download-1`);
    expect(denied.status).toBe(403);
    expect(requests).toEqual([]);
    const response = yield* serve([AuthOrchestrationReadScope], `${base}&id=download-1`);
    expect(response.status).toBe(200);
    expect(response.headers["content-disposition"]).toBe('attachment; filename="Q3 report.csv"');
    expect(yield* response.text).toBe("report contents");
    const missing = yield* serve([AuthOrchestrationReadScope], `${base}&id=other`);
    expect(missing.status).toBe(404);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes uploaded files to the page's open picker and needs operate scope", () =>
  Effect.gen(function* () {
    const answers: Array<{ chooserId: string; files: Array<{ name: string; text: string }> }> = [];
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      reportProfiles: () => Effect.void,
      openDownload: () => Effect.succeedNone,
      answerFileChooser: (input) =>
        Effect.sync(() => {
          answers.push({
            chooserId: input.chooserId,
            files: input.files.map((file) => ({ name: file.name, text: file.buffer.toString() })),
          });
          return input.chooserId === "chooser-1";
        }),
      attachViewer: () => Effect.die("unused"),
    });
    const upload = (scopes: ReadonlyArray<AuthEnvironmentScope>, chooser: string, count = 1) =>
      Effect.gen(function* () {
        const client = yield* mediaClient(browser, scopes);
        const body = new FormData();
        for (let index = 0; index < count; index += 1)
          body.append("file", new File(["hello"], "notes.txt", { type: "text/plain" }));
        return yield* client.post(
          `/api/preview-stream/upload?threadId=thread&tabId=tab&chooser=${chooser}`,
          { body: HttpBody.formData(body) },
        );
      });
    expect((yield* upload([AuthOrchestrationReadScope], "chooser-1")).status).toBe(403);
    expect(answers).toEqual([]);
    expect((yield* upload([AuthOrchestrationOperateScope], "chooser-1")).status).toBe(403);
    expect((yield* upload([AuthPreviewOperateScope], "chooser-1")).status).toBe(204);
    expect(answers).toEqual([
      { chooserId: "chooser-1", files: [{ name: "notes.txt", text: "hello" }] },
    ]);
    expect((yield* upload([AuthPreviewOperateScope], "stale")).status).toBe(409);
    answers.length = 0;
    const tooMany = yield* upload([AuthPreviewOperateScope], "chooser-1", 21);
    expect(tooMany.status).toBe(413);
    expect(yield* tooMany.text).toBe("A page can take up to 20 files and 100 MB at once.");
    expect(answers).toEqual([]);
  }).pipe(Effect.scoped),
);

const decodeHostSetup = Schema.decodeUnknownEffect(Schema.fromJsonString(PreviewStreamHostSetup));

/** What a viewer's socket carries when the page it asks for cannot open. */
const viewingFails = (cause: unknown) =>
  Effect.gen(function* () {
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      reportProfiles: () => Effect.void,
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () => Effect.fail(new ServerBrowser.ServerBrowserLaunchError({ cause })),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(makeAuth([AuthOrchestrationReadScope]).layer),
      ),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address)
      .replace(/^http/, "ws")
      .replace("0.0.0.0", "127.0.0.1")
      .replace("[::]", "[::1]");
    const closed = Promise.withResolvers<{ code: number; reason: string }>();
    const messages: string[] = [];
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(
          `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=one-use-ticket`,
        );
        socket.addEventListener("message", (event) => messages.push(String(event.data)));
        socket.addEventListener("close", (event) =>
          closed.resolve({ code: event.code, reason: event.reason }),
        );
        return socket;
      }),
      (socket) => Effect.sync(() => socket.close()),
    );
    return { ...(yield* Effect.promise(() => closed.promise)), messages };
  });

it.effect.each([
  {
    error: new PreviewBrowserHost.PreviewBrowserSandboxError({
      setupCommand: "sudo sshcode browser setup",
    }),
    need: "sandbox",
  },
  {
    error: new PreviewBrowserHost.PreviewBrowserLibrariesError({
      setupCommand: "sudo sshcode browser setup",
      libraries: ["libnss3.so"],
    }),
    need: "libraries",
  },
])("tells viewers the command that sets up the host ($need)", ({ error, need }) =>
  Effect.gen(function* () {
    const { code, reason, messages } = yield* viewingFails(error);
    expect(messages).toEqual([]);
    expect(code).toBe(PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE);
    expect(yield* decodeHostSetup(reason)).toEqual({
      need,
      command: "sudo sshcode browser setup",
    });
  }).pipe(Effect.scoped),
);

it.effect.each([
  {
    name: "a failed download",
    cause: new PreviewBrowser.PreviewBrowserInstallError({ detail: "The disk is full." }),
    message: "SSHCode could not install its browser: The disk is full.",
    retrying: false,
    // What a client that does not know the message takes as a refusal.
    code: 1008,
  },
  {
    name: "a Chrome that does not start",
    cause: PreviewBrowserHost.startFailure(
      new Error("browserType.launch: Timeout 30000ms exceeded."),
    ),
    message: "The browser could not start: Chrome gave no answer within 30 seconds.",
    retrying: false,
    code: 1008,
  },
  {
    name: "a download that still runs",
    cause: new PreviewBrowser.PreviewBrowserInstallingError({
      downloadedBytes: 1,
      totalBytes: 2,
      unpacking: false,
    }),
    message:
      "SSHCode is still downloading its browser. The page opens by itself once that is done.",
    retrying: true,
    code: 1013,
  },
  {
    name: "a page that closed while it opened",
    cause: new Error("browserContext.newPage: Target page, context or browser has been closed"),
    message: "The page could not open. Trying again…",
    retrying: true,
    code: 1013,
  },
])("tells viewers why the page did not open: $name", ({ cause, message, retrying, code }) =>
  Effect.gen(function* () {
    const failed = yield* viewingFails(cause);
    expect(failed.messages.map((text) => JSON.parse(text))).toEqual([
      { type: "unavailable", message, retrying },
    ]);
    expect(failed.code).toBe(code);
  }).pipe(Effect.scoped),
);
