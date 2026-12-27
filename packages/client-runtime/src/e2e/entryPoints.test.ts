import { describe, expect, it, vi } from "@effect/vitest";
import { startE2eClient } from "@t3tools/shared/e2e/client/socket";
import { pseudoOrigin, pseudoOriginLabel } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { EncryptedStream, RequestHead } from "@t3tools/shared/e2e/streams";
import { WS_MESSAGE_MAX_DECOMPRESSED_BYTES } from "@t3tools/contracts";
import { deflateSync } from "fflate";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

import { ConnectionBlockedError, ConnectionTransientError } from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import { E2eClient, makeSessionModeMemory } from "./client.ts";
import { e2eConnectionError } from "./failures.ts";
import { makeEnvironmentFetch, EnvironmentFetchError } from "./fetch.ts";
import { createBodyInflater, inflateRpcBounded } from "./inflate.ts";
import { makeE2eSessionRegistry, type E2eSessionHandle } from "./registry.ts";
import {
  FAKE_ENROLLED_AT,
  fakeMac,
  fakeMacPrimitives,
  memoryTrust,
  realClock,
} from "./fakeMac.test-fixtures.ts";

const encoder = new TextEncoder();
const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const decoder = new TextDecoder();
const environmentId = "fetch-mac";
const origin = pseudoOrigin(environmentId);

function manualClock() {
  let now = 0;
  const tasks = new Set<{ at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
      schedule: (delay: number, run: () => void) => {
        const task = { at: now + delay, run };
        tasks.add(task);
        return () => void tasks.delete(task);
      },
    },
    advance(ms: number) {
      now += ms;
      for (const task of [...tasks].sort((a, b) => a.at - b.at)) {
        if (task.at <= now) {
          tasks.delete(task);
          task.run();
        }
      }
    },
  };
}

// --- inflate ------------------------------------------------------------------------------

describe("inflate adapters over the bounded fflate code", () => {
  it("inflates record-layer RPC within its cap and refuses a bomb, garbage or a cut stream", () => {
    const text = "x".repeat(200_000);
    const compressed = deflateSync(encoder.encode(text));
    expect(decoder.decode(inflateRpcBounded(compressed, WS_MESSAGE_MAX_DECOMPRESSED_BYTES))).toBe(
      text,
    );
    // Bug covered: an inflate that allocates the whole expansion before checking the cap.
    expect(() => inflateRpcBounded(compressed, 199_999)).toThrow();
    expect(() => inflateRpcBounded(Uint8Array.of(255, 255, 255, 1, 2), 1024)).toThrow();
    expect(() =>
      inflateRpcBounded(compressed.subarray(0, compressed.length - 3), 1 << 20),
    ).toThrow();
  });

  it("bounds highly compressible bodies and validates their end across read boundaries", () => {
    const body = encoder.encode("0123456789".repeat(300_000));
    const input = deflateSync(body);
    const inflate = createBodyInflater(body.length);
    const parts: Uint8Array[] = [];
    for (let offset = 0; offset < input.length; offset += 1024) {
      parts.push(...inflate.push(input.subarray(offset, offset + 1024)));
    }
    parts.push(...inflate.finish());
    expect(parts.every((part) => part.length <= 64 * 1024)).toBe(true);
    expect(decoder.decode(concat(parts))).toBe(decoder.decode(body));

    const trailing = createBodyInflater(body.length);
    trailing.push(input);
    expect(() => trailing.push(Uint8Array.of(1))).toThrow();
    const short = createBodyInflater(body.length);
    short.push(input.subarray(0, input.length - 1));
    expect(() => short.finish()).toThrow();
    const tooLong = createBodyInflater(body.length - 1);
    expect(() => tooLong.push(input)).toThrow();
  });

  it("z bodies (a 150 KB body): output in steps of at most 64 KiB; over ul, under ul, corrupt and trailing bytes fail; ul above 32 MiB is refused (A-E6.3)", () => {
    const body = Uint8Array.from({ length: 150_000 }, (_, i) => (i * 7) % 251);
    const compressed = deflateSync(body);
    const ok = createBodyInflater(body.length);
    const parts = [...ok.push(compressed), ...ok.finish()];
    expect(parts.every((part) => part.length <= 64 * 1024)).toBe(true);
    expect(concat(parts)).toEqual(body);

    const over = createBodyInflater(body.length - 1);
    expect(() => {
      over.push(compressed);
      over.finish();
    }).toThrow();
    const under = createBodyInflater(body.length + 1);
    under.push(compressed);
    expect(() => under.finish()).toThrow();
    const trailing = createBodyInflater(body.length);
    expect(() => {
      trailing.push(Uint8Array.of(...compressed, 0, 1, 2));
      trailing.finish();
    }).toThrow();
    const corrupt = createBodyInflater(10);
    expect(() => {
      corrupt.push(Uint8Array.of(255, 255, 255, 1, 2));
      corrupt.finish();
    }).toThrow();
    expect(() => createBodyInflater(32 * 1024 * 1024 + 1)).toThrow();
  });
});

