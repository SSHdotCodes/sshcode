import { OpenCode, type OpenCodeClient } from "@opencode/client/effect";
import { ServiceUnavailableError } from "@opencode/protocol/errors";
import { OpenCodeEvent } from "@opencode/protocol/groups/event";
import { LocationQuery } from "@opencode/protocol/groups/location";
import { Location } from "@opencode/schema/location";
import { Model } from "@opencode/schema/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import { HttpApi, HttpApiClient, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readServerUsageLimits } from "./usageLimits.ts";

/** OpenCode 2 accepts only HTTP Basic auth, always with this user name. */
const OPENCODE_USERNAME = "opencode";

/**
 * A session's execution ended, but this build could not decode the event (a
 * newer server added a field or a value). Only the type and session survive,
 * so the turn still ends.
 */
export interface OpenCode2UnreadableTerminal {
  readonly type: "unreadable.execution.ended";
  readonly executionType: (typeof EXECUTION_ENDS)[number];
  readonly sessionID: string;
}

/**
 * A session's execution started, but this build could not decode the event.
 * It marks where a new execution begins and never ends a turn.
 */
export interface OpenCode2UnreadableStart {
  readonly type: "unreadable.execution.started";
  readonly sessionID: string;
}

/** The events that end an execution; any other undecodable event is skipped. */
const EXECUTION_ENDS = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;
const isExecutionEnd = (type: string): type is (typeof EXECUTION_ENDS)[number] =>
  (EXECUTION_ENDS as ReadonlyArray<string>).includes(type);

/** The server sent nothing, not even a heartbeat, for `SILENT_STREAM_TIMEOUT`. */
export class OpenCode2SilentStreamError extends Schema.TaggedError<OpenCode2SilentStreamError>()(
  "OpenCode2SilentStreamError",
  {},
) {
  override get message(): string {
    return "The OpenCode server stopped sending events.";
  }
}

export type OpenCode2StreamEvent =
  | OpenCodeEvent
  | OpenCode2UnreadableTerminal
  | OpenCode2UnreadableStart;

/**
 * An OpenCode 2 client plus a forward-compatible `/api/event` stream. The
 * client's own `event.subscribe` fails the whole stream on the first event a
 * newer server adds, so `events` decodes each frame on its own and skips the
 * ones this build does not know, except an execution's end or start, which it
 * keeps as an {@link OpenCode2UnreadableTerminal} or {@link OpenCode2UnreadableStart}.
 * `events` succeeds once the server accepted the subscription: the stream is
 * volatile, so callers subscribe before they start work whose events they need.
 */
export interface OpenCode2Api {
  readonly client: OpenCodeClient;
  readonly usageLimits: (
    directory: string | undefined,
  ) => Effect.Effect<import("@t3tools/contracts").ServerProviderUsageLimits | undefined>;
  readonly events: Effect.Effect<
    Stream.Stream<
      OpenCode2StreamEvent,
      HttpClientError.HttpClientError | Sse.Retry | Sse.SseError | OpenCode2SilentStreamError
    >,
    HttpClientError.HttpClientError,
    Scope.Scope
  >;
}

/** Builds clients for OpenCode 2 servers, one per base URL and password. */
export class OpenCode2Client extends Context.Service<
  OpenCode2Client,
  {
    readonly connect: (input: {
      readonly baseUrl: string;
      readonly password: string | Redacted.Redacted;
    }) => Effect.Effect<OpenCode2Api>;
  }
>()("@t3tools/provider-opencode/server/v2/OpenCode2Client") {}

/**
 * OpenCode writes a `: heartbeat` comment every 10 to 15 seconds, so this long
 * without a single byte means the server is stuck, not idle.
 */
const SUBSCRIPTION_TIMEOUT = "10 seconds";
const SILENT_STREAM_TIMEOUT = "45 seconds";

const decodeEvent = Schema.decodeUnknownResult(OpenCodeEvent);
const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

// The pinned client's Model.Info drops models.dev's experimental.defaultVariant.
// Decode the same response with that extra field, tolerating changes to its shape.
const catalogApi = HttpApi.make("catalog").add(
  HttpApiGroup.make("model").add(
    HttpApiEndpoint.get("list", "/api/model", {
      query: LocationQuery,
      success: Location.response(
        Schema.Array(
          Schema.Struct({ ...Model.Info.fields, experimental: Schema.optional(Schema.Unknown) }),
        ),
      ),
      error: ServiceUnavailableError,
    }),
  ),
);

// Since 2.1 OpenCode no longer sends a compaction's `recent`, which this build's schema still
// requires. Without it a compaction never shows, and one in the history makes all of it unreadable.
const withRecent = (compaction: unknown) =>
  P.isReadonlyObject(compaction) ? { recent: "", ...compaction } : compaction;

const readableEvent = (event: unknown) =>
  P.isReadonlyObject(event) &&
  (event.type === "session.compaction.started" || event.type === "session.compaction.ended")
    ? { ...event, data: withRecent(event.data) }
    : event;

const readableMessages = (body: unknown) =>
  P.isReadonlyObject(body) && Array.isArray(body.data)
    ? {
        ...body,
        data: body.data.map((message: unknown) =>
          P.isReadonlyObject(message) && message.type === "compaction"
            ? withRecent(message)
            : message,
        ),
      }
    : body;

/** Answers a session's message list with every message readable. */
const readHistory = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  if (response.status !== 200 || !/\/session\/[^/]+\/message$/u.test(response.request.url)) {
    return response;
  }
  const body = readableMessages(yield* response.json);
  return HttpClientResponse.fromWeb(
    response.request,
    Response.json(body, { status: response.status }),
  );
});

