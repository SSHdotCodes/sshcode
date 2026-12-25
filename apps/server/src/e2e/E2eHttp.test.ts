// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off -- Real Node server and files; the test client is plain promises and fetch.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { sendAttachmentBytes } from "@t3tools/client-runtime/state/attachments";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStream,
  type RequestHead,
  type ResponseHead,
  type StreamEnd,
} from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import {
  Headers,
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { issueAssetUrl } from "../assets/AssetAccess.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import { issueAttachmentUploadUrl } from "../assets/AttachmentUpload.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import { E2eRequestSession, isInside as isInsideSession } from "../auth/E2eRequestSession.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import {
  layerAssetRoute,
  layerAttachmentUploadRoute,
  layerAttachmentUploadStatusRoute,
} from "../http.ts";
import { ROUTE_ENTRIES } from "../http/routeRegistry.ts";
import * as OrchestrationHttp from "../orchestration-v2/http.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import * as PullRequestHttp from "../pullRequest/http.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as GitHubCredentials from "@t3tools/source-control-github/server/GitHubCredentials";
import { httpRequestProvenance, isDirectLocalRequest } from "../requestProvenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  INNER_REQUEST_HEADERS,
  innerPathProblem,
  pseudoOrigin,
  pseudoOriginLabel,
} from "./E2eHttp.ts";
import { E2E_SOCKET_PATH, HalfOpenTables, serveE2eSocket } from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-http-test");
const ORIGIN = pseudoOrigin(environmentId);
const encoder = new TextEncoder();
const now = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");

// --- Server -------------------------------------------------------------------

/** What the probe route saw: the request as a route receives it. */
interface Seen {
  readonly url: string;
  readonly absolute: string;
  readonly headers: Record<string, string>;
  readonly local: boolean;
  readonly subject: string;
  readonly mediaSubject: string;
  readonly browserSession: "refused" | "accepted";
  /** With `?mcpBearer=`: MCP-client auth given that bearer inside the session. */
  readonly mcpClient?: "refused" | "accepted";
  readonly bodyBytes: number;
}

/** Bytes the probe's 50 MiB body has produced so far (pulled by the server). */
const produced = { bytes: 0 };
const MIB = 1024 * 1024;

/**
 * `POST /api/observability/v1/traces` (an `inner: allowed` entry) stands in
 * for a route: it reports what it received and answers what the query asks.
 */
const probeRoute = (seen: Seen[]) =>
  HttpRouter.add(
    "POST",
    "/api/observability/v1/traces",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const query = new URL(request.url, "http://x").searchParams;
      let bodyBytes = 0;
      yield* Stream.runForEach(request.stream, (chunk) =>
        Effect.sync(() => {
          bodyBytes += chunk.length;
        }),
      ).pipe(Effect.ignore);
      const session = yield* auth.authenticateHttpRequest(request);
      const media = yield* auth.authenticateWebSocketUpgrade(request, "media");
      const browser = yield* Effect.exit(auth.authenticateBrowserSession(request));
      // A code path that somehow held a real agent bearer inside the session.
      const mcpBearer = query.get("mcpBearer");
      const mcpClient =
        mcpBearer === null
          ? undefined
          : yield* Effect.exit(
              auth.authenticateMcpClient(
                request.modify({
                  headers: Headers.fromInput({
                    ...request.headers,
                    authorization: `Bearer ${mcpBearer}`,
                  }),
                }),
              ),
            );
      seen.push({
        url: request.url,
        absolute: String(
          HttpServerRequest.toURL(request).pipe((url) =>
            url._tag === "Some" ? url.value.href : "",
          ),
        ),
        headers: { ...request.headers },
        local: isDirectLocalRequest(httpRequestProvenance(request)),
        subject: session.subject,
        mediaSubject: media.subject,
        browserSession: Exit.isSuccess(browser) ? "accepted" : "refused",
        ...(mcpClient ? { mcpClient: Exit.isSuccess(mcpClient) ? "accepted" : "refused" } : {}),
        bodyBytes,
      });
      const size = Number(query.get("size") ?? "2");
      const type = query.get("type") ?? "application/json";
      const text = "a".repeat(size);
      if (query.get("mode") === "big") {
        // 50 MiB made on demand, counting what the server pulls from it.
        produced.bytes = 0;
        const block = new Uint8Array(64 * 1024).fill(1);
        return HttpServerResponse.stream(
          // One block per pull, like a file read.
          Stream.fromAsyncIterable(
            (async function* () {
              for (let i = 0; i < (50 * MIB) / block.length; i++) {
                produced.bytes += block.length;
                yield block;
              }
            })(),
            (cause) => cause,
          ),
          { contentType: "application/octet-stream", contentLength: 50 * MIB },
        );
      }
      if (query.get("mode") === "stream") {
        // A streamed body with no length: never compressed.
        return HttpServerResponse.stream(Stream.make(encoder.encode(text)), { contentType: type });
      }
      if (query.get("mode") === "cookie") {
        return HttpServerResponse.text("ok", {
          headers: {
            "set-cookie": "t3=secret",
            "x-t3-internal": "secret",
            "content-security-policy": "default-src 'none'",
            location: `${HttpServerRequest.toURL(request).pipe((url) => (url._tag === "Some" ? url.value.origin : ""))}/next`,
          },
        });
      }
      return HttpServerResponse.text(text, { contentType: type });
    }).pipe(Effect.orDie),
  );

/**
 * Denied entries, stubbed: if the gate let a request through, these would answer 200.
 * `/api/auth/session` is the exception, allowed inside for GET and HEAD.
 */