// --- outcomes → connection errors ----------------------------------------------------------

describe("E2E outcomes map to the existing blocked and transient errors", () => {
  it("never turns an encrypted failure into an authentication error (no sign-in prompt, no token retry)", () => {
    const blocked = [
      "enrollment-required",
      "enrollment-expired",
      "identity-changed",
      "insecure-context",
      "store-corrupt",
      "client-metadata-invalid",
      "device-unknown",
      "device-removed",
      "web-origin-not-allowed",
    ] as const;
    for (const reason of blocked) {
      const error = e2eConnectionError({ state: "blocked", reason }, "Studio");
      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect((error as ConnectionBlockedError).reason).toBe("configuration");
      expect(error!.detail.length).toBeGreaterThan(10);
    }
    expect(
      e2eConnectionError({ state: "blocked", reason: "device-unknown" }, "Studio")?.detail,
    ).toBe("Studio doesn't know this device. Scan the Mac's code to add it.");
    expect(
      e2eConnectionError({ state: "blocked", reason: "client-metadata-invalid" }, "Studio")?.detail,
    ).toContain("Studio");
    const incompatible = e2eConnectionError(
      { state: "blocked", reason: "protocol-incompatible", message: "Update SSHCode on Studio." },
      "Studio",
    );
    expect(incompatible).toMatchObject({ _tag: "ConnectionBlockedError", reason: "unsupported" });
    expect(incompatible?.detail).toBe("Update SSHCode on Studio.");
  });

  it("transient reasons stay transient, with the §13.1 and §4.4 words", () => {
    const unreachable = e2eConnectionError({ state: "transient", reason: "unreachable" }, "Studio");
    expect(unreachable).toBeInstanceOf(ConnectionTransientError);
    expect(unreachable?.detail).toBe(
      "Can't make an encrypted connection to Studio. It may need an SSHCode update, or the network is blocking it.",
    );
    const interfered = e2eConnectionError(
      { state: "transient", reason: "message-2", interference: true },
      "Studio",
    );
    expect(interfered?.detail).toContain(
      "Something on the network is interfering with the encrypted connection.",
    );
    for (const reason of [
      "message-2",
      "ready",
      "session",
      "store-unavailable",
      "trust-changed",
      "server-error",
      "shutdown",
    ] as const) {
      expect(e2eConnectionError({ state: "transient", reason }, "Studio")).toBeInstanceOf(
        ConnectionTransientError,
      );
    }
    expect(e2eConnectionError({ state: "stopped" }, "Studio")).toBeNull();
    expect(e2eConnectionError({ state: "loopback" }, "Studio")).toBeNull();
  });
});

// --- environmentFetch ------------------------------------------------------------------------

interface SeenRequest {
  readonly head: RequestHead;
  readonly stream: EncryptedStream;
  readonly fin: boolean;
  readonly body: Uint8Array[];
}