// Just enough of an event to route it, for frames the full schema rejects.
const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      data: Schema.optional(Schema.Struct({ sessionID: Schema.optional(Schema.String) })),
    }),
  ),
);

const undecodable = (data: string) =>
  Effect.gen(function* () {
    const envelope = decodeEnvelope(data);
    const type = envelope._tag === "Some" ? envelope.value.type.slice(0, 80) : "<unreadable>";
    const sessionID = envelope._tag === "Some" ? envelope.value.data?.sessionID : undefined;
    if (isExecutionEnd(type) && sessionID !== undefined) {
      yield* Effect.logWarning(
        "Ended an OpenCode execution from an event this build cannot decode.",
        {
          type,
        },
      );
      return Result.succeed<OpenCode2StreamEvent>({
        type: "unreadable.execution.ended",
        executionType: type,
        sessionID,
      });
    }
    if (type === "session.execution.started" && sessionID !== undefined) {
      yield* Effect.logDebug("Read an OpenCode execution start this build cannot decode.");
      return Result.succeed<OpenCode2StreamEvent>({
        type: "unreadable.execution.started",
        sessionID,
      });
    }
    yield* Effect.logDebug("Skipped an OpenCode event this build cannot decode.", { type });
    return Result.failVoid;
  });

/** Long tool output and pictures come in one event. Past the reader's own 10 MB every chat of the
 * server would lose the stream, and with it what the event said. */
const MAX_EVENT_SIZE = 128 * 1024 * 1024;

/** Subscribes to `/api/event`, then streams every frame this build can route. */
// A disconnected session can be closed while history is loading, before anyone
// consumes the new stream. Tie the subscription to its borrowed connection.
const readEvents = HttpClient.HttpClient.pipe(
  Effect.flatMap((client) =>
    HttpClient.withScope(client).get("/api/event", {
      headers: { accept: "text/event-stream" },
    }),
  ),
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.map((response) =>
    response.stream.pipe(
      Stream.timeoutOrElse({
        duration: SILENT_STREAM_TIMEOUT,
        orElse: () => Stream.fail(new OpenCode2SilentStreamError()),
      }),
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode({ maxEventSize: MAX_EVENT_SIZE })),
      Stream.filterMapEffect((frame) => {
        const decoded = Result.flatMap(decodeJson(frame.data), (event) =>
          decodeEvent(readableEvent(event)),
        );
        return Result.isSuccess(decoded)
          ? Effect.succeed(Result.succeed<OpenCode2StreamEvent>(decoded.success))
          : undecodable(frame.data);
      }),
    ),
  ),
);

/**
 * OpenCode decodes Basic credentials as UTF-8. `HttpClientRequest.basicAuth`
 * encodes them as Latin-1 (`btoa`), which gets non-ASCII passwords rejected.
 */
const basicAuthorization = (password: string | Redacted.Redacted) => {
  const plain = Redacted.isRedacted(password) ? Redacted.value(password) : password;
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${plain}`, "utf8").toString("base64")}`;
};

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  return OpenCode2Client.of({
    connect: ({ baseUrl, password }) => {
      const authenticated = HttpClient.mapRequest(
        httpClient,
        HttpClientRequest.setHeader("Authorization", basicAuthorization(password)),
      );
      return OpenCode.make({ baseUrl }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.transformResponse(authenticated, Effect.flatMap(readHistory)),
        ),
        Effect.bindTo("client"),
        Effect.bind("listModels", () =>
          HttpApiClient.endpoint(catalogApi, {
            group: "model",
            endpoint: "list",
            baseUrl,
            httpClient: authenticated,
          }),
        ),
        Effect.map(({ client, listModels }) => ({
          client: {
            ...client,
            model: { ...client.model, list: (query) => listModels({ query: query ?? {} }) },
          },
          usageLimits: (directory) =>
            readServerUsageLimits(directory).pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.mapRequest(authenticated, HttpClientRequest.prependUrl(baseUrl)),
              ),
            ),
          events: readEvents.pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.mapRequest(authenticated, HttpClientRequest.prependUrl(baseUrl)).pipe(
                HttpClient.transform((send, request) =>
                  send.pipe(
                    Effect.timeout(SUBSCRIPTION_TIMEOUT),
                    Effect.catchTags({
                      TimeoutError: (cause) =>
                        Effect.fail(
                          new HttpClientError.HttpClientError({
                            reason: new HttpClientError.TransportError({ request, cause }),
                          }),
                        ),
                    }),
                  ),
                ),
              ),
            ),
          ),
        })),
      );
    },
  });
});

export const layer = Layer.effect(OpenCode2Client, make);

/**
 * Streams every item of a cursor-paged OpenCode 2 list. The first request
 * carries the caller's input (including `order`); later requests send only
 * the cursor, because OpenCode rejects a cursor combined with `order`.
 */
export const paginate = <Input extends { readonly cursor?: unknown }, Item, E, R>(
  input: Input,
  list: (
    input: Input,
  ) => Effect.Effect<
    { readonly data: ReadonlyArray<Item>; readonly cursor: { readonly next?: Input["cursor"] } },
    E,
    R
  >,
): Stream.Stream<Item, E, R> =>
  Stream.paginate(input, (request) =>
    list(request).pipe(
      Effect.map(
        (page) =>
          [
            page.data,
            page.data.length === 0 || page.cursor.next === undefined
              ? Option.none()
              : Option.some({ ...request, order: undefined, cursor: page.cursor.next }),
          ] as const,
      ),
    ),
  );
