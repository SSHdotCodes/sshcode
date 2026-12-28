import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  RuntimeRequestId,
  MessageId,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  TurnItemId,
  RunId,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { ThreadHistoryController } from "./threadHistoryController.ts";
import { shellThreadsDelta, threadArrayIndexMap, threadArrayToken } from "./shellReducer.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";

const ENVIRONMENT_ID = EnvironmentId.make("remote");
const THREAD_ID = ThreadId.make("thread");
const NOW = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const FUTURE = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
const APPROVAL = {
  id: RuntimeRequestId.make("approval"),
  kind: "command" as const,
  createdAt: NOW,
};
const USER_INPUT = {
  id: RuntimeRequestId.make("input"),
  kind: "user_input" as const,
  createdAt: NOW,
};
const SNAPSHOT: OrchestrationV2ShellSnapshot = {
  snapshotSequence: 1,
  schemaVersion: 2,
  archivedThreads: [],
  projects: [],
  threads: [
    {
      id: THREAD_ID,
      projectId: ProjectId.make("project"),
      title: "Remote thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: ProviderInstanceId.make("codex"),
      lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      itemCount: 0,
      visibleItemCount: 0,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pullRequests: [],
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    },
  ],
};

const makeHarness = Effect.fn("TestThreadCommands.makeHarness")(function* (
  loadEarlier: ThreadHistoryController["Service"]["loadEarlier"] = () =>
    Effect.succeed({ _tag: "noop" }),
) {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const ask = (command: OrchestrationV2Command) =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<{ sequence: number }, Error>();
      yield* Queue.offer(requests, { command, reply });
      return yield* Deferred.await(reply);
    });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: { environmentId: ENVIRONMENT_ID },
    session: yield* SubscriptionRef.make(
      Option.some({
        initialConfig: Effect.succeed({
          environment: { capabilities: { serverResolvedCommandContext: true } },
        }),
        client: {
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: ask,
          [ORCHESTRATION_V2_WS_METHODS.startSubagent]: ask,
        },
      } as unknown as RpcSession),
    ),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  let made = 0;
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(ThreadHistoryController, {
        register: (environmentId, threadId, handler) =>
          Effect.succeed({ environmentId, threadId, handler }),
        unregister: () => Effect.void,
        loadEarlier,
      }),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => new Uint8Array(size).fill(++made),
          digest: (_algorithm, data) => Effect.succeed(data),
        }),
      ),
    ),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(SNAPSHOT));
  const titleFailures: string[] = [];
  const detail = Atom.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE);
  const commands = createThreadEnvironmentAtoms(
    runtime,
    snapshotAtom,
    (message) => titleFailures.push(message),
    () => detail,
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const visibleAtom = commands.snapshotAtom(ENVIRONMENT_ID);
  registry.mount(visibleAtom);
  return {
    registry,
    commands,
    detail,
    snapshotAtom,
    visibleAtom,
    requests,
    supervisor,
    titleFailures,
  };
});