const decoys = Layer.mergeAll(
  HttpRouter.add("*", "/api/auth/session", HttpServerResponse.text("reached")),
  HttpRouter.add("POST", "/api/auth/websocket-ticket", HttpServerResponse.text("reached")),
  HttpRouter.add("POST", "/mcp", HttpServerResponse.text("reached")),
  HttpRouter.add("*", "/api/debug-log/*", HttpServerResponse.text("reached")),
  HttpRouter.add("POST", "/api/hooks/:hookId/:token", HttpServerResponse.text("reached")),
  HttpRouter.add("GET", "/api/local/activity", HttpServerResponse.text("reached")),
  HttpRouter.add("GET", "/ws", HttpServerResponse.text("reached")),
  HttpRouter.add("GET", "*", HttpServerResponse.text("reached")),
);

class OrchestrationTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.orchestration)
  .add(EnvironmentHttpApi.groups.pullRequests) {}

const thread = Schema.decodeUnknownSync(OrchestrationV2AppThread)({
  id: "e2e-thread",
  projectId: "e2e-project",
  title: "Thread",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "e2e-thread", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const startServer = Effect.gen(function* () {
  const seen: Seen[] = [];
  /** Whether each RPC session ran inside `E2eRequestSession` (URLs it mints are flagged, §8.5). */
  const rpcInside: boolean[] = [];
  const config = Config.layerTest(process.cwd(), { prefix: "t3-e2e-http-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(Secrets.layer),
    Layer.provide(Environment.layerIdentity),
  );
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "e2e-http" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  );
  const orchestration = Layer.mergeAll(
    runtime,
    ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
    ),
    OrchestrationEventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const orchestrationServices = yield* Layer.build(orchestration);
  yield* Context.get(orchestrationServices, EventSinkV2).write({
    events: [
      {
        id: EventId.make("create-e2e-thread"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  const typed = HttpApiBuilder.layer(OrchestrationTestApi).pipe(
    Layer.provide(OrchestrationHttp.layer),
    Layer.provide(
      PullRequestHttp.layer.pipe(
        Layer.provide(
          Layer.mock(PullRequestService.PullRequestService)({
            diff: (input) =>
              Effect.succeed({
                patch: `diff for ${input.repository}#${input.number}\n${"+line\n".repeat(2_000)}`,
                truncated: false,
                nextCursor: null,
              }),
          }),
        ),
      ),
    ),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(
      Layer.succeed(Environment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(Layer.succeedContext(orchestrationServices)),
    Layer.provide(
      Layer.mock(ProjectEnrichmentService)({
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
      }),
    ),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
  );
  const e2eRoute = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        E2E_SOCKET_PATH,
        serveE2eSocket({
          tables: new HalfOpenTables(),
          serveRpc: () =>
            Effect.flatMap(isInsideSession, (inside) =>
              Effect.andThen(
                Effect.sync(() => rpcInside.push(inside)),
                Effect.never,
              ),
            ),
          router,
        }),
      );
    }),
  );
  const services = yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(
        e2eRoute,
        layerAssetRoute,
        layerAttachmentUploadRoute,
        layerAttachmentUploadStatusRoute,
        typed,
        probeRoute(seen),
        decoys,
      ),
      { disableListenLog: true, disableLogger: true },
    ).pipe(
      Layer.provideMerge(Enrollment.layer),
      Layer.provideMerge(Devices.layer),
      Layer.provideMerge(auth),
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
      ),
      Layer.provideMerge(NodeHttpPlatform.layer),
      // What the asset route needs for the kinds these tests mint (attachments).
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({}),
          WorkspacePaths.layer,
          ProjectFaviconResolver.layer.pipe(
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(T3ProjectFileLoader.layer),
          ),
          NativeAppIconResolver.layer,
          Layer.mock(GitHubCredentials.GitHubCredentials)({}),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("No outbound requests in this test.")),
          ),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(Environment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("Unexpected descriptor request."),
        }),
      ),
      Layer.provideMerge(config),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
  const store = Context.get(services, Devices.E2eDeviceStore);
  const serverKey = yield* store
    .withIdentity((identity) => identity.publicKey())
    .pipe(Effect.orDie);
  const identity = new NoiseIdentity(primitives, primitives.randomBytes(32));
  const device = yield* store
    .addDevice(
      identity.publicKey(),
      { label: "Fixture device", kind: "ios", enrolledVia: "key" },
      { hasLiveGrant: () => false },
    )
    .pipe(Effect.orDie);
  return {
    port: address.port,
    url: `ws://127.0.0.1:${address.port}${E2E_SOCKET_PATH}`,
    seen,
    services,
    serverKey,
    identity,
    deviceId: device.id,
    rpcInside,
    attachmentsDir: Context.get(services, Config.ServerConfig).attachmentsDir,
  };
});

type Server = Effect.Success<typeof startServer>;

// --- Client: the core's handshake and stream session (E8 replaces it) ----------

interface Response {
  readonly head: ResponseHead | undefined;
  readonly body: Uint8Array;
  readonly bytes: number;
  readonly end: StreamEnd;
}

interface Collector {
  head?: ResponseHead;
  chunks: Uint8Array[];
  bytes: number;
  readonly keep: boolean;
  readonly done: (end: StreamEnd) => void;
  readonly onBody?: (bytes: number) => void;
  /** While `paused`, credit is owed instead of returned: the client stops reading. */
  readonly gate?: Gate;
}

interface Gate {
  paused: boolean;
  owed: number;
}

