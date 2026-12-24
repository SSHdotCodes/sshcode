/**
 * HTTP inside an end-to-end session (design v3 §8.1-§8.5, amendments A-E6).
 * Each request stream of a main session becomes an inner `HttpServerRequest`
 * on the pseudo-origin `https://<label>.e2e.invalid` and runs through the main
 * router, so routes, scopes and handlers are the ones plaintext requests use.
 * The session is the only credential: `E2eRequestSession` is provided and no
 * credential header ever reaches a route.
 *
 * Only entries marked `inner: allowed` with session transport answer; a bad
 * path is 400 and anything else 404, on that stream only.
 *
 * @module E2eHttp
 */
// @effect-diagnostics nodeBuiltinImport:off - raw DEFLATE for `z` bodies (§8.3) comes from Node's zlib.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import type {
  EncryptedStream,
  RequestHead,
  ResponseHead,
  StreamEnd,
} from "@t3tools/shared/e2e/streams";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import {
  Headers,
  HttpEffect,
  type HttpRouter,
  HttpServerRequest,
  type HttpServerResponse,
} from "effect/http";

import { E2eRequestSession } from "../auth/E2eRequestSession.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionInvalidation from "../auth/SessionInvalidation.ts";
import { nonCanonicalReason } from "../http/routeGate.ts";
import {
  InnerRouteExpectation,
  innerRouteEntry,
  type RouteEntry,
  type RouteMethod,
  type RouterConfig,
} from "../http/routeRegistry.ts";

/** Methods an inner request may use (§8.2). */
export const INNER_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/** Request headers passed to the route (§8.2); every other header is dropped. */
export const INNER_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "cache-control",
  "content-length",
  "content-type",
  "if-none-match",
  "if-range",
  "range",
  "x-t3-orchestration-protocol",
]);

/** Response headers returned to the client (§8.2 with A-E6.4). */
export const INNER_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-length",
  "content-range",
  "content-type",
  "etag",
  "last-modified",
  "location",
  "content-security-policy",
  "x-content-type-options",
]);

/** Bodies `z` may compress (§8.3): known length in this range, JSON or text. */
const Z_MIN_BYTES = 1024;
export const Z_MAX_BYTES = 32 * 1024 * 1024;
const Z_TYPES = /^(application\/json|text\/[a-z0-9.+-]+)\s*(;|$)/i;
/** One BODY record (§5.2). */
const BODY_CHUNK_BYTES = 16 * 1024;
const MAX_BODY_WRITE_BYTES = 1024 * 1024;
const BLANK = new Uint8Array(0);
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/** Reading the route's body or writing it to the stream failed; the stream is reset. */
class InnerBodyError extends Data.TaggedError("InnerBodyError")<{ readonly cause: unknown }> {}

const bodyError = (cause: unknown) => new InnerBodyError({ cause });

/** The route's body did not match the length it declared. */
class BodyMismatch extends Error {}

/**
 * The pseudo-origin label for an environment (§8.4): the id lowercased when
 * that is a plain DNS label (RFC 1123: letters, digits, inner hyphens, at most
 * 63), else `e-` and 32 hex characters of its SHA-256. Labels with hyphens in
 * positions 3-4 (`xn--…`, RFC 5891) are hashed too: URL parsers decode them as
 * IDNA and refuse invalid ones (R1-L2). E10a's client helper
 * (`packages/shared/src/e2e/client/pseudoOrigin.ts`) must apply the same rule;
 * import that one here once it lands.
 */
export const pseudoOriginLabel = (environmentId: string): string => {
  const lower = environmentId.toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(lower) && lower.slice(2, 4) !== "--"
    ? lower
    : `e-${NodeCrypto.createHash("sha256").update(environmentId).digest("hex").slice(0, 32)}`;
};

export const pseudoOrigin = (environmentId: string) =>
  `https://${pseudoOriginLabel(environmentId)}.e2e.invalid`;

/**
 * Why `p` is refused with 400, or undefined. The gate's canonical check
 * (A-E6.1's pathname rules) and the pseudo-origin round trip.
 */
export const innerPathProblem = (p: string, origin: string): string | undefined => {
  if (Buffer.byteLength(p) > 4096) return "too long";
  const reason = nonCanonicalReason(p);
  if (reason !== undefined) return reason;
  try {
    const parsed = new URL(p, origin);
    if (parsed.origin !== origin || parsed.pathname + parsed.search !== p) return "rewritten";
  } catch {
    return "unparsable";
  }
  return undefined;
};