describe("remote thread lifecycle commands", () => {
  it.effect.each(["after", "before", "other", "success"] as const)(
    "reports a title failure only to the window that requested it (%s)",
    (timing) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        const submitted = h.commands.updateMetadata.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, regenerateTitle: true },
        });
        const { command, reply } = yield* Queue.take(h.requests);
        const row = SNAPSHOT.threads[0]!;
        const requestId = command.commandId;
        const completed = {
          ...SNAPSHOT,
          snapshotSequence: 3,
          threads: [
            {
              ...row,
              titleRegeneration: null,
              ...(timing === "success"
                ? {}
                : {
                    titleRegenerationFailure: {
                      requestId: timing === "other" ? CommandId.make("other-window") : requestId,
                      message: "The title model failed. Try again.",
                    },
                  }),
            },
          ],
        };
        if (timing === "before") h.registry.set(source, completed);
        yield* Deferred.succeed(reply, { sequence: 2 });
        expect((yield* Effect.promise(() => submitted))._tag).toBe("Success");
        if (timing !== "before") {
          h.registry.set(source, {
            ...SNAPSHOT,
            snapshotSequence: 2,
            threads: [{ ...row, titleRegeneration: { requestId, startedAt: NOW } }],
          });
          expect(h.titleFailures).toEqual([]);
          h.registry.set(source, completed);
        }
        h.registry.set(source, { ...completed, snapshotSequence: 4 });
        expect(h.titleFailures).toEqual(
          timing === "other" || timing === "success" ? [] : ["The title model failed. Try again."],
        );
      }),
  );

  it.effect("does not publish the same rename twice while the list catches up", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const saving = h.commands.updateMetadata.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, title: "Updated" },
      });
      const shown = h.registry.get(h.visibleAtom);
      expect(shown!.threads[0]!.title).toBe("Updated");
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* Effect.promise(() => saving);
      expect(h.registry.get(h.visibleAtom)).toBe(shown);
    }),
  );

  it.effect("updates the chosen row without rebuilding the index of every chat", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const source = h.snapshotAtom(ENVIRONMENT_ID);
      const other = { ...SNAPSHOT.threads[0]!, id: ThreadId.make("other") };
      const initial = { ...SNAPSHOT, threads: [other, ...SNAPSHOT.threads] };
      h.registry.set(source, initial);
      const originalIndex = threadArrayIndexMap(initial.threads);
      const saving = h.commands.updateMetadata.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, title: "Updated" },
      });
      const rows = h.registry.get(h.visibleAtom)!.threads;
      expect(rows[1]!.title).toBe("Updated");
      expect(rows[0]).toBe(other);
      expect(shellThreadsDelta(rows)).toEqual({
        previousToken: threadArrayToken(initial.threads),
        replacements: [{ index: 1, previous: initial.threads[1], next: rows[1] }],
      });
      expect(threadArrayIndexMap(rows)).toBe(originalIndex);
      const request = yield* Queue.take(h.requests);
      yield* Deferred.fail(request.reply, new Error("Name refused"));
      yield* Effect.promise(() => saving);
      expect(h.registry.get(h.visibleAtom)).toBe(initial);
    }),
  );

  it.effect("leaves the list untouched when a pending command has no visible row", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const initial = h.registry.get(h.visibleAtom);
      const saving = h.commands.archive.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: ThreadId.make("absent") },
      });
      expect(h.registry.get(h.visibleAtom)).toBe(initial);
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* Effect.promise(() => saving);
      expect(h.registry.get(h.visibleAtom)).toBe(initial);
    }),
  );

  it.effect.each([true, false])(
    "hides the account tip immediately and reconciles the server result (accepted=%s)",
    (accepted) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const visibleDismissal = () =>
          h.registry.get(h.visibleAtom)?.threads[0]?.accountTipDismissed;
        const saving = h.commands.updateMetadata.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, accountTipDismissed: true },
        });
        expect(visibleDismissal()).toBe(true);
        const request = yield* Queue.take(h.requests);
        expect(request.command).toMatchObject({
          type: "thread.metadata.update",
          threadId: THREAD_ID,
          accountTipDismissed: true,
        });
        if (!accepted) {
          yield* Deferred.fail(request.reply, new Error("Chat update rejected"));
          expect((yield* Effect.promise(() => saving))._tag).toBe("Failure");
          expect(visibleDismissal()).toBeUndefined();
          return;
        }
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => saving))._tag).toBe("Success");
        expect(visibleDismissal()).toBe(true);
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [{ ...SNAPSHOT.threads[0]!, accountTipDismissed: true }],
        });
        expect(visibleDismissal()).toBe(true);
      }),
  );

  it.effect.each([true, false])(
    "mutes a chat at once and undoes it only if refused (accepted=%s)",
    (accepted) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const visiblyMuted = () => h.registry.get(h.visibleAtom)?.threads[0]?.notificationsMuted;
        const saving = h.commands.updateMetadata.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, notificationsMuted: true },
        });
        expect(visiblyMuted()).toBe(true);
        const request = yield* Queue.take(h.requests);
        expect(request.command).toMatchObject({
          type: "thread.metadata.update",
          threadId: THREAD_ID,
          notificationsMuted: true,
        });
        yield* accepted
          ? Deferred.succeed(request.reply, { sequence: 2 })
          : Deferred.fail(request.reply, new Error("Chat update rejected"));
        yield* Effect.promise(() => saving);
        expect(visiblyMuted()).toBe(accepted ? true : undefined);
      }),
  );

  it.effect.each([true, false])(
    "shows a new chat name at once and keeps the old one only if refused (accepted=%s)",
    (accepted) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const visibleTitle = () => h.registry.get(h.visibleAtom)?.threads[0]?.title;
        const oldTitle = visibleTitle();
        const saving = h.commands.updateMetadata.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, title: "A better name" },
        });
        expect(visibleTitle()).toBe("A better name");
        const request = yield* Queue.take(h.requests);
        yield* accepted
          ? Deferred.succeed(request.reply, { sequence: 2 })
          : Deferred.fail(request.reply, new Error("Chat update rejected"));
        yield* Effect.promise(() => saving);
        expect(visibleTitle()).toBe(accepted ? "A better name" : oldTitle);
      }),
  );

  it.effect("dispatches an answer while the same chat is still fetching older history", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeHarness(() =>
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ _tag: "loaded" as const }),
        ),
      );
      const page = h.commands.loadEarlierHistory.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      yield* Deferred.await(reading);
      const answer = h.commands.respondToUserInput.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, requestId: USER_INPUT.id, answers: { choice: "yes" } },
      });
      const request = yield* Queue.take(h.requests);
      expect(request.command.type).toBe("runtime-request.respond");
      yield* Deferred.succeed(request.reply, { sequence: 1 });
      expect((yield* Effect.promise(() => answer))._tag).toBe("Success");
      yield* Deferred.succeed(release, undefined);
      expect((yield* Effect.promise(() => page))._tag).toBe("Success");
    }),
  );

  it.effect("stops the chat while its feedback is still uploading", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const uploading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const session = Option.getOrThrow(yield* SubscriptionRef.get(h.supervisor.session));
      yield* SubscriptionRef.set(
        h.supervisor.session,
        Option.some({
          ...session,
          client: {
            ...session.client,
            [WS_METHODS.providerUploadFeedback]: () =>
              Deferred.succeed(uploading, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ feedbackId: "feedback" }),
              ),
          },
        } as unknown as RpcSession),
      );
      const feedback = h.commands.uploadFeedback.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      yield* Deferred.await(uploading);
      const stop = h.commands.interruptTurn.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, runId: RunId.make("run") },
      });
      const request = yield* Queue.take(h.requests);
      expect(request.command.type).toBe("run.interrupt");
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      expect((yield* Effect.promise(() => stop))._tag).toBe("Success");
      yield* Deferred.succeed(release, undefined);
      expect((yield* Effect.promise(() => feedback))._tag).toBe("Success");
    }),
  );

  it.effect("asks for the waiting questions again when the connection it woke with was dead", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const dead = Option.getOrThrow(yield* SubscriptionRef.get(h.supervisor.session));
      const answers = (read: Effect.Effect<unknown>) =>
        Option.some({
          ...dead,
          client: { ...dead.client, [WS_METHODS.overviewNeedsYou]: () => read },
        } as unknown as RpcSession);
      const replaced = SubscriptionRef.set(
        h.supervisor.session,
        answers(Effect.succeed({ items: ["question"] })),
      );
      yield* SubscriptionRef.set(
        h.supervisor.session,
        answers(replaced.pipe(Effect.andThen(Effect.interrupt))),
      );
      const read = yield* Effect.promise(() =>
        h.commands.readPendingQuestions.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {},
        }),
      );
      expect(read).toMatchObject({ _tag: "Success", value: { items: ["question"] } });
    }),
  );

  it.effect("serializes older-history pages independently of thread writes", () =>
    Effect.gen(function* () {
      const firstReading = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      const secondStarted = yield* Ref.make(false);
      const h = yield* makeHarness(() =>
        Effect.gen(function* () {
          const call = yield* Ref.updateAndGet(calls, (count) => count + 1);
          if (call === 1) {
            yield* Deferred.succeed(firstReading, undefined);
            yield* Deferred.await(releaseFirst);
          } else {
            yield* Ref.set(secondStarted, true);
          }
          return { _tag: "loaded" as const };
        }),
      );
      const first = h.commands.loadEarlierHistory.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      yield* Deferred.await(firstReading);
      const second = h.commands.loadEarlierHistory.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      yield* Effect.sleep(0);
      expect(yield* Ref.get(secondStarted)).toBe(false);
      yield* Deferred.succeed(releaseFirst, undefined);
      expect((yield* Effect.promise(() => first))._tag).toBe("Success");
      expect((yield* Effect.promise(() => second))._tag).toBe("Success");
      expect(yield* Ref.get(secondStarted)).toBe(true);
    }),
  );

  const actions = [
    ["archive", {}, { archivedAt: expect.anything() }],
    ["settle", {}, { settledOverride: "settled", pinnedAt: null, snoozedUntil: null }],
    [
      "unsettle",
      { reason: "user" },
      { settledOverride: "active", unsettledAt: expect.any(Object) },
    ],
    [
      "unsettle",
      { reason: "user", unsettledAt: "2099-01-01T00:00:00.000Z" },
      { settledOverride: "active", settledAt: null, unsettledAt: FUTURE },
    ],
    [
      "unsettle",
      { reason: "user", unsettledAt: null },
      { settledOverride: "active", settledAt: null, unsettledAt: null },
    ],
    ["snooze", { snoozedUntil: "2099-01-01T00:00:00.000Z" }, { snoozedUntil: FUTURE }],
    ["unsnooze", { reason: "user" }, { snoozedUntil: null, snoozedAt: null }],
    ["pin", { orderKey: "a" }, { pinnedAt: expect.any(Object), pinOrderKey: "a" }],
    ["unpin", {}, { pinnedAt: null, pinOrderKey: null }],
    ["setAutoSettle", { enabled: false }, { autoSettleDisabledAt: expect.any(Object) }],
    ["reorderPin", { orderKey: "b" }, { pinOrderKey: "b" }],
    ["reorderActive", { orderKey: "b" }, { activeOrderKey: "b" }],
    ["archive", {}, { archivedAt: expect.any(Object) }],
    // Hidden, not deleted: `deletedAt` closes the open thread, and the server can still refuse.
    ["delete", {}, { archivedAt: expect.any(Object), deletedAt: null }],
    [
      "markUnread",
      {},
      {
        lastVisitedAt: DateTime.subtract(NOW, { milliseconds: 1 }),
        snoozedUntil: NOW,
        snoozedAt: NOW,
      },
    ],
  ] as const;

  it.effect.each(["reorderActive", "reorderPin"] as const)(
    "restores automatic order optimistically with %s and rolls back a rejection",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        const initial = {
          ...SNAPSHOT,
          threads: [{ ...SNAPSHOT.threads[0]!, activeOrderKey: "m", pinOrderKey: "m" }],
        };
        h.registry.set(source, initial);
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, orderKey: null },
        });
        expect(
          h.registry.get(h.visibleAtom)?.threads[0]?.[
            action === "reorderActive" ? "activeOrderKey" : "pinOrderKey"
          ],
        ).toBeNull();
        const request = yield* Queue.take(h.requests);
        yield* Deferred.fail(request.reply, new Error("Remote rejected Undo"));
        expect((yield* Effect.promise(() => result))._tag).toBe("Failure");
        expect(
          h.registry.get(h.visibleAtom)?.threads[0]?.[
            action === "reorderActive" ? "activeOrderKey" : "pinOrderKey"
          ],
        ).toBe("m");
      }),
  );

  it.effect.each(actions)(
    "shows %s before a delayed remote reply and rolls back a rejection",
    ([action, input, expected]) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        const initial = {
          ...SNAPSHOT,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              ...(action === "unsettle" || action === "pin"
                ? { settledOverride: "settled" as const, settledAt: NOW }
                : {}),
              ...(action === "unsnooze" || action === "settle" || action === "pin"
                ? { snoozedUntil: FUTURE, snoozedAt: NOW }
                : {}),
              ...(action === "unpin" || action === "settle"
                ? { pinnedAt: NOW, pinOrderKey: "a" }
                : {}),
              ...(action === "markUnread"
                ? {
                    lastVisitedAt: NOW,
                    latestRunCompletedAt: NOW,
                    snoozedUntil: NOW,
                    snoozedAt: NOW,
                  }
                : {}),
            },
          ],
        };
        h.registry.set(source, initial);
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId: THREAD_ID,
            commandId: CommandId.make(action),
            reason: "user",
            enabled: false,
            orderKey: "a",
            snoozedUntil: "2099-01-01T00:00:00.000Z",
            ...input,
          },
        });
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(expected);
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(source)).toBe(initial);
        yield* Deferred.fail(request.reply, new Error("Remote rejected the action"));
        expect((yield* Effect.promise(() => result))._tag).toBe("Failure");
        expect(h.registry.get(h.visibleAtom)).toBe(initial);
      }),
  );

  it.effect("keeps the preview after acknowledgement until the matching shell update arrives", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 3 });
      expect((yield* Effect.promise(() => result))._tag).toBe("Success");
      const changed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, title: "Renamed remotely" }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), changed);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject({
        title: "Renamed remotely",
        settledOverride: "settled",
      });
      const confirmed = {
        ...changed,
        snapshotSequence: 3,
        threads: [
          {
            ...changed.threads[0]!,
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe("2026-09-12T12:00:00.000Z"),
          },
        ],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), confirmed);
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), { ...SNAPSHOT, snapshotSequence: 4 });
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
    }),
  );

  it.effect(
    "shows a queued reverse action immediately and preserves it if the earlier action fails",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const settle = h.commands.settle.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID },
        });
        const first = yield* Queue.take(h.requests);
        const unsettle = h.commands.unsettle.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, reason: "user" },
        });
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("active");
        yield* Deferred.fail(first.reply, new Error("Settle rejected"));
        yield* Effect.promise(() => settle);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("active");
        const second = yield* Queue.take(h.requests);
        expect(second.command.type).toBe("thread.unsettle");
        const confirmed = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [{ ...SNAPSHOT.threads[0]!, settledOverride: "active" as const }],
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), confirmed);
        yield* Deferred.succeed(second.reply, { sequence: 2 });
        yield* Effect.promise(() => unsettle);
        expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
      }),
  );

  it.effect("shows a visit at once, so the chat being read never flashes unread", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const visitedAt = () => h.registry.get(h.visibleAtom)?.threads[0]?.lastVisitedAt;
      const visit = (at: string) =>
        h.commands.visit.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, visitedAt: at },
        });
      const result = visit("2026-09-12T11:00:00.000Z");
      expect(visitedAt()).toEqual(DateTime.makeUnsafe("2026-09-12T11:00:00.000Z"));
      // The server keeps the later watermark; an older visit must not move it back.
      const older = visit("2026-09-12T10:30:00.000Z");
      expect(visitedAt()).toEqual(DateTime.makeUnsafe("2026-09-12T11:00:00.000Z"));
      const first = yield* Queue.take(h.requests);
      yield* Deferred.succeed(first.reply, { sequence: 2 });
      const second = yield* Queue.take(h.requests);
      yield* Deferred.succeed(second.reply, { sequence: 3 });
      yield* Effect.promise(() => Promise.all([result, older]));
      const confirmed = {
        ...SNAPSHOT,
        snapshotSequence: 3,
        threads: [
          {
            ...SNAPSHOT.threads[0]!,
            lastVisitedAt: DateTime.makeUnsafe("2026-09-12T11:00:00.000Z"),
          },
        ],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), confirmed);
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
    }),
  );

  it.effect("isolates environments and does not restore a remotely removed thread", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const otherEnvironment = EnvironmentId.make("other-remote");
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      expect(h.registry.get(h.commands.snapshotAtom(otherEnvironment))).toBe(SNAPSHOT);
      const removed = { ...SNAPSHOT, snapshotSequence: 2, threads: [] };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), removed);
      expect(h.registry.get(h.visibleAtom)?.threads).toEqual([]);
      yield* Deferred.fail(request.reply, new Error("Thread removed"));
      yield* Effect.promise(() => result);
      expect(h.registry.get(h.visibleAtom)).toBe(removed);
    }),
  );

  it.effect("leaves the rows of chats still settling as they are when another one is done", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const ids = ["settling-1", "settling-2", "settling-3"].map((id) => ThreadId.make(id));
      const threads = ids.map((id) => ({ ...SNAPSHOT.threads[0]!, id }));
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), { ...SNAPSHOT, threads });
      const results = ids.map((threadId) =>
        h.commands.settle.run(h.registry, { environmentId: ENVIRONMENT_ID, input: { threadId } }),
      );
      const row = (index: number) => h.registry.get(h.visibleAtom)!.threads[index];
      const waiting = [row(1), row(2)];
      const first = yield* Queue.take(h.requests);
      expect(first.command).toMatchObject({ threadId: ids[0] });
      yield* Deferred.succeed(first.reply, { sequence: 2 });
      yield* Effect.promise(() => results[0]!);
      expect(row(0)).toMatchObject({ settledOverride: "settled" });
      expect(row(1)).toBe(waiting[0]);
      expect(row(2)).toBe(waiting[1]);
    }),
  );

  it.effect("keeps pending approvals visible while a lifecycle request is pending", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const blocked = {
        ...SNAPSHOT,
        threads: [{ ...SNAPSHOT.threads[0]!, pendingRuntimeRequest: APPROVAL }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), blocked);
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(blocked.threads[0]);
      yield* Deferred.fail(request.reply, new Error("Approval pending"));
      yield* Effect.promise(() => result);
    }),
  );

  const undoableActions = ["settle", "snooze"] as const;

  it.effect.each(undoableActions)("restores a confirmed %s when a queued undo fails", (action) =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const parked =
        action === "settle" ? { settledOverride: "settled" as const } : { snoozedUntil: FUTURE };
      const awake = action === "settle" ? { settledOverride: "active" } : { snoozedUntil: null };
      const result = h.commands[action].run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
      });
      const first = yield* Queue.take(h.requests);
      const undo = h.commands[action === "settle" ? "unsettle" : "unsnooze"].run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, reason: "user" },
      });
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(awake);
      yield* Deferred.succeed(first.reply, { sequence: 2 });
      expect((yield* Effect.promise(() => result))._tag).toBe("Success");
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(awake);
      const confirmed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, ...parked }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), confirmed);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(awake);
      const second = yield* Queue.take(h.requests);
      expect(second.command.type).toBe(action === "settle" ? "thread.unsettle" : "thread.unsnooze");
      yield* Deferred.fail(second.reply, new Error("Undo rejected"));
      expect((yield* Effect.promise(() => undo))._tag).toBe("Failure");
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
    }),
  );

  it.effect.each(undoableActions)(
    "preserves a newer approval when the %s reply arrives after the shell",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
        });
        const request = yield* Queue.take(h.requests);
        const newer = {
          ...SNAPSHOT,
          snapshotSequence: 3,
          threads: [{ ...SNAPSHOT.threads[0]!, pendingRuntimeRequest: APPROVAL }],
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), newer);
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(newer.threads[0]);
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => result))._tag).toBe("Success");
        expect(h.registry.get(h.visibleAtom)).toBe(newer);
      }),
  );

  it.effect.each(undoableActions)(
    "shows an accepted %s while the shell still has an old input request",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const stale = {
          ...SNAPSHOT,
          threads: [{ ...SNAPSHOT.threads[0]!, pendingRuntimeRequest: USER_INPUT }],
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), stale);
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
        });
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(stale.threads[0]);
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => result))._tag).toBe("Success");
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(
          action === "settle" ? { settledOverride: "settled" } : { snoozedUntil: FUTURE },
        );
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.pendingRuntimeRequest).toBeNull();
        expect(h.registry.get(h.snapshotAtom(ENVIRONMENT_ID))).toBe(stale);
      }),
  );
});