const connect = async (
  server: Server,
  options?: {
    readonly identity?: NoiseIdentity;
    readonly interceptCiphertext?: (
      bytes: Uint8Array,
      deliver: (bytes: Uint8Array) => void,
    ) => void;
  },
) => {
  const ws = new WebSocket(server.url);
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) {
      if (options?.interceptCiphertext) options.interceptCiphertext(bytes, deliver);
      else deliver(bytes);
    } else inbox.push(bytes);
    wake?.();
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  const next = async () => {
    while (inbox.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    return inbox.shift()!;
  };
  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    identity: options?.identity ?? server.identity,
    prologue: sshCodeNoisePrologue("XX", environmentId),
    expectedRemoteStaticKey: server.serverKey,
    pattern: "XX",
  });
  const prefix = (bytes: ReadonlyArray<number>, data: Uint8Array) => {
    const out = new Uint8Array(bytes.length + data.length);
    out.set(bytes);
    out.set(data, bytes.length);
    return out;
  };
  ws.send(prefix([0x54, 0x33, 0x45, 0x32, 1, 1], await handshake.writeMessage()));
  await handshake.readMessage((await next()).subarray(1));
  const payload = {
    v: 1,
    vmax: 1,
    op: ORCHESTRATION_PROTOCOL_VERSION,
    client: { surface: "mobile", appVersion: "fixture" },
  };
  ws.send(prefix([3], await handshake.writeMessage(encoder.encode(JSON.stringify(payload)))));
  const finished = await handshake.finish();
  handshake.close();
  if (finished.state !== "ready") throw new Error("Handshake failed");
  const collectors = new Map<number, Collector>();
  const controls: ControlMessage[] = [];
  const closed = { reason: undefined as string | undefined };
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => (readyResolve = resolve));
  const session = createStreamSession({
    role: "client",
    transport: finished.result.transport,
    clock: {
      now: () => performance.now(),
      schedule: (delay, run) => {
        const timer = setTimeout(run, delay);
        return () => clearTimeout(timer);
      },
    },
    sendCiphertext: (bytes) => ws.send(bytes),
    onEvent: (event) => {
      switch (event.type) {
        case "control":
          controls.push(event.message);
          if (event.message.t === "ready") readyResolve();
          return;
        case "response": {
          const collector = collectors.get(event.stream.id);
          if (collector) collector.head = event.head;
          return;
        }
        case "body": {
          const collector = collectors.get(event.stream.id);
          if (collector) {
            collector.bytes += event.bytes.length;
            if (collector.keep) collector.chunks.push(event.bytes);
            collector.onBody?.(collector.bytes);
          }
          if (collector?.gate?.paused) collector.gate.owed += event.bytes.length;
          else event.stream.consume(event.bytes.length);
          return;
        }
        case "stream-end":
          collectors.get(event.stream.id)?.done(event.end);
          return;
        case "session-close":
          closed.reason = event.reason;
          return;
        default:
          return;
      }
    },
  });
  deliver = (bytes) => session.receiveCiphertext(bytes);
  for (const bytes of inbox.splice(0)) session.receiveCiphertext(bytes);
  await ready;

  /** One request; body chunks are sent in order, `fin` with the last. */
  const request = async (
    head: Partial<RequestHead> & { readonly p: string },
    options: {
      readonly body?: ReadonlyArray<Uint8Array>;
      readonly keep?: boolean;
      readonly onBody?: (bytes: number, stream: EncryptedStream) => void;
      readonly gate?: Gate;
    } = {},
  ): Promise<Response> => {
    const chunks = options.body ?? [];
    const stream = await session.openStream(
      { m: head.m ?? "GET", p: head.p, h: head.h ?? [], ws: head.ws ?? false },
      // A socket stream never sends FIN with its head (§6.7).
      { fin: chunks.length === 0 && head.ws !== true },
    );
    const result = new Promise<Response>((resolve) => {
      const collector: Collector = {
        chunks: [],
        bytes: 0,
        keep: options.keep ?? true,
        ...(options.onBody ? { onBody: (bytes: number) => options.onBody!(bytes, stream) } : {}),
        ...(options.gate ? { gate: options.gate } : {}),
        done: (end) =>
          resolve({
            head: collector.head,
            body: Buffer.concat(collector.chunks),
            bytes: collector.bytes,
            end,
          }),
      };
      collectors.set(stream.id, collector);
    });
    for (let index = 0; index < chunks.length; index++) {
      for (let at = 0; at < chunks[index]!.length || at === 0; at += 16 * 1024) {
        const piece = chunks[index]!.subarray(at, at + 16 * 1024);
        const last = index === chunks.length - 1 && at + 16 * 1024 >= chunks[index]!.length;
        try {
          await stream.writeBody(piece, last);
        } catch {
          return result;
        }
        if (piece.length === 0) break;
      }
    }
    return result;
  };
  return { session, request, controls, closed, close: () => ws.close() };
};

const json = (response: Response) => JSON.parse(new TextDecoder().decode(response.body));
const header = (response: Response, name: string) =>
  response.head?.h?.find(([key]) => key === name)?.[1];
const headerNames = (response: Response) => (response.head?.h ?? []).map(([key]) => key);

const withServer = <A>(body: (server: Server) => Effect.Effect<A>) =>
  Effect.scoped(Effect.flatMap(startServer, body));

const probe = (path = "/api/observability/v1/traces") => ({ m: "POST", p: path });

// --- Tests ---------------------------------------------------------------------

it.live(
  "existing typed routes (shell, thread, pull request diff) answer through the session, authenticated by it alone",
  () =>
    withServer((server) =>
      Effect.promise(async () => {
        const client = await connect(server);
        const protocol: [string, string] = [
          ORCHESTRATION_PROTOCOL_HEADER,
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        ];
        const shell = await client.request({ p: "/api/orchestration/shell", h: [protocol] });
        expect(shell.head?.s).toBe(200);
        const shellBody = json(
          shell.head?.z ? { ...shell, body: NodeZlib.inflateRawSync(shell.body) } : shell,
        );
        expect(shellBody).toHaveProperty("threads");
        const threadSnapshot = await client.request({
          p: `/api/orchestration/threads/${thread.id}`,
          h: [protocol],
        });
        expect(threadSnapshot.head?.s).toBe(200);
        // A POST with a JSON payload; its large JSON answer comes back compressed (§8.3).
        const payload = encoder.encode(JSON.stringify({ repository: "owner/repo", number: 7 }));
        const diff = await client.request(
          {
            m: "POST",
            p: "/api/pull-requests/diff",
            h: [
              ["content-type", "application/json"],
              ["content-length", String(payload.length)],
            ],
          },
          { body: [payload] },
        );
        expect(diff.head).toMatchObject({ s: 200, z: true });
        const diffBody = JSON.parse(NodeZlib.inflateRawSync(diff.body).toString());
        expect(diffBody.patch.startsWith("diff for owner/repo#7")).toBe(true);
        // Without the protocol header the typed API refuses it, as over plaintext.
        const missing = await client.request({ p: "/api/orchestration/shell" });
        expect(missing.head?.s).toBe(400);
        client.close();
      }),
    ),
  60_000,
);

