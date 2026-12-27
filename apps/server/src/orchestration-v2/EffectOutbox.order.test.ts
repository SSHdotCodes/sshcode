import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { RUNTIME_MODE_CHANGED } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const threadId = ThreadId.make("thread:held");
const providerSessionId = ProviderSessionId.make("session:held");
const providerThreadId = ProviderThreadId.make("provider-thread:held");
const providerTurnId = ProviderTurnId.make("turn:held");

const requests = {
  steer: {
    type: "provider-turn.steer",
    providerSessionId,
    providerThreadId,
    providerTurnId,
    messageId: MessageId.make("message:held"),
  },
  mode: {
    type: "provider-session.runtime-mode.apply",
    providerSessionId,
    providerThreadId,
    runtimeMode: "approval-required",
    stricter: true,
  },
  // How an agent that cannot change its mode in a running session gets the new one.
  modeDetach: {
    type: "provider-session.detach",
    providerSessionId,
    detail: RUNTIME_MODE_CHANGED,
  },
  detach: { type: "provider-session.detach", providerSessionId, detail: "Workspace changed." },
  archive: { type: "provider-session.detach", providerSessionId, revokeMcpCredential: true },
  start: { type: "provider-turn.start", runId: RunId.make("run:held") },
  cleanup: { type: "attachment.cleanup", attachmentIds: ["attachment"] },
  capture: { type: "terminal.cleanup" },
  answer: {
    type: "runtime-request.respond",
    providerSessionId,
    requestId: RuntimeRequestId.make("request:held"),
    decision: "accept",
  },
  stop: { type: "provider-turn.interrupt", providerSessionId, providerThreadId, providerTurnId },
} satisfies Record<string, EffectOutbox.OrchestrationEffectRequestV2>;

const enqueue = (...ids: ReadonlyArray<keyof typeof requests>) =>
  EffectOutbox.EffectOutboxV2.use((outbox) =>
    outbox.enqueue(
      ids.map((id) => ({
        id,
        threadId,
        commandId: CommandId.make(`command:${id}`),
        request: requests[id],
      })),
    ),
  );

const claim = EffectOutbox.EffectOutboxV2.use((outbox) =>
  outbox.claimNext({ workerId: "worker", leaseDurationMs: 30_000 }),
).pipe(Effect.map((row) => (Option.isSome(row) ? row.value.id : undefined)));

const provide = Effect.provide(
  EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
);

it.effect.each(["answer", "stop"] as const)(
  "while the agent holds a message, other work that waits behind it does not hold up the %s",
  (control) =>
    Effect.gen(function* () {
      yield* enqueue("steer");
      assert.equal(yield* claim, "steer");
      yield* enqueue("cleanup", control);
      assert.equal(yield* claim, control);
      assert.isUndefined(yield* claim, "the clean-up still waits for the message");
    }).pipe(provide),
);

it.effect("a control still waits for work in progress that no message holds up", () =>
  Effect.gen(function* () {
    yield* enqueue("cleanup", "capture", "answer");
    assert.equal(yield* claim, "cleanup");
    assert.isUndefined(yield* claim);
  }).pipe(provide),
);

it.effect("an archived chat leaves its program only once a turn that is starting has begun", () =>
  Effect.gen(function* () {
    yield* enqueue("start", "archive");
    assert.equal(yield* claim, "start");
    assert.isUndefined(yield* claim);
  }).pipe(provide),
);

it.effect("a permission mode picked while the agent holds a message reaches it at once", () =>
  Effect.gen(function* () {
    yield* enqueue("steer");
    assert.equal(yield* claim, "steer");
    yield* enqueue("mode");
    assert.equal(yield* claim, "mode");
  }).pipe(provide),
);

it.effect.each(["modeDetach", "detach"] as const)(
  "a session that has to go ends also while its agent holds a message (%s)",
  (detach) =>
    Effect.gen(function* () {
      yield* enqueue("steer");
      assert.equal(yield* claim, "steer");
      yield* enqueue(detach);
      assert.equal(yield* claim, detach);
    }).pipe(provide),
);

it.effect("only the detach for a permission mode passes other work behind that message", () =>
  Effect.gen(function* () {
    yield* enqueue("steer");
    assert.equal(yield* claim, "steer");
    yield* enqueue("cleanup", "detach", "modeDetach");
    assert.equal(yield* claim, "modeDetach");
    assert.isUndefined(yield* claim);
  }).pipe(provide),
);
