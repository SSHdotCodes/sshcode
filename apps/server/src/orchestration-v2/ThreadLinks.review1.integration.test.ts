import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CHAT_ONLY_WAKE_STREAK_LIMIT,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";
import { linksOf, quietLinkTarget } from "./ThreadLinks.ts";

// Failing security & correctness tests for L1 review 1 (branch t3/link-l1-review-1).

const ids = {
  a: ThreadId.make("rev1-a"),
  b: ThreadId.make("rev1-b"),
  c: ThreadId.make("rev1-c"),
  d: ThreadId.make("rev1-d"),
};
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const projectId = ProjectId.make("rev1-link-project");

const setup = Effect.gen(function* () {
  const cwd = yield* checkpointWorkspace("thread-link-rev1");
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
      { name: "thread-link-rev1", runtimePolicyOverride: { cwd } },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker },
    );
  return { cwd, captured, runtime };
});

const actions = (cwd: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const create = (threadId: ThreadId, title: string = threadId.slice(-1).toUpperCase()) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        title,
        projectId,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        branch: null,
        worktreePath: cwd,
      });
    const link = (from: ThreadId, to: ThreadId, key = `link:${from}:${to}`) =>
      sink.commandThreadLink({
        action: "link",
        commandId: CommandId.make(key),
        threadId: from,
        peerThreadId: to,
        workspaceThreadId: null,
      });
    const linkIdBetween = (threadId: ThreadId, peerId: ThreadId) =>
      Effect.map(orchestrator.getThreadShell(threadId), (shell) => {
        const found = (shell?.threadLinks ?? []).find((entry) => entry.memberIds.includes(peerId));
        if (found === undefined) throw new Error(`${threadId} is not linked with ${peerId}`);
        return found.id;
      });
    const send = (key: string, from: ThreadId, to: ThreadId, text = "Please check this.") =>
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
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
    const owner = (key: string, threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        threadId,
        text: "Keep going.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
    const writeLinkState = (
      key: string,
      threadId: ThreadId,
      change: (thread: OrchestrationV2AppThread) => OrchestrationV2AppThread,
    ) =>
      Effect.gen(function* () {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`seed:${key}:${threadId}`),
              type: "thread.metadata-updated",
              threadId,
              threadLinkChanged: true,
              occurredAt: yield* DateTime.now,
              payload: change(thread),
            },
          ],
        });
      });
    const seedLinkWakes = (anchorId: ThreadId, linkId: CommandId, count: number, since?: string) =>
      Effect.gen(function* () {
        const at = since ?? DateTime.formatIso(yield* DateTime.now);
        yield* writeLinkState(`link-wakes:${linkId}:${count}`, anchorId, (thread) => {
          const links = (thread.threadLinks ?? []).map((entry) =>
            entry.id === linkId ? { ...entry, chatOnlyWakes: count, chatOnlySince: at } : entry,
          );
          return { ...thread, threadLinks: links, threadLink: links[0]! };
        });
      });
    const seedChatWakes = (threadId: ThreadId, count: number, since?: string) =>
      Effect.gen(function* () {
        const at = since ?? DateTime.formatIso(yield* DateTime.now);
        yield* writeLinkState(`chat-wakes:${count}`, threadId, (thread) => ({
          ...thread,
          threadLinkGuard: { chatOnlyWakes: count, chatOnlySince: at },
        }));
      });
    const toolItem = (
      key: string,
      threadId: ThreadId,
      runId: RunId | null,
      toolName: string,
      startedAt?: DateTime.Utc,
    ): Effect.Effect<OrchestrationV2DomainEvent> =>
      Effect.map(DateTime.now, (now) => {
        const at = startedAt ?? now;
        return {
          id: EventId.make(`tool:${key}`),
          type: "turn-item.updated" as const,
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`tool:${key}`),
            threadId,
            type: "dynamic_tool" as const,
            toolName,
            input: {},
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 5,
            status: "running" as const,
            title: null,
            startedAt: at,
            completedAt: null,
            updatedAt: now,
          },
        };
      });
    return {
      orchestrator,
      sink,
      create,
      link,
      linkIdBetween,
      send,
      owner,
      seedLinkWakes,
      seedChatWakes,
      toolItem,
    };
  });