it.live(
  "attack: relay-forged authorization, cookie, forwarding or x-t3-relay-* headers never reach a route; the request is never local",
  () =>
    withServer((server) =>
      Effect.promise(async () => {
        const client = await connect(server);
        const dropped: Array<[string, string]> = [
          ["authorization", "Bearer forged-token"],
          ["dpop", "forged-proof"],
          ["cookie", "t3_session=forged"],
          ["host", "127.0.0.1"],
          ["origin", "https://evil.example"],
          ["forwarded", "for=127.0.0.1"],
          ["x-forwarded-for", "127.0.0.1"],
          ["x-forwarded-host", "localhost"],
          ["cf-connecting-ip", "127.0.0.1"],
          ["x-t3-relay-signature", "forged"],
          ["x-t3-relay-received-at", "1"],
          ["x-t3-other", "1"],
          ["upgrade", "websocket"],
        ];
        const allowed: Array<[string, string]> = [
          ["Accept", "application/json"],
          ["cache-control", "no-cache"],
          ["content-type", "application/octet-stream"],
          ["if-none-match", '"x"'],
          ["range", "bytes=0-1"],
          ["if-range", '"x"'],
          [ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_VERSION_TEXT],
        ];
        const response = await client.request(
          { ...probe(), h: [...dropped, ...allowed] },
          { body: [encoder.encode("hello")] },
        );
        expect(response.head?.s).toBe(200);
        const seen = server.seen.at(-1)!;
        // Only the allowlist and what the server itself sets.
        expect(Object.keys(seen.headers).toSorted()).toEqual(
          [...allowed.map(([name]) => name.toLowerCase()), "host", "x-forwarded-proto"].toSorted(),
        );
        expect(seen.headers.host).toBe(`${pseudoOriginLabel(environmentId)}.e2e.invalid`);
        expect(seen.absolute.startsWith(`${ORIGIN}/`)).toBe(true);
        // Inner requests are never local, whatever the relay is.
        expect(seen.local).toBe(false);
        expect(seen.subject).toMatch(/^e2e-device:/);
        expect(seen.mediaSubject).toBe(seen.subject);
        expect(seen.browserSession).toBe("refused");
        // The RPC side of the same session mints URLs inside it too.
        expect(server.rpcInside).toEqual([true]);
        expect(seen.bodyBytes).toBe(5);
        client.close();
      }),
    ),
);

it.live(
  "attack: a valid media ticket in the query or an MCP-client bearer never replaces the session inside it",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const auth = Context.get(server.services, EnvironmentAuth.EnvironmentAuth);
        const owner = yield* auth.issueSession({ subject: "fixture-owner" }).pipe(Effect.orDie);
        const [outsideTicket, insideTicket] = yield* Effect.all([
          auth.issueWebSocketTicket(owner, { use: "media" }),
          auth.issueWebSocketTicket(owner, { use: "media" }),
        ]).pipe(Effect.orDie);
        const agent = yield* auth
          .issueMcpClientSession({
            label: "Fixture agent",
            access: "read-only",
            client: { deviceType: "bot" },
          })
          .pipe(Effect.orDie);
        // Control: outside a session both credentials work.
        const outsideMedia = yield* auth
          .authenticateWebSocketUpgrade(
            HttpServerRequest.fromWeb(
              new Request(`http://127.0.0.1/x?wsTicket=${outsideTicket.ticket}`),
            ),
            "media",
          )
          .pipe(Effect.orDie);
        expect(outsideMedia.subject).toBe("fixture-owner");
        const outsideAgent = yield* auth
          .authenticateMcpClient(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp", {
                headers: { authorization: `Bearer ${agent.token}` },
              }),
            ),
          )
          .pipe(Effect.orDie);
        expect(outsideAgent.access).toBe("read-only");

        const client = yield* Effect.promise(() => connect(server));
        const response = yield* Effect.promise(() =>
          client.request(
            probe(
              `/api/observability/v1/traces?wsTicket=${insideTicket.ticket}&mcpBearer=${agent.token}`,
            ),
          ),
        );
        expect(response.head?.s).toBe(200);
        const seen = server.seen.at(-1)!;
        expect(seen.mediaSubject).toMatch(/^e2e-device:/);
        expect(seen.mcpClient).toBe("refused");
        client.close();
      }),
    ),
);

it("bug: a header EnvironmentHttpApi declares is neither allowed inside nor dropped on purpose", () => {
  // Credentials: the session replaces them inside (§8.1).
  const droppedOnPurpose = new Set(["authorization", "dpop"]);
  const declared = new Set<string>();
  HttpApi.reflect(EnvironmentHttpApi, {
    onGroup: () => {},
    onEndpoint: ({ endpoint }) => {
      // Key names of the declared headers struct (its AST is the struct's own).
      const ast = endpoint.headers?.ast as
        | { readonly propertySignatures?: ReadonlyArray<{ readonly name: PropertyKey }> }
        | undefined;
      for (const { name } of ast?.propertySignatures ?? [])
        declared.add(String(name).toLowerCase());
    },
  });
  expect(declared.size).toBeGreaterThan(0);
  for (const name of declared) {
    expect(INNER_REQUEST_HEADERS.has(name) || droppedOnPurpose.has(name), name).toBe(true);
  }
});