describe("shared composer settings", () => {
  it.effect("publishes a pick without a message, then follows a newer remote pick", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const picking = h.commands.updateMetadata.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, modelSelection },
      });
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.modelSelection).toEqual(modelSelection);
      const pick = yield* Queue.take(h.requests);
      expect(pick.command).toMatchObject({ type: "thread.model-selection.set", modelSelection });
      yield* Deferred.succeed(pick.reply, { sequence: 2 });
      yield* Effect.promise(() => picking);
      const echoed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, modelSelection }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), echoed);
      expect(h.registry.get(h.visibleAtom)).toBe(echoed);
      // Either client sees the next server choice, with no local draft left over.
      const remote = { ...SNAPSHOT, snapshotSequence: 3 };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), remote);
      expect(h.registry.get(h.visibleAtom)).toBe(remote);
    }),
  );

  it.effect.each(["queue", "auto", "steer"] as const)(
    "a live queued message confirms %s before the dispatch reply arrives",
    (dispatchMode) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const messageId = MessageId.make("follow-up");
        const runId = RunId.make("queued");
        h.registry.mount(h.detail);
        const sending = h.commands.startTurn.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId: THREAD_ID,
            message: { messageId, role: "user", text: "next", attachments: [] },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode,
            resendAfterSocketLoss: true,
          },
        });
        const sent = yield* Queue.take(h.requests);
        const next = h.commands.setInteractionMode.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, interactionMode: "plan" },
        });
        const projection = {
          ...v2Projection,
          thread: { ...v2Projection.thread, id: THREAD_ID },
          runs: [
            {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 2,
              providerInstanceId: v2Projection.thread.providerInstanceId,
              modelSelection: v2Projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "queued" as const,
              requestedAt: NOW,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        };
        const state = {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "live" as const,
          appliedSequence: 2,
          data: Option.some(projection),
        };
        h.registry.set(h.detail, state);
        const data = Option.some({
          ...projection,
          messages: [
            {
              id: messageId,
              threadId: THREAD_ID,
              runId,
              nodeId: null,
              role: "user" as const,
              createdBy: "user" as const,
              creationSource: "web" as const,
              text: "next",
              attachments: [],
              streaming: false,
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
        });
        h.registry.set(h.detail, { ...state, status: "cached", data, appliedSequence: 3 });
        h.registry.set(h.detail, { ...state, data, appliedSequence: 4 });
        const second = yield* Queue.take(h.requests);
        expect(second.command.type).toBe("thread.interaction-mode.set");
        expect(yield* Effect.promise(() => sending)).toMatchObject({
          _tag: "Success",
          value: { sequence: 4 },
        });
        yield* Deferred.succeed(sent.reply, { sequence: 9 });
        yield* Deferred.succeed(second.reply, { sequence: 10 });
        yield* Effect.promise(() => next);
      }),
  );

  it.effect.each(["auto", "steer"] as const)(
    "a recorded native steer confirms %s but a restart or cancelled item does not",
    (dispatchMode) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        h.registry.mount(h.detail);
        const messageId = MessageId.make("steer");
        const runId = RunId.make("active");
        const sending = h.commands.startTurn.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId: THREAD_ID,
            message: { messageId, role: "user", text: "a correction", attachments: [] },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode,
          },
        });
        const sent = yield* Queue.take(h.requests);
        const row = {
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          creationSource: "web" as const,
          createdBy: "user" as const,
          text: "a correction",
          attachments: [],
          updatedAt: NOW,
        };
        const item = {
          ...row,
          id: TurnItemId.make("steering"),
          messageId,
          type: "user_message" as const,
          inputIntent: "steer" as const,
          ordinal: 2,
          status: "completed" as const,
          providerThreadId: null,
          providerTurnId: ProviderTurnId.make("live-turn"),
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          startedAt: NOW,
          completedAt: NOW,
        };
        const publish = (
          appliedSequence: number,
          change: Partial<{
            status: "pending" | "cancelled";
            providerTurnId: null;
            messageId: MessageId;
          }>,
        ) =>
          h.registry.set(h.detail, {
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            status: "live",
            appliedSequence,
            data: Option.some({
              ...v2Projection,
              thread: { ...v2Projection.thread, id: THREAD_ID },
              messages: [
                { ...row, id: messageId, role: "user" as const, streaming: false, createdAt: NOW },
              ],
              turnItems: [{ ...item, ...change }],
            }),
          });
        publish(1, { providerTurnId: null });
        publish(2, { status: "cancelled" });
        publish(3, { messageId: MessageId.make("other") });
        publish(4, dispatchMode === "auto" ? { status: "pending" } : {});
        expect(yield* Effect.promise(() => sending)).toMatchObject({
          _tag: "Success",
          value: { sequence: 4 },
        });
        yield* Deferred.succeed(sent.reply, { sequence: 9 });
      }),
  );

  it.effect("orders picks before sends and lets the server resolve the current model", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const picking = h.commands.setRuntimeMode.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, runtimeMode: "approval-required" },
      });
      const pick = yield* Queue.take(h.requests);
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.runtimeMode).toBe("approval-required");
      const sending = h.commands.startTurn.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: {
          threadId: THREAD_ID,
          message: {
            messageId: MessageId.make("message"),
            role: "user",
            text: "typed text",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          dispatchMode: "start",
        },
      });
      expect(yield* Queue.size(h.requests)).toBe(0);
      yield* Deferred.succeed(pick.reply, { sequence: 2 });
      yield* Effect.promise(() => picking);
      const send = yield* Queue.take(h.requests);
      expect(send.command).toMatchObject({ type: "message.dispatch", text: "typed text" });
      expect(send.command).not.toHaveProperty("modelSelection");
      yield* Deferred.succeed(send.reply, { sequence: 3 });
      yield* Effect.promise(() => sending);
    }),
  );

  it.effect("rolls back rejected interaction mode picks", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const picking = h.commands.setInteractionMode.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, interactionMode: "plan" },
      });
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.interactionMode).toBe("plan");
      const pick = yield* Queue.take(h.requests);
      yield* Deferred.fail(pick.reply, new Error("Pick rejected"));
      expect((yield* Effect.promise(() => picking))._tag).toBe("Failure");
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.interactionMode).toBe("default");
    }),
  );

  it.effect("starts a subagent once when Start is pressed again after a lost answer", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const start = Effect.fnUntraced(function* (task: string, answer: Error | null) {
        const starting = h.commands.startSubagent.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId: THREAD_ID,
            task,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          },
        });
        const { command, reply } = yield* Queue.take(h.requests);
        yield* answer === null
          ? Deferred.succeed(reply, { sequence: 2 })
          : Deferred.fail(reply, answer);
        yield* Effect.promise(() => starting);
        return command.commandId;
      });
      const lost = new EnvironmentRpcUnavailableError({
        environmentId: ENVIRONMENT_ID,
        message: "Mac is not connected.",
      });
      const first = yield* start("Check the tests", lost);
      const other = yield* start("Write the docs", null);
      const again = yield* start("Check the tests", null);
      expect(other).not.toBe(first);
      expect(again).toBe(first);
      // Once the server has answered, yes or no, the same task is a new subagent.
      const refused = yield* start("Check the tests", new Error("Provider is off."));
      expect(refused).not.toBe(first);
      expect(yield* start("Check the tests", null)).not.toBe(refused);
    }),
  );
});