async function connectedFetch(
  respond: (request: SeenRequest) => void,
  options: {
    readonly clock?: ReturnType<typeof manualClock>["clock"];
    readonly consumeUpload?: (request: SeenRequest, bytes: number) => void;
  } = {},
) {
  const seen: SeenRequest[] = [];
  const mac = fakeMac({
    environmentId,
    onRequest: (head, stream, fin) => {
      const request = { head, stream, fin, body: [] as Uint8Array[] };
      seen.push(request);
      if (fin) respond(request);
    },
    onBody: (stream, bytes, fin) => {
      const request = seen.find((entry) => entry.stream === stream)!;
      request.body.push(bytes.slice());
      if (options.consumeUpload) options.consumeUpload(request, bytes.length);
      else stream.consume(bytes.length);
      if (fin) respond(request);
    },
  });
  const { trust } = memoryTrust();
  await mac.seedPin(trust);
  const registry = makeE2eSessionRegistry(options.clock ?? realClock);
  const fallback = vi.fn(async () => new Response("plain"));
  const environmentFetch = makeEnvironmentFetch({ sessions: registry, fetch: fallback });
  const clients: Array<ReturnType<typeof startE2eClient>> = [];
  let lastSession: E2eSessionHandle | undefined;
  const connect = () => {
    registry.connecting(environmentId);
    // Each connection ends only its own session, as rpc/session.ts does (review-1 H4).
    let session: E2eSessionHandle | undefined;
    const client = startE2eClient({
      address: "https://studio.example.test",
      environmentId,
      primitives: fakeMacPrimitives,
      trust,
      clock: realClock,
      enrolledAt: () => FAKE_ENROLLED_AT,
      openSocket: mac.openSocket,
      orchestrationProtocol: 1,
      client: { surface: "web", appVersion: "test" },
      retryDelay: () => undefined,
      onEvent: (event) => {
        if (event.type === "open") {
          session = lastSession = event.session;
          registry.opened(environmentId, event.session);
        } else if (event.type !== "rpc" && "stream" in event) {
          registry.dispatch(environmentId, event);
        }
      },
    });
    clients.push(client);
    void client.done.then((outcome) => {
      if (outcome.state !== "stopped") {
        registry.ended(environmentId, e2eConnectionError(outcome, "Studio") ?? undefined, session);
      }
    });
    return client;
  };
  return {
    mac,
    seen,
    registry,
    lastSession: () => lastSession,
    fallback,
    environmentFetch,
    connect,
    close: () => {
      for (const client of clients) client.close();
      mac.close();
    },
  };
}

const ok = (request: SeenRequest, text = "hello", headers: Array<[string, string]> = []) => {
  void request.stream
    .respond({ s: 200, h: [["content-type", "text/plain"], ...headers] })
    .then(() => request.stream.writeBody(encoder.encode(text), true));
};