it.live(
  "attack: path smuggling gets 400, and credential-minting or denied routes 404, on that stream only",
  () =>
    withServer((server) =>
      Effect.promise(async () => {
        const client = await connect(server);
        const status = async (head: Partial<RequestHead> & { p: string }) =>
          (await client.request(head)).head?.s;
        // A-E6.1: the pathname is canonical; the query may hold any escape.
        for (const p of [
          "/api/a%2Fb",
          "/api/a;b",
          "/api/%2e/x",
          "/api//x",
          "/api/./x",
          "/api/../oauth/token",
          "/api/a\\b",
          "/api/x#frag",
          "//evil.example/api",
          "/api/café",
          "https://evil.example/api",
          `/api/${"a".repeat(4100)}`,
        ]) {
          expect(await status({ ...probe(p) }), p).toBe(400);
        }
        expect(await status(probe("/api/observability/v1/traces?ref=team%2Ffork"))).toBe(200);
        expect(await status(probe("/api/observability/v1/traces?file=a%2eb"))).toBe(200);
        // The one credential route that answers inside: it reports the session itself, which is
        // how a client on an encrypted route learns its scopes.
        expect(await status({ m: "GET", p: "/api/auth/session" })).toBe(200);
        // Denied entries never answer inside, though a route is there.
        for (const [m, p] of [
          ["POST", "/api/auth/session"],
          ["POST", "/api/auth/websocket-ticket"],
          ["POST", "/mcp"],
          ["POST", "/api/debug-log/session/token"],
          ["POST", "/api/hooks/hook/token"],
          ["GET", "/api/local/activity"],
          ["GET", "/ws"],
          ["GET", "/"],
          ["GET", "/index.html"],
          ["GET", "/api/e2e/ws"],
          ["GET", "/api/nothing-here"],
          ["OPTIONS", "/api/observability/v1/traces"],
          ["TRACE", "/api/observability/v1/traces"],
          ["GET", "/api/observability/v1/traces"],
        ] as const) {
          expect(await status({ m, p }), `${m} ${p}`).toBe(404);
        }
        // Socket streams belong to channels (§7).
        expect(
          (await client.request({ m: "GET", p: "/api/orchestration/shell", ws: true })).head?.s,
        ).toBe(404);
        expect(server.seen.filter((each) => each.url.includes("traces?")).length).toBe(2);
        // The session survived all of it.
        expect(client.closed.reason).toBeUndefined();
        expect((await client.request(probe())).head?.s).toBe(200);
        client.close();
      }),
    ),
);

it("keeps the pseudo-origin label a DNS label", () => {
  expect(pseudoOriginLabel("Mac-Studio-01")).toBe("mac-studio-01");
  expect(pseudoOriginLabel("source-بيئة")).toMatch(/^e-[0-9a-f]{32}$/);
  expect(pseudoOriginLabel("a".repeat(64))).toMatch(/^e-[0-9a-f]{32}$/);
  expect(innerPathProblem("/api/x?q=%2F", ORIGIN)).toBeUndefined();
  expect(innerPathProblem("/api/x?q=café", ORIGIN)).toBeDefined();
});

it.live(
  "attack: a body longer or shorter than its content-length is reset (3) before the route takes it",
  () =>
    withServer((server) =>
      Effect.promise(async () => {
        const client = await connect(server);
        // Absent is allowed: a streamed upload of 300 KiB, beyond the first credit window.
        const big = new Uint8Array(300 * 1024).fill(7);
        const streamed = await client.request(probe(), {
          body: [big.subarray(0, 100_000), big.subarray(100_000)],
        });
        expect(streamed.head?.s).toBe(200);
        expect(server.seen.at(-1)?.bodyBytes).toBe(big.length);

        // Over the declared length: RESET 3 at once, before the rest is taken.
        const before = server.seen.length;
        const over = await client.request(
          { ...probe(), h: [["content-length", "10"]] },
          { body: [new Uint8Array(64 * 1024), new Uint8Array(512 * 1024)] },
        );
        expect(over.end).toEqual({ kind: "reset", reason: 3 });
        expect(over.head).toBeUndefined();
        // Fewer than declared at FIN: RESET 3.
        const under = await client.request(
          { ...probe(), h: [["content-length", "100"]] },
          { body: [new Uint8Array(10)] },
        );
        expect(under.end).toEqual({ kind: "reset", reason: 3 });
        // Declared with no body at all.
        const none = await client.request({ ...probe(), h: [["content-length", "5"]] });
        expect(none.end).toEqual({ kind: "reset", reason: 3 });
        // The route never finished a truncated or padded body.
        expect(server.seen.length).toBe(before);
        // Exact: accepted.
        const exact = await client.request(
          { ...probe(), h: [["content-length", "3"]] },
          { body: [encoder.encode("abc")] },
        );
        expect(exact.head?.s).toBe(200);
        expect(server.seen.at(-1)?.bodyBytes).toBe(3);
        expect(client.closed.reason).toBeUndefined();
        client.close();
      }),
    ),
);

it.live(
  "compresses JSON and text with a known length from 1 KiB, as one raw deflate stream (§8.3)",
  () =>
    withServer((server) =>
      Effect.promise(async () => {
        const client = await connect(server);
        const big = await client.request(
          probe("/api/observability/v1/traces?size=50000&type=text/plain"),
        );
        expect(big.head).toMatchObject({ s: 200, z: true, ul: 50_000 });
        expect(header(big, "content-length")).toBeUndefined();
        expect(big.bytes).toBeLessThan(50_000);
        expect(NodeZlib.inflateRawSync(big.body).toString()).toBe("a".repeat(50_000));

        const small = await client.request(
          probe("/api/observability/v1/traces?size=1000&type=text/plain"),
        );
        expect(small.head).toMatchObject({ s: 200, z: false });
        expect(header(small, "content-length")).toBe("1000");
        expect(small.body.length).toBe(1000);

        const binary = await client.request(
          probe("/api/observability/v1/traces?size=50000&type=application/octet-stream"),
        );
        expect(binary.head?.z).toBe(false);
        expect(binary.body.length).toBe(50_000);

        const unknownLength = await client.request(
          probe("/api/observability/v1/traces?size=50000&type=text/plain&mode=stream"),
        );
        expect(unknownLength.head?.z).toBe(false);
        expect(unknownLength.body.length).toBe(50_000);
        client.close();
      }),
    ),
);