type Fixture = Effect.Success<typeof setup>;
type Runtime = Layer.Success<ReturnType<Fixture["runtime"]>>;

const live = <E>(
  name: string,
  body: (fixture: Fixture) => Effect.Effect<void, E, Runtime>,
  runEffectWorker = false,
) =>
  it.live(name, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* body(fixture).pipe(Effect.provide(fixture.runtime(runEffectWorker)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

// Finding 1A: silent permanent wedge on a chat whose per-chat ceiling paused alongside a link,
// after the owner resumes from the peer chat (clearing link.pausedAt while leaving
// threadLinkGuard.pausedAt stuck with zero paused links / zero Needs You rows).
live(
  "Finding 1A: peer-side owner resume must not leave threadLinkGuard paused with zero paused links on shell",
  (fixture) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        create,
        link,
        linkIdBetween,
        send,
        owner,
        seedLinkWakes,
        seedChatWakes,
      } = yield* actions(fixture.cwd);
      yield* create(ids.a);
      yield* create(ids.b);
      yield* link(ids.a, ids.b);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      // 29 wakes from B into A; the 30th pauses both link AB and A's per-chat guard.
      yield* seedLinkWakes(ids.a, ab, CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
      yield* seedChatWakes(ids.a, CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
      yield* send("wake-30", ids.b, ids.a);

      // Owner writes in B: clears AB.pausedAt on both B and A, removing the only Needs You row.
      yield* owner("owner-in-b", ids.b);

      const shellA = (yield* orchestrator.getThreadShell(ids.a))!;
      const anyPausedLinkOnShell = (shellA.threadLinks ?? []).some(
        (entry) => entry.pausedAt !== undefined,
      );
      // Invariant: A cannot be silently blocked when no link on its shell is paused (zero Needs
      // You rows / zero Continue buttons). Adapted by L1: the chat has no pause field of its own
      // any more, so the invariant is asserted on the delivery gate (`quietLinkTarget`) itself;
      // a run status would also read "queued" behind A's still-active run in this fixture.
      const threadA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      const now = yield* DateTime.now;
      assert.isFalse(anyPausedLinkOnShell, "the owner message in B resumes AB");
      assert.isFalse(
        linksOf(threadA).some((entry) => quietLinkTarget(threadA, now, entry.id)),
        "A is silently wedged: every link on A's shell is unpaused yet B->A delivery is held",
      );
    }),
);

// Finding 1B: silent permanent wedge via link + unlink after chat ceiling.
live(
  "Finding 1B: adding a new link and unlinking paused links must not leave chat silently wedged at ceiling",
  (fixture) =>
    Effect.gen(function* () {
      const { orchestrator, sink, create, link, linkIdBetween, send, seedChatWakes } =
        yield* actions(fixture.cwd);
      for (const id of [ids.a, ids.b, ids.c, ids.d]) yield* create(id);
      yield* link(ids.a, ids.b);
      yield* link(ids.a, ids.c);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      const ac = yield* linkIdBetween(ids.a, ids.c);
      yield* seedChatWakes(ids.a, CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
      yield* send("ceiling-wake", ids.b, ids.a);

      // Owner links A to D and unlinks AB and AC.
      yield* link(ids.a, ids.d);
      yield* sink.commandThreadLink({
        action: "unlink",
        commandId: CommandId.make("unlink-ab"),
        threadId: ids.a,
        linkId: ab,
      });
      yield* sink.commandThreadLink({
        action: "unlink",
        commandId: CommandId.make("unlink-ac"),
        threadId: ids.a,
        linkId: ac,
      });

      const shellA = (yield* orchestrator.getThreadShell(ids.a))!;
      const anyPausedLinkOnShell = (shellA.threadLinks ?? []).some(
        (entry) => entry.pausedAt !== undefined,
      );
      // Adapted by L1: asserted on the delivery gate, since the chat has no pause of its own.
      const threadA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      const now = yield* DateTime.now;
      assert.isFalse(
        !anyPausedLinkOnShell &&
          linksOf(threadA).some((entry) => quietLinkTarget(threadA, now, entry.id)),
        "A has only unpaused link AD on its shell (zero Needs You rows) yet D->A is held",
      );
    }),
);

// Finding 1C: Continue after chat ceiling leaves non-violating sibling link paused.
live(
  "Finding 1C: Continue after chat ceiling must not leave a sibling link below its own limit stuck paused",
  (fixture) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        create,
        link,
        linkIdBetween,
        send,
        seedLinkWakes,
        seedChatWakes,
      } = yield* actions(fixture.cwd);
      for (const id of [ids.a, ids.b, ids.c]) yield* create(id);
      yield* link(ids.a, ids.b);
      yield* link(ids.a, ids.c);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      const ac = yield* linkIdBetween(ids.a, ids.c);
      // Neither link is near 30; together they hit A's per-chat ceiling of 30.
      yield* seedLinkWakes(ids.a, ab, 14);
      yield* seedLinkWakes(ids.a, ac, 15);
      yield* seedChatWakes(ids.a, CHAT_ONLY_WAKE_STREAK_LIMIT - 1);
      yield* send("hit-ceiling", ids.b, ids.a);

      // Owner clicks Continue on AB; A's chat ceiling clears.
      yield* sink.commandThreadLink({
        action: "continue",
        commandId: CommandId.make("continue-ab"),
        threadId: ids.a,
        linkId: ab,
      });

      const acOnA = (yield* orchestrator.getThreadShell(ids.a))?.threadLinks?.find(
        (entry) => entry.id === ac,
      );
      const acOnC = (yield* orchestrator.getThreadShell(ids.c))?.threadLinks?.find(
        (entry) => entry.id === ac,
      );
      assert.isUndefined(
        acOnA?.pausedAt,
        "AC had only 15 wakes and was paused only by A's chat ceiling, yet remained paused on A after Continue",
      );
      assert.isUndefined(
        acOnC?.pausedAt,
        "AC had only 15 wakes and was paused only by A's chat ceiling, yet remained paused on C after Continue",
      );
    }),
);

