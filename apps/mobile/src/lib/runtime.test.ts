/**
 * The phone's real runtime, with its native modules replaced: what a request to an environment
 * does once that environment is connected over an encrypted route only.
 */
import { type PreparedConnection, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { E2eClient } from "@t3tools/client-runtime/e2e/client";
import { fetchEnvironmentSessionState } from "@t3tools/client-runtime/state/session";
import { BoundedThreadSnapshotLoader } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
  EnvironmentId,
  sessionGrantsScope,
  ThreadId,
} from "@t3tools/contracts";
import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { EncryptedStream, RequestHead } from "@t3tools/shared/e2e/streams";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient } from "effect/http";
import * as NodeModule from "node:module";
import * as NodeZlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  /** The phone's own network: Wi-Fi and Tailscale are off, so nothing answers here. */
  phoneFetch: vi.fn<typeof globalThis.fetch>(async () => {
    throw new TypeError("Network request failed");
  }),
}));

vi.mock("expo/fetch", () => ({ fetch: mocks.phoneFetch }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.2.3" } } }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("../connection/launch-hint", () => ({ refreshLaunchHintForEnvironment: () => {} }));
vi.mock("../e2e/nativeNoisePrimitives", () => ({ phoneNoisePrimitives: () => ({}) }));
vi.mock("../e2e/nativeSecureStore", () => ({ phoneTrustStore: () => ({}) }));
vi.mock("../features/cloud/dpop", async () => ({ layer: (await import("effect/Layer")).empty }));
vi.mock("../features/cloud/managedRelayLayer", async () => {
  const Layer = await import("effect/Layer");
  return { layer: () => Layer.empty };
});
vi.mock("../features/cloud/publicConfig", () => ({
  resolveCloudPublicConfig: () => ({ relay: {} }),
}));
vi.mock("../features/observability/tracing", async () => ({
  layer: (await import("effect/Layer")).empty,
}));
vi.mock("../native/nativeWebSocket", async () => ({
  layer: (await import("effect/Layer")).empty,
  openE2eWireSocket: undefined,
  supportsUpgradeHeaders: true,
}));
vi.mock("../persistence/boot-snapshot", () => ({
  readBootSnapshotSync: () => undefined,
  updateBootSnapshot: () => {},
}));
vi.mock("../persistence/layer", async () => ({ layer: (await import("effect/Layer")).empty }));
vi.mock("./protectedData", () => ({
  isProtectedDataAvailableNow: () => true,
  whenProtectedDataAvailable: async () => {},
}));

const environmentId = EnvironmentId.make("studio-mac");
const origin = pseudoOrigin(environmentId);

/** The Mac as session mode prepares it: requests go to the pseudo-origin, no login outside it. */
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

type Sessions = (typeof E2eClient)["Service"]["sessions"];

/**
 * Opens an encrypted session for the Mac in the phone's own E2E client, answered by `answer`.
 * The handshake and records are the shared client's and are tested there; what is under test
 * here is which requests reach this session. A JSON answer of 1 KiB or more is carried as the
 * server carries it: one raw-DEFLATE stream in records of at most 16 KiB.
 */
function openSession(
  sessions: Sessions,
  answer: (
    head: RequestHead,
    body: Uint8Array,
  ) => { readonly type: string; readonly body: string | Uint8Array },
) {
  const seen: Array<{ readonly head: RequestHead; readonly bodyBytes: number }> = [];
  const encoder = new TextEncoder();
  let nextId = 1;
  const handle: Parameters<Sessions["opened"]>[1] = {
    openStream: async (head, options) => {
      const sent: Uint8Array[] = [];
      const respond = () => {
        const body = Buffer.concat(sent);
        seen.push({ head, bodyBytes: body.length });
        const reply = answer(head, body);
        const plain = typeof reply.body === "string" ? encoder.encode(reply.body) : reply.body;
        const z = reply.type === "application/json" && plain.length >= 1024;
        const bytes = z ? new Uint8Array(NodeZlib.deflateRawSync(plain)) : plain;
        sessions.dispatch(environmentId, {
          type: "response",
          stream,
          head: {
            s: 200,
            h: [["content-type", reply.type]],
            ...(z ? { z: true, ul: plain.length } : { z: false }),
          },
          fin: false,
        });
        for (let at = 0; at < bytes.length; at += 16 * 1024) {
          sessions.dispatch(environmentId, {
            type: "body",
            stream,
            bytes: bytes.subarray(at, at + 16 * 1024),
            fin: false,
          });
        }
        sessions.dispatch(environmentId, {
          type: "body",
          stream,
          bytes: new Uint8Array(0),
          fin: true,
        });
        sessions.dispatch(environmentId, { type: "stream-end", stream, end: { kind: "complete" } });
      };
      const stream = {
        id: nextId++,
        writeBody: async (bytes: Uint8Array, fin?: boolean) => {
          sent.push(bytes.slice());
          if (fin) setTimeout(respond, 0);
        },
        consume: () => {},
        reset: () => {},
      } as unknown as EncryptedStream;
      // After the caller has started listening for this stream's events.
      if (options?.fin) setTimeout(respond, 0);
      return stream;
    },
  };
  expect(sessions.connecting(environmentId)).toBe(true);
  sessions.opened(environmentId, handle);
  return Object.assign(seen, { handle });
}

describe("the phone's runtime with only an encrypted route to the Mac", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends every request to the Mac through its encrypted session", async () => {
    // Bug (12-03 12:14 PM ET, iPhone build 338, Wi-Fi and Tailscale off): the composer's Send
    // stayed disabled. The phone's HTTP client was built without its E2E client, so typed
    // requests (the scope lookup first of all) went to `https://<id>.e2e.invalid` on the
    // phone's own network, where nothing can answer, and the chat read as read-only.
    const { runtime } = await import("./runtime");
    const { environmentFetch } = await import("./environmentFetch");
    const upload = new Uint8Array(40_000).fill(7);

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        // Optional in the runtime's type: a build that cannot keep keys has no E2E client.
        const e2e = Option.getOrThrow(yield* Effect.serviceOption(E2eClient));
        const seen = openSession(e2e.sessions, (head) =>
          head.p === "/api/auth/session"
            ? {
                type: "application/json",
                body: JSON.stringify({
                  authenticated: true,
                  auth: {
                    policy: "remote-reachable",
                    bootstrapMethods: ["one-time-token"],
                    sessionMethods: ["dpop-access-token"],
                    sessionCookieName: "t3_session",
                  },
                  scopes: AuthStandardClientScopes,
                  sessionMethod: "dpop-access-token",
                }),
              }
            : { type: "application/octet-stream", body: `answered ${head.m} ${head.p}` },
        );
        // What the chat asks first: may this session operate (send a message)?
        const session = yield* fetchEnvironmentSessionState({ prepared, signer: Option.none() });
        // Any other typed request rides the same client.
        const client = yield* HttpClient.HttpClient;
        const typed = yield* client
          .get(`${origin}/api/orchestration/shell`)
          .pipe(Effect.flatMap((response) => response.text));
        // An image in a chat, and an attachment upload.
        const [image, uploaded] = yield* Effect.promise(() =>
          Promise.all([
            environmentFetch(`${origin}/api/assets/image-1`).then((response) => response.text()),
            environmentFetch(`${origin}/api/attachments/upload/upload-1`, {
              method: "POST",
              body: upload,
            }).then((response) => response.text()),
          ]),
        );
        return { session, typed, image, uploaded, seen };
      }),
    );

    expect(result.session.authenticated).toBe(true);
    expect(sessionGrantsScope(result.session, AuthOrchestrationOperateScope)).toBe(true);
    expect(result.typed).toBe("answered GET /api/orchestration/shell");
    expect(result.image).toBe("answered GET /api/assets/image-1");
    expect(result.uploaded).toBe("answered POST /api/attachments/upload/upload-1");
    expect(result.seen.map((request) => [request.head.m, request.head.p]).toSorted()).toEqual(
      [
        ["GET", "/api/assets/image-1"],
        ["GET", "/api/auth/session"],
        ["GET", "/api/orchestration/shell"],
        ["POST", "/api/attachments/upload/upload-1"],
      ].toSorted(),
    );
    expect(result.seen.find((request) => request.head.m === "POST")?.bodyBytes).toBe(upload.length);
    // Nothing left the session: no other route's address, and no plaintext.
    expect(mocks.phoneFetch).not.toHaveBeenCalled();
  });

  it("reads what the session carried back with React Native's own Response", async () => {
    // Bug (12-03 1:44 PM ET, iPhone build 339 on its T3 Connect route only): Send stayed
    // disabled under "Can't check what this connection may do. Trying again." The Mac's trace
    // shows the lookup arriving inside the encrypted session and answered 200 seven times, 2,
    // 4, 8, 16, 32 and 60 s apart: the phone's retry ladder for a lookup that failed. The
    // phone could not read the answer. Its global `Response` is React Native's (whatwg-fetch),
    // which cannot hold a stream: it keeps the text "[object ReadableStream]" and has no
    // `body`. The first test passes on Node's `Response`, which the phone does not have.
    const requireFromHere = NodeModule.createRequire(import.meta.url);
    const reactNative = NodeModule.createRequire(
      requireFromHere.resolve("react-native/package.json"),
    )("whatwg-fetch") as { readonly Response: typeof Response; readonly Headers: typeof Headers };
    vi.stubGlobal("Response", reactNative.Response);
    vi.stubGlobal("Headers", reactNative.Headers);
    mocks.phoneFetch.mockClear();
    const { runtime } = await import("./runtime");
    const { environmentFetch } = await import("./environmentFetch");
    const image = Uint8Array.from({ length: 50_000 }, (_, index) => (index * 31) % 251);
    const sessionState = {
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["dpop-access-token"],
        sessionCookieName: "t3_session",
      },
      scopes: AuthStandardClientScopes,
      sessionMethod: "dpop-access-token",
    };

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const e2e = Option.getOrThrow(yield* Effect.serviceOption(E2eClient));
        openSession(e2e.sessions, (head) =>
          head.p === "/api/auth/session"
            ? { type: "application/json", body: JSON.stringify(sessionState) }
            : head.p === "/api/assets/image-1"
              ? { type: "image/png", body: image }
              : { type: "text/plain", body: `answered ${head.m} ${head.p}` },
        );
        const session = yield* fetchEnvironmentSessionState({ prepared, signer: Option.none() });
        const client = yield* HttpClient.HttpClient;
        const typed = yield* client
          .get(`${origin}/api/orchestration/shell`)
          .pipe(Effect.flatMap((response) => response.text));
        // A chat image, read the way the phone's file cache reads it: from `body`.
        const shown = yield* Effect.promise(async () => {
          const response = await environmentFetch(`${origin}/api/assets/image-1`);
          const reader = response.body!.getReader();
          const chunks: Uint8Array[] = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
          }
          return { type: response.headers.get("content-type"), bytes: Buffer.concat(chunks) };
        });
        // An upload's answer, and the same bytes through `arrayBuffer`.
        const [uploaded, buffered] = yield* Effect.promise(() =>
          Promise.all([
            environmentFetch(`${origin}/api/attachments/upload/upload-1`, {
              method: "POST",
              body: new Uint8Array(40_000).fill(7),
            }).then(async (response) => ({ ok: response.ok, text: await response.text() })),
            environmentFetch(`${origin}/api/assets/image-1`).then((response) =>
              response.arrayBuffer(),
            ),
          ]),
        );
        return { session, typed, shown, uploaded, buffered };
      }),
    );

    expect(result.session.authenticated).toBe(true);
    expect(sessionGrantsScope(result.session, AuthOrchestrationOperateScope)).toBe(true);
    expect(result.typed).toBe("answered GET /api/orchestration/shell");
    expect(result.shown.type).toBe("image/png");
    expect(new Uint8Array(result.shown.bytes)).toEqual(image);
    expect(result.uploaded).toEqual({
      ok: true,
      text: "answered POST /api/attachments/upload/upload-1",
    });
    expect(new Uint8Array(result.buffered)).toEqual(image);
    expect(mocks.phoneFetch).not.toHaveBeenCalled();
  });

  it("opens a chat it has no saved copy of after a second connection came and went", async () => {
    // Bug (12-03 2:48:04, 2:48:20 and 2:48:22 PM ET, iPhone build 340 on its T3 Connect route
    // only): new subagent chats stayed on "Loading messages…". The phone's journal stops at
    // `thread.http.start` each time and the server never saw the snapshot request, while
    // chats with a saved copy opened over the socket on the same encrypted session. A
    // connection check dials a second connection beside the live one and drops it once the
    // live one answers; dropping it left the environment with no session for requests, so
    // each waited for one to open. Read with React Native's own Response, as on the phone.
    const requireFromHere = NodeModule.createRequire(import.meta.url);
    const reactNative = NodeModule.createRequire(
      requireFromHere.resolve("react-native/package.json"),
    )("whatwg-fetch") as { readonly Response: typeof Response; readonly Headers: typeof Headers };
    vi.stubGlobal("Response", reactNative.Response);
    vi.stubGlobal("Headers", reactNative.Headers);
    mocks.phoneFetch.mockClear();
    const { runtime } = await import("./runtime");
    const threadId = ThreadId.make(
      "thread:delegated-task:command%3Amcp%3Afee54b8e-b36e-4fca-821b-1f4cc9daec3c%3Adelegate-task%3Aminimax-m4-r1-pi-v1",
    );
    const now = "2026-12-03T19:48:04.000Z";
    // About 600 KB of JSON that compresses to well over ten records.
    let seed = 7;
    const filler = Array.from({ length: 60_000 }, () =>
      (seed = (seed * 1103515245 + 12345) & 0x7fffffff).toString(36),
    ).join(" ");
    const snapshot = JSON.stringify({
      snapshotSequence: 12,
      projection: {
        thread: {
          createdBy: "agent",
          creationSource: "web",
          id: threadId,
          projectId: "project-1",
          title: "Subagent",
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
        },
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        plans: [],
        turnItems: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [],
        updatedAt: now,
      },
      historyCursor: null,
      hasMoreHistory: false,
      latestLocalTurnOrdinal: 1,
      filler,
    });
    expect(NodeZlib.deflateRawSync(snapshot).length).toBeGreaterThan(160 * 1024);
    const load = BoundedThreadSnapshotLoader.fetchEnvironmentBoundedThreadSnapshot({
      prepared,
      threadId,
      signer: Option.none(),
      snapshotUserTurnLimit: 1,
      // The bug waited 30 s for a session; the answer itself takes milliseconds here.
      timeoutMs: 3_000,
    });

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const e2e = Option.getOrThrow(yield* Effect.serviceOption(E2eClient));
        const answer = () => ({ type: "application/json", body: snapshot });
        const live = openSession(e2e.sessions, answer);
        const first = yield* load;
        const second = openSession(e2e.sessions, answer);
        e2e.sessions.ended(environmentId, undefined, second.handle);
        const afterwards = yield* load;
        return { live, second, first, afterwards };
      }),
    );

    expect(result.first.projection.thread.id).toBe(threadId);
    expect(result.afterwards.projection.thread.id).toBe(threadId);
    expect(result.afterwards.snapshotSequence).toBe(12);
    // Both on the session that stayed, the id escaped once more than its own escapes.
    expect(result.second).toHaveLength(0);
    expect(result.live.map((request) => request.head.p.split("?")[0])).toEqual(
      Array.from(
        { length: 2 },
        () =>
          "/api/orchestration/threads/thread%3Adelegated-task%3Acommand%253Amcp%253Afee54b8e-b36e-4fca-821b-1f4cc9daec3c%253Adelegate-task%253Aminimax-m4-r1-pi-v1/bounded",
      ),
    );
    expect(mocks.phoneFetch).not.toHaveBeenCalled();
  });
});