it.live(
  "bug: a large upload ended with the connection; now the client sends the rest over the next one",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const file = Uint8Array.from(NodeCrypto.randomBytes(3 * 1024 * 1024 + 17));
        const upload = yield* insideSession(
          issueAttachmentUploadUrl({
            type: "file",
            name: "clip.mov",
            mimeType: "video/quicktime",
            sizeBytes: file.length,
          }),
        ).pipe(Effect.orDie, Effect.provide(Layer.succeedContext(server.services)));
        let live: Awaited<ReturnType<typeof connect>> | undefined;
        const offsets: number[] = [];
        const drops = 5;
        yield* sendAttachmentBytes({
          sizeBytes: file.length,
          received: async () => {
            live ??= await connect(server);
            return json(await live.request({ p: upload.relativeUrl })).receivedBytes;
          },
          send: async (offset) => {
            live ??= await connect(server);
            offsets.push(offset);
            const p = `${upload.relativeUrl}?offset=${offset}`;
            const rest = file.subarray(offset);
            const h: Array<[string, string]> = [
              ["content-type", "video/quicktime"],
              ["content-length", String(rest.length)],
            ];
            if (offsets.length > drops) {
              return (await live.request({ m: "POST", p, h }, { body: [rest] })).head!.s;
            }
            const stream = await live.session.openStream({ m: "POST", p, h, ws: false });
            for (let at = 0; at < 400_000; at += 16 * 1024) {
              await stream.writeBody(rest.subarray(at, at + 16 * 1024), false);
            }
            live.close();
            live = undefined;
            throw new Error("The encrypted connection closed during the request.");
          },
        }).pipe(Effect.orDie);
        expect(offsets).toHaveLength(drops + 1);
        // Every request starts where the server's copy ends, never at the beginning again.
        expect(offsets.slice(1).every((offset, index) => offset > offsets[index]!)).toBe(true);
        const stored = NodeFS.readdirSync(server.attachmentsDir);
        expect(stored).toHaveLength(1);
        expect(
          NodeFS.readFileSync(NodePath.join(server.attachmentsDir, stored[0]!)).equals(file),
        ).toBe(true);
        live?.close();
      }),
    ),
  60_000,
);

it.live("returns only allowed response headers; Location stays on the pseudo-origin", () =>
  withServer((server) =>
    Effect.promise(async () => {
      const client = await connect(server);
      const response = await client.request(probe("/api/observability/v1/traces?mode=cookie"));
      expect(response.head?.s).toBe(200);
      expect(headerNames(response).toSorted()).toEqual(
        ["content-length", "content-security-policy", "content-type", "location"].toSorted(),
      );
      expect(header(response, "location")).toBe(`${ORIGIN}/next`);
      client.close();
    }),
  ),
);

/** Mints a URL inside a session, as the E2E RPC session does. */
const insideSession = <A, E, R>(effect: Effect.Effect<A, E, R>, deviceId = "fixture") =>
  effect.pipe(
    Effect.provideService(E2eRequestSession, {
      session: {
        sessionId: `e2e-device:${deviceId}` as never,
        subject: `e2e-device:${deviceId}`,
        method: "bearer-access-token",
        scopes: [],
      },
    }),
  );

const plainFetch = (server: Server, path: string, init?: RequestInit) =>
  fetch(`http://127.0.0.1:${server.port}${path}`, init);

it.live(
  "saves a linked file whole inside the session and not outside, and resets when it changes on the way",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const path = NodePath.join(server.attachmentsDir, "report.xlsx");
        // Several pieces of the file, no two places in it alike.
        const contents = new Uint8Array(new Uint32Array(500_003).map((_, index) => index).buffer);
        NodeFS.writeFileSync(path, contents);
        const ticket = insideSession(
          issueAssetUrl({
            resource: { _tag: "media-file", threadId: thread.id, path, save: true },
            ownerSaves: true,
          }),
          server.deviceId,
        ).pipe(Effect.orDie, Effect.provide(Layer.succeedContext(server.services)));
        const client = yield* Effect.promise(() => connect(server));

        const { relativeUrl } = yield* ticket;
        // Outside E2E and another enrolled E2E device are refused before the owner redeems.
        expect((yield* Effect.promise(() => plainFetch(server, relativeUrl))).status).toBe(404);

        // Attack: another enrolled E2E device cannot use the first device's file-save ticket.
        const store = Context.get(server.services, Devices.E2eDeviceStore);
        const otherIdentity = new NoiseIdentity(primitives, primitives.randomBytes(32));
        yield* store
          .addDevice(
            otherIdentity.publicKey(),
            { label: "Other device", kind: "ios", enrolledVia: "key" },
            { hasLiveGrant: () => false },
          )
          .pipe(Effect.orDie);
        const otherClient = yield* Effect.promise(() =>
          connect(server, { identity: otherIdentity }),
        );
        const stolen = yield* Effect.promise(() => otherClient.request({ p: relativeUrl }));
        expect(stolen.head?.s).toBe(404);
        expect(new TextDecoder().decode(stolen.body)).toBe("Not Found");
        otherClient.close();

        const whole = yield* Effect.promise(() => client.request({ p: relativeUrl }));
        expect(whole.head).toMatchObject({ s: 200, z: false });
        expect(header(whole, "content-disposition")).toContain(
          'attachment; filename="report.xlsx"',
        );
        expect(header(whole, "content-type")).toBe("application/octet-stream");
        expect(header(whole, "x-content-type-options")).toBe("nosniff");
        expect(Buffer.from(whole.body).equals(contents)).toBe(true);
        // Attack: reusing the spent ticket on the same E2E device is refused.
        const replay = yield* Effect.promise(() => client.request({ p: relativeUrl }));
        expect(replay.head?.s).toBe(404);

        const resumed = yield* ticket;
        const rest = yield* Effect.promise(() =>
          client.request({ p: resumed.relativeUrl, h: [["range", "bytes=1000000-"]] }),
        );
        expect(rest.head?.s).toBe(206);
        expect(Buffer.from(rest.body).equals(contents.subarray(1_000_000))).toBe(true);

        const changing = yield* ticket;
        const broken = yield* Effect.promise(() =>
          client.request(
            { p: changing.relativeUrl },
            { onBody: () => NodeFS.truncateSync(path, 1000) },
          ),
        );
        expect(broken.end.kind).toBe("reset");
        expect(broken.bytes).toBeLessThan(contents.length);
        expect(client.closed.reason).toBeUndefined();
        client.close();
      }),
    ),
  60_000,
);

