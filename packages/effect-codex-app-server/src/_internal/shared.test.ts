import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CodexError from "../errors.ts";
import * as Shared from "./shared.ts";

const decodeNestedNumberPayload = Schema.decodeUnknownEffect(
  Schema.Struct({ profile: Schema.Struct({ token: Schema.Number }) }),
);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("preserves schema decode diagnostics without deriving the message from the cause", () =>
  Effect.gen(function* () {
    const error = yield* Shared.decodeOptionalPayload("thread/start", Schema.String, 42).pipe(
      Effect.flip,
    );

    assert.instanceOf(error, CodexError.CodexAppServerRequestError);
    assert.equal(error.code, -32602);
    assert.equal(error.method, "thread/start");
    assert.equal(error.operation, "decode-payload");
    assert.equal(
      error.message,
      "Invalid payload for method 'thread/start' during 'decode-payload'",
    );
    assert.isTrue(Schema.isSchemaError(error.cause));

    const protocolError = error.toProtocolError();
    assert.equal(protocolError.code, -32602);
    assert.equal(protocolError.message, error.message);
    assert.property(protocolError, "data");
    assert.notProperty(protocolError, "method");
    assert.notProperty(protocolError, "operation");
    assert.notProperty(protocolError, "cause");
  }),
);

it.effect("preserves schema encode diagnostics", () =>
  Effect.gen(function* () {
    const error = yield* Shared.encodeOptionalPayload(
      "thread/start",
      Schema.Number,
      "not-a-number" as never,
    ).pipe(Effect.flip);

    assert.equal(error.method, "thread/start");
    assert.equal(error.operation, "encode-payload");
    assert.equal(
      error.message,
      "Invalid payload for method 'thread/start' during 'encode-payload'",
    );
    assert.isTrue(Schema.isSchemaError(error.cause));
  }),
);

it.effect("does not invent a cause when a method has no payload schema", () =>
  Effect.gen(function* () {
    const secret = "unexpected-payload-secret";
    const error = yield* Shared.decodeOptionalPayload<never, never>("initialized", undefined, {
      token: secret,
    }).pipe(Effect.flip);

    assert.equal(error.method, "initialized");
    assert.equal(error.operation, "decode-payload");
    assert.equal(error.payloadKind, "object");
    assert.deepEqual(error.data, { payloadKind: "object" });
    assert.isUndefined(error.cause);
    assert.notInclude(error.message, secret);
    assert.notInclude(encodeUnknownJson(error.toProtocolError()), secret);
  }),
);

it.effect("keeps invalid payload values only in the exact schema cause", () =>
  Effect.gen(function* () {
    const secret = "codex-schema-payload-secret";
    const cause = yield* decodeNestedNumberPayload({ profile: { token: secret } }).pipe(
      Effect.flip,
    );
    const error = CodexError.CodexAppServerRequestError.invalidPayload(
      "thread/start",
      "decode-payload",
      cause,
    );
    const { cause: directCause, ...directDiagnostics } = error;

    assert.strictEqual(directCause, cause);
    assert.equal(error.method, "thread/start");
    assert.equal(error.operation, "decode-payload");
    assert.equal(error.maximumPathDepth, 2);
    assert.isAbove(error.issueCount ?? 0, 0);
    assert.include(error.issueKinds ?? [], "Pointer");
    assert.notInclude(error.message, secret);
    assert.notInclude(encodeUnknownJson(directDiagnostics), secret);
    assert.notInclude(encodeUnknownJson(error.toProtocolError()), secret);
  }),
);

it.effect("retains the request-handler error as the internal error cause", () =>
  Effect.gen(function* () {
    const rootCause = new Error("socket closed");
    const source = new CodexError.CodexAppServerTransportError({
      operation: "read-input-stream",
      cause: rootCause,
    });
    const error = yield* Shared.runHandler(
      (_payload: void) => Effect.fail(source),
      undefined,
      "thread/start",
    ).pipe(Effect.flip);

    assert.equal(error.code, -32603);
    assert.equal(error.method, "thread/start");
    assert.equal(error.operation, "handle-request");
    assert.equal(
      error.message,
      "Codex App Server request handler failed for method 'thread/start'",
    );
    assert.strictEqual(error.cause, source);
    assert.strictEqual(source.cause, rootCause);
    assert.notInclude(error.message, source.message);
  }),
);