/** Whether an entry answers `method` inside a main session (R1-H1: its own methods only). */
export const answersInside = (entry: RouteEntry | null, method: string): entry is RouteEntry =>
  entry !== null &&
  entry.inner === "allowed" &&
  entry.transport === "session" &&
  entry.upgrade === undefined &&
  entry.methods.includes(method as RouteMethod);

type RequestHeaders =
  | { readonly ok: true; readonly headers: Record<string, string>; readonly length?: number }
  | { readonly ok: false };

/** The allowed request headers, lowercased and joined; a malformed one refuses the request. */
export const innerRequestHeaders = (head: RequestHead): RequestHeaders => {
  const headers: Record<string, string> = {};
  for (const [rawName, value] of head.h) {
    const name = rawName.toLowerCase();
    if (!INNER_REQUEST_HEADERS.has(name)) continue;
    if (!HEADER_VALUE.test(value)) return { ok: false };
    if (name === "content-length" && headers[name] !== undefined) return { ok: false };
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  const declared = headers["content-length"];
  if (declared === undefined) return { ok: true, headers };
  if (!/^\d{1,15}$/.test(declared)) return { ok: false };
  return { ok: true, headers, length: Number(declared) };
};

/** The allowed response headers, with content length taken from the body when known. */
const responseHeaders = (response: HttpServerResponse.HttpServerResponse) => {
  const out: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(response.headers)) {
    if (name !== "content-length" && INNER_RESPONSE_HEADERS.has(name)) out.push([name, value]);
  }
  return out;
};

const parseLength = (value: string | undefined) =>
  value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : undefined;

type Body =
  | { readonly kind: "none"; readonly length: number | undefined }
  | { readonly kind: "bytes"; readonly bytes: Uint8Array }
  | {
      readonly kind: "stream";
      readonly length: number | undefined;
      readonly stream: Stream.Stream<Uint8Array, InnerBodyError>;
    };

const isAsyncIterable = (value: unknown): value is AsyncIterable<Uint8Array | string> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value;

const toBytes = (chunk: Uint8Array | string) =>
  typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;

/** Closes a raw body (a file stream) that will not be sent. */
const releaseBody = (response: HttpServerResponse.HttpServerResponse) => {
  const body = response.body;
  if (body._tag !== "Raw") return;
  const raw = body.body as { destroy?: () => void; cancel?: () => Promise<void> } | null;
  if (raw && typeof raw.destroy === "function") raw.destroy();
  else if (raw && typeof raw.cancel === "function") raw.cancel().catch(() => undefined);
};

/** Reads the response body the way the Node server sends it; HEAD and bodyless statuses send none. */
const bodyOf = (
  method: string,
  response: HttpServerResponse.HttpServerResponse,
): Body | undefined => {
  const declared = parseLength(response.headers["content-length"]);
  const body = response.body;
  const omit =
    method === "HEAD" ||
    response.status === 204 ||
    response.status === 304 ||
    response.status < 200;
  const release = () => releaseBody(response);
  if (omit) {
    release();
    const length =
      declared ??
      (body._tag === "Uint8Array"
        ? body.body.length
        : "contentLength" in body
          ? body.contentLength
          : undefined);
    return { kind: "none", length: method === "HEAD" ? length : undefined };
  }
  switch (body._tag) {
    case "Empty":
      return { kind: "none", length: 0 };
    case "Uint8Array":
      return { kind: "bytes", bytes: body.body };
    case "Stream":
      return {
        kind: "stream",
        length: body.contentLength ?? declared,
        stream: Stream.mapError(body.stream, bodyError),
      };
    case "Raw": {
      const raw = body.body;
      const length = body.contentLength ?? declared;
      if (raw instanceof Uint8Array) return { kind: "bytes", bytes: raw };
      if (typeof raw === "string") return { kind: "bytes", bytes: toBytes(raw) };
      if (raw instanceof Response) {
        return raw.body === null
          ? { kind: "none", length: 0 }
          : {
              kind: "stream",
              length: length ?? parseLength(raw.headers.get("content-length") ?? undefined),
              stream: Stream.fromReadableStream({ evaluate: () => raw.body!, onError: bodyError }),
            };
      }
      if (raw instanceof ReadableStream) {
        return {
          kind: "stream",
          length,
          stream: Stream.fromReadableStream({
            evaluate: () => raw as ReadableStream<Uint8Array>,
            onError: bodyError,
          }),
        };
      }
      // Node readables (file responses) are async iterables.
      if (isAsyncIterable(raw)) {
        return {
          kind: "stream",
          length,
          stream: Stream.map(Stream.fromAsyncIterable(raw, bodyError), toBytes),
        };
      }
      release();
      return undefined;
    }
    case "FormData":
      return undefined;
  }
};

