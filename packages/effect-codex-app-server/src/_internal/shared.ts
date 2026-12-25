import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SchemaIssue from "effect/SchemaIssue";

import * as CodexError from "../errors.ts";

export const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);

const JsonRpcError = Schema.Struct({
  code: Schema.Number,
  message: Schema.String,
  data: Schema.optional(Schema.Unknown),
});

export const JsonRpcResponseEnvelope = Schema.Struct({
  id: JsonRpcId,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(JsonRpcError),
});

export const decodeOptionalPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  raw: unknown,
): Effect.Effect<A, CodexError.CodexAppServerRequestError> => {
  if (!schema) {
    if (raw === undefined) {
      return Effect.sync(() => undefined as A);
    }
    return Effect.fail(
      CodexError.CodexAppServerRequestError.unexpectedPayload(method, "decode-payload", raw),
    );
  }

  // Eager: a payload that already decoded is returned as it is, with nothing left to run.
  return Schema.decodeUnknownEffect(schema)(raw).pipe(
    Effect.mapErrorEager((error) =>
      CodexError.CodexAppServerRequestError.invalidPayload(method, "decode-payload", error),
    ),
  );
};

export const encodeOptionalPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  payload: A,
): Effect.Effect<I | undefined, CodexError.CodexAppServerRequestError> => {
  if (!schema) {
    if (payload === undefined) {
      return Effect.undefined;
    }
    return Effect.fail(
      CodexError.CodexAppServerRequestError.unexpectedPayload(method, "encode-payload", payload),
    );
  }

  return Schema.encodeEffect(schema)(payload).pipe(
    Effect.mapError((error) =>
      CodexError.CodexAppServerRequestError.invalidPayload(method, "encode-payload", error),
    ),
  );
};

/** The path to the first value the schema does not accept, or to what lacks a value it needs. */
const unreadablePath = (issue: SchemaIssue.Issue): ReadonlyArray<PropertyKey> => {
  switch (issue._tag) {
    case "Filter":
    case "Encoding":
      return unreadablePath(issue.issue);
    case "Pointer":
      return issue.issue._tag === "MissingKey"
        ? issue.path.slice(0, -1)
        : [...issue.path, ...unreadablePath(issue.issue)];
    case "Composite":
      return unreadablePath(issue.issues[0]);
    case "AnyOf":
      // One candidate means the value's `type` picked it; several leave the whole value unread.
      return issue.issues.length === 1 ? unreadablePath(issue.issues[0]!) : [];
    default:
      return [];
  }
};

const MAX_DROPPED_PARTS = 20;

/** A copy of `value` without what is at `path`: a list loses the entry, an object the field. */
const withoutPath = (value: unknown, path: ReadonlyArray<PropertyKey>): unknown => {
  const [key, ...rest] = path;
  if (key === undefined || typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    return rest.length === 0
      ? value.filter((_, index) => index !== key)
      : value.map((entry, index) => (index === key ? withoutPath(entry, rest) : entry));
  }
  const { [key]: child, ...others } = value as Record<PropertyKey, unknown>;
  return rest.length === 0 ? others : { ...others, [key]: withoutPath(child, rest) };
};

/**
 * Codex updates itself, so its messages can hold a value these schemas do not know yet. Such a
 * message loses the part that cannot be read, or the smallest whole around it that may be left
 * out, and keeps the rest: a turn that ends must end here even when its last answer has
 * something new in it. Undefined when what is left out would be the message itself.
 */
const decodeKnownParts = <A, I>(
  schema: Schema.Codec<A, I>,
  raw: unknown,
  error: Schema.SchemaError,
): { readonly payload: A; readonly dropped: ReadonlyArray<string> } | undefined => {
  const decode = Schema.decodeUnknownResult(schema);
  const dropped: Array<string> = [];
  let value = raw;
  let path = unreadablePath(error.issue);
  while (path.length > 0 && dropped.length < MAX_DROPPED_PARTS) {
    value = withoutPath(value, path);
    dropped.push(path.map(String).join("."));
    const result = decode(value);
    if (Result.isSuccess(result)) return { payload: result.success, dropped };
    path = unreadablePath(result.failure.issue);
  }
  return undefined;
};

/** Decodes a payload; one the schema does not fully know keeps what can be read of it. */
const decodePartialPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  raw: unknown,
): Effect.Effect<A, CodexError.CodexAppServerRequestError> =>
  decodeOptionalPayload(method, schema, raw).pipe(
    Effect.catch((error) => {
      const known =
        schema !== undefined && Schema.isSchemaError(error.cause)
          ? decodeKnownParts(schema, raw, error.cause)
          : undefined;
      return known === undefined
        ? Effect.fail(error)
        : Effect.logWarning("codex-app-server.unknown-parts-dropped", {
            method,
            dropped: known.dropped,
          }).pipe(Effect.as(known.payload));
    }),
  );

export const decodeNotificationPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  raw: unknown,
): Effect.Effect<A, CodexError.CodexAppServerProtocolParseError> =>
  decodePartialPayload(method, schema, raw).pipe(
    Effect.mapErrorEager((error) =>
      CodexError.CodexAppServerProtocolParseError.fromRequestError(
        "decode-notification-payload",
        method,
        error,
      ),
    ),
  );

/**
 * Answers that are still useful without a part this app does not know. Not for an answer whose
 * missing part would read as "there is none": an account, a goal.
 */
const PARTIAL_RESPONSES: ReadonlySet<string> = new Set([
  "account/rateLimits/read",
  "config/read",
  "model/list",
  "skills/list",
  "thread/fork",
  "thread/start",
  "turn/start",
]);

export const decodeResponsePayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  raw: unknown,
): Effect.Effect<A, CodexError.CodexAppServerRequestError> =>
  PARTIAL_RESPONSES.has(method)
    ? decodePartialPayload(method, schema, raw)
    : decodeOptionalPayload(method, schema, raw);

export const runHandler = Effect.fnUntraced(function* <A, B>(
  handler: ((payload: A) => Effect.Effect<B, CodexError.CodexAppServerError>) | undefined,
  payload: A,
  method: string,
) {
  if (!handler) {
    return yield* CodexError.CodexAppServerRequestError.methodNotFound(method);
  }

  return yield* handler(payload).pipe(
    Effect.mapError((error) =>
      CodexError.CodexAppServerRequestError.fromAppServerError(error, method),
    ),
  );
});