// Finding 2: Guard bypass via t3_thread_* tools omitted from chatTransport regex (§5.4 excludes
// all t3_thread_* and t3_pending_request_* as link traffic).
live(
  "Finding 2: t3_thread_search and other t3_thread_* tools must never reset the 30-wake guard",
  (fixture) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        create,
        link,
        linkIdBetween,
        owner,
        seedLinkWakes,
        seedChatWakes,
        toolItem,
      } = yield* actions(fixture.cwd);
      yield* create(ids.a);
      yield* create(ids.b);
      yield* link(ids.a, ids.b);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      yield* owner("run-a", ids.a);
      const runId = (yield* orchestrator.getThreadProjection(ids.a)).runs[0]!.id;
      yield* seedLinkWakes(ids.a, ab, 10);
      yield* seedChatWakes(ids.a, 10);

      for (const tool of [
        "mcp__t3-code__t3_thread_search",
        "mcp__t3-code__t3_thread_update",
        "mcp__t3-code__t3_thread_interrupt",
        "mcp__t3-code__t3_thread_configure",
        "mcp__t3-code__t3_thread_transfer",
        "mcp__t3-code__t3_thread_organize",
        "mcp__t3-code__t3_thread_send_attachments",
        "mcp__t3-code__t3_thread_launch",
      ] as const) {
        yield* sink.write({ events: [yield* toolItem(`bypass:${tool}`, ids.a, runId, tool)] });
        const threadA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
        assert.equal(
          threadA.threadLinks?.[0]?.chatOnlyWakes,
          10,
          `${tool} must not reset per-link chatOnlyWakes`,
        );
        assert.equal(
          threadA.threadLinkGuard?.chatOnlyWakes,
          10,
          `${tool} must not reset per-chat threadLinkGuard.chatOnlyWakes`,
        );
      }
    }),
);