interface Sink {
  readonly write: (chunk: Uint8Array) => Promise<void>;
  readonly end: () => Promise<void>;
  readonly abort: () => void;
}

/**
 * Writes body bytes as BODY records (stream.writeBody splits multi-record
 * chunks inside the stream session without per-16 KiB microtask round trips),
 * checking the total against `length`.
 */
const plainSink = (stream: EncryptedStream, length: number | undefined): Sink => {
  let sent = 0;
  return {
    write: async (chunk: Uint8Array) => {
      if (chunk.length === 0) return;
      sent += chunk.length;
      if (length !== undefined && sent > length) throw new BodyMismatch();
      for (let at = 0; at < chunk.length; at += MAX_BODY_WRITE_BYTES) {
        await stream.writeBody(chunk.subarray(at, at + MAX_BODY_WRITE_BYTES));
      }
    },
    end: async () => {
      if (length !== undefined && sent !== length) throw new BodyMismatch();
      await stream.writeBody(BLANK, true);
    },
    abort: () => {},
  };
};

/** One raw-DEFLATE stream (§8.3); `ul` must be exactly the input length. */
const deflateSink = (stream: EncryptedStream, ul: number): Sink => {
  const deflate = NodeZlib.createDeflateRaw();
  let input = 0;
  const output = (async () => {
    for await (const chunk of deflate as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length; at += MAX_BODY_WRITE_BYTES) {
        await stream.writeBody(chunk.subarray(at, at + MAX_BODY_WRITE_BYTES));
      }
    }
  })();
  // Surfaced by `end` (or by the caller's abort); never unhandled.
  output.catch(() => undefined);
  const fail = (error: unknown) => {
    deflate.destroy();
    throw error;
  };
  return {
    write: async (chunk: Uint8Array) => {
      input += chunk.length;
      if (input > ul) fail(new BodyMismatch());
      if (!deflate.write(chunk)) {
        await Promise.race([
          new Promise((resolve) => deflate.once("drain", resolve)),
          output.then(() => fail(new Error("Deflate ended early"))),
        ]);
      }
    },
    end: async () => {
      if (input !== ul) fail(new BodyMismatch());
      deflate.end();
      await output;
      await stream.writeBody(BLANK, true);
    },
    abort: () => {
      deflate.destroy();
    },
  };
};

/** Writes the route's response to the stream; any failure resets the stream (reason 5). */
const writeResponse = (
  stream: EncryptedStream,
  method: string,
  response: HttpServerResponse.HttpServerResponse,
): Effect.Effect<void> => {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  const encoded = encoding !== undefined && encoding !== "identity";
  const body = encoded ? undefined : bodyOf(method, response);
  if (body === undefined) {
    // A body this path cannot carry as the route meant it (R1-L1: never left open).
    releaseBody(response);
    return Effect.promise(() => stream.respond({ s: 502 }, true).catch(() => undefined));
  }
  const h = responseHeaders(response);
  const contentType =
    response.headers["content-type"] ??
    ("contentType" in response.body ? response.body.contentType : undefined);
  const length = body.kind === "bytes" ? body.bytes.length : body.length;
  if (body.kind === "none") {
    if (length !== undefined) h.push(["content-length", String(length)]);
    return Effect.promise(() =>
      stream.respond({ s: response.status, h, z: false }, true).catch(() => stream.reset(5)),
    );
  }
  // The route's own opt-outs: `no-transform`, or an explicit identity encoding (R1-L1).
  const optedOut =
    encoding === "identity" ||
    /(?:^|[\s,])no-transform(?:$|[\s,;])/i.test(response.headers["cache-control"] ?? "");
  const z =
    !optedOut &&
    length !== undefined &&
    length >= Z_MIN_BYTES &&
    length <= Z_MAX_BYTES &&
    contentType !== undefined &&
    Z_TYPES.test(contentType);
  if (!z && length !== undefined) h.push(["content-length", String(length)]);
  const head: ResponseHead = z
    ? { s: response.status, h, z: true, ul: length }
    : { s: response.status, h, z: false };
  return Effect.gen(function* () {
    const sink = z ? deflateSink(stream, length) : plainSink(stream, length);
    // The signal makes each write interruptible (R1-H3): interruption stops
    // waiting on stream credit at once; `sink.abort` then drops its state.
    const attempt = (write: () => Promise<void>) =>
      Effect.tryPromise({
        try: (signal) =>
          new Promise<void>((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            write().then(resolve, reject);
          }),
        catch: bodyError,
      });
    const send = Effect.gen(function* () {
      yield* attempt(() => stream.respond(head));
      if (body.kind === "bytes" && !z && body.bytes.length <= MAX_BODY_WRITE_BYTES) {
        yield* attempt(() => stream.writeBody(body.bytes, true));
      } else if (body.kind === "bytes") {
        yield* attempt(() => sink.write(body.bytes));
        yield* attempt(() => sink.end());
      } else {
        yield* Stream.runForEach(body.stream, (chunk) => attempt(() => sink.write(chunk)));
        yield* attempt(() => sink.end());
      }
    });
    // Interruptible even inside `toHandled`'s uninterruptible response step;
    // an interrupt aborts quietly (R1-M3), any other failure resets (5).
    yield* Effect.interruptible(send).pipe(
      Effect.onInterrupt(() => Effect.sync(sink.abort)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.sync(() => {
              sink.abort();
              stream.reset(5);
            }),
      ),
    );
  });
};