it.live(
  "attack: E2E file-save never exposes plaintext on the wire and fails if ciphertext frames are dropped, repeated, or reordered",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const sentinel = "SUPER-SECRET-FILE-SAVE-MARKER-9876543210";
        const filePath = NodePath.join(server.attachmentsDir, "secret.txt");
        const contents = encoder.encode(`${sentinel}\n`.repeat(4_000));
        NodeFS.writeFileSync(filePath, contents);
        const sentinelBytes = Buffer.from(sentinel);
        const mint = () =>
          insideSession(
            issueAssetUrl({
              resource: { _tag: "media-file", threadId: thread.id, path: filePath, save: true },
              ownerSaves: true,
            }),
            server.deviceId,
          ).pipe(Effect.orDie, Effect.provide(Layer.succeedContext(server.services)));

        // 1. Plaintext never appears in ciphertext frames on the wire.
        let sawPlaintext = false;
        const clean = yield* Effect.promise(() =>
          connect(server, {
            interceptCiphertext: (bytes, deliver) => {
              if (Buffer.from(bytes).includes(sentinelBytes)) sawPlaintext = true;
              deliver(bytes);
            },
          }),
        );
        const cleanTicket = yield* mint();
        const ok = yield* Effect.promise(() => clean.request({ p: cleanTicket.relativeUrl }));
        expect(ok.head?.s).toBe(200);
        expect(ok.bytes).toBe(contents.byteLength);
        expect(sawPlaintext).toBe(false);
        clean.close();

        // 2. Dropping, repeating, or swapping ciphertext frames breaks the session and fails the save.
        for (const mode of ["drop", "repeat", "reorder"] as const) {
          let seenFrames = 0;
          let held: Uint8Array | undefined;
          const tampered = yield* Effect.promise(() =>
            connect(server, {
              interceptCiphertext: (bytes, deliver) => {
                seenFrames++;
                // Let `ready` (1) and response head (2) through, then tamper with body frames.
                if (mode === "drop" && seenFrames === 4) return;
                if (mode === "repeat" && seenFrames === 4) {
                  deliver(bytes);
                  deliver(bytes);
                  return;
                }
                if (mode === "reorder" && seenFrames === 4) {
                  held = new Uint8Array(bytes);
                  return;
                }
                if (mode === "reorder" && seenFrames === 5 && held !== undefined) {
                  deliver(bytes);
                  deliver(held);
                  held = undefined;
                  return;
                }
                deliver(bytes);
              },
            }),
          );
          const ticket = yield* mint();
          const result = yield* Effect.promise(
            () =>
              new Promise<"failed" | "completed">((resolve) => {
                void tampered.request({ p: ticket.relativeUrl }).then((res) => {
                  resolve(
                    res.end.kind === "complete" && res.bytes === contents.byteLength
                      ? "completed"
                      : "failed",
                  );
                });
                const check = setInterval(() => {
                  if (tampered.closed.reason !== undefined) {
                    clearInterval(check);
                    resolve("failed");
                  }
                }, 10);
              }),
          );
          expect(result, mode).toBe("failed");
          expect(tampered.closed.reason, mode).toBe("transport");
          tampered.close();
        }
      }),
    ),
  60_000,
);