// Finding 3A: EventSink.threadAfterEvents returns a stale routine thread payload without
// withLinkStateOf, so a routine thread event (e.g. thread.unsettled) in the same commit batch
// as an activity reset overwrites threadLinks with threadLinkChanged: true and deletes a link.
live(
  "Finding 3A: stale routine thread event in same batch as activity reset must not drop newly added links",
  (fixture) =>
    Effect.gen(function* () {
      const { orchestrator, sink, create, link, linkIdBetween, seedLinkWakes, seedChatWakes } =
        yield* actions(fixture.cwd);
      for (const id of [ids.a, ids.b, ids.c]) yield* create(id);
      yield* link(ids.a, ids.b);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      yield* seedLinkWakes(ids.a, ab, 5);
      yield* seedChatWakes(ids.a, 5);
      // Snapshot A before AC is added (as Orchestrator holds before a concurrent commandThreadLink).
      const staleA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      yield* link(ids.a, ids.c);
      const ac = yield* linkIdBetween(ids.a, ids.c);

      const now = yield* DateTime.now;
      const msgId = MessageId.make("owner-after-stale-read");
      yield* sink.write({
        events: [
          {
            id: EventId.make("stale-unsettled"),
            type: "thread.unsettled",
            threadId: ids.a,
            occurredAt: now,
            payload: { ...staleA, settledOverride: null, settledAt: null, unsettledAt: now },
          },
          {
            id: EventId.make("owner-msg-same-batch"),
            type: "message.updated",
            threadId: ids.a,
            occurredAt: now,
            payload: {
              id: msgId,
              threadId: ids.a,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Hello.",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const afterA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      assert.include(
        (afterA.threadLinks ?? []).map((entry) => entry.id),
        ac,
        "link AC was wiped from chat A by stale routine thread event in the same commit batch",
      );
      assert.lengthOf(afterA.threadLinks ?? [], 2);
    }),
);

// Finding 3B: Conversely, when the stale routine thread event predates the wakes/guard,
// threadAfterEvents hides the active guard from linkEventsForActivity so the owner's message
// fails to reset the guard at all.
live(
  "Finding 3B: stale routine thread event in same batch as owner message must not prevent guard reset",
  (fixture) =>
    Effect.gen(function* () {
      const { orchestrator, sink, create, link, linkIdBetween, seedLinkWakes, seedChatWakes } =
        yield* actions(fixture.cwd);
      yield* create(ids.a);
      yield* create(ids.b);
      yield* link(ids.a, ids.b);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      const staleA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      yield* seedLinkWakes(ids.a, ab, 10);
      yield* seedChatWakes(ids.a, 10);

      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("stale-unsettled-b"),
            type: "thread.unsettled",
            threadId: ids.a,
            occurredAt: now,
            payload: { ...staleA, settledOverride: null, settledAt: null, unsettledAt: now },
          },
          {
            id: EventId.make("owner-msg-same-batch-b"),
            type: "message.updated",
            threadId: ids.a,
            occurredAt: now,
            payload: {
              id: MessageId.make("owner-after-stale-b"),
              threadId: ids.a,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Hello.",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const afterA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      assert.isUndefined(
        afterA.threadLinkGuard,
        "owner message in same batch as stale routine event failed to clear threadLinkGuard",
      );
    }),
);

// Finding 5: Delayed historical tool item from before a chat-ceiling streak unpauses a 0-wake
// link because within(undefined, pausedAt) treats chatOnlySince: undefined as "".
live(
  "Finding 5: historical tool item started before the ceiling streak must not unpause a 0-wake link",
  (fixture) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        create,
        link,
        linkIdBetween,
        send,
        owner,
        seedChatWakes,
        toolItem,
      } = yield* actions(fixture.cwd);
      for (const id of [ids.a, ids.b, ids.d]) yield* create(id);
      yield* link(ids.a, ids.b);
      yield* link(ids.a, ids.d);
      const ad = yield* linkIdBetween(ids.a, ids.d);
      // Create a run on D so the tool item passes ownRun.
      yield* owner("run-d", ids.d);
      const runD = (yield* orchestrator.getThreadProjection(ids.d)).runs[0]!.id;

      // Streak begins at T10; A hits ceiling at now (~T20), stamping pausedAt onto 0-wake link AD.
      const now = yield* DateTime.now;
      const beforeStreak = DateTime.subtract(now, { hours: 1 });
      const streakStart = DateTime.formatIso(DateTime.subtract(now, { minutes: 5 }));
      yield* seedChatWakes(ids.a, CHAT_ONLY_WAKE_STREAK_LIMIT - 1, streakStart);
      yield* send("ceiling-hit", ids.b, ids.a);

      // Verify AD was paused by A's ceiling.
      assert.isDefined(
        (yield* orchestrator.getThreadShell(ids.d))?.threadLinks?.find((e) => e.id === ad)
          ?.pausedAt,
      );

      // A tool item on D whose startedAt was 1 hour BEFORE the streak started commits late.
      yield* sink.write({
        events: [yield* toolItem("old-work-d", ids.d, runD, "search_x", beforeStreak)],
      });

      const adOnA = (yield* orchestrator.getThreadShell(ids.a))?.threadLinks?.find(
        (e) => e.id === ad,
      );
      assert.isDefined(
        adOnA?.pausedAt,
        "a tool item started an hour before the streak began unpaused 0-wake link AD",
      );
    }),
);

// Finding 6: Design §5.4 requires work tools to belong to a run started by this chat's provider
// session, not an unstarted queued run with providerThreadId === null.
live(
  "Finding 6: tool item attached to an unstarted queued run (no provider session) must not reset the guard",
  (fixture) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        create,
        link,
        linkIdBetween,
        owner,
        seedLinkWakes,
        seedChatWakes,
        toolItem,
      } = yield* actions(fixture.cwd);
      yield* create(ids.a);
      yield* create(ids.b);
      yield* link(ids.a, ids.b);
      const ab = yield* linkIdBetween(ids.a, ids.b);
      // Effect worker is off and a second message is queued behind the first: this run is
      // strictly queued (status: "queued", startedAt: null, no provider session ever started it).
      yield* owner("first-run", ids.a);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued-unstarted-run"),
        messageId: MessageId.make("queued-unstarted-run"),
        threadId: ids.a,
        text: "Wait in queue.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      });
      const run = (yield* orchestrator.getThreadProjection(ids.a)).runs.find(
        (candidate) => candidate.userMessageId === "queued-unstarted-run",
      )!;
      assert.equal(run.status, "queued");
      assert.isNull(run.startedAt);
      yield* seedLinkWakes(ids.a, ab, 10);
      yield* seedChatWakes(ids.a, 10);

      yield* sink.write({
        events: [yield* toolItem("unstarted-work", ids.a, run.id, "search_x")],
      });
      const threadA = (yield* orchestrator.getThreadProjection(ids.a)).thread;
      assert.equal(
        threadA.threadLinks?.[0]?.chatOnlyWakes,
        10,
        "tool item on an unstarted run (no provider session) reset per-link guard",
      );
      assert.equal(
        threadA.threadLinkGuard?.chatOnlyWakes,
        10,
        "tool item on an unstarted run (no provider session) reset per-chat guard",
      );
    }),
);