describe("environmentFetch (§8.3, §6.6)", () => {
  it("does not report bytes past the stream's credit while the receiver stalls", async () => {
    const initialCredit = 256 * 1024;
    const stalled = Promise.withResolvers<SeenRequest>();
    const progress = vi.fn<(bytes: number) => void>();
    let received = 0;
    const f = await connectedFetch((request) => ok(request), {
      consumeUpload: (request, bytes) => {
        received += bytes;
        if (received === initialCredit) stalled.resolve(request);
      },
    });
    try {
      f.connect();
      const file = new Blob([new Uint8Array(initialCredit + 123)]);
      const init = { method: "POST", body: file.stream(), onUploadProgress: progress };
      const result = f.environmentFetch(`${origin}/api/upload`, init);
      const request = await stalled.promise;
      try {
        // A second request completes while the first is still waiting for upload credit.
        await (await f.environmentFetch(`${origin}/api/ping`)).text();
        expect(progress).toHaveBeenLastCalledWith(initialCredit);
      } finally {
        request.stream.consume(initialCredit);
        await (await result).text();
      }
      expect(progress).toHaveBeenLastCalledWith(file.size);
      expect(f.fallback).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("routes the pseudo-origin through the session with only the allowed headers", async () => {
    const f = await connectedFetch((request) => ok(request, "pong", [["etag", '"1"']]));
    try {
      f.connect();
      const response = await f.environmentFetch(`${origin}/api/ping?x=1`, {
        headers: {
          accept: "text/plain",
          authorization: "Bearer leaked",
          "x-t3-orchestration-protocol": "7",
          cookie: "a=b",
        },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pong");
      expect(response.headers.get("etag")).toBe('"1"');
      expect(f.seen).toHaveLength(1);
      expect(f.seen[0]!.head).toEqual({
        m: "GET",
        p: "/api/ping?x=1",
        h: [
          ["accept", "text/plain"],
          ["x-t3-orchestration-protocol", "7"],
        ],
        ws: false,
      });
      expect(f.fallback).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("refuses the http:// pseudo-origin without touching the network or the session", async () => {
    // Bug covered: a missed call site that would send the environment id in plaintext.
    const f = await connectedFetch((request) => ok(request));
    try {
      f.connect();
      for (const url of [
        `http://${new URL(origin).host}/api/ping`,
        `${origin}:8443/api/ping`,
        `https://a.b.e2e.invalid/x`,
      ]) {
        await expect(f.environmentFetch(url)).rejects.toBeInstanceOf(EnvironmentFetchError);
      }
      expect(f.fallback).not.toHaveBeenCalled();
      expect(f.seen).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  it("passes other URLs to the platform fetch unchanged", async () => {
    const f = await connectedFetch((request) => ok(request));
    try {
      const init = { method: "POST", body: "x" };
      await f.environmentFetch("https://example.com/a", init);
      expect(f.fallback).toHaveBeenCalledWith("https://example.com/a", init);
    } finally {
      f.close();
    }
  });

  it("streams a POST body and never retries it when the session drops", async () => {
    let drop: (() => void) | undefined;
    const f = await connectedFetch(() => drop?.());
    try {
      f.connect();
      drop = () => f.mac.connections[0]!.drop();
      const body = Uint8Array.from({ length: 40_000 }, (_, i) => i % 256);
      await expect(
        f.environmentFetch(`${origin}/api/upload`, { method: "POST", body }),
      ).rejects.toBeInstanceOf(EnvironmentFetchError);
      expect(f.seen).toHaveLength(1);
      expect(concat(f.seen[0]!.body)).toEqual(body);
      // A new session opens; the POST stays failed (no second request anywhere).
      f.connect();
      await f.mac.nextConnection(1).then((connection) => connection.opened);
      expect(f.seen).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it("a request body stream that fails before the response head fails the fetch at once", async () => {
    // Bug covered: a broken upload source left the request waiting for a head that never comes.
    const f = await connectedFetch(() => undefined);
    try {
      f.connect();
      let sent = false;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(Uint8Array.of(1, 2, 3));
            return;
          }
          controller.error(new Error("disk went away"));
        },
      });
      await expect(
        f.environmentFetch(`${origin}/api/upload`, {
          method: "POST",
          body: source,
          duplex: "half",
        } as RequestInit),
      ).rejects.toBeInstanceOf(EnvironmentFetchError);
      // The other side reads the request in its own time.
      await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    } finally {
      f.close();
    }
  });

  it("retries a GET once on the next session when it failed before any body byte", async () => {
    let attempts = 0;
    const f = await connectedFetch((request) => {
      attempts++;
      if (attempts === 1) {
        f.mac.connections[0]!.drop();
        queueMicrotask(() => f.connect());
      } else ok(request, "second");
    });
    try {
      f.connect();
      const response = await f.environmentFetch(`${origin}/api/thing`);
      expect(await response.text()).toBe("second");
      expect(attempts).toBe(2);
    } finally {
      f.close();
    }
  });

  it("keeps using the live session when a second connection opens and is dropped", async () => {
    // Bug (12-03 2:48 PM ET, iPhone build 340 on its T3 Connect route only): a chat with no
    // saved copy stayed on "Loading messages…". Its snapshot request never reached the
    // server while the socket on the same encrypted session kept answering. A connection
    // check dials a second connection beside the live one and drops it when the live one
    // answers. The second session took the environment's place here, and its end left the
    // environment with no session at all: every request then waited for one to open.
    const held: SeenRequest[] = [];
    const f = await connectedFetch((request) => {
      if (request.head.p === "/held") held.push(request);
      else ok(request, `answered ${request.head.p}`);
    });
    try {
      f.connect();
      expect(await (await f.environmentFetch(`${origin}/first`)).text()).toBe("answered /first");
      const live = f.lastSession();
      // A request in flight on the live session when the second connection opens.
      const inFlight = f.environmentFetch(`${origin}/held`);
      await vi.waitFor(() => expect(held).toHaveLength(1));

      const second = f.connect();
      await vi.waitFor(() => expect(f.lastSession()).not.toBe(live));
      f.mac.connections[1]!.drop();
      await second.done;

      ok(held[0]!, "held answer");
      expect(await (await inFlight).text()).toBe("held answer");
      // Asked once, on the session that stayed.
      expect(held).toHaveLength(1);
      const after = await f.environmentFetch(`${origin}/after`, {
        signal: AbortSignal.timeout(2_000),
      });
      expect(await after.text()).toBe("answered /after");
      expect(f.registry.isCurrent(pseudoOriginLabel(environmentId), live!)).toBe(true);
    } finally {
      f.close();
    }
  });

  it("a GET that fails twice is not retried a second time", async () => {
    let attempts = 0;
    const f = await connectedFetch(() => {
      attempts++;
      f.mac.connections.at(-1)!.drop();
      queueMicrotask(() => f.connect());
    });
    try {
      f.connect();
      await expect(f.environmentFetch(`${origin}/api/thing`)).rejects.toBeInstanceOf(
        EnvironmentFetchError,
      );
      expect(attempts).toBe(2);
    } finally {
      f.close();
    }
  });

  // ENCRYPTED_BODY_BENCH=1 pnpm exec vp test run src/e2e/entryPoints.test.ts -t "encrypted body timings"
  // Client-runtime has no ambient Node types. Only the opt-in benchmark uses Node.
  const benchProcess = (
    globalThis as {
      process?: {
        env: { ENCRYPTED_BODY_BENCH?: string };
        stdout: { write(text: string): void };
      };
    }
  ).process;
  it.runIf(benchProcess?.env.ENCRYPTED_BODY_BENCH === "1")(
    "encrypted body timings",
    async () => {
      const text = Array.from({ length: 14_000 }, (_, index) =>
        JSON.stringify({
          id: index,
          tag: Math.imul(index, 16807).toString(36),
          text: "The tests completed successfully. Review the changes before continuing.",
        }),
      ).join("\n");
      const payload = deflateSync(encoder.encode(text));
      const f = await connectedFetch((request) => {
        void (async () => {
          await request.stream.respond({
            s: 200,
            h: [["content-type", "text/plain"]],
            z: true,
            ul: text.length,
          });
          for (let offset = 0; offset < payload.length; offset += 16384) {
            const end = offset + 16384;
            await request.stream.writeBody(payload.subarray(offset, end), end >= payload.length);
          }
        })();
      });
      try {
        f.connect();
        const first: number[] = [];
        const total: number[] = [];
        for (let run = -2; run < 15; run++) {
          const start = performance.now();
          const response = await f.environmentFetch(`${origin}/a.txt`);
          const reader = response.body!.getReader();
          const parts: Uint8Array[] = [];
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (run >= 0 && !parts.length) first.push(performance.now() - start);
            parts.push(value);
          }
          if (run >= 0) total.push(performance.now() - start);
          expect(decoder.decode(concat(parts))).toBe(text);
        }
        for (const [name, samples] of Object.entries({ first, total })) {
          samples.sort((a, b) => a - b);
          benchProcess!.stdout.write(
            JSON.stringify({
              name,
              bytes: text.length,
              compressed: payload.length,
              p50Ms: samples[7],
              p90Ms: samples[13],
            }) + "\n",
          );
        }
      } finally {
        f.close();
      }
    },
    30_000,
  );

  it("inflates a z body and fails, never truncates, when it is short", async () => {
    const text = "y".repeat(5000);
    const compressed = deflateSync(encoder.encode(text));
    let short = false;
    const f = await connectedFetch((request) => {
      const payload = short ? compressed.subarray(0, compressed.length - 4) : compressed;
      void request.stream
        .respond({ s: 200, h: [["content-type", "text/plain"]], z: true, ul: text.length })
        .then(() => request.stream.writeBody(payload, true));
    });
    try {
      f.connect();
      expect(await (await f.environmentFetch(`${origin}/a.txt`)).text()).toBe(text);
      short = true;
      const response = await f.environmentFetch(`${origin}/a.txt`);
      await expect(response.text()).rejects.toThrow();
    } finally {
      f.close();
    }
  });

  it("stays readable where the platform's Response cannot hold a stream (React Native)", async () => {
    // Bug covered (12-03, iPhone build 339 on T3 Connect only): the Mac answered the scope
    // lookup inside the session every time and the phone could read none of the answers.
    // React Native's `Response` (whatwg-fetch) keeps a stream body as the text
    // "[object ReadableStream]" and has no `body`; this stand-in does the same.
    class ReactNativeResponse {
      readonly status: number;
      readonly ok: boolean;
      readonly headers: Headers;
      private readonly bodyText: string;
      constructor(body: unknown, init: { status?: number; headers?: Headers } = {}) {
        this.status = init.status ?? 200;
        this.ok = this.status >= 200 && this.status < 300;
        this.headers = new Headers(init.headers);
        this.bodyText =
          body === null || body === undefined
            ? ""
            : typeof body === "string"
              ? body
              : Object.prototype.toString.call(body);
      }
      text = () => Promise.resolve(this.bodyText);
      arrayBuffer = () => Promise.reject(new Error("could not read as ArrayBuffer"));
    }
    const json = `{"authenticated":true,"note":"${"z".repeat(3000)}"}`;
    const f = await connectedFetch((request) => {
      if (request.head.p === "/empty") {
        void request.stream.respond({ s: 204 }, true);
      } else if (request.head.p === "/session") {
        void request.stream
          .respond({ s: 200, h: [["content-type", "application/json"]], z: true, ul: json.length })
          .then(() => request.stream.writeBody(deflateSync(encoder.encode(json)), true));
      } else {
        ok(request, "pong", [["etag", '"1"']]);
      }
    });
    vi.stubGlobal("Response", ReactNativeResponse);
    try {
      f.connect();
      const get = (path: string) => f.environmentFetch(`${origin}${path}`);
      const response = await get("/ping");
      expect([response.status, response.ok, response.headers.get("etag")]).toEqual([
        200,
        true,
        '"1"',
      ]);
      expect(response.bodyUsed).toBe(false);
      expect(await response.text()).toBe("pong");
      // Read once, as any response.
      expect(response.bodyUsed).toBe(true);
      await expect(response.text()).rejects.toThrow(TypeError);
      // A compressed JSON answer, as `/api/auth/session` is carried.
      expect(await (await get("/session")).json()).toMatchObject({ authenticated: true });
      expect(decoder.decode(await (await get("/ping")).arrayBuffer())).toBe("pong");
      // The phone's file cache and previews read `body` themselves.
      const reader = (await get("/ping")).body!.getReader();
      expect(decoder.decode((await reader.read()).value)).toBe("pong");
      expect((await reader.read()).done).toBe(true);
      const original = await get("/ping");
      const copy = original.clone();
      expect([await original.text(), await copy.text()]).toEqual(["pong", "pong"]);
      // No body to carry: the platform's own response serves.
      const empty = await get("/empty");
      expect([empty.status, await empty.text()]).toEqual([204, ""]);
      expect(f.fallback).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      f.close();
    }
  });

  it("BLOCKED fails at once; OPENING waits for open, up to 30 s or the caller's signal", async () => {
    const timers = manualClock();
    const f = await connectedFetch((request) => ok(request, "late"), { clock: timers.clock });
    try {
      // Unknown environment: not an encrypted connection here.
      await expect(f.environmentFetch(`${origin}/x`)).rejects.toBeInstanceOf(EnvironmentFetchError);

      f.registry.connecting(environmentId);
      const pending = f.environmentFetch(`${origin}/x`);
      timers.advance(29_999);
      const settled = vi.fn();
      void pending.then(settled, settled);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      timers.advance(1);
      await expect(pending).rejects.toBeInstanceOf(EnvironmentFetchError);

      const abort = new AbortController();
      const aborted = f.environmentFetch(`${origin}/x`, { signal: abort.signal });
      abort.abort();
      await expect(aborted).rejects.toThrow();

      const waiting = f.environmentFetch(`${origin}/x`);
      f.connect();
      expect(await (await waiting).text()).toBe("late");

      f.registry.ended(
        environmentId,
        new ConnectionBlockedError({
          reason: "configuration",
          detail: "Studio removed this device.",
        }),
        f.lastSession(),
      );
      await expect(f.environmentFetch(`${origin}/x`)).rejects.toThrow(
        "Studio removed this device.",
      );
    } finally {
      f.close();
    }
  });

  it.live(
    "the shared HTTP client sends pseudo-origin requests through the session, others unchanged",
    () =>
      Effect.gen(function* () {
        const f = yield* Effect.promise(() =>
          connectedFetch((request) => ok(request, "via-session")),
        );
        f.connect();
        const layer = RpcHttp.layerRemoteHttpClient(f.fallback).pipe(
          Layer.provide(
            Layer.succeed(E2eClient, {
              platform: undefined as never,
              clock: realClock,
              sessions: f.registry,
              sessionMode: makeSessionModeMemory(realClock),
              fetch: f.environmentFetch,
            }),
          ),
        );
        const [viaSession, plain] = yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const a = yield* client.get(`${origin}/api/ping`).pipe(Effect.flatMap((r) => r.text));
          const b = yield* client.get("https://example.com/x").pipe(Effect.flatMap((r) => r.text));
          return [a, b] as const;
        }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(f.close)));
        expect(viaSession).toBe("via-session");
        expect(plain).toBe("plain");
        expect(f.seen.map((request) => request.head.p)).toEqual(["/api/ping"]);
        expect(f.fallback).toHaveBeenCalledTimes(1);
      }),
  );
});
