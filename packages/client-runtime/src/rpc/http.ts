import {
  EnvironmentHttpApi,
  EnvironmentHttpCommonError,
  EnvironmentRateLimitedError,
  type EnvironmentAuthInvalidError,
  type EnvironmentInternalError,
  type EnvironmentOperationForbiddenError,
  type EnvironmentRequestInvalidError,
  type EnvironmentResourceNotFoundError,
  type EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as Data from "effect/Data";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import {
  NetworkTiming,
  RequestProgress,
  makeNetworkTiming,
  withReceiveIdleTimeout,
} from "../connection/networkTiming.ts";
import { E2eClient } from "../e2e/client.ts";

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);
const isEnvironmentRateLimitedError = Schema.is(EnvironmentRateLimitedError);

/** The computer in an address, for words a person reads: the path says nothing to them. */
const hostOf = (requestUrl: string) => /^[a-z]+:\/\/([^/?#]+)/i.exec(requestUrl)?.[1] ?? requestUrl;

const unreadableAnswer = (requestUrl: string) =>
  `${hostOf(requestUrl)} answered, but not with something SSHCode can read.`;

export class RemoteEnvironmentAuthFetchError extends Data.TaggedError(
  "RemoteEnvironmentAuthFetchError",
)<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export class RemoteEnvironmentAuthInvalidJsonError extends Data.TaggedError(
  "RemoteEnvironmentAuthInvalidJsonError",
)<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export class RemoteEnvironmentAuthUndeclaredStatusError extends Data.TaggedError(
  "RemoteEnvironmentAuthUndeclaredStatusError",
)<{
  readonly message: string;
  readonly status: number;
  readonly requestUrl: string;
}> {
  constructor(requestUrl: string, status: number) {
    super({
      message: `${hostOf(requestUrl)} answered with error ${status}.`,
      requestUrl,
      status,
    });
  }
}

export class RemoteEnvironmentAuthTimeoutError extends Data.TaggedError(
  "RemoteEnvironmentAuthTimeoutError",
)<{
  readonly message: string;
  readonly requestUrl: string;
  readonly timeoutMs: number;
}> {
  constructor(requestUrl: string, timeoutMs: number) {
    super({
      message: `${hostOf(requestUrl)} did not answer in time.`,
      requestUrl,
      timeoutMs,
    });
  }
}

export type RemoteEnvironmentRequestError =
  | EnvironmentRequestInvalidError
  | EnvironmentAuthInvalidError
  | EnvironmentScopeRequiredError
  | EnvironmentOperationForbiddenError
  | EnvironmentResourceNotFoundError
  | EnvironmentInternalError
  | RemoteEnvironmentAuthFetchError
  | RemoteEnvironmentAuthInvalidJsonError
  | RemoteEnvironmentAuthUndeclaredStatusError
  | RemoteEnvironmentAuthTimeoutError;

export const layerRemoteHttpClient = (
  fetchFn: typeof globalThis.fetch,
): Layer.Layer<HttpClient.HttpClient | NetworkTiming> =>
  Layer.merge(
    Layer.effect(
      HttpClient.HttpClient,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const clock = yield* Clock.Clock;
        const timing = yield* NetworkTiming;
        return HttpClient.transformResponse(client, (responseEffect) =>
          Effect.gen(function* () {
            const progress = yield* RequestProgress;
            const startedAt = clock.monotonicTimeNanosUnsafe();
            const response = yield* responseEffect;
            timing.observe(
              response.url,
              Number(clock.monotonicTimeNanosUnsafe() - startedAt) / 1_000_000,
            );
            if (progress === undefined) return response;
            progress.received();
            const stream = response.stream.pipe(
              Stream.tap((bytes) =>
                Effect.sync(() => {
                  if (bytes.byteLength > 0) progress.received();
                }),
              ),
            );
            const arrayBuffer = yield* stream.pipe(
              Stream.runCollect,
              Effect.catchIf(
                (error) => error.reason._tag === "EmptyBodyError",
                () => Effect.succeed([]),
              ),
              Effect.map((chunks) => {
                const bytes = new Uint8Array(
                  chunks.reduce((size, chunk) => size + chunk.byteLength, 0),
                );
                let offset = 0;
                for (const chunk of chunks) {
                  bytes.set(chunk, offset);
                  offset += chunk.byteLength;
                }
                return bytes.buffer;
              }),
              Effect.cached,
            );
            const text = arrayBuffer.pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)));
            const json = text.pipe(
              Effect.flatMap((value) =>
                Effect.try({
                  // The endpoint's schema validates the JSON; this matches the HTTP client's parser.
                  // @effect-diagnostics-next-line preferSchemaOverJson:off
                  try: () => (value === "" ? null : (JSON.parse(value) as Schema.Json)),
                  catch: (cause) =>
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.DecodeError({
                        request: response.request,
                        response,
                        cause,
                      }),
                    }),
                }),
              ),
            );
            // Consume the body once, tracking actual reads rather than the
            // whole-response fetch promise. Keep status, cookies and headers intact.
            return Object.create(response, {
              arrayBuffer: { value: arrayBuffer },
              text: { value: text },
              json: { value: json },
              stream: { value: stream },
            }) as typeof response;
          }),
        );
      }),
    ).pipe(
      Layer.provide(
        FetchHttpClient.layer.pipe(
          Layer.provide(
            // With the E2E client, pseudo-origin URLs go through their encrypted session and
            // every other URL to `fetchFn` unchanged; without it, `fetchFn` alone (§8.6).
            Layer.effect(
              FetchHttpClient.Fetch,
              Effect.map(Effect.serviceOption(E2eClient), (e2e) =>
                Option.isSome(e2e) ? e2e.value.fetch : fetchFn,
              ),
            ),
          ),
        ),
      ),
    ),
    HttpObservability.layer,
  ).pipe(Layer.provideMerge(Layer.sync(NetworkTiming, makeNetworkTiming)));

const remoteApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });

export const makeEnvironmentHttpApiGroupClient = <
  Group extends keyof typeof EnvironmentHttpApi.groups,
>(
  httpBaseUrl: string,
  group: Group,
) =>
  Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
    HttpApiClient.group(EnvironmentHttpApi, {
      httpClient,
      group,
      baseUrl: remoteApiBaseUrl(httpBaseUrl),
    }),
  );

/** Contract-derived request URLs for authentication proofs, tracing, and structured errors. */
export const makeEnvironmentHttpApiUrlBuilder = (httpBaseUrl: string) =>
  HttpApiClient.urlBuilder(EnvironmentHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });

const failRemoteRequest = (
  requestUrl: string,
  cause: unknown,
): Effect.Effect<never, RemoteEnvironmentRequestError> => {
  if (
    cause instanceof RemoteEnvironmentAuthTimeoutError ||
    cause instanceof RemoteEnvironmentAuthInvalidJsonError ||
    cause instanceof RemoteEnvironmentAuthFetchError ||
    cause instanceof RemoteEnvironmentAuthUndeclaredStatusError
  ) {
    return Effect.fail(cause);
  }
  if (isEnvironmentHttpCommonError(cause)) {
    return Effect.fail(cause);
  }
  if (isEnvironmentRateLimitedError(cause)) {
    return Effect.fail(new RemoteEnvironmentAuthUndeclaredStatusError(requestUrl, 429));
  }
  if (Schema.isSchemaError(cause)) {
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        message: unreadableAnswer(requestUrl),
        cause,
      }),
    );
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    const response = cause.response;
    if (response.status < 200 || response.status >= 300) {
      return Effect.fail(
        new RemoteEnvironmentAuthUndeclaredStatusError(requestUrl, response.status),
      );
    }
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        message: unreadableAnswer(requestUrl),
        cause,
      }),
    );
  }
  return Effect.fail(
    new RemoteEnvironmentAuthFetchError({
      message: `No answer from ${hostOf(requestUrl)}.`,
      cause,
    }),
  );
};

const REMOTE_REQUEST_HEDGE_DELAY = Duration.seconds(2);

/**
 * Starts one identical attempt if an idempotent request has not settled after
 * `REMOTE_REQUEST_HEDGE_DELAY`: Tailscale can black-hole the first connection after a wake.
 * Once both run, the first success wins; it fails only when both attempts fail.
 */
export const hedgeIdempotentRequest = <A, E, R>(
  request: Effect.Effect<A, E, R>,
  { after = REMOTE_REQUEST_HEDGE_DELAY as Duration.Input, second = request } = {},
): Effect.Effect<A, E, R> =>
  Effect.scopedWith((scope) =>
    Effect.forkIn(request, scope, { startImmediately: true }).pipe(
      Effect.flatMap((first) =>
        Fiber.join(first).pipe(
          Effect.timeoutOrElse({
            duration: after,
            orElse: () => Effect.race(Fiber.join(first), second),
          }),
        ),
      ),
    ),
  );

export const executeEnvironmentHttpRequest = <A, E, R>(
  requestUrl: string,
  timeoutMs: number,
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, RemoteEnvironmentRequestError, R> =>
  withReceiveIdleTimeout(requestUrl, timeoutMs, request, (budget) =>
    Effect.fail(new RemoteEnvironmentAuthTimeoutError(requestUrl, budget)),
  ).pipe(Effect.catch((cause) => failRemoteRequest(requestUrl, cause)));