interface Slab {
  readonly bytes: Uint8Array;
  length: number;
}

/**
 * Queues body bytes, copying small records into the tail slab, so the queue
 * holds at most one slab per 16 KiB read plus one per large record, however
 * the client splits its body: no per-record objects and no long array to
 * shift (R1-H2). Credit bounds the bytes.
 */
const enqueueBody = (slabs: Slab[], bytes: Uint8Array) => {
  if (bytes.length >= BODY_CHUNK_BYTES) {
    slabs.push({ bytes, length: bytes.length });
    return;
  }
  const tail = slabs.at(-1);
  if (
    tail &&
    tail.bytes.length === BODY_CHUNK_BYTES &&
    tail.length + bytes.length <= BODY_CHUNK_BYTES
  ) {
    tail.bytes.set(bytes, tail.length);
    tail.length += bytes.length;
    return;
  }
  const slab = { bytes: new Uint8Array(BODY_CHUNK_BYTES), length: bytes.length };
  slab.bytes.set(bytes);
  slabs.push(slab);
};

interface Inner {
  readonly stream: EncryptedStream;
  /** Declared `content-length`, when present (A-E6.2). */
  readonly limit: number | undefined;
  /** Whether the route gets a body (methods other than GET and HEAD). */
  readonly hasBody: boolean;
  received: number;
  /** Unread body, in slabs of at most 16 KiB (small BODY records coalesce, R1-H2). */
  readonly slabs: Slab[];
  finished: boolean;
  failure: Error | undefined;
  wake: (() => void) | undefined;
  fiber: Fiber.Fiber<void> | undefined;
  done: boolean;
}

export interface InnerHttpOptions {
  /** The main router; its routes are installed by the time a session opens. */
  readonly router: HttpRouter.HttpRouter;
  readonly environmentId: string;
  readonly session: AuthenticatedSession;
  /** Request-scoped invalidation for the session (A-E5.7). */
  readonly invalidation: SessionInvalidation.SessionInvalidation["Service"];
  /** Forks a handler in the session's scope, with the server's services. */
  readonly run: (effect: Effect.Effect<void>) => Fiber.Fiber<void>;
  /**
   * The config `router` was built with, so the registry match agrees with it
   * (R1-M2). The server passes `ROUTER_CONFIG`; absent means Effect's default.
   */
  readonly routerConfig?: RouterConfig;
}

/**
 * The session's HTTP side. Call from the stream session's synchronous event
 * callback: `request` for REQ_HEAD, `body` for BODY, `end` for stream-end.
 */
