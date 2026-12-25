import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as EffectWorker from "./EffectWorker.ts";
import { THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX } from "./NotificationMailbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  createScriptedThread,
  type LeadInput,
  makeScriptedAdapter,
  scaledClock,
  traceSelection,
} from "./testkit/LeadTrace.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const lead = ThreadId.make("thread:lead");

interface Lead {
  /** The next thing the model gets. */
  readonly next: Effect.Effect<Pick<LeadInput, "kind" | "text">>;
  /** What the model got that `next` has not returned. */
  readonly rest: Effect.Effect<ReadonlyArray<LeadInput>>;
  /** Lets the current turn go live. */
  readonly live: Effect.Effect<void>;
  /** Ends the current turn. */
  readonly end: Effect.Effect<void>;
  /** The current turn writes something, and the lead chat has recorded it. */
  readonly works: Effect.Effect<void>;
  readonly say: (text: string) => Effect.Effect<void>;
  /** Another chat answers a message this one sent. */
  readonly peerAnswers: (peer: string) => Effect.Effect<void>;
  readonly monitorReports: (id: string) => Effect.Effect<void>;
  /** Hands `name` to a subagent, which works until it `subagentReports`. */
  readonly delegate: (name: string) => Effect.Effect<void>;
  /** The subagent reports, and the lead chat has recorded it. */
  readonly subagentReports: (name: string) => Effect.Effect<void>;
  /** The lead's own agent picks what its next turns run on. */
  readonly picks: (modelSelection: ModelSelection) => Effect.Effect<void>;
  /** Stops the running turn while keeping its subagents alive. */
  readonly stopKeepingSubagents: Effect.Effect<void>;
  readonly projection: Effect.Effect<OrchestrationV2ThreadProjection>;
  readonly runs: Effect.Effect<ReadonlyArray<OrchestrationV2Run>>;
  readonly awaitRuns: (count: number, status: OrchestrationV2Run["status"]) => Effect.Effect<void>;
  /** Until this many queued messages wait for a turn of their own, not to join the current one. */
  readonly awaitPlainlyQueued: (count: number) => Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

/** A lead chat on the real orchestrator whose provider goes live and finishes only when told to. */
const withLead = (
  name: string,
  {
    opens,
    holdSteer,
    onSteerEntered,
    ...provider
  }: {
    readonly supportsActiveSteering?: boolean;
    readonly refusesSteers?: boolean;
    readonly stopsWhenAsked?: boolean;
    /** Holds back the chat's first session, whose abilities are unknown until then. */
    readonly opens?: Deferred.Deferred<void>;
    readonly holdSteer?: Deferred.Deferred<void>;
    readonly onSteerEntered?: Deferred.Deferred<void>;
  },
  body: (lead: Lead) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const inputs = yield* Queue.unbounded<LeadInput>();
    const lives = yield* Queue.unbounded<void>();
    const ends = yield* Queue.unbounded<void>();
    const writes = yield* Queue.unbounded<string>();
    let notes = 0;
    const working = new Map<string, Deferred.Deferred<void>>();
    const scripted = makeScriptedAdapter({
      ...provider,
      leadThreadId: lead,
      onInput: (input) => void Queue.offerUnsafe(inputs, input),
      beforeLive: (threadId) => (threadId === lead ? Queue.take(lives) : Effect.void),
      script: ({ threadId, text, write }) =>
        threadId === lead
          ? Queue.take(ends).pipe(
              Effect.raceFirst(Queue.take(writes).pipe(Effect.flatMap(write), Effect.forever)),
              Effect.as({ reply: "Noted." }),
            )
          : Deferred.await(working.get(text)!).pipe(Effect.as({ reply: `Report of ${text}` })),
    });
    const baseAdapter =
      opens === undefined
        ? scripted
        : {
            ...scripted,
            openSession: (input: Parameters<typeof scripted.openSession>[0]) =>
              Deferred.await(opens).pipe(Effect.andThen(scripted.openSession(input))),
          };
    const adapter =
      holdSteer === undefined
        ? baseAdapter
        : {
            ...baseAdapter,
            openSession: (input: Parameters<typeof baseAdapter.openSession>[0]) =>
              baseAdapter.openSession(input).pipe(
                Effect.map((opened) => ({
                  ...opened,
                  steerTurn: () =>
                    (onSteerEntered
                      ? Deferred.succeed(onSteerEntered, undefined)
                      : Effect.void
                    ).pipe(Effect.andThen(Deferred.await(holdSteer))),
                })),
              ),
          };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* createScriptedThread(lead, "Lead", cwd);
      const send = (
        id: string,
        text: string,
        extra: Pick<
          Extract<Parameters<typeof orchestrator.dispatch>[0], { type: "message.dispatch" }>,
          "createdBy" | "creationSource" | "dispatchMode" | "notification"
        >,
      ) =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:${id}`),
            threadId: lead,
            messageId: MessageId.make(id),
            text,
            attachments: [],
            ...extra,
          })
          .pipe(Effect.orDie, Effect.asVoid);
      const wake = (id: string, text: string, kind: "background_task" | "monitor") =>
        send(id, text, {
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
          notification: { source: { kind }, outcome: "completed", summary: text },
        });
      const projection = orchestrator.getThreadProjection(lead).pipe(Effect.orDie);
      const runs = Effect.map(projection, (chat) => chat.runs);
      yield* body({
        next: Queue.take(inputs).pipe(Effect.map(({ kind, text }) => ({ kind, text }))),
        rest: Queue.clear(inputs),
        live: Queue.offer(lives, undefined).pipe(Effect.asVoid),
        end: Queue.offer(ends, undefined).pipe(Effect.asVoid),
        works: Effect.gen(function* () {
          notes += 1;
          const text = `Note ${notes}`;
          yield* Queue.offer(writes, text);
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: lead,
              eventType: "turn-item.updated",
              afterSequence: 0,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" &&
                  event.payload.type === "assistant_message" &&
                  event.payload.text === text,
              ),
              Stream.runHead,
              Effect.orDie,
            );
        }),
        say: (text) =>
          send(`message:user:${text}`, text, {
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          }),
        peerAnswers: (peer) =>
          wake(
            `${THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX}${peer}`,
            `${peer} answered`,
            "background_task",
          ),
        monitorReports: (id) => wake(`message:monitor:${id}`, `${id} ended`, "monitor"),
        delegate: (name) =>
          Effect.gen(function* () {
            working.set(name, yield* Deferred.make<void>());
            const run = (yield* runs).at(-1)!;
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make(`command:delegate:${name}`),
              parentThreadId: lead,
              parentRunId: run.id,
              parentNodeId: run.rootNodeId!,
              task: name,
              modelSelection: traceSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
              createdBy: "agent",
              creationSource: "mcp",
            });
          }).pipe(Effect.orDie),
        subagentReports: (name) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(working.get(name)!, undefined);
            yield* orchestrator
              .streamStoredEventsFrom({
                threadId: lead,
                eventType: "subagent.updated",
                afterSequence: 0,
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "subagent.updated" &&
                    event.payload.prompt === name &&
                    event.payload.status === "completed",
                ),
                Stream.runHead,
              );
          }).pipe(Effect.orDie),
        picks: (modelSelection) =>
          orchestrator
            .dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("command:agent-pick"),
              threadId: lead,
              creationSource: "mcp",
              expectedSelection: traceSelection,
              modelSelection,
              notice: "Level changed by the agent",
            })
            .pipe(Effect.orDie, Effect.asVoid),
        stopKeepingSubagents: Effect.gen(function* () {
          const active = (yield* runs).find((run) =>
            ["preparing", "starting", "running"].includes(run.status),
          );
          if (active === undefined) return;
          yield* orchestrator
            .dispatch({
              type: "run.interrupt",
              commandId: CommandId.make(`command:stop:${active.id}`),
              threadId: lead,
              runId: active.id,
              holdQueue: true,
              keepHelpers: true,
            })
            .pipe(Effect.orDie);
        }),
        projection,
        runs,
        awaitRuns: (count, status) =>
          orchestrator
            .streamStoredEventsFrom({ threadId: lead, eventType: "run.updated", afterSequence: 0 })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === status,
              ),
              Stream.map(({ event }) => event.runId),
              Stream.changes,
              Stream.take(count),
              Stream.runDrain,
              Effect.orDie,
            ),
        awaitPlainlyQueued: (count) =>
          orchestrator.streamStoredEventsFrom({ threadId: lead, afterSequence: 0 }).pipe(
            Stream.filter(
              ({ event }) =>
                (event.type === "run.created" || event.type === "run.updated") &&
                event.payload.status === "queued" &&
                event.payload.steerWhenLiveRunId === undefined,
            ),
            Stream.take(count),
            Stream.runDrain,
            Effect.orDie,
          ),
        drain: worker.drain().pipe(Effect.asVoid, Effect.orDie),
      });
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name, runtimePolicyOverride: { cwd } },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runContinuationWorker: true },
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const steer = (text: string) => ({ kind: "steer" as const, text });
const turn = (text: string) => ({ kind: "turn" as const, text });

it.live("news that arrives while a turn starts joins it once it is live", () =>
  withLead("wake-joins-starting", {}, (chat) =>
    Effect.gen(function* () {
      yield* chat.say("Start.");
      assert.deepEqual(yield* chat.next, turn("Start."));
      yield* chat.peerAnswers("alpha");
      yield* chat.monitorReports("build");
      yield* chat.peerAnswers("beta");
      yield* chat.live;
      assert.deepEqual(yield* chat.next, steer("alpha answered"));
      assert.deepEqual(yield* chat.next, steer("build ended"));
      assert.deepEqual(yield* chat.next, steer("beta answered"));
      yield* chat.end;
      yield* chat.awaitRuns(1, "completed");
      yield* chat.drain;
      assert.isEmpty(yield* chat.rest);
      assert.deepEqual(
        (yield* chat.runs).map((run) => run.status),
        ["completed", "cancelled", "cancelled", "cancelled"],
      );
    }),
  ),
);

it.live("news queued behind /compact shares one turn", () =>
  withLead("wake-joins-after-compact", {}, (chat) =>
    Effect.gen(function* () {
      yield* chat.say("Start.");
      assert.deepEqual(yield* chat.next, turn("Start."));
      yield* chat.live;
      yield* chat.end;
      yield* chat.awaitRuns(1, "completed");
      yield* chat.say("/compact");
      assert.deepEqual(yield* chat.next, turn("/compact"));
      yield* chat.live;
      yield* chat.peerAnswers("alpha");
      yield* chat.monitorReports("build");
      yield* chat.peerAnswers("beta");
      yield* chat.end;
      assert.deepEqual(yield* chat.next, turn("alpha answered"));
      yield* chat.live;
      assert.deepEqual(yield* chat.next, steer("build ended"));
      assert.deepEqual(yield* chat.next, steer("beta answered"));
      yield* chat.end;
      yield* chat.awaitRuns(3, "completed");
      yield* chat.drain;
      assert.isEmpty(yield* chat.rest);
    }),
  ),
);

it.live("a result held for an idle lead joins the turn other news starts, once", () =>
  withLead("wake-brings-held-result", {}, (chat) =>
    Effect.gen(function* () {
      yield* chat.say("Start.");
      assert.deepEqual(yield* chat.next, turn("Start."));
      yield* chat.live;
      yield* chat.awaitRuns(1, "running");
      yield* chat.delegate("first task");
      yield* chat.delegate("second task");
      yield* chat.end;
      yield* chat.awaitRuns(1, "waiting");
      // The second task still works, so this waits for it instead of waking the lead.
      yield* chat.subagentReports("first task");
      yield* chat.peerAnswers("alpha");
      assert.deepEqual(yield* chat.next, turn("alpha answered"));
      yield* chat.live;
      const joined = yield* chat.next;
      assert.equal(joined.kind, "steer");
      assert.include(joined.text, "Report of first task");
      yield* chat.end;
      yield* chat.awaitRuns(2, "waiting");
      yield* chat.subagentReports("second task");
      const last = yield* chat.next;
      assert.equal(last.kind, "turn");
      assert.include(last.text, "Report of second task");
      assert.notInclude(last.text, "Report of first task");
      yield* chat.live;
      yield* chat.end;
      yield* chat.awaitRuns(1, "completed");
      yield* chat.drain;
      assert.isEmpty(yield* chat.rest);
    }),
  ),
);

// One long turn of merging would otherwise hold back every result that comes in meanwhile.
it.live("results that arrive while the lead works on an earlier one join that turn", () =>
  withLead("wake-joins-wake", {}, (chat) =>
    Effect.gen(function* () {
      const tasks = ["first task", "second task", "third task"];
      yield* chat.say("Start.");
      assert.deepEqual(yield* chat.next, turn("Start."));
      yield* chat.live;
      yield* chat.awaitRuns(1, "running");
      for (const task of tasks) yield* chat.delegate(task);
      yield* chat.end;
      yield* chat.awaitRuns(1, "waiting");
      yield* chat.subagentReports("first task");
      const wake = yield* chat.next;
      assert.equal(wake.kind, "turn");
      assert.include(wake.text, "Report of first task");
      yield* chat.live;
      // Nothing shows yet that the model read its wake, so this one waits until it does.
      yield* chat.subagentReports("second task");
      yield* chat.works;
      const second = yield* chat.next;
      assert.equal(second.kind, "steer");
      assert.include(second.text, "Report of second task");
      assert.notInclude(second.text, "Report of first task");
      yield* chat.subagentReports("third task");
      const third = yield* chat.next;
      assert.equal(third.kind, "steer");
      assert.include(third.text, "Report of third task");
      assert.notInclude(third.text, "Report of second task");
      yield* chat.end;
      yield* chat.awaitRuns(2, "completed");
      yield* chat.drain;
      assert.isEmpty(yield* chat.rest);
      const { subagents } = yield* chat.projection;
      assert.deepEqual(
        subagents.map((task) => task.completionDelivery?.state),
        ["acknowledged", "delivered", "delivered"],
      );
    }),
  ).pipe(Effect.updateService(Clock.Clock, scaledClock)),
);

// Offered one by one, each would take a turn of its own, and every turn reads the whole chat.
it.live("results a lead cannot take mid-turn share its next turn", () =>
  withLead("wake-shares-next", { supportsActiveSteering: false }, (chat) =>
    Effect.gen(function* () {
      yield* chat.say("Start.");
      assert.deepEqual(yield* chat.next, turn("Start."));
      yield* chat.live;
      yield* chat.awaitRuns(1, "running");
      for (const task of ["first task", "second task", "third task"]) yield* chat.delegate(task);
      yield* chat.end;
      yield* chat.awaitRuns(1, "waiting");
      yield* chat.subagentReports("first task");
      assert.include((yield* chat.next).text, "Report of first task");
      yield* chat.live;
      yield* chat.works;
      yield* chat.subagentReports("second task");
      yield* chat.subagentReports("third task");
      // The turn still owns its wake, so neither result was sent off on its own.
      assert.deepEqual(
        (yield* chat.projection).subagents.map((task) => task.completionDelivery?.state),
        ["claimed", "pending", "pending"],
      );
      yield* chat.end;
      const wake = yield* chat.next;
      assert.equal(wake.kind, "turn");
      assert.include(wake.text, "Report of second task");
      assert.include(wake.text, "Report of third task");
      yield* chat.live;
      yield* chat.end;
      yield* chat.awaitRuns(3, "completed");
      yield* chat.drain;
      assert.isEmpty(yield* chat.rest);
    }),
  ).pipe(Effect.updateService(Clock.Clock, scaledClock)),
);

// Antigravity takes no input mid-turn, so news must still arrive there, once, after the turn.
it.live.each([
  ["has no steering", { supportsActiveSteering: false }],
  ["refuses every steer", { refusesSteers: true }],
] as const)("news gets a turn of its own when the provider %s", ([name, provider]) =>
  withLead(`wake-queues-${name.replaceAll(" ", "-")}`, provider, (chat) =>
    Effect.gen(function* () {
      yield* chat.say("Start.");
      assert.deepEqual(yield* chat.next, turn("Start."));
      yield* chat.peerAnswers("alpha");
      yield* chat.monitorReports("build");
      const got: Array<unknown> = [];
      for (let index = 0; index < 2; index++) {
        yield* chat.live;
        yield* chat.end;
        got.push(yield* chat.next);
      }
      yield* chat.live;
      yield* chat.end;
      yield* chat.awaitRuns(3, "completed");
      yield* chat.drain;
      assert.sameDeepMembers(got, [turn("alpha answered"), turn("build ended")]);
      assert.isEmpty(yield* chat.rest);
    }),
  ),
);

it.live.each(["its turn is starting", "its first session is still opening"])(
  "news queued while %s follows the agent's next pick where the provider has no steering",
  (moment) =>
    Effect.gen(function* () {
      const opens = yield* Deferred.make<void>();
      const beforeSession = moment === "its first session is still opening";
      yield* withLead(
        beforeSession ? "wake-before-session" : "wake-follows-pick",
        { supportsActiveSteering: false, ...(beforeSession ? { opens } : {}) },
        (chat) =>
          Effect.gen(function* () {
            const picked: ModelSelection = {
              ...traceSelection,
              options: [{ id: "reasoningEffort", value: "high" }],
            };
            yield* chat.say("Start.");
            if (beforeSession) {
              yield* chat.peerAnswers("alpha");
              yield* Deferred.succeed(opens, undefined);
            }
            assert.deepEqual(yield* chat.next, turn("Start."));
            if (!beforeSession) yield* chat.peerAnswers("alpha");
            yield* chat.live;
            yield* chat.awaitRuns(1, "running");
            yield* chat.awaitPlainlyQueued(1);
            yield* chat.picks(picked);
            yield* chat.end;
            assert.deepEqual(yield* chat.next, turn("alpha answered"));
            yield* chat.live;
            yield* chat.end;
            yield* chat.awaitRuns(2, "completed");
            yield* chat.drain;
            assert.deepEqual(
              (yield* chat.runs).map((run) => run.modelSelection),
              [traceSelection, picked],
            );
          }),
      );
    }),
);

it.live(
  "stopping a wake turn while keeping subagents releases an unaccepted joined steer so later siblings still wake",
  () =>
    Effect.gen(function* () {
      const holdSteer = yield* Deferred.make<void>();
      const onSteerEntered = yield* Deferred.make<void>();
      yield* withLead(
        "stop-releases-joined-steer",
        { stopsWhenAsked: true, holdSteer, onSteerEntered },
        (chat) =>
          Effect.gen(function* () {
            yield* chat.say("Start.");
            assert.deepEqual(yield* chat.next, turn("Start."));
            yield* chat.live;
            yield* chat.awaitRuns(1, "running");
            for (const task of ["first task", "second task", "third task"]) {
              yield* chat.delegate(task);
            }
            yield* chat.end;
            yield* chat.awaitRuns(1, "waiting");

            yield* chat.subagentReports("first task");
            const wake1 = yield* chat.next;
            assert.equal(wake1.kind, "turn");
            assert.include(wake1.text, "Report of first task");
            yield* chat.live;
            yield* chat.works;

            yield* chat.subagentReports("second task");
            yield* Deferred.await(onSteerEntered);
            yield* chat.stopKeepingSubagents;
            yield* chat.awaitRuns(1, "interrupted");
            yield* Deferred.succeed(holdSteer, undefined);

            // A later sibling must still wake the lead; Stop must not leave the cohort deadlocked.
            yield* chat.subagentReports("third task");
            const wake3 = yield* chat.next;
            assert.equal(wake3.kind, "turn");
            assert.include(wake3.text, "Report of third task");
            yield* chat.live;
            yield* chat.end;
            yield* chat.awaitRuns(2, "completed");
            const { subagents } = yield* chat.projection;
            assert.deepEqual(
              subagents.map((task) => task.completionDelivery?.state),
              ["acknowledged", "delivered", "acknowledged"],
            );
          }),
      );
    }).pipe(Effect.updateService(Clock.Clock, scaledClock)),
);
