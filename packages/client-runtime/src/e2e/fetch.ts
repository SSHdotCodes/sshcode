import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { EncryptedStream, RequestHead, ResponseHead } from "@t3tools/shared/e2e/streams";

import type { ConnectionAttemptError } from "../connection/model.ts";
import { createBodyInflater, INFLATE_STEP } from "./inflate.ts";
import {
  E2eSessionUnavailable,
  type E2eSessionHandle,
  type E2eSessionRegistry,
  type E2eStreamEvent,
} from "./registry.ts";

/** Request headers the server lets through to a route (§8.2); the session is the credential. */
const REQUEST_HEADERS = new Set([
  "accept",
  "cache-control",
  "content-length",
  "content-type",
  "if-none-match",
  "if-range",
  "range",
  "x-t3-orchestration-protocol",
]);
/** Response headers a route may return (§8.2 with A-E6.4); anything else is dropped. */
const RESPONSE_HEADERS = new Set([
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
const NULL_BODY_STATUS = new Set([204, 205, 304]);
const UPLOAD_PROGRESS_STEP_BYTES = 128 * 1024;
const MAX_BODY_WRITE_BYTES = 1024 * 1024;
const COALESCE_PULL_BYTES = 256 * 1024;

/** A request on the pseudo-origin that could not be carried. Extends TypeError like `fetch`. */
export class EnvironmentFetchError extends TypeError {
  readonly error: ConnectionAttemptError | undefined;
  constructor(message: string, error?: ConnectionAttemptError) {
    super(message);
    this.name = "EnvironmentFetchError";
    this.error = error;
  }
}

/** The caller's request body stream failed: the request cannot complete. */
class UploadSourceFailed extends Error {}

/** The session went away before the response head: a GET or HEAD may run again. */
class SessionLost extends Error {}

export type EnvironmentFetchInit = RequestInit & {
  /** Cumulative upload bytes accepted by the credit-gated encrypted writer. */
  readonly onUploadProgress?: (sentBytes: number) => void;
};

export type EnvironmentFetch = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: EnvironmentFetchInit,
) => Promise<Response>;

const abortReason = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("This operation was aborted", "AbortError");

type Body =
  | { readonly bytes: Uint8Array }
  | { readonly reader: ReadableStreamDefaultReader<Uint8Array> };

async function requestBody(
  input: Parameters<typeof globalThis.fetch>[0],
  init: RequestInit | undefined,
  headers: Headers,
): Promise<Body | undefined> {
  const source =
    init?.body !== undefined ? init.body : input instanceof Request ? input.body : null;
  if (source === null || source === undefined) return undefined;
  if (typeof ReadableStream !== "undefined" && source instanceof ReadableStream) {
    return { reader: (source as ReadableStream<Uint8Array>).getReader() };
  }
  // Response serializes every other body form, and names a multipart boundary.
  const wrapped = new Response(source as ConstructorParameters<typeof Response>[0]);
  const type = wrapped.headers.get("content-type");
  if (type !== null && !headers.has("content-type")) headers.set("content-type", type);
  return { bytes: new Uint8Array(await wrapped.arrayBuffer()) };
}

async function writeBody(
  stream: EncryptedStream,
  body: Body,
  onProgress: EnvironmentFetchInit["onUploadProgress"],
) {
  let sent = 0;
  const write = async (bytes: Uint8Array, fin: boolean) => {
    await stream.writeBody(bytes, fin);
    if (bytes.byteLength > 0) {
      sent += bytes.byteLength;
      onProgress?.(sent);
    }
  };
  if ("bytes" in body) {
    const { bytes } = body;
    if (bytes.length === 0) {
      await stream.writeBody(bytes, true);
      return;
    }
    const step = onProgress ? UPLOAD_PROGRESS_STEP_BYTES : MAX_BODY_WRITE_BYTES;
    for (let offset = 0; offset < bytes.length; offset += step) {
      const end = Math.min(bytes.length, offset + step);
      await write(bytes.subarray(offset, end), end === bytes.length);
    }
    return;
  }
  for (;;) {
    const { done, value } = await body.reader.read().catch((cause: unknown) => {
      throw new UploadSourceFailed("The request body stream failed.", { cause });
    });
    if (done) {
      await stream.writeBody(new Uint8Array(0), true);
      return;
    }
    const step = onProgress ? UPLOAD_PROGRESS_STEP_BYTES : MAX_BODY_WRITE_BYTES;
    for (let offset = 0; offset < value.length; offset += step) {
      await write(value.subarray(offset, offset + step), false);
    }
  }
}

interface StreamResponseInit {
  readonly status: number;
  readonly headers: Headers;
}

const alreadyRead = () => new TypeError("The response body was already read.");

/**
 * A response whose body is `source`, for a platform whose own `Response` cannot hold a stream.
 * Its body is read once: from `body`, or by one of the reading methods.
 */
function responseOverStream(source: ReadableStream<Uint8Array>, init: StreamResponseInit) {
  let stream = source;
  let used = false;
  const bytes = async () => {
    if (used || stream.locked) throw alreadyRead();
    used = true;
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };
  const text = async () => new TextDecoder().decode(await bytes());
  const { status, headers } = init;
  return {
    status,
    statusText: "",
    ok: status >= 200 && status < 300,
    headers,
    url: "",
    redirected: false,
    type: "default",
    get body() {
      return stream;
    },
    get bodyUsed() {
      return used || stream.locked;
    },
    bytes,
    arrayBuffer: async () => (await bytes()).buffer,
    text,
    // The caller validates what it parsed, as with any `Response`.
    json: async () => JSON.parse(await text()) as unknown,
    blob: async () => new Blob([await bytes()], { type: headers.get("content-type") ?? "" }),
    formData: () => Promise.reject(new TypeError("This response cannot be read as form data.")),
    clone(): Response {
      if (used || stream.locked) throw alreadyRead();
      const [kept, copy] = stream.tee();
      stream = kept;
      return responseOverStream(copy, { status, headers: new Headers(headers) });
    },
  } as Response;
}

/**
 * The `Response` for what a session carried back. `new Response` checks the status and header
 * values on every platform. React Native's cannot hold a stream: it keeps the text
 * "[object ReadableStream]" and has no `body`, so no answer could be read on a phone (12-03:
 * every scope lookup failed there and Send stayed disabled). There the stream gets its own.
 */
function streamResponse(
  body: ReadableStream<Uint8Array> | null,
  init: StreamResponseInit,
): Response {
  const platform = new Response(body, init);
  return body === null || platform.body ? platform : responseOverStream(body, init);
}

/**
 * `fetch` for environment URLs (§8.3). URLs on `https://<label>.e2e.invalid` go through that
 * environment's encrypted session; the `http:` form, a port, or a malformed label is refused;
 * every other URL goes to `options.fetch`. A GET or HEAD whose session ends before the response
 * head is retried once on the next session; other methods are never retried (§6.6).
 */
export function makeEnvironmentFetch(options: {
  readonly sessions: E2eSessionRegistry;
  readonly fetch: typeof globalThis.fetch;
}): EnvironmentFetch {
  const { sessions } = options;

  async function exchange(
    label: string,
    handle: E2eSessionHandle,
    head: RequestHead,
    body: Body | undefined,
    signal: AbortSignal | null | undefined,
    onUploadProgress: EnvironmentFetchInit["onUploadProgress"],
  ): Promise<Response> {
    let stream: EncryptedStream;
    try {
      stream = await handle.openStream(head, {
        fin: body === undefined,
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) throw abortReason(signal);
      // Refused here while the session is still current (a head over 16 KiB): no retry.
      if (sessions.isCurrent(label, handle)) {
        throw new EnvironmentFetchError("The request could not be sent to the environment.");
      }
      throw new SessionLost();
    }
    let respond!: (head: ResponseHead, fin: boolean) => void;
    let fail!: (error: unknown) => void;
    const headPromise = new Promise<{ head: ResponseHead; fin: boolean }>((resolve, reject) => {
      respond = (head, fin) => resolve({ head, fin });
      fail = reject;
    });
    const queued: Array<{ readonly bytes: Uint8Array; readonly fin: boolean }> = [];
    let ended: { readonly error?: unknown } | undefined;
    let wake: (() => void) | undefined;
    let gotHead = false;
    const unwatch = sessions.watch(
      label,
      handle,
      stream,
      (event: E2eStreamEvent | { type: "session-ended" }) => {
        switch (event.type) {
          case "response":
            gotHead = true;
            respond(event.head, event.fin);
            if (event.fin) ended = {};
            break;
          case "body":
            queued.push({ bytes: event.bytes, fin: event.fin });
            if (event.fin) ended = {};
            break;
          case "stream-end":
            if (event.end.kind !== "complete" || !gotHead) {
              // The session resets the stream itself on abort, before our listener runs.
              const error = signal?.aborted
                ? abortReason(signal)
                : new EnvironmentFetchError("The environment reset the request.");
              if (!gotHead) fail(error);
              ended ??= { error };
            }
            ended ??= {};
            break;
          case "session-ended": {
            const error = new EnvironmentFetchError("The encrypted connection closed.");
            if (!gotHead) fail(new SessionLost());
            ended ??= { error };
            break;
          }
          default:
            break;
        }
        wake?.();
      },
    );
    const onAbort = () => {
      const reason = abortReason(signal!);
      fail(reason);
      ended ??= { error: reason };
      stream.reset(1);
      wake?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (body !== undefined) {
      writeBody(stream, body, onUploadProgress).catch((error: unknown) => {
        // A server that answered early, or a reset, ends the upload; the head or end reports it.
        if ("reader" in body) void body.reader.cancel().catch(() => undefined);
        if (error instanceof UploadSourceFailed) {
          const failure = new EnvironmentFetchError("The request body could not be read.");
          fail(failure);
          ended ??= { error: failure };
          stream.reset(1);
          wake?.();
        }
      });
    }
    let response: { head: ResponseHead; fin: boolean };
    try {
      response = await headPromise;
    } catch (error) {
      unwatch();
      signal?.removeEventListener("abort", onAbort);
      throw error;
    }
    const { head: res } = response;
    const invalid = () => new EnvironmentFetchError("The response body was invalid.");
    const cleanup = () => {
      unwatch();
      signal?.removeEventListener("abort", onAbort);
    };
    let inflater: ReturnType<typeof createBodyInflater> | undefined;
    try {
      // A z response always carries a body (§8.3).
      if (res.z === true && response.fin) throw invalid();
      if (res.z === true) inflater = createBodyInflater(res.ul ?? -1);
    } catch {
      stream.reset(3);
      cleanup();
      throw invalid();
    }
    let inflated = false;
    const pending: Uint8Array[] = [];
    // The record being inflated, a step at a time so credit follows what was produced (M7).
    let compressed: { readonly bytes: Uint8Array; offset: number; readonly fin: boolean } | null =
      null;
    const nullBody = NULL_BODY_STATUS.has(res.s) || head.m === "HEAD";
    const responseBody = nullBody
      ? null
      : new ReadableStream<Uint8Array>({
          async pull(controller) {
            for (;;) {
              const next = pending.shift();
              if (next) {
                controller.enqueue(next);
                return;
              }
              if (compressed) {
                const { bytes, offset, fin } = compressed;
                const step = bytes.subarray(offset, offset + INFLATE_STEP);
                compressed.offset += step.length;
                const last = compressed.offset >= bytes.length;
                if (last) compressed = null;
                stream.consume(step.length);
                try {
                  pending.push(...inflater!.push(step));
                  if (last && fin) {
                    pending.push(...inflater!.finish());
                    inflated = true;
                  }
                } catch {
                  stream.reset(3);
                  cleanup();
                  controller.error(invalid());
                  return;
                }
                continue;
              }
              const chunk = queued.shift();
              if (chunk) {
                if (inflater) {
                  compressed = { bytes: chunk.bytes, offset: 0, fin: chunk.fin };
                  if (chunk.bytes.length === 0 && chunk.fin) {
                    compressed = null;
                    try {
                      pending.push(...inflater.finish());
                      inflated = true;
                    } catch {
                      stream.reset(3);
                      cleanup();
                      controller.error(invalid());
                      return;
                    }
                  }
                } else {
                  // Coalesce consecutive already-queued body records (up to COALESCE_PULL_BYTES)
                  // so disk/stream consumers perform fewer per-chunk writes while keeping backpressure exact.
                  let total = chunk.bytes.length;
                  const batch: Uint8Array[] = chunk.bytes.length > 0 ? [chunk.bytes] : [];
                  while (
                    queued.length > 0 &&
                    total + queued[0]!.bytes.length <= COALESCE_PULL_BYTES
                  ) {
                    const more = queued.shift()!;
                    total += more.bytes.length;
                    if (more.bytes.length > 0) batch.push(more.bytes);
                  }
                  stream.consume(total);
                  if (batch.length === 1) {
                    pending.push(batch[0]!);
                  } else if (batch.length > 1) {
                    const merged = new Uint8Array(total);
                    let at = 0;
                    for (const part of batch) {
                      merged.set(part, at);
                      at += part.length;
                    }
                    pending.push(merged);
                  }
                }
                continue;
              }
              if (ended) {
                cleanup();
                if (ended.error) controller.error(ended.error);
                else if (inflater && !inflated) controller.error(invalid());
                else controller.close();
                return;
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = undefined;
            }
          },
          cancel() {
            stream.reset(1);
            cleanup();
          },
        });
    let built: Response;
    try {
      // `new Response` refuses 1xx and other statuses outside 200-599, and bad header values.
      if (!Number.isInteger(res.s) || res.s < 200 || res.s > 599) throw invalid();
      const headers = new Headers();
      for (const [name, value] of res.h ?? []) {
        if (RESPONSE_HEADERS.has(name.toLowerCase())) headers.append(name, value);
      }
      built = streamResponse(responseBody, { status: res.s, headers });
    } catch {
      stream.reset(3);
      cleanup();
      throw new EnvironmentFetchError("The environment sent an invalid response.");
    }
    // Nothing reads a null body: its stream ends here (HEAD, 204, 205, 304).
    if (nullBody) {
      if (!ended) stream.reset(1);
      cleanup();
    }
    return built;
  }

  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const target = pseudoOriginTarget(url);
    if (target === null) return options.fetch(input, init);
    if (!target.secure || target.label === null) {
      throw new EnvironmentFetchError(
        "Refused: an encrypted environment URL must be https on the default port.",
      );
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    try {
      const label = target.label;
      const parsed = new URL(url);
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const body =
        method === "GET" || method === "HEAD" ? undefined : await requestBody(input, init, headers);
      const wire: Array<readonly [string, string]> = [];
      headers.forEach((value, name) => {
        if (REQUEST_HEADERS.has(name)) wire.push([name, value]);
      });
      const head: RequestHead = {
        m: method,
        p: parsed.pathname + parsed.search,
        h: wire,
        ws: false,
      };
      const idempotent = method === "GET" || method === "HEAD";
      let after: E2eSessionHandle | undefined;
      for (let attempt = 0; ; attempt++) {
        let handle: E2eSessionHandle;
        try {
          handle = await sessions.acquire(label, {
            signal: signal ?? null,
            ...(after ? { after } : {}),
          });
        } catch (error) {
          if (error instanceof E2eSessionUnavailable) {
            throw new EnvironmentFetchError(error.message, error.error);
          }
          throw error;
        }
        try {
          return await exchange(label, handle, head, body, signal, init?.onUploadProgress);
        } catch (error) {
          if (!(error instanceof SessionLost)) throw error;
          if (!idempotent || attempt > 0) {
            throw new EnvironmentFetchError("The encrypted connection closed during the request.");
          }
          after = handle;
        }
      }
    } catch (error) {
      // Only the fetch's own error type, or the caller's abort reason, leaves here (H3).
      if (error instanceof EnvironmentFetchError) throw error;
      if (signal?.aborted && error === abortReason(signal)) throw error;
      throw new EnvironmentFetchError("The request could not be carried by the encrypted session.");
    }
  };
}
