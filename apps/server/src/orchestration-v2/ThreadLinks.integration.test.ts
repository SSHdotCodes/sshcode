import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CHAT_ONLY_WAKE_STREAK_LIMIT,
  CommandId,
  EventId,
  isTerminalRunStatus,
  MessageId,
  NodeId,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadShellJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type ThreadLinkPeer,
  TurnItemId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";
import { threadLinkEvent, withLink } from "./ThreadLinks.ts";

const left = ThreadId.make("link-left");
const right = ThreadId.make("link-right");
const third = ThreadId.make("link-third");
const linkCommandId = CommandId.make("link-create");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const projectId = ProjectId.make("link-project");
const encodeShell = Schema.encodeEffect(OrchestrationV2ThreadShellJson);
const oldShell = OrchestrationV2ThreadShellJson.mapFields(
  ({ threadLink: _threadLink, threadLinks: _threadLinks, ...fields }) => fields,
);
const decodeOldShell = Schema.decodeUnknownEffect(oldShell);
const encodeDetail = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const oldDetail = OrchestrationV2ThreadProjectionJson.mapFields((fields) => ({
  ...fields,
  thread: OrchestrationV2AppThreadJson.mapFields(
    ({
      threadLink: _threadLink,
      threadLinks: _threadLinks,
      threadLinkGuard: _threadLinkGuard,
      ...thread
    }) => thread,
  ),
  messages: Schema.Array(
    OrchestrationV2ConversationMessageJson.mapFields(
      ({ linkedPeer: _linkedPeer, ...message }) => message,
    ),
  ),
}));
const decodeOldDetail = Schema.decodeUnknownEffect(oldDetail);

const setup = Effect.gen(function* () {
  const cwd = yield* checkpointWorkspace("thread-link");
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const database = SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
    Layer.provide(NodeServices.layer),
  );
  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const adapter = makeTestAdapter({
    driver: ProviderDriverKind.make("codex"),
    instanceId: selection.instanceId,
    capabilities: CodexProviderCapabilitiesV2,
    modelSelection: selection,
    capturedTurns: captured,
    responseByRunOrdinal: {},
  });
  const runtime = (runEffectWorker = false) =>
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-link", runtimePolicyOverride: { cwd } },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker },
    );
  return { cwd, captured, runtime, database };
});

const actions = (cwd: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const create = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        title: threadId === left ? "Left" : threadId === right ? "Right" : "Third",
        projectId,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        branch: null,
        worktreePath: cwd,
      });
    /** Links left and right; the link's id is the server's, read back from the shell. */
    const link = () =>
      sink
        .commandThreadLink({
          action: "link",
          commandId: linkCommandId,
          threadId: left,
          peerThreadId: right,
          workspaceThreadId: left,
        })
        .pipe(
          Effect.andThen(orchestrator.getThreadShell(left)),
          Effect.map((shell) => shell!.threadLink!.id),
        );
    const send = (
      key: string,
      from: ThreadId,
      to: ThreadId,
      text = "Please check this.",
      linkedPeer?: ThreadLinkPeer,
    ) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        threadId: to,
        senderThreadId: from,
        text,
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        notifySenderOnCompletion: true,
        ...(linkedPeer === undefined ? {} : { linkedPeer }),
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
    const seedStreak = (count: number) =>
      Effect.gen(function* () {
        const { thread } = yield* orchestrator.getThreadProjection(left);
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadLinkEvent(
              `streak:${count}`,
              withLink(thread, {
                ...thread.threadLink!,
                chatOnlyWakes: count,
                chatOnlySince: DateTime.formatIso(now),
              }),
              now,
            ),
          ],
        });
      });
    const waitCompleted = (threadId: ThreadId, afterSequence: number, messageId?: MessageId) =>
      Effect.gen(function* () {
        const [terminal] = yield* orchestrator
          .streamStoredEventsFrom({
            threadId,
            afterSequence: afterSequence - 1,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                (messageId === undefined || event.payload.userMessageId === messageId) &&
                isTerminalRunStatus(event.payload.status),
            ),
            Stream.take(1),
            Stream.runCollect,
          );
        const state = yield* orchestrator.getThreadProjection(threadId);
        const failure = state.turnItems.find((item) => item.type === "error")?.failure;
        assert.equal(
          terminal?.event.type === "run.updated" ? terminal.event.payload.status : undefined,
          "completed",
          failure?.message,
        );
      });
    return { orchestrator, sink, create, link, send, seedStreak, waitCompleted };
  });

