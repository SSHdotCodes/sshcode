import type { ClientConnectionMethod, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { environmentEndpointUrl } from "./endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;

// iOS can send the first request after a wake on a kept connection that died meanwhile. A second
// one beside it opens a new connection, and a slow first answer still counts.
const DEAD_CONNECTION_HEDGE_MS = 500;
// Over T3 Connect on cellular an answer can take longer than that.
const DEAD_RELAY_CONNECTION_HEDGE_MS = 1_500;

/** How long a descriptor answered by an address stands in for asking it again. */
export const RECENT_DESCRIPTOR_TTL_MS = 10_000;

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
  /** For a connect, where a kept connection may have died: a second request starts early. */
  readonly connecting?: ClientConnectionMethod;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata");
  const request = client.descriptor();
  const hedged = hedgeIdempotentRequest(request);
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    input.connecting === undefined
      ? hedged
      : hedgeIdempotentRequest(request, {
          after:
            input.connecting === "relay"
              ? DEAD_RELAY_CONNECTION_HEDGE_MS
              : DEAD_CONNECTION_HEDGE_MS,
          second: hedged,
        }),
  );
});

/**
 * Descriptors that addresses answered moments ago. A connect checks each
 * route's descriptor, then authorizes and prepares over the chosen route, and
 * each of those steps used to ask the same address again. On a cellular link
 * every ask is a full round trip before the socket can open. Route checks
 * still always ask, since they test reachability, and record the answer for
 * the steps that follow.
 */
export class RecentEnvironmentDescriptors extends Context.Service<
  RecentEnvironmentDescriptors,
  {
    readonly remember: (
      httpBaseUrl: string,
      descriptor: ExecutionEnvironmentDescriptor,
    ) => Effect.Effect<void>;
    readonly recent: (
      httpBaseUrl: string,
    ) => Effect.Effect<Option.Option<ExecutionEnvironmentDescriptor>>;
  }
>()("@t3tools/client-runtime/environment/descriptor/RecentEnvironmentDescriptors") {}

export const layerRecentEnvironmentDescriptors = Layer.effect(
  RecentEnvironmentDescriptors,
  Effect.gen(function* () {
    const entries = yield* Ref.make(
      new Map<
        string,
        { readonly descriptor: ExecutionEnvironmentDescriptor; readonly atEpochMs: number }
      >(),
    );
    return RecentEnvironmentDescriptors.of({
      remember: (httpBaseUrl, descriptor) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((atEpochMs) =>
            Ref.update(entries, (current) =>
              new Map(current).set(httpBaseUrl, { descriptor, atEpochMs }),
            ),
          ),
        ),
      recent: (httpBaseUrl) =>
        Effect.gen(function* () {
          const entry = (yield* Ref.get(entries)).get(httpBaseUrl);
          const now = yield* Clock.currentTimeMillis;
          return entry !== undefined && entry.atEpochMs + RECENT_DESCRIPTOR_TTL_MS > now
            ? Option.some(entry.descriptor)
            : Option.none();
        }),
    });
  }),
);

/**
 * The address's descriptor, reusing one it answered within
 * {@link RECENT_DESCRIPTOR_TTL_MS} when the cache is available.
 */
export const fetchRecentRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRecentRemoteEnvironmentDescriptor",
)(function* (
  recentDescriptors: Option.Option<RecentEnvironmentDescriptors["Service"]>,
  input: { readonly httpBaseUrl: string; readonly timeoutMs?: number },
) {
  if (Option.isSome(recentDescriptors)) {
    const recent = yield* recentDescriptors.value.recent(input.httpBaseUrl);
    if (Option.isSome(recent)) return recent.value;
  }
  const descriptor = yield* fetchRemoteEnvironmentDescriptor(input);
  if (Option.isSome(recentDescriptors)) {
    yield* recentDescriptors.value.remember(input.httpBaseUrl, descriptor);
  }
  return descriptor;
});