it.effect("passes request errors through without adding a wrapper", () =>
  Effect.gen(function* () {
    const source = CodexError.CodexAppServerRequestError.invalidParams("Invalid thread id");
    const error = yield* Shared.runHandler(
      (_payload: void) => Effect.fail(source),
      undefined,
      "thread/start",
    ).pipe(Effect.flip);

    assert.strictEqual(error, source);
  }),
);

it.effect("retains the full notification payload decode cause chain", () =>
  Effect.gen(function* () {
    const error = yield* Shared.decodeNotificationPayload(
      "item/agentMessage/delta",
      Schema.String,
      42,
    ).pipe(Effect.flip);

    assert.equal(error.method, "item/agentMessage/delta");
    assert.equal(error.operation, "decode-notification-payload");
    assert.instanceOf(error.cause, CodexError.CodexAppServerRequestError);
    assert.isTrue(Schema.isSchemaError(error.cause.cause));
  }),
);

const TurnFinished = Schema.Struct({
  turn: Schema.Struct({
    id: Schema.String,
    status: Schema.Literals(["completed", "failed"]),
    items: Schema.Array(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("answer"),
          text: Schema.String,
          note: Schema.optional(Schema.Literals(["short", "long"])),
          source: Schema.optional(Schema.Struct({ kind: Schema.Literals(["file"]) })),
        }),
        Schema.Struct({ type: Schema.Literal("command"), command: Schema.String }),
      ]),
    ),
  }),
});
const decodeTurnFinished = (items: ReadonlyArray<unknown>, status = "completed") =>
  Shared.decodeNotificationPayload("turn/completed", TurnFinished, {
    turn: { id: "turn-1", status, items },
  }).pipe(Effect.map(({ turn }) => turn.items));

it.effect("a notification keeps what it can read when Codex adds something new to it", () =>
  Effect.gen(function* () {
    const answer = { type: "answer", text: "Done." } as const;
    const command = { type: "command", command: "ls" } as const;
    assert.deepEqual(yield* decodeTurnFinished([{ ...answer, note: "medium" }]), [answer]);
    // `kind` must be there, so what holds it goes.
    assert.deepEqual(yield* decodeTurnFinished([{ ...answer, source: { kind: "web" } }]), [answer]);
    assert.deepEqual(
      yield* decodeTurnFinished([{ type: "picture" }, { type: "sound" }, command, { type: "map" }]),
      [command],
    );
    assert.deepEqual(yield* decodeTurnFinished([{ type: "answer" }, command]), [command]);
    // Without a status it can read, the message says nothing it may act on.
    const error = yield* decodeTurnFinished([answer], "paused").pipe(Effect.flip);
    assert.equal(error.operation, "decode-notification-payload");
  }),
);

const Listing = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      reads: Schema.optional(Schema.Array(Schema.Literals(["text", "image"]))),
    }),
  ),
  account: Schema.optional(Schema.Struct({ type: Schema.Literals(["apiKey"]) })),
});

it.effect("a list from Codex survives an entry with something new in it", () =>
  Effect.gen(function* () {
    const answer = { data: [{ id: "a", reads: ["text", "video"] }, { id: "b" }, { name: "c" }] };
    assert.deepEqual(yield* Shared.decodeResponsePayload("model/list", Listing, answer), {
      data: [{ id: "a", reads: ["text"] }, { id: "b" }],
    });
    // Without its account an answer would say that nobody is signed in.
    const error = yield* Shared.decodeResponsePayload("account/read", Listing, {
      data: [],
      account: { type: "cloud" },
    }).pipe(Effect.flip);
    assert.equal(error.operation, "decode-payload");
  }),
);