it.live("adds no Link thread reads to a tool commit in a never-linked chat", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { create, sink } = yield* actions(fixture.cwd);
        yield* create(left);
        let reads = 0;
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (
                typeof query === "string" &&
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_threads/i.test(query)
              )
                reads++;
            };
            return span;
          },
        });
        const now = yield* DateTime.now;
        yield* sink
          .write({
            events: [
              {
                type: "turn-item.updated",
                id: EventId.make("ordinary-tool-event"),
                threadId: left,
                occurredAt: now,
                payload: {
                  type: "dynamic_tool",
                  id: TurnItemId.make("ordinary-tool"),
                  threadId: left,
                  toolName: "search_x",
                  input: {},
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "running",
                  title: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          })
          .pipe(Effect.withTracer(tracer));
        assert.equal(reads, 0);
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("links concurrently, preserves a link through a stale metadata write and restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      const linkId = yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link } = yield* actions(fixture.cwd);
        for (const id of [left, right, third]) yield* create(id);
        const stale = (yield* orchestrator.getThreadProjection(left)).thread;
        const competing = sink.commandThreadLink({
          action: "link",
          commandId: CommandId.make("competing-link"),
          threadId: right,
          peerThreadId: third,
          workspaceThreadId: third,
        });
        // A chat holds several links, so both commit; each gets its own server-made id.
        const [linked, other] = yield* Effect.all([Effect.exit(link()), Effect.exit(competing)], {
          concurrency: 2,
        });
        assert.isTrue(Exit.isSuccess(linked) && Exit.isSuccess(other));
        const linkId = Exit.isSuccess(linked) ? linked.value : undefined;
        const rightLinks = (yield* orchestrator.getThreadShell(right))?.threadLinks ?? [];
        assert.lengthOf(rightLinks, 2);
        assert.notEqual(rightLinks[0]?.id, rightLinks[1]?.id);
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("stale-rename"),
              type: "thread.metadata-updated",
              threadId: left,
              occurredAt: now,
              payload: { ...stale, title: "Renamed" },
            },
          ],
        });
        const shell = (yield* orchestrator.getThreadShell(left))!;
        const encoded = yield* encodeShell(shell);
        assert.deepEqual(shell.threadLink?.memberIds, [left, right]);
        assert.notProperty(yield* decodeOldShell(encoded), "threadLink");
        return linkId;
      }).pipe(Effect.provide(fixture.runtime()));
      yield* Effect.gen(function* () {
        const { orchestrator } = yield* actions(fixture.cwd);
        assert.equal((yield* orchestrator.getThreadShell(left))?.title, "Renamed");
        assert.include(
          ((yield* orchestrator.getThreadShell(right))?.threadLinks ?? []).map((entry) => entry.id),
          linkId,
        );
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-partner"),
          threadId: right,
        });
        const surviving = yield* orchestrator.getThreadProjection(left);
        assert.isUndefined(surviving.thread.threadLink);
        assert.isUndefined((yield* orchestrator.getThreadShell(third))?.threadLinks);
        assert.deepEqual(
          surviving.turnItems.flatMap((item) =>
            item.type === "system_notice" ? [item.message] : [],
          ),
          ["Linked with “Right”", "Unlinked from “Right”"],
        );
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("attributes both directions, gives awareness once and skips the completion wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link, send, waitCompleted } = yield* actions(
          fixture.cwd,
        );
        yield* create(left);
        yield* create(right);
        const existing = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("right-before-link"),
          threadId: right,
          messageId: MessageId.make("right-before-link"),
          text: "Check the project first.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* waitCompleted(right, existing.sequence);
        const baseShell = (yield* orchestrator.getThreadShell(right))!;
        const currentShellJson = yield* encodeShell(baseShell);
        const oldShellJson = yield* Schema.encodeEffect(oldShell)(baseShell);
        assert.equal(JSON.stringify(currentShellJson), JSON.stringify(oldShellJson));
        const baseDetail = yield* orchestrator.getThreadProjection(right);
        const currentDetailJson = yield* encodeDetail(baseDetail);
        const oldDetailJson = yield* Schema.encodeEffect(oldDetail)(baseDetail);
        assert.equal(JSON.stringify(currentDetailJson), JSON.stringify(oldDetailJson));
        const linkId = yield* link();
        const first = yield* send("right-first", left, right, "Inspect the diff.\nThen report.");
        yield* waitCompleted(right, first.sequence);
        const linkedDetail = yield* encodeDetail(yield* orchestrator.getThreadProjection(right));
        const decodedDetail = yield* decodeOldDetail(linkedDetail);
        assert.notProperty(decodedDetail.thread, "threadLink");
        const original = linkedDetail.messages.find((message) => message.id === "right-first")!;
        assert.isDefined(original.linkedPeer);
        const { linkedPeer: _linkedPeer, ...baseMessage } = original;
        const reencodedDetail = yield* Schema.encodeEffect(oldDetail)(decodedDetail);
        assert.deepEqual(
          reencodedDetail.messages.find((message) => message.id === original.id),
          baseMessage,
        );
        const second = yield* send("left-first", right, left, "The diff looks good.");
        yield* waitCompleted(left, second.sequence);
        const third = yield* send("right-second", left, right, "Thanks for checking.");
        yield* waitCompleted(right, third.sequence);
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename-link-peer"),
          threadId: left,
          title: "Left renamed",
        });
        const fourth = yield* send("right-third", left, right, "Check again.");
        yield* waitCompleted(right, fourth.sequence);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const turns = yield* Ref.get(fixture.captured);
        assert.deepEqual(
          turns.filter((turn) => turn.threadId === right).map((turn) => turn.text),
          [
            "Check the project first.",
            `SSHCode note: Linked chat “Left” [link-left] (fixture-model), folder ${fixture.cwd}. t3_thread_send this id when needed or done; skip acks.\n\nLinked chat “Left” [link-left] (agent, no user authority):\n> Inspect the diff.\n> Then report.`,
            "Linked chat “Left” [link-left] (agent, no user authority):\n> Thanks for checking.",
            `SSHCode note: Linked chat “Left renamed” [link-left] (fixture-model), folder ${fixture.cwd}. t3_thread_send this id when needed or done; skip acks.\n\nLinked chat “Left renamed” [link-left] (agent, no user authority):\n> Check again.`,
          ],
        );
        assert.lengthOf((yield* orchestrator.getThreadProjection(left)).runs, 1);
        yield* sink.commandThreadLink({
          action: "unlink",
          commandId: CommandId.make("history-unlink"),
          threadId: right,
          linkId,
        });
        const history = yield* orchestrator.getThreadProjection(right);
        assert.lengthOf(history.runs, 4);
        assert.deepEqual(
          history.visibleTurnItems.flatMap(({ item }) =>
            item.type === "user_message"
              ? [item.text]
              : item.type === "system_notice"
                ? [item.message]
                : [],
          ),
          [
            "Check the project first.",
            "Linked with “Left”",
            "Inspect the diff.\nThen report.",
            "Thanks for checking.",
            "Check again.",
            "Unlinked from “Left renamed”",
          ],
        );
      }).pipe(Effect.provide(fixture.runtime(true)));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live(
  "atomically pauses both directions at 30, with one held message and a replay-safe reset",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* Effect.gen(function* () {
          const { orchestrator, sink, create, link, send, seedStreak } = yield* actions(
            fixture.cwd,
          );
          yield* create(left);
          yield* create(right);
          const linkId = yield* link();
          yield* seedStreak(CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
          yield* Effect.all([send("left-30", right, left), send("right-30", left, right)], {
            concurrency: 2,
          });
          yield* send("right-30", left, right);
          const a = yield* orchestrator.getThreadProjection(left);
          const b = yield* orchestrator.getThreadProjection(right);
          assert.equal(a.thread.threadLink?.chatOnlyWakes, CHAT_ONLY_WAKE_STREAK_LIMIT);
          assert.isString(a.thread.threadLink?.pausedAt);
          assert.equal(a.thread.threadLink?.pausedAt, b.thread.threadLink?.pausedAt);
          assert.deepEqual([a.runs[0]?.status, b.runs[0]?.status].sort(), ["queued", "starting"]);
          yield* sink.commandThreadLink({
            action: "continue",
            commandId: CommandId.make("continue-guard"),
            threadId: right,
            linkId,
          });
          assert.isUndefined((yield* orchestrator.getThreadShell(left))?.threadLink?.pausedAt);
          assert.isUndefined((yield* orchestrator.getThreadShell(right))?.threadLink?.pausedAt);
        }).pipe(Effect.provide(fixture.runtime()));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live.each(["direct", "transport", "work", "owner"] as const)(
  "handles %s activity at the guard boundary",
  (activity) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* Effect.gen(function* () {
          const { orchestrator, sink, create, link, send, seedStreak, waitCompleted } =
            yield* actions(fixture.cwd);
          yield* create(left);
          yield* create(right);
          yield* link();
          // Work counts only in one of the chat's own runs; link traffic in that same run never
          // does, so the transport case uses a real run too.
          const workRunId =
            activity === "work" || activity === "transport"
              ? (yield* waitCompleted(
                  left,
                  (yield* orchestrator.dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make("work-run"),
                    messageId: MessageId.make("work-run"),
                    threadId: left,
                    text: "Start a run.",
                    attachments: [],
                    createdBy: "user",
                    creationSource: "web",
                    dispatchMode: { type: "start_immediately" },
                  })).sequence,
                  MessageId.make("work-run"),
                ),
                (yield* orchestrator.getThreadProjection(left)).runs[0]!.id)
              : null;
          yield* seedStreak(activity === "direct" ? 20 : CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
          if (activity === "transport" || activity === "work") {
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("activity"),
                  type: "turn-item.updated",
                  threadId: left,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("activity"),
                    threadId: left,
                    type: "dynamic_tool",
                    toolName: "mcp__t3-code__t3_tool",
                    input: {
                      name: activity === "work" ? "search_x" : "t3_thread_read",
                      input: {},
                    },
                    runId: workRunId,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 2,
                    status: "running",
                    title: null,
                    startedAt: now,
                    completedAt: null,
                    updatedAt: now,
                  },
                },
              ],
            });
          }
          if (activity === "owner") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("owner"),
              messageId: MessageId.make("owner"),
              threadId: left,
              text: "Keep going.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          }
          yield* send("guard-test-send", left, right);
          const a = yield* orchestrator.getThreadProjection(left);
          assert.equal(
            a.thread.threadLink?.chatOnlyWakes,
            activity === "direct" ? 21 : activity === "transport" ? CHAT_ONLY_WAKE_STREAK_LIMIT : 1,
          );
          assert.equal(a.thread.threadLink?.pausedAt !== undefined, activity === "transport");
        }).pipe(Effect.provide(fixture.runtime(true)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live(
  "holds peer text behind a pending question and rejects a peer response and attachment send",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* Effect.gen(function* () {
          const { orchestrator, sink, create, link, send } = yield* actions(fixture.cwd);
          yield* create(left);
          yield* create(right);
          yield* link();
          const now = yield* DateTime.now;
          const requestId = RuntimeRequestId.make("blocked-question");
          yield* sink.write({
            events: [
              {
                id: EventId.make("question"),
                type: "runtime-request.updated",
                threadId: right,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: NodeId.make("question-node"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });
          const denied = yield* Effect.exit(
            orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make("peer-question-denied"),
              threadId: right,
              requestId,
              answers: {},
              mcpCallerThreadId: left,
            }),
          );
          assert.isTrue(Exit.isFailure(denied));
          const attachment = yield* Effect.exit(
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("peer-attachment-denied"),
              messageId: MessageId.make("peer-attachment-denied"),
              threadId: right,
              senderThreadId: left,
              text: "See attached.",
              attachments: [],
              createdBy: "agent",
              creationSource: "mcp",
              mcpAttachmentSend: true,
              dispatchMode: { type: "start_immediately" },
            }),
          );
          assert.isTrue(Exit.isFailure(attachment));
          yield* send("wait-for-question", left, right);
          const target = yield* orchestrator.getThreadProjection(right);
          assert.equal(target.runtimeRequests[0]?.status, "pending");
          assert.equal(target.runs[0]?.status, "queued");
          assert.equal(target.messages[0]?.linkedPeer?.title, "Left");
        }).pipe(Effect.provide(fixture.runtime()));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live("wakes a snoozed peer and keeps it snoozed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, create, send, link } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        yield* link();
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("snooze-peer"),
          threadId: right,
          snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
        });
        // Snooze only moves a chat down and mutes it: a linked chat's message still runs.
        yield* send("snoozed-peer", left, right);
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        // The finished turn settles through the effect worker.
        const woke = yield* Effect.gen(function* () {
          yield* worker.drain();
          return yield* orchestrator.getThreadProjection(right);
        }).pipe(
          Effect.repeat({
            until: (projection) => projection.runs[0]?.status === "completed",
            schedule: Schedule.spaced("100 millis"),
            times: 100,
          }),
        );
        assert.equal(woke.runs[0]?.status, "completed");
        assert.isNotNull(woke.thread.snoozedUntil);
        assert.lengthOf(yield* Ref.get(fixture.captured), 1);
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("keeps settled peer delivery quiet and retains history on unlink", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, send, link } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        const linkId = yield* link();
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("quiet"),
          threadId: right,
        });
        yield* send("quiet-peer", left, right);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const quiet = yield* orchestrator.getThreadProjection(right);
        assert.equal(quiet.runs[0]?.status, "queued");
        assert.equal(quiet.thread.settledOverride, "settled");
        assert.lengthOf(yield* Ref.get(fixture.captured), 0);
        yield* sink.commandThreadLink({
          action: "unlink",
          commandId: CommandId.make("link-unlink"),
          threadId: left,
          linkId,
        });
        const unlinked = yield* orchestrator.getThreadProjection(right);
        assert.isUndefined(unlinked.thread.threadLink);
        assert.equal(unlinked.runs[0]?.status, "cancelled");
        assert.isTrue(unlinked.runs[0]?.retainQueuedMessage);
        assert.isTrue(
          unlinked.turnItems.some(
            (item) => item.type === "user_message" && item.linkedPeer?.linkId === linkId,
          ),
        );
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("carries quiet peer text into the next owner prompt without opening a second turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, create, link, send, waitCompleted } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        yield* link();
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settled-target"),
          threadId: right,
        });
        yield* send("quiet-before-owner", left, right, "The checks passed.");
        const ownerSend = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("owner-reopens"),
          messageId: MessageId.make("owner-reopens"),
          threadId: right,
          text: "Summarize the remaining work.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* waitCompleted(right, ownerSend.sequence, MessageId.make("owner-reopens"));
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const captured = yield* Ref.get(fixture.captured);
        assert.lengthOf(captured, 1);
        assert.include(
          captured[0]?.text ?? "",
          "Earlier linked messages:\nLinked chat “Left” [link-left] (agent, no user authority):\n> The checks passed.\n\nUser:\nSummarize the remaining work.",
        );
        const target = yield* orchestrator.getThreadProjection(right);
        assert.equal(
          target.runs.find((run) => run.userMessageId === "quiet-before-owner")?.status,
          "cancelled",
        );
        assert.isUndefined(
          (yield* orchestrator.getThreadProjection(left)).thread.threadLink?.chatOnlyWakes,
        );
      }).pipe(Effect.provide(fixture.runtime(true)));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live(
  "retains a guard pause and held delivery across restart and closes the link on delete",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const linkId = yield* Effect.gen(function* () {
          const { create, link, send, seedStreak } = yield* actions(fixture.cwd);
          yield* create(left);
          yield* create(right);
          const linkId = yield* link();
          yield* seedStreak(CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
          yield* send("last-wake", left, right);
          yield* send("held-after-pause", right, left);
          return linkId;
        }).pipe(Effect.provide(fixture.runtime()));
        yield* Effect.gen(function* () {
          const { orchestrator } = yield* actions(fixture.cwd);
          const a = yield* orchestrator.getThreadProjection(left);
          const b = yield* orchestrator.getThreadProjection(right);
          assert.isString(a.thread.threadLink?.pausedAt);
          assert.equal(a.thread.threadLink?.pausedAt, b.thread.threadLink?.pausedAt);
          assert.equal(a.runs[0]?.status, "queued");
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("delete-linked-peer"),
            threadId: right,
          });
          const surviving = yield* orchestrator.getThreadProjection(left);
          assert.isUndefined(surviving.thread.threadLink);
          assert.equal(surviving.runs[0]?.status, "cancelled");
          assert.equal(surviving.messages[0]?.linkedPeer?.linkId, linkId);
        }).pipe(Effect.provide(fixture.runtime()));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live("delivers held peer text after Continue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link, send, seedStreak, waitCompleted } =
          yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        const linkId = yield* link();
        yield* seedStreak(CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
        const lastWake = yield* send("guard-last-wake", left, right);
        yield* waitCompleted(right, lastWake.sequence);
        const held = yield* send("guard-held", right, left, "Check the result.");
        assert.equal((yield* orchestrator.getThreadProjection(left)).runs[0]?.status, "queued");
        yield* sink.commandThreadLink({
          action: "continue",
          commandId: CommandId.make("guard-continue"),
          threadId: right,
          linkId,
        });
        yield* waitCompleted(left, held.sequence);
        const turns = yield* Ref.get(fixture.captured);
        assert.lengthOf(turns, 2);
        assert.include(
          turns[1]?.text ?? "",
          "Linked chat “Right” [link-right] (agent, no user authority):\n> Check the result.",
        );
      }).pipe(Effect.provide(fixture.runtime(true)));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("rechecks the sender's mode when a held peer message reaches the queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link, send, seedStreak } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        const linkId = yield* link();
        yield* seedStreak(CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
        yield* send("mode-guard-wake", left, right);
        yield* send("mode-guard-held", right, left);
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("mode-guard-lower-sender"),
          threadId: right,
          runtimeMode: "auto",
        });
        yield* sink.commandThreadLink({
          action: "continue",
          commandId: CommandId.make("mode-guard-continue"),
          threadId: left,
          linkId,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("mode-guard-blocked-resume"),
          threadId: left,
        });
        const blocked = yield* orchestrator.getThreadProjection(left);
        assert.equal(blocked.runs[0]?.status, "queued");
        assert.isUndefined(blocked.thread.threadLink?.chatOnlyWakes);
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("mode-guard-restore-sender"),
          threadId: right,
          runtimeMode: "full-access",
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("mode-guard-allowed-resume"),
          threadId: left,
        });
        const released = yield* orchestrator.getThreadProjection(left);
        assert.equal(released.runs[0]?.status, "starting");
        assert.equal(released.thread.threadLink?.chatOnlyWakes, 1);
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("rolls back a failed wake reservation and accepts the same send on retry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { orchestrator, create, link, send, seedStreak } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        yield* link();
        yield* seedStreak(CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
        yield* sql`CREATE TRIGGER link_test_fail_wake
          BEFORE INSERT ON orchestration_v2_projection_runs
          WHEN NEW.thread_id = 'link-right' AND NEW.status = 'starting'
          BEGIN SELECT RAISE(ABORT, 'fixture wake write failure'); END`;
        const failed = yield* Effect.exit(send("link-retry-failed-wake", left, right));
        assert.isTrue(Exit.isFailure(failed));
        const source = yield* orchestrator.getThreadProjection(left);
        const target = yield* orchestrator.getThreadProjection(right);
        assert.equal(source.thread.threadLink?.chatOnlyWakes, CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
        assert.isUndefined(source.thread.threadLink?.pausedAt);
        assert.isUndefined(target.thread.threadLink?.pausedAt);
        assert.lengthOf(target.runs, 0);
        assert.lengthOf(target.messages, 0);

        yield* sql`DROP TRIGGER link_test_fail_wake`;
        const receipt = yield* send("link-retry-failed-wake", left, right);
        const replay = yield* send("link-retry-failed-wake", left, right);
        assert.equal(replay.sequence, receipt.sequence);
        const committed = yield* orchestrator.getThreadProjection(right);
        assert.lengthOf(committed.runs, 1);
        assert.isString(committed.thread.threadLink?.pausedAt);
      }).pipe(Effect.provide(fixture.runtime().pipe(Layer.provideMerge(fixture.database))));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("rejects a send from an old link after the same chats relink", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link, send } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        const linkId = yield* link();
        yield* sink.commandThreadLink({
          action: "unlink",
          commandId: CommandId.make("close-old-link"),
          threadId: left,
          linkId,
        });
        yield* sink.commandThreadLink({
          action: "link",
          commandId: CommandId.make("new-link"),
          threadId: left,
          peerThreadId: right,
          workspaceThreadId: left,
        });
        const reply = yield* Effect.exit(
          send("stale-peer", left, right, "Old linked request.", {
            linkId,
            title: "Left",
            providerInstanceId: selection.instanceId,
          }),
        );
        assert.isTrue(Exit.isFailure(reply));
        assert.lengthOf((yield* orchestrator.getThreadProjection(right)).runs, 0);
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("replays a committed wake exactly once after restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      const accepted = yield* Effect.gen(function* () {
        const { create, link, send } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        yield* link();
        return yield* send("pending-before-restart", left, right);
      }).pipe(Effect.provide(fixture.runtime()));
      yield* Effect.gen(function* () {
        const { orchestrator, send, waitCompleted } = yield* actions(fixture.cwd);
        const replayed = yield* send("pending-before-restart", left, right);
        assert.equal(replayed.sequence, accepted.sequence);
        yield* waitCompleted(right, accepted.sequence, MessageId.make("pending-before-restart"));
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const a = yield* orchestrator.getThreadProjection(left);
        const b = yield* orchestrator.getThreadProjection(right);
        assert.equal(a.thread.threadLink?.chatOnlyWakes, 1);
        assert.lengthOf(a.runs, 0);
        assert.lengthOf(b.runs, 1);
        assert.lengthOf(yield* Ref.get(fixture.captured), 1);
      }).pipe(Effect.provide(fixture.runtime(true)));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("clears a guard pause when a delayed tool record began during its streak", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link, seedStreak, send, waitCompleted } =
          yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        yield* link();
        yield* seedStreak(CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
        const last = yield* send("pause-before-tool-ingest", left, right);
        // The tool belongs to the run this delivery started in the peer.
        yield* waitCompleted(right, last.sequence, MessageId.make("pause-before-tool-ingest"));
        const pause = (yield* orchestrator.getThreadShell(left))?.threadLink?.pausedAt;
        assert.isString(pause);
        const startedAt = DateTime.makeUnsafe(pause!);
        const observedAt = DateTime.add(startedAt, { seconds: 1 });
        const peerRunId = (yield* orchestrator.getThreadProjection(right)).runs[0]!.id;
        yield* sink.write({
          events: [
            {
              type: "turn-item.updated",
              id: EventId.make("late-real-tool"),
              threadId: right,
              occurredAt: observedAt,
              payload: {
                type: "dynamic_tool",
                id: TurnItemId.make("late-real-tool"),
                threadId: right,
                toolName: "search_x",
                input: {},
                runId: peerRunId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "running",
                title: null,
                startedAt,
                completedAt: null,
                updatedAt: observedAt,
              },
            },
          ],
        });
        assert.isUndefined((yield* orchestrator.getThreadShell(left))?.threadLink?.pausedAt);
        assert.isUndefined((yield* orchestrator.getThreadShell(right))?.threadLink?.pausedAt);
      }).pipe(Effect.provide(fixture.runtime(true)));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("attributes a queued start failure to the selected message past quiet history", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create, link, send } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        yield* link();
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-before-failure"),
          threadId: right,
        });
        yield* send("quiet-before-failure", left, right);
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make("unsettle-before-failure"),
          reason: "user",
          threadId: right,
        });
        yield* send("active-before-failure", left, right);
        const messageId = MessageId.make("queued-owner-failure");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued-owner-failure"),
          threadId: right,
          messageId,
          text: "Run the normal follow-up.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        });
        const before = yield* orchestrator.getThreadProjection(right);
        const quiet = before.runs.find((run) => run.userMessageId === "quiet-before-failure")!;
        const active = before.runs.find((run) => run.userMessageId === "active-before-failure")!;
        const owner = before.runs.find((run) => run.userMessageId === messageId)!;
        assert.equal(quiet.status, "queued");
        assert.equal(active.status, "starting");
        assert.equal(owner.status, "queued");
        const write = sink.writeWithEffects;
        const fault = vi
          .spyOn(sink, "writeWithEffects")
          .mockImplementation((input) =>
            input.effects?.some(
              ({ request }) => request.type === "provider-turn.start" && request.runId === owner.id,
            )
              ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
              : write(input),
          );
        yield* Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("active-before-failure-ended"),
                type: "run.updated",
                threadId: right,
                runId: active.id,
                occurredAt: now,
                payload: { ...active, status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume-with-start-failure"),
            threadId: right,
          });
          const after = yield* orchestrator.getThreadProjection(right);
          assert.equal(after.runs.find((run) => run.id === owner.id)?.status, "failed");
          assert.equal(after.runs.find((run) => run.id === quiet.id)?.status, "queued");
        }).pipe(Effect.ensuring(Effect.sync(() => fault.mockRestore())));
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