it.live(
  "attack: a session-minted asset or upload URL leaked outside the session is refused; upload, HTML, HEAD and ranged reads work inside",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const provide = Effect.provide(Layer.succeedContext(server.services));
        const page = encoder.encode("<html><body>hello</body></html>");
        const upload = yield* insideSession(
          issueAttachmentUploadUrl({
            type: "file",
            name: "page.html",
            mimeType: "text/html",
            sizeBytes: page.length,
          }),
        ).pipe(Effect.orDie, provide);
        // Outside the session the flagged upload URL is dead, from loopback too.
        const outsideUpload = yield* Effect.promise(() =>
          plainFetch(server, upload.relativeUrl, { method: "POST", body: page }),
        );
        expect(outsideUpload.status).toBe(404);
        const outsideStatus = yield* Effect.promise(() => plainFetch(server, upload.relativeUrl));
        expect(outsideStatus.status).toBe(404);
        const client = yield* Effect.promise(() => connect(server));
        const receivedBytes = Effect.promise(async () => {
          const status = await client.request({ m: "GET", p: upload.relativeUrl, h: [] });
          return JSON.parse(new TextDecoder().decode(status.body)) as unknown;
        });
        expect(yield* receivedBytes).toEqual({ receivedBytes: 0 });
        const uploaded = yield* Effect.promise(() =>
          client.request(
            { m: "POST", p: upload.relativeUrl, h: [["content-type", "text/html"]] },
            { body: [page] },
          ),
        );
        expect(uploaded.head?.s).toBeLessThan(300);
        expect(yield* receivedBytes).toEqual({ receivedBytes: page.length });

        const asset = yield* insideSession(
          issueAssetUrl({
            resource: {
              _tag: "attachment",
              attachmentId: upload.attachmentId,
              mimeType: "text/html",
            },
          }),
        ).pipe(Effect.orDie, provide);
        const whole = yield* Effect.promise(() => client.request({ p: asset.relativeUrl }));
        expect(whole.head?.s).toBe(200);
        // The sandbox the server puts on HTML reaches the client (A-E6.4).
        expect(header(whole, "content-security-policy")).toContain("sandbox");
        expect(header(whole, "x-content-type-options")).toBe("nosniff");
        expect(header(whole, "content-disposition")).toContain("attachment");
        expect(Buffer.from(whole.body)).toEqual(Buffer.from(page));
        const head = yield* Effect.promise(() =>
          client.request({ m: "HEAD", p: asset.relativeUrl }),
        );
        expect(head.head?.s).toBe(200);
        expect(header(head, "content-length")).toBe(String(page.length));
        expect(head.body.length).toBe(0);

        // The same URL outside the session: refused.
        expect((yield* Effect.promise(() => plainFetch(server, asset.relativeUrl))).status).toBe(
          404,
        );
        // A URL minted outside a session works inside it and outside.
        const plain = yield* issueAssetUrl({
          resource: {
            _tag: "attachment",
            attachmentId: upload.attachmentId,
            mimeType: "text/html",
          },
        }).pipe(Effect.orDie, provide);
        expect((yield* Effect.promise(() => plainFetch(server, plain.relativeUrl))).status).toBe(
          200,
        );
        expect(
          (yield* Effect.promise(() => client.request({ p: plain.relativeUrl }))).head?.s,
        ).toBe(200);

        // Ranged: an inline video, as players read it.
        const videoId = createPendingAttachmentId(".mp4");
        const video = Uint8Array.from({ length: 4096 }, (_, index) => index % 251);
        NodeFS.writeFileSync(NodePath.join(server.attachmentsDir, `${videoId}.mp4`), video);
        const videoUrl = yield* insideSession(
          issueAssetUrl({
            resource: { _tag: "attachment", attachmentId: videoId, mimeType: "video/mp4" },
          }),
        ).pipe(Effect.orDie, provide);
        const ranged = yield* Effect.promise(() =>
          client.request({ p: videoUrl.relativeUrl, h: [["range", "bytes=100-199"]] }),
        );
        expect(ranged.head?.s).toBe(206);
        expect(header(ranged, "content-range")).toBe(`bytes 100-199/${video.length}`);
        expect(Buffer.from(ranged.body)).toEqual(Buffer.from(video.subarray(100, 200)));
        client.close();
      }),
    ),
  60_000,
);

it.live(
  "attack: a stalled client cannot make the server buffer a 50 MiB body",
  () =>
    withServer((server) =>
      Effect.promise(async () => {
        const client = await connect(server);
        let paused: (() => void) | undefined;
        let stalled: EncryptedStream | undefined;
        let maxAhead = 0;
        const gate: Gate = { paused: false, owed: 0 };
        const done = client.request(probe("/api/observability/v1/traces?mode=big"), {
          keep: false,
          gate,
          onBody: (received, stream) => {
            maxAhead = Math.max(maxAhead, produced.bytes - received);
            if (received >= 8 * MIB && stalled === undefined) {
              // The client stops reading here: no more credit leaves it.
              stalled = stream;
              gate.paused = true;
              paused?.();
            }
          },
        });
        await new Promise<void>((resolve) => (paused = resolve));
        const atPause = produced.bytes;
        await new Promise((resolve) => setTimeout(resolve, 500));
        // Nothing piles up while the client is slow: at most the stream window.
        expect(produced.bytes - atPause).toBeLessThanOrEqual(2 * MIB);
        gate.paused = false;
        stalled!.consume(gate.owed);
        const whole = await done;
        expect(whole.head?.s).toBe(200);
        expect(whole.end).toEqual({ kind: "complete" });
        expect(whole.bytes).toBe(50 * MIB);
        // At most the stream window plus a read chunk or two in flight, never the body.
        expect(maxAhead).toBeLessThanOrEqual(2 * MIB);
        client.close();
      }),
    ),
  120_000,
);

it.live(
  "serves a 50 MiB file whole, and a cancelled download leaves the session working",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const attachmentId = createPendingAttachmentId(".bin");
        const filePath = NodePath.join(server.attachmentsDir, `${attachmentId}.bin`);
        NodeFS.mkdirSync(server.attachmentsDir, { recursive: true });
        const block = primitives.randomBytes(MIB);
        const fd = NodeFS.openSync(filePath, "w");
        for (let i = 0; i < 50; i++) NodeFS.writeSync(fd, block);
        NodeFS.closeSync(fd);
        const asset = yield* insideSession(
          issueAssetUrl({
            resource: { _tag: "attachment", attachmentId, mimeType: "application/octet-stream" },
          }),
        ).pipe(Effect.orDie, Effect.provide(Layer.succeedContext(server.services)));
        const client = yield* Effect.promise(() => connect(server));
        const whole = yield* Effect.promise(() =>
          client.request({ p: asset.relativeUrl }, { keep: false }),
        );
        expect(whole.head?.s).toBe(200);
        expect(whole.end).toEqual({ kind: "complete" });
        expect(whole.bytes).toBe(50 * MIB);

        const cancelled = yield* Effect.promise(() =>
          client.request(
            { p: asset.relativeUrl },
            {
              keep: false,
              onBody: (bytes, stream) => {
                if (bytes > 4 * MIB) stream.reset(1);
              },
            },
          ),
        );
        expect(cancelled.end).toMatchObject({ kind: "reset" });
        expect(cancelled.bytes).toBeLessThan(50 * MIB);
        // The session stays.
        expect((yield* Effect.promise(() => client.request(probe()))).head?.s).toBe(200);
        client.close();
      }),
    ),
  120_000,
);

it("lists the probe route as an inner-allowed entry, so the tests above exercise the real gate", () => {
  const entry = ROUTE_ENTRIES.find((each) => each.path === "/api/observability/v1/traces");
  expect(entry).toMatchObject({ inner: "allowed", transport: "session" });
});
