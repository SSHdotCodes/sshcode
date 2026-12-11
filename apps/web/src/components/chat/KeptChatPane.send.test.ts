import { describe, expect, it } from "@effect/vitest";
import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { createThreadEnvironmentAtoms } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { createPaneRegistry } from "./KeptChatPane";

const ENVIRONMENT_ID = EnvironmentId.make("tower");
const THREAD_ID = ThreadId.make("megathread");

/** A remote environment whose dispatches wait until the test answers or drops them. */
const makeRemoteChat = Effect.fn("TestKeptChatPane.makeRemoteChat")(function* () {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: { environmentId: ENVIRONMENT_ID },
    session: yield* SubscriptionRef.make(
      Option.some({
        initialConfig: Effect.succeed({
          environment: { capabilities: { serverResolvedCommandContext: true } },
        }),
        client: {
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
            Effect.gen(function* () {
              const reply = yield* Deferred.make<{ sequence: number }, Error>();
              yield* Queue.offer(requests, { command, reply });
              return yield* Deferred.await(reply);
            }),
        },
      } as unknown as RpcSession),
    ),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => new Uint8Array(size),
          digest: (_algorithm, data) => Effect.succeed(data),
        }),
      ),
    ),
  );
  const commands = createThreadEnvironmentAtoms(runtime, () =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(null),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { commands, pane: createPaneRegistry(registry), requests };
});

describe("a kept chat's commands", () => {
  // The Mac reads a frozen Tower chat, then opens another chat while the visit is unanswered.
  // Tower answers (or the reconnect drops the request) while the chat is hidden. Back on the
  // chat with the connection stable, the next send must reach Tower at once.
  it.effect.each(["answered", "dropped"] as const)(
    "settle while the chat is hidden, so its next send dispatches at once (visit %s)",
    (outcome) =>
      Effect.gen(function* () {
        const { commands, pane, requests } = yield* makeRemoteChat();
        const visiting = commands.visit.run(pane.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, visitedAt: "2026-12-08T23:11:57.000Z" },
        });
        const visit = yield* Queue.take(requests);
        expect(visit.command.type).toBe("thread.visit");

        pane.setHidden(true);
        if (outcome === "answered") yield* Deferred.succeed(visit.reply, { sequence: 1 });
        else yield* Deferred.fail(visit.reply, new Error("socket closed"));
        expect((yield* Effect.promise(() => visiting))._tag).toBe(
          outcome === "answered" ? "Success" : "Failure",
        );

        pane.setHidden(false);
        const sending = commands.startTurn.run(pane.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId: THREAD_ID,
            message: {
              messageId: MessageId.make("message"),
              role: "user",
              text: "still there?",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode: "start",
          },
        });
        const send = yield* Queue.take(requests);
        expect(send.command).toMatchObject({ type: "message.dispatch", text: "still there?" });
        yield* Deferred.succeed(send.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => sending))._tag).toBe("Success");
      }),
  );

  it.effect("settle a send answered after its chat was hidden", () =>
    Effect.gen(function* () {
      const { commands, pane, requests } = yield* makeRemoteChat();
      const sending = commands.startTurn.run(pane.registry, {
        environmentId: ENVIRONMENT_ID,
        input: {
          threadId: THREAD_ID,
          message: {
            messageId: MessageId.make("message"),
            role: "user",
            text: "sent, then switched chats",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        },
      });
      const send = yield* Queue.take(requests);
      pane.setHidden(true);
      yield* Deferred.succeed(send.reply, { sequence: 1 });
      expect((yield* Effect.promise(() => sending))._tag).toBe("Success");
    }),
  );
});