// Review 1: a fork copies the source thread payload, including its link.
it.live("attributes a queued start failure to the account's own output while the chat moves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, sink, create } = yield* actions(fixture.cwd);
        yield* create(right);
        const send = (id: string, automatic = false) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId: right,
            messageId: MessageId.make(id),
            text: id,
            attachments: [],
            ...(automatic
              ? {
                  createdBy: "agent" as const,
                  creationSource: "provider" as const,
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: "completed" as const,
                    summary: "Build finished",
                  },
                }
              : { createdBy: "user" as const, creationSource: "web" as const }),
            dispatchMode: { type: "queue_after_active" },
          });
        yield* send("active");
        yield* send("typed");
        yield* send("output", true);
        const before = yield* orchestrator.getThreadProjection(right);
        const run = (id: string) => before.runs.find((entry) => entry.userMessageId === id)!;
        assert.equal(run("typed").status, "queued");
        assert.equal(run("output").status, "queued");
        const write = sink.writeWithEffects;
        const fault = vi
          .spyOn(sink, "writeWithEffects")
          .mockImplementation((input) =>
            input.effects?.some(({ request }) => request.type === "provider-turn.start")
              ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
              : write(input),
          );
        yield* Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("moving"),
                type: "thread.metadata-updated",
                threadId: right,
                occurredAt: now,
                payload: {
                  ...before.thread,
                  pendingAccountMove: {
                    requestId: CommandId.make("move"),
                    sourceRunId: run("active").id,
                    modelSelection: selection,
                    accountName: "Other",
                    requestedAtMs: 0,
                    waitingForCommand: true,
                  },
                },
              },
              {
                id: EventId.make("active-ended"),
                type: "run.updated",
                threadId: right,
                runId: run("active").id,
                occurredAt: now,
                payload: { ...run("active"), status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume-while-moving"),
            threadId: right,
          });
          const { runs } = yield* orchestrator.getThreadProjection(right);
          assert.deepEqual(
            ["typed", "output"].map((id) => runs.find((entry) => entry.id === run(id).id)?.status),
            ["queued", "failed"],
          );
        }).pipe(Effect.ensuring(Effect.sync(() => fault.mockRestore())));
      }).pipe(Effect.provide(fixture.runtime()));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("does not carry a link into a fork of a linked chat", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const { orchestrator, create, link, waitCompleted } = yield* actions(fixture.cwd);
        yield* create(left);
        yield* create(right);
        const owner = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("left-before-fork"),
          threadId: left,
          messageId: MessageId.make("left-before-fork"),
          text: "Start the work.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* waitCompleted(left, owner.sequence);
        yield* link();
        const sourceRun = (yield* orchestrator.getThreadProjection(left)).runs[0]!;
        const fork = ThreadId.make("link-left-fork");
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork-linked"),
          sourceThreadId: left,
          targetThreadId: fork,
          sourcePoint: { type: "run", runId: sourceRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        assert.isUndefined((yield* orchestrator.getThreadShell(fork))?.threadLink);
        assert.isUndefined((yield* orchestrator.getThreadProjection(fork)).thread.threadLink);
      }).pipe(Effect.provide(fixture.runtime(true)));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);