export const makeInnerHttp = (options: InnerHttpOptions) => {
  // Fails with any route's error; `toHandled` answers it, as the Node server does.
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  const app = options.router.asHttpEffect();
  const routerConfig = options.routerConfig ?? {};
  const origin = pseudoOrigin(options.environmentId);
  const host = origin.slice("https://".length);
  const streams = new Map<number, Inner>();

  const fail = (inner: Inner, reason: 3 | 5) => {
    if (inner.done) return;
    inner.done = true;
    streams.delete(inner.stream.id);
    inner.failure = new Error("Request stream ended");
    inner.wake?.();
    inner.stream.reset(reason);
    if (inner.fiber) inner.fiber.interruptUnsafe();
  };

  const refuse = (stream: EncryptedStream, status: 400 | 404) => {
    void stream.respond({ s: status }, true).catch(() => undefined);
  };

  const bodyStream = (inner: Inner) =>
    new ReadableStream<Uint8Array>(
      {
        pull: (controller) =>
          new Promise<void>((resolve) => {
            const step = () => {
              inner.wake = undefined;
              if (inner.failure) {
                controller.error(inner.failure);
              } else if (inner.slabs.length > 0) {
                const slab = inner.slabs.shift()!;
                const chunk = slab.bytes.subarray(0, slab.length);
                controller.enqueue(chunk);
                // Credit follows what the route reads (§6.3).
                try {
                  inner.stream.consume(chunk.length);
                } catch {
                  // The stream already ended; nothing to credit.
                }
              } else if (inner.finished) {
                controller.close();
              } else {
                inner.wake = step;
                return;
              }
              resolve();
            };
            step();
          }),
        cancel: () => {
          inner.slabs.length = 0;
        },
      },
      { highWaterMark: 0 },
    );

  const request = (stream: EncryptedStream, head: RequestHead, fin: boolean) => {
    // Socket streams ride channels (§6.7, §7), never the main session.
    if (head.ws || !INNER_METHODS.has(head.m)) return refuse(stream, 404);
    if (innerPathProblem(head.p, origin) !== undefined) return refuse(stream, 400);
    const parsed = innerRequestHeaders(head);
    if (!parsed.ok) return refuse(stream, 400);
    const hasBody = head.m !== "GET" && head.m !== "HEAD";
    // GET and HEAD carry no body (R1-M1): one announced by a missing FIN or a
    // non-zero content-length is refused before any route runs.
    if (!hasBody && (!fin || (parsed.length !== undefined && parsed.length !== 0))) {
      return refuse(stream, 400);
    }
    const inner: Inner = {
      stream,
      limit: parsed.length,
      hasBody,
      received: 0,
      slabs: [],
      finished: fin,
      failure: undefined,
      wake: undefined,
      fiber: undefined,
      done: false,
    };
    if (fin && parsed.length !== undefined && parsed.length !== 0) {
      // Declared bytes that can never come.
      inner.done = true;
      stream.reset(3);
      return;
    }
    streams.set(stream.id, inner);
    const web = new Request(`${origin}${head.p}`, {
      method: head.m,
      ...(hasBody ? { body: bodyStream(inner), duplex: "half" } : {}),
    } as RequestInit);
    // Headers come only from the allowlist; the server names the pseudo-origin
    // itself, so absolute URLs a route builds stay inside the session (§8.4).
    const serverRequest = HttpServerRequest.fromWeb(web).modify({
      headers: Headers.fromInput({
        ...parsed.headers,
        host,
        "x-forwarded-proto": "https",
      }),
    });
    const handled = Effect.gen(function* () {
      const entry = yield* innerRouteEntry(serverRequest, routerConfig);
      if (!answersInside(entry, head.m)) {
        yield* Effect.promise(() => stream.respond({ s: 404 }, true).catch(() => undefined));
        return;
      }
      // The route guard refuses any other route the router picks (R1-M2).
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off - any route's failure, answered by toHandled.
      const handled = HttpEffect.toHandled(app, (_request, response) =>
        writeResponse(stream, head.m, response),
      );
      yield* Effect.provideService(handled, InnerRouteExpectation, { entryId: entry.id });
    }).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, serverRequest),
      Effect.provideService(E2eRequestSession, { session: options.session }),
      Effect.provideService(SessionInvalidation.SessionInvalidation, options.invalidation),
      // An interrupt (cancel, session end) is not a server error (R1-M3).
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.sync(() => stream.reset(5)),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          inner.done = true;
          streams.delete(stream.id);
        }),
      ),
    );
    inner.fiber = options.run(handled);
  };

  const body = (stream: EncryptedStream, bytes: Uint8Array, fin: boolean) => {
    const inner = streams.get(stream.id);
    if (inner === undefined || inner.done) return;
    inner.received += bytes.length;
    if (
      (bytes.length > 0 && !inner.hasBody) ||
      (inner.limit !== undefined && inner.received > inner.limit) ||
      (fin && inner.limit !== undefined && inner.received < inner.limit)
    ) {
      // A-E6.2: the declared length is the body's length; over it, stop at once.
      return fail(inner, 3);
    }
    if (bytes.length > 0) enqueueBody(inner.slabs, bytes);
    if (fin) inner.finished = true;
    inner.wake?.();
  };

  const end = (stream: EncryptedStream, ended: StreamEnd) => {
    const inner = streams.get(stream.id);
    if (inner === undefined) return;
    streams.delete(stream.id);
    if (ended.kind === "complete" || inner.done) return;
    // The client cancelled, or the stream timed out: stop the route.
    inner.done = true;
    inner.failure = new Error("Request stream reset");
    inner.wake?.();
    inner.fiber?.interruptUnsafe();
  };

  return { request, body, end };
};
