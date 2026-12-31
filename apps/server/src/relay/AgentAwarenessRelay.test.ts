import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { registerBotThreadCheck } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const PublishPayload = Schema.Struct({ state: Schema.NullOr(RelayAgentActivityState) });
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));
const unused = () => Effect.die("Unexpected test dependency call");

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: ThreadId.make("running-child"),
          lineage: {
            rootThreadId: THREAD_ID,
            parentThreadId: THREAD_ID,
            relationshipToParent: "subagent",
          },
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number) => Response;
    readonly failSecretRead?: (name: string) => boolean;
    /** Starts unlinked with publishing off when false. */
    readonly linked?: boolean;
    /** What an earlier server on this computer stored. */
    readonly stored?: ReadonlyMap<string, Uint8Array>;
    /** Serves shells from this source instead of `currentShell`. */
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    /** Lists `currentShell` as the only active thread for catch-up publishes. */
    readonly listCurrentShell?: boolean;
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
          [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
          ...(options.stored ?? []),
        ],
  );
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      Effect.suspend(() => {
        secretReads.push(name);
        if (options.failSecretRead?.(name)) {
          return Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: name,
              cause: "temporary read failure",
            }),
          );
        }
        return Effect.succeed(Option.fromUndefinedOr(values.get(name)));
      }),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    remove: (name) => Effect.sync(() => void values.delete(name)),
    getOrCreateRandom: unused,
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  // Catch-up publishes read the whole shell once each.
  const catchUp = { shellSnapshotReads: 0 };
  const threads = ThreadManagementService.ThreadManagementService.of({
    mayHaveThreadLink: () => Effect.succeed(false),
    getOwnSubagentIds: () => Effect.succeed([]),
    getThreadShell: (threadId) =>
      Effect.sync(() => shellReads.push(threadId)).pipe(
        Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
      ),
    getShellSnapshot: () =>
      Effect.gen(function* () {
        catchUp.shellSnapshotReads += 1;
        const thread = options.listCurrentShell ? yield* Ref.get(currentShell) : null;
        return {
          schemaVersion: 2,
          snapshotSequence: 1,
          threads: thread === null ? [] : [thread],
          archivedThreads: [],
        };
      }),
    getPhoneAlertBaseline: unused,
    readShellSnapshot: unused,
    ensureLegacyTranscript: unused,
    dispatch: unused,
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getThreadMediaPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getThreadRecords: () => Effect.die("unused record read"),
    getThreadProjection: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: () => Effect.die("unused project record read"),
    getProjectThread: unused,
    listProjectThreads: unused,
    sendToThread: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    withIntakeReceipt: unused,
    waitForThreadStartup: unused,
    waitForThread: unused,
    settleAfterRun: unused,
    archiveThread: unused,
    updateChatTabs: () => Effect.void,
    settleThread: unused,
    interruptThread: unused,
    stopWorkflow: () => Effect.die("unused stopWorkflow"),
    backgroundToolCall: () => Effect.die("unused backgroundToolCall"),
    stopDelegatedTasks: unused,
    deleteDelegatedTasks: unused,
    getThreadEventSequence: unused,
    recoverCheckpointDelegation: unused,
    recoverDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: options.domainEvents ?? Stream.empty,
  });
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
  }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      publications.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        state: payload.state,
      });
      return Promise.resolve(
        options.respond?.(publications.length) ?? Response.json({ ok: true, deliveries: [] }),
      );
    },
    { preconnect: () => {} },
  );
  const relay = yield* AgentAwarenessRelay.make.pipe(
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
      getDescriptor: unused(),
    }),
    Effect.provideService(ProjectService.ProjectService, {
      create: unused,
      bootstrap: unused,
      update: unused,
      delete: unused,
      getByWorkspaceRoot: unused,
      snapshot: Effect.succeed({
        projects: options.listCurrentShell ? [{ id: PROJECT_ID, title: "Project" }] : [],
      } as never),
      getShell: unused,
      listShells: unused,
      getById: () =>
        Effect.succeed(
          Option.some({
            id: PROJECT_ID,
            title: "Project",
            workspaceRoot: "/workspace",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW,
            updatedAt: NOW,
            deletedAt: null,
          }),
        ),
    }),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(NodeCrypto.layer),
  );
  return {
    relay,
    secrets,
    stored: values,
    secretReads,
    currentShell,
    shellReads,
    publications,
    catchUp,
  };
});

describe("AgentAwarenessRelay", () => {
  it("ignores transcript and tool updates but retains activity and metadata changes", () => {
    for (const type of [
      "message.updated",
      "turn-item.updated",
      "provider-turn.updated",
      "thread.visited",
      "thread.pinned",
    ] as const) {
      assert.isFalse(AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type }));
    }
    for (const type of [
      "run.created",
      "run.updated",
      "runtime-request.updated",
      // Pending background work changes can release a held completion.
      "subagent.updated",
      "provider-thread.updated",
      "thread.metadata-updated",
      "thread.model-selection-updated",
      "thread.provider-switched",
      "thread.archived",
      "thread.unarchived",
      "thread.deleted",
      "thread.snoozed",
    ] as const) {
      assert.isTrue(AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type }));
      assert.include(AgentAwarenessRelay.AGENT_AWARENESS_EVENT_TYPES, type);
    }
  });

  it("keeps next-turn model edits and their notices out of phone alerts", () => {
    const publish = AgentAwarenessRelay.shouldPublishAgentAwarenessEvent;
    for (const type of ["thread.model-selection-updated", "thread.provider-switched"] as const) {
      assert.isTrue(publish({ type, payload: {} }));
      for (const agentSelectionAfterRunId of [null, "current-run"]) {
        assert.isFalse(publish({ type, payload: { agentSelectionAfterRunId } }));
      }
    }
    assert.isFalse(
      publish({
        type: "turn-item.updated",
        payload: { type: "system_notice", id: "agent-model:edit", status: "completed" },
      }),
    );
    for (const status of ["waiting", "completed", "cancelled"] as const) {
      assert.isTrue(
        publish({
          type: "turn-item.updated",
          payload: { type: "secret_request", status },
        }),
      );
    }
    // A queued message taking the pick is quiet; a queue change or a cleaned-up run end is not.
    assert.isFalse(publish({ type: "run.updated", cleanup: true, payload: { status: "queued" } }));
    assert.isTrue(publish({ type: "run.updated", payload: { status: "queued" } }));
    assert.isTrue(
      publish({ type: "run.updated", cleanup: true, payload: { status: "completed" } }),
    );
  });

  it.each(["subagent.updated", "turn-item.updated"] as const)(
    "does not turn a %s display refresh into another completion alert",
    (type) => {
      for (const status of ["running", "completed"] as const) {
        assert.isFalse(
          AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({
            type,
            payload: { type: "subagent", status: "completed", childActivity: { status } },
          }),
        );
      }
    },
  );

  it("does not publish imported thread creation as new agent activity", () => {
    assert.isFalse(
      AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({
        type: "thread.created",
        payload: { historyOrigin: "v1_import" },
      }),
    );
    assert.isTrue(
      AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type: "thread.created", payload: {} }),
    );
  });

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
    }),
  );

  it.effect("a finished chat renamed or unarchived later keeps the time it finished", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const runId = RunId.make("run:finished");
      const change = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
        const updatedAt = yield* DateTime.now;
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: updatedAt,
            updatedAt,
            ...overrides,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        return DateTime.formatIso(updatedAt);
      });
      yield* TestClock.adjust("1 minute");
      const finishedAt = yield* change({});
      assert.equal(publications.at(-1)?.state?.updatedAt, finishedAt);

      // The relay rings the phone for any end that says it is under two minutes old.
      yield* TestClock.adjust("3 hours");
      yield* change({ title: "Renamed thread" });
      assert.equal(publications.at(-1)?.state?.threadTitle, "Renamed thread");
      assert.equal(publications.at(-1)?.state?.updatedAt, finishedAt);
      yield* change({ archivedAt: yield* DateTime.now });
      assert.isNull(publications.at(-1)?.state);
      yield* change({});
      assert.equal(publications.at(-1)?.state?.phase, "completed");
      assert.equal(publications.at(-1)?.state?.updatedAt, finishedAt);

      // The next end of the same chat is news again, also of a run that went on by itself.
      yield* change({ status: "running" });
      const finishedAgainAt = yield* change({});
      assert.notEqual(finishedAgainAt, finishedAt);
      assert.equal(publications.at(-1)?.state?.updatedAt, finishedAgainAt);
    }),
  );

  it.effect("stops before shell reads when disabled and republishes after re-enabling", () =>
    Effect.gen(function* () {
      const { relay, secrets, secretReads, shellReads, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
      const previousReads = secretReads.length;
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(secretReads.slice(previousReads), [PUBLISH_AGENT_ACTIVITY_SECRET]);
      assert.equal(shellReads.length, 1);
      assert.equal(publications.length, 1);
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("republishes unchanged state with fresh credentials after relinking", () =>
    Effect.gen(function* () {
      const { relay, secrets, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[0]?.authorization, "Bearer credential-1");
      assert.equal(publications[1]?.authorization, "Bearer credential-2");
      yield* secrets.set(
        RELAY_URL_SECRET,
        new TextEncoder().encode("https://new-relay.example.test"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.isTrue(publications[2]?.url.startsWith("https://new-relay.example.test/") ?? false);
    }),
  );

  it.effect("a stalled response body releases later threads and uses bounded retries", () =>
    Effect.gen(function* () {
      const bodyStarted = Promise.withResolvers<void>();
      const secondRead = yield* Deferred.make<void>();
      const currentShell = yield* Ref.make(shell());
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          threadId === SECOND_THREAD_ID
            ? Deferred.succeed(secondRead, undefined).pipe(
                Effect.as(shell({ id: SECOND_THREAD_ID })),
              )
            : Ref.get(currentShell),
        respond: (attempt) => {
          if (attempt !== 1) return new Response("relay unavailable", { status: 503 });
          const response = new Response(null, {
            headers: { "content-type": "application/json" },
          });
          return Object.assign(response, {
            arrayBuffer: () => {
              bodyStarted.resolve();
              return new Promise<ArrayBuffer>(() => {});
            },
          });
        },
      });
      const first = yield* relay.publishThread(THREAD_ID).pipe(Effect.forkChild);
      yield* Effect.promise(() => bodyStarted.promise);
      const second = yield* relay.publishThread(SECOND_THREAD_ID).pipe(Effect.forkChild);
      yield* TestClock.adjust("9999 millis");
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Latest title" }));
      yield* TestClock.adjust("1 millis");
      // Assert progress before draining so the base fails instead of hanging.
      assert.isTrue(yield* Deferred.isDone(secondRead));
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(publications.length, 2);
      assert.isTrue(publications[1]?.url.includes(SECOND_THREAD_ID) ?? false);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
        const attempts = publications.length;
        yield* TestClock.adjust(delay - 1);
        yield* relay.drain;
        assert.equal(publications.length, attempts);
        yield* TestClock.adjust(1);
        yield* relay.drain;
        assert.equal(publications.length, attempts + 2);
        assert.equal(publications[attempts]?.state?.threadTitle, "Latest title");
      }
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(publications.length, 12);
    }),
  );

  it.effect.each([
    () => new Response("relay unavailable", { status: 503 }),
    () => Response.json({ ok: false, deliveries: [] }),
  ])("retries a failed final state without another thread event (%#)", (reject) =>
    Effect.gen(function* () {
      const { relay, currentShell, shellReads, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 2 ? reject() : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "completed");
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(shellReads.length, 4);
    }),
  );

  it.effect("retries the latest shell and credentials with first-completion confirmation", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 1
            ? new Response("relay unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          title: "Final title",
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
        }),
      );
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.authorization, "Bearer credential-2");
      assert.equal(publications[1]?.state?.phase, "completed");
      assert.equal(publications[1]?.state?.threadTitle, "Final title");
    }),
  );

  it.effect("sends no key that stands in a chat's title", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: () => Response.json({ ok: true, deliveries: [] }),
      });
      yield* Ref.set(
        currentShell,
        shell({ title: `Rotate ghp_${"madeUp0123456789".repeat(2)} today` }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications[0]?.state?.threadTitle, "Rotate [REDACTED] today");
    }),
  );

  it.effect("cancels a stale retry when a newer update publishes successfully", () =>
    Effect.gen(function* () {
      const { relay, currentShell, shellReads, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 1
            ? new Response("relay unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ title: "New title" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "New title");
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(shellReads.length, 2);
    }),
  );

  it.effect.each(["disable", "unlink"] as const)(
    "stops retries before shell reads after %s",
    (change) =>
      Effect.gen(function* () {
        const { relay, secrets, shellReads, publications } = yield* makeTestRelay({
          respond: () => new Response("relay unavailable", { status: 503 }),
        });
        yield* relay.publishThread(THREAD_ID);
        if (change === "disable") {
          yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
        } else {
          yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
        }
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 1);
        assert.equal(shellReads.length, 1);
      }),
  );

  it.effect("recovers from a transient configuration read failure", () =>
    Effect.gen(function* () {
      let failRead = false;
      const { relay, shellReads, publications } = yield* makeTestRelay({
        failSecretRead: (name) => failRead && name === PUBLISH_AGENT_ACTIVITY_SECRET,
      });
      failRead = true;
      yield* relay.publishThread(THREAD_ID);
      assert.equal(shellReads.length, 0);
      failRead = false;
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.state?.phase, "running");
    }),
  );

  it.effect("starts with an empty signing key file, keeps it, and publishes once it is back", () =>
    Effect.gen(function* () {
      const KEY = "cloud-link-ed25519-key-pair";
      const { relay, stored, publications } = yield* makeTestRelay({
        stored: new Map([[KEY, new Uint8Array()]]),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 0);
      assert.equal(stored.get(KEY)?.length, 0);
      const healthy = yield* makeTestRelay();
      stored.set(KEY, healthy.stored.get(KEY)!);
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 1);
    }),
  );

  it.effect("bounds retry attempts and resets the budget for a newer update", () =>
    Effect.gen(function* () {
      const { relay, currentShell, shellReads, publications } = yield* makeTestRelay({
        respond: () => new Response("relay unavailable", { status: 503 }),
      });
      yield* relay.publishThread(THREAD_ID);
      let attempts = 1;
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
        yield* TestClock.adjust(delay - 1);
        yield* relay.drain;
        assert.equal(publications.length, attempts);
        yield* TestClock.adjust(1);
        yield* relay.drain;
        attempts += 1;
        assert.equal(publications.length, attempts);
      }
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(publications.length, 6);
      assert.equal(shellReads.length, 6);
      yield* Ref.set(currentShell, shell({ title: "New update" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 8);
      assert.equal(publications[7]?.state?.threadTitle, "New update");
    }),
  );

  it.effect("still tells the phone after the internet was gone for a few minutes", () =>
    Effect.gen(function* () {
      let online = true;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: () =>
          online
            ? Response.json({ ok: true, deliveries: [] })
            : new Response("relay unavailable", { status: 503 }),
      });
      yield* relay.publishThread(THREAD_ID);
      online = false;
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      for (let second = 0; second < 180; second++) {
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
      }
      online = true;
      const whileOffline = publications.length;
      yield* TestClock.adjust("5 minutes");
      yield* relay.drain;
      assert.equal(publications.length, whileOffline + 1);
      assert.equal(publications.at(-1)?.state?.phase, "completed");
    }),
  );

  it.effect("tells the phone of chats that asked something during an outage of any length", () =>
    Effect.gen(function* () {
      let online = true;
      const question = {
        status: "waiting" as const,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request:outage"),
          kind: "user_input" as const,
          createdAt: DateTime.makeUnsafe(NOW),
        },
      };
      const shells = yield* Ref.make<Partial<OrchestrationV2ThreadShell>>({});
      const { relay, publications } = yield* makeTestRelay({
        readShell: (id) => Ref.get(shells).pipe(Effect.map((extra) => shell({ id, ...extra }))),
        respond: () =>
          online
            ? Response.json({ ok: true, deliveries: [] })
            : new Response("relay unavailable", { status: 503 }),
      });
      const wait = Effect.fnUntraced(function* (seconds: number) {
        for (let second = 0; second < seconds; second += 5) {
          yield* TestClock.adjust("5 seconds");
          yield* relay.drain;
        }
      });
      yield* relay.start();
      yield* relay.publishThread(THREAD_ID);
      yield* relay.publishThread(SECOND_THREAD_ID);
      online = false;
      yield* Ref.set(shells, question);
      yield* relay.publishThread(THREAD_ID);
      yield* relay.publishThread(SECOND_THREAD_ID);
      yield* wait(20 * 60);
      const beforeLongWait = publications.length;
      yield* wait(60 * 60);
      // One request each five minutes looks for the relay, whatever the number of chats.
      assert.isAtMost(publications.length - beforeLongWait, 12);
      const whileOffline = publications.length;
      online = true;
      yield* wait(5 * 60);
      assert.deepEqual(
        publications.slice(whileOffline).map(({ url, state }) => ({
          second: url.includes(SECOND_THREAD_ID),
          phase: state?.phase,
        })),
        [
          { second: false, phase: "waiting_for_input" },
          { second: true, phase: "waiting_for_input" },
        ],
      );
      yield* wait(30 * 60);
      assert.equal(publications.length, whileOffline + 2);
    }).pipe(Effect.scoped),
  );

  describe("an outage", () => {
    const outage = Effect.gen(function* () {
      const link = { answers: true };
      const test = yield* makeTestRelay({
        respond: () =>
          link.answers
            ? Response.json({ ok: true, deliveries: [] })
            : new Response("relay unavailable", { status: 503 }),
      });
      const wait = Effect.fnUntraced(function* (seconds: number) {
        for (let second = 0; second < seconds; second += 5) {
          yield* TestClock.adjust("5 seconds");
          yield* test.relay.drain;
        }
      });
      const change = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
        yield* Ref.set(test.currentShell, shell({ updatedAt: yield* DateTime.now, ...overrides }));
        yield* test.relay.publishThread(THREAD_ID);
        yield* wait(5);
      });
      const finish = Effect.fnUntraced(function* (run: string) {
        yield* change({
          status: "completed",
          latestRunId: RunId.make(run),
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { milliseconds: 1 }),
        });
      });
      const ageOfLast = Effect.gen(function* () {
        const at = DateTime.makeUnsafe(test.publications.at(-1)?.state?.updatedAt ?? 0);
        return (yield* DateTime.now).epochMilliseconds - at.epochMilliseconds;
      });
      yield* test.relay.start();
      return { ...test, link, wait, change, finish, ageOfLast };
    });

    it.effect("does not hide a whole turn of a chat that was done before", () =>
      Effect.gen(function* () {
        const { publications, link, wait, finish, change, ageOfLast } = yield* outage;
        yield* finish("run:before");
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        yield* wait(600);
        link.answers = false;
        yield* change({ status: "running", latestRunId: RunId.make("run:meanwhile") });
        yield* wait(120);
        yield* finish("run:meanwhile");
        yield* wait(60);
        const whileOffline = publications.length;
        link.answers = true;
        yield* wait(600);
        assert.equal(publications.length, whileOffline + 1);
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.isBelow(yield* ageOfLast, 600_000);
      }).pipe(Effect.scoped),
    );

    it.effect("does not leave a chat that worked for hours off the lock screen", () =>
      Effect.gen(function* () {
        const { publications, link, wait, change, ageOfLast } = yield* outage;
        link.answers = false;
        yield* change({ status: "running" });
        yield* wait(3 * 60 * 60);
        link.answers = true;
        yield* wait(300);
        assert.equal(publications.at(-1)?.state?.phase, "running");
        // The relay drops a working row that says it is two hours old.
        assert.isBelow(yield* ageOfLast, 600_000);
      }).pipe(Effect.scoped),
    );

    it.effect("still rings for an end when something else happens as the internet returns", () =>
      Effect.gen(function* () {
        const { publications, link, wait, finish, change, currentShell, ageOfLast } = yield* outage;
        yield* change({ status: "running", latestRunId: RunId.make("run:one") });
        link.answers = false;
        yield* finish("run:one");
        yield* wait(240);
        const finished = yield* Ref.get(currentShell);
        assert.isNotNull(finished);
        link.answers = true;
        // The pull request of the chat is read again as soon as there is internet.
        yield* change({ ...finished, title: "Renamed thread" });
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        // The relay stays quiet for an end that says it is over two minutes old.
        assert.isBelow(yield* ageOfLast, 60_000);
      }).pipe(Effect.scoped),
    );

    it.effect("does not leave the card of a chat that was muted meanwhile", () =>
      Effect.gen(function* () {
        const { publications, link, wait, change } = yield* outage;
        // The relay takes the row, but its answer gets lost.
        link.answers = false;
        yield* change({ status: "running" });
        yield* change({ status: "running", notificationsMuted: true });
        link.answers = true;
        yield* wait(600);
        assert.isNull(publications.at(-1)?.state);
      }).pipe(Effect.scoped),
    );
  });

  it.effect("an end that could not be sent for minutes still rings the phone, but only once", () =>
    Effect.gen(function* () {
      let online = true;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: () =>
          online
            ? Response.json({ ok: true, deliveries: [] })
            : new Response("relay unavailable", { status: 503 }),
      });
      const wait = Effect.fnUntraced(function* (seconds: number) {
        for (let second = 0; second < seconds; second++) {
          yield* TestClock.adjust("1 second");
          yield* relay.drain;
        }
      });
      const ageWhenSent = Effect.gen(function* () {
        const state = publications.at(-1)?.state;
        assert.equal(state?.phase, "completed");
        return (
          (yield* DateTime.now).epochMilliseconds -
          DateTime.makeUnsafe(state!.updatedAt).epochMilliseconds
        );
      });
      const finishedAt = DateTime.add(yield* DateTime.now, { seconds: 1 });
      const finished = {
        status: "completed" as const,
        latestRunId: RunId.make("run:late"),
        latestRunCompletedAt: finishedAt,
        updatedAt: finishedAt,
      };
      yield* relay.publishThread(THREAD_ID);
      online = false;
      yield* Ref.set(currentShell, shell(finished));
      yield* relay.publishThread(THREAD_ID);
      yield* wait(180);
      const whileOffline = publications.length;
      online = true;
      while (publications.length === whileOffline) yield* wait(1);
      // The relay stays quiet for an end that says it is over two minutes old.
      assert.isBelow(yield* ageWhenSent, 5_000);

      online = false;
      yield* wait(60);
      yield* Ref.set(currentShell, shell({ ...finished, title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      yield* wait(10);
      online = true;
      const beforeRename = publications.length;
      while (publications.length === beforeRename) yield* wait(1);
      assert.equal(publications.at(-1)?.state?.threadTitle, "Renamed thread");
      assert.equal(publications.at(-1)?.state?.updatedAt, DateTime.formatIso(finishedAt));
    }),
  );

  it.effect("retries a confirmed completion without restarting its confirmation window", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt <= 2
            ? new Response("relay unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      yield* TestClock.adjust("2 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.isTrue(publications.every((publication) => publication.state?.phase === "completed"));
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(publications.length, 3);
    }),
  );

  it.effect("does not reset an exhausted retry budget for old confirmation timers", () =>
    Effect.gen(function* () {
      let unavailable = false;
      const { relay, currentShell, shellReads, publications } = yield* makeTestRelay({
        respond: () =>
          unavailable
            ? new Response("relay unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      // Leave six obsolete confirmations at 5,000 through 5,005 milliseconds.
      for (let i = 0; i < 6; i++) {
        yield* Ref.set(currentShell, null);
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, shell());
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust(1);
      }
      unavailable = true;
      yield* Ref.set(currentShell, shell({ status: "failed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust(1_000);
      yield* relay.drain;
      yield* TestClock.adjust(2_000);
      yield* relay.drain;
      yield* TestClock.adjust(1_994);
      yield* relay.drain;
      for (let i = 0; i < 5; i++) {
        yield* TestClock.adjust(1);
        yield* relay.drain;
      }
      const attempts = publications.length;
      const reads = shellReads.length;
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(publications.length, attempts);
      assert.equal(shellReads.length, reads);
    }),
  );

  it.effect("confirms tombstones and cancels stale confirmations when activity recovers", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state, null);
    }),
  );

  it.effect.each([
    { label: "live", archived: false },
    { label: "archived", archived: true },
  ])("never publishes tombstones for $label subagent threads", ({ archived }) =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* Ref.set(
        currentShell,
        shell({
          lineage: {
            rootThreadId: THREAD_ID,
            parentThreadId: THREAD_ID,
            relationshipToParent: "subagent",
          },
          ...(archived ? { archivedAt: yield* DateTime.now } : {}),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 0);
    }),
  );

  describe("muted chats", () => {
    const question = (id: string) =>
      shell({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(id),
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(NOW),
        },
      });
    const setup = Effect.gen(function* () {
      const test = yield* makeTestRelay();
      const publish = (thread: OrchestrationV2ThreadShell) =>
        Ref.set(test.currentShell, thread).pipe(
          Effect.andThen(test.relay.publishThread(THREAD_ID)),
          Effect.andThen(TestClock.adjust("5 seconds")),
          Effect.andThen(test.relay.drain),
        );
      return { ...test, publish };
    });

    it.effect("clears the phone's row and gives the relay nothing to alert about", () =>
      Effect.gen(function* () {
        const { publications, publish } = yield* setup;
        yield* publish(shell());
        yield* publish(shell({ notificationsMuted: true }));
        assert.deepEqual(
          publications.map(({ state }) => state?.phase ?? null),
          ["running", null],
        );
        yield* publish({ ...question("one"), notificationsMuted: true });
        yield* publish(
          shell({
            notificationsMuted: true,
            status: "completed",
            latestRunCompletedAt: yield* DateTime.now,
          }),
        );
        assert.lengthOf(publications, 2);
      }),
    );

    it.effect("alerts after unmuting only for what happens from then on", () =>
      Effect.gen(function* () {
        const { publications, publish } = yield* setup;
        yield* publish({ ...question("one"), notificationsMuted: true });
        yield* publish(question("one"));
        const finished = shell({
          status: "completed",
          latestRunId: RunId.make("run-while-muted"),
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
        });
        yield* publish({ ...finished, notificationsMuted: true });
        yield* publish(finished);
        assert.isEmpty(publications);
        yield* publish(question("two"));
        assert.deepEqual(
          publications.map(({ state }) => state?.phase),
          ["waiting_for_input"],
        );
      }),
    );

    it.effect("keeps the row when the chat is unmuted before it was cleared", () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications, publish } = yield* setup;
        yield* publish(question("one"));
        yield* Ref.set(currentShell, { ...question("one"), notificationsMuted: true });
        yield* relay.publishThread(THREAD_ID);
        yield* publish(question("one"));
        assert.lengthOf(publications, 1);
        // The cancelled clearing leaves no deadline behind for a later one to skip its wait.
        yield* Ref.set(currentShell, null);
        yield* relay.publishThread(THREAD_ID);
        assert.lengthOf(publications, 1);
      }),
    );
  });

  it.effect("keeps a bot's own chat out of Live Activities", () =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay();
      registerBotThreadCheck((threadId) => threadId === String(THREAD_ID));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 0);
    }).pipe(Effect.ensuring(Effect.sync(() => registerBotThreadCheck(() => false)))),
  );

  it.effect("confirms a first completed state and respects disabling during confirmation", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay();
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 0);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[0]?.state?.phase, "completed");
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 1);
    }),
  );
  // Feeds each event through the in-memory projection and the relay's event
  // stream, so every publish reads the shell the server would read.
  const startStoreRelay = Effect.fnUntraced(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    // The relay pulls the next event only after it has handled the previous one.
    const pulls = yield* Queue.unbounded<void>();
    const test = yield* makeTestRelay({
      readShell: (threadId) => store.getThreadShell(threadId).pipe(Effect.orDie),
      domainEvents: Stream.fromEffectRepeat(
        Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
      ),
    });
    yield* test.relay.start();
    yield* Queue.take(pulls);
    const deliver = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      yield* store.apply(event);
      yield* Queue.offer(events, event);
      yield* Queue.take(pulls);
      yield* test.relay.drain;
    });
    const now = yield* DateTime.now;
    yield* deliver({
      id: EventId.make("event:store-relay:thread"),
      type: "thread.created",
      threadId: THREAD_ID,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const phases = () => test.publications.map((publication) => publication.state?.phase);
    return { ...test, deliver, phases, now };
  });

  const storeRun = (ordinal: number, now: DateTime.Utc) => ({
    id: RunId.make(`run:store-relay:${ordinal}`),
    threadId: THREAD_ID,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:store-relay:${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "running" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });

  it.effect("publishes a held completion when its background item ends, not on tool output", () =>
    Effect.gen(function* () {
      const { relay, deliver, phases, shellReads, now } = yield* startStoreRelay();
      const run = storeRun(1, now);
      const runId = run.id;
      const item = (
        id: string,
        fields: Pick<OrchestrationV2TurnItem, "status"> &
          (
            | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown }
            | {
                readonly type: "assistant_message";
                readonly messageId: MessageId;
                readonly text: string;
                readonly streaming: boolean;
              }
          ),
      ): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(id),
        threadId: THREAD_ID,
        runId,
        nodeId: NodeId.make("node:held-item"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        ...fields,
      });
      const itemEvent = (id: string, payload: OrchestrationV2TurnItem) =>
        ({
          id: EventId.make(id),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          runId,
          occurredAt: now,
          payload,
        }) satisfies OrchestrationV2DomainEvent;
      const background = { type: "dynamic_tool" as const, toolName: "watch", input: {} };

      yield* deliver({
        id: EventId.make("event:held-item:run"),
        type: "run.created",
        threadId: THREAD_ID,
        runId,
        occurredAt: now,
        payload: run,
      });
      yield* deliver(
        itemEvent("event:held-item:tool", item("item:tool", { ...background, status: "running" })),
      );
      // Nor does another tool call that ends while the run is at work.
      const readsBeforeToolEnd = shellReads.length;
      yield* deliver(
        itemEvent("event:held-item:other", item("item:other", { ...background, status: "failed" })),
      );
      assert.equal(shellReads.length, readsBeforeToolEnd);
      yield* deliver({
        id: EventId.make("event:held-item:run-completed"),
        type: "run.updated",
        threadId: THREAD_ID,
        runId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      assert.deepEqual(phases(), ["running"]);

      // Streaming output never reaches the shell read.
      const readsBeforeOutput = shellReads.length;
      yield* deliver(
        itemEvent(
          "event:held-item:reply",
          item("item:reply", {
            type: "assistant_message",
            messageId: MessageId.make("message:held-item:reply"),
            text: "Still watching",
            streaming: true,
            status: "running",
          }),
        ),
      );
      yield* deliver(
        itemEvent("event:held-item:tick", item("item:tool", { ...background, status: "running" })),
      );
      assert.equal(shellReads.length, readsBeforeOutput);

      yield* deliver(
        itemEvent("event:held-item:end", item("item:tool", { ...background, status: "completed" })),
      );
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(phases(), ["running", "completed"]);
    }).pipe(Effect.scoped, Effect.provide(ProjectionStore.layerMemory)),
  );

  it.effect("clears a live chat from the phone when it is snoozed", () =>
    Effect.gen(function* () {
      const { relay, deliver, publications, now } = yield* startStoreRelay();
      const run = storeRun(1, now);
      yield* deliver({
        id: EventId.make("event:snooze:run"),
        type: "run.created",
        threadId: THREAD_ID,
        runId: run.id,
        occurredAt: now,
        payload: run,
      });
      assert.deepEqual(
        publications.map(({ state }) => state?.phase ?? null),
        ["running"],
      );

      const snoozedUntil = DateTime.add(now, { hours: 1 });
      yield* deliver({
        id: EventId.make("event:snooze:snoozed"),
        type: "thread.snoozed",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: {
          id: THREAD_ID,
          projectId: PROJECT_ID,
          title: "Thread",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil,
          snoozedAt: now,
          pinnedAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map(({ state }) => state?.phase ?? null),
        ["running", null],
      );
    }).pipe(Effect.scoped, Effect.provide(ProjectionStore.layerMemory)),
  );

  // A background command can leave the roster before its result starts
  // the next run. Delegated subagents
  // race the same way through their completion delivery.
  it.effect("keeps a chat working while a finished background command wakes it", () =>
    Effect.gen(function* () {
      const { relay, deliver, phases, now } = yield* startStoreRelay();
      const roster = (
        pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
      ) =>
        ({
          id: EventId.make(`event:wake:roster:${pendingBackgroundTasks.length}`),
          type: "provider-thread.updated",
          threadId: THREAD_ID,
          occurredAt: now,
          payload: {
            id: ProviderThreadId.make("provider-thread:wake"),
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: null,
            appThreadId: THREAD_ID,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks,
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: now,
            updatedAt: now,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const lead = storeRun(1, now);
      const wake = storeRun(2, now);

      yield* deliver({
        id: EventId.make("event:wake:lead"),
        type: "run.created",
        threadId: THREAD_ID,
        runId: lead.id,
        occurredAt: now,
        payload: lead,
      });
      yield* deliver(
        roster([
          {
            taskId: "bash-tests",
            kind: "command",
            wakesAgent: true,
            description: "Run agy steering tests and typechecks on main",
          },
        ]),
      );
      yield* deliver({
        id: EventId.make("event:wake:lead-completed"),
        type: "run.updated",
        threadId: THREAD_ID,
        runId: lead.id,
        occurredAt: now,
        payload: { ...lead, status: "completed", completedAt: now },
      });
      assert.deepEqual(phases(), ["running"]);

      // The command ends; its result starts the next run moments later.
      yield* deliver(roster([]));
      yield* TestClock.adjust("200 millis");
      yield* deliver({
        id: EventId.make("event:wake:run"),
        type: "run.created",
        threadId: THREAD_ID,
        runId: wake.id,
        occurredAt: now,
        payload: { ...wake, status: "preparing", startedAt: null },
      });
      yield* deliver({
        id: EventId.make("event:wake:running"),
        type: "run.updated",
        threadId: THREAD_ID,
        runId: wake.id,
        occurredAt: now,
        payload: wake,
      });
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(phases(), ["running", "starting", "running"]);

      // Done for real: nothing holds the run and nothing wakes it.
      yield* deliver({
        id: EventId.make("event:wake:completed"),
        type: "run.updated",
        threadId: THREAD_ID,
        runId: wake.id,
        occurredAt: now,
        payload: { ...wake, status: "completed", completedAt: now },
      });
      assert.deepEqual(phases(), ["running", "starting", "running"]);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(phases(), ["running", "starting", "running", "completed"]);
    }).pipe(Effect.scoped, Effect.provide(ProjectionStore.layerMemory)),
  );
});

describe("a turn of many hours", { concurrent: false }, () => {
  it.effect("is told again before the relay takes it for gone, and no longer once it ended", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        listCurrentShell: true,
      });
      const hours = Effect.fnUntraced(function* (count: number) {
        // A publish needs real time, which must not pass as hours on this clock.
        for (let step = 0; step < count * 60; step += 1) {
          yield* TestClock.adjust("1 minute");
          yield* relay.drain;
        }
      });
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      yield* hours(6);
      yield* relay.drain;
      const said = publications.map(({ state }) =>
        DateTime.toEpochMillis(DateTime.makeUnsafe(state?.updatedAt ?? NOW)),
      );
      // The relay counts two hours from the time in the row.
      const gaps = said.slice(2).map((at, index) => at - said[index + 1]!);
      assert.isAtLeast(gaps.length, 3);
      for (const gap of gaps) {
        assert.isAtLeast(gap, 60 * 60_000);
        assert.isBelow(gap, 2 * 60 * 60_000);
      }

      yield* Ref.set(currentShell, shell({ status: "interrupted" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      const count = publications.length;
      assert.isNull(publications.at(-1)?.state);
      yield* hours(3);
      yield* relay.drain;
      assert.equal(publications.length, count);
    }).pipe(Effect.scoped),
  );
});

describe("a snoozed chat", { concurrent: false }, () => {
  const question = {
    status: "waiting" as const,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request:snoozed"),
      kind: "user_input" as const,
      createdAt: DateTime.makeUnsafe(NOW),
    },
  };

  it.effect("that waits for an answer is back on the phone when it wakes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        listCurrentShell: true,
      });
      const phases = () => publications.map(({ state }) => state?.phase ?? null);
      yield* Ref.set(currentShell, shell(question));
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      const snoozedUntil = DateTime.add(yield* DateTime.now, { hours: 1 });
      yield* Ref.set(currentShell, shell({ ...question, snoozedUntil }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(phases(), ["waiting_for_input", null]);

      // Nothing happens in the chat: it waits.
      for (let minute = 0; minute < 55; minute += 1) yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.deepEqual(phases(), ["waiting_for_input", null]);
      for (let minute = 0; minute < 6; minute += 1) yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.deepEqual(phases(), ["waiting_for_input", null, "waiting_for_input"]);
      for (let minute = 0; minute < 30; minute += 1) yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(publications.length, 3);
    }).pipe(Effect.scoped),
  );

  it.effect("whose agents go on working does not clear its row again and again", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const change = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
        yield* Ref.set(currentShell, shell({ updatedAt: yield* DateTime.now, ...overrides }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      const phases = () => publications.map(({ state }) => state?.phase ?? null);
      const snoozedUntil = DateTime.add(yield* DateTime.now, { hours: 8 });
      yield* change({ status: "running" });
      yield* change({ status: "running", snoozedUntil });
      assert.deepEqual(phases(), ["running", null]);
      // Every subagent that starts, moves on or ends is an event of the chat.
      for (let event = 0; event < 10; event += 1)
        yield* change({ status: "running", snoozedUntil });
      assert.deepEqual(phases(), ["running", null]);
      yield* change({ status: "running" });
      yield* change({ status: "running", snoozedUntil });
      assert.deepEqual(phases(), ["running", null, "running", null]);
    }),
  );

  it("is told of when it is woken by hand", () => {
    assert.include(AgentAwarenessRelay.AGENT_AWARENESS_EVENT_TYPES, "thread.unsnoozed");
    assert.isTrue(
      AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type: "thread.unsnoozed" }),
    );
  });

  it.effect("that finished meanwhile does not ring as if it had finished when it is woken", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const change = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
        yield* Ref.set(currentShell, shell({ updatedAt: yield* DateTime.now, ...overrides }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      const snoozedUntil = DateTime.add(yield* DateTime.now, { hours: 8 });
      yield* change({ status: "running", snoozedUntil });
      yield* TestClock.adjust("1 minute");
      const finishedAt = yield* DateTime.now;
      const finished = {
        status: "completed" as const,
        latestRunId: RunId.make("run:snoozed"),
        latestRunCompletedAt: finishedAt,
      };
      yield* change({ ...finished, snoozedUntil });
      yield* TestClock.adjust("3 hours");
      // Waking a chat moves its `updatedAt`, which the relay reads as the time of the end.
      yield* change(finished);
      assert.equal(publications.at(-1)?.state?.phase, "completed");
      assert.equal(publications.at(-1)?.state?.updatedAt, DateTime.formatIso(finishedAt));
    }),
  );
});

describe("startup catch-up", { concurrent: false }, () => {
  const link = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
    Effect.all(
      [
        secrets.set(RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")),
        secrets.set(RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")),
        secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")),
      ],
      { discard: true },
    );
  const enablePublishing = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
    secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
  const linkChecks = (secretReads: ReadonlyArray<string>) =>
    secretReads.filter((name) => name === RELAY_URL_SECRET).length;

  it.effect.each([
    { end: "interrupted", told: null },
    { end: "completed", told: "completed" },
  ] as const)(
    "tells the phone about a chat it shows as working that was $end while no server could say so",
    ({ end, told }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
        const before = yield* makeTestRelay();
        yield* before.relay.publishThread(THREAD_ID);
        assert.deepEqual(
          before.publications.map(({ state }) => state?.phase),
          ["running"],
        );

        const ended = DateTime.makeUnsafe(NOW);
        yield* TestClock.adjust("1 minute");
        const start = Effect.fnUntraced(function* (stored: ReadonlyMap<string, Uint8Array>) {
          const server = yield* makeTestRelay({ stored });
          yield* Ref.set(server.currentShell, shell({ status: end, latestRunCompletedAt: ended }));
          yield* server.relay.start();
          yield* TestClock.adjust("1 second");
          yield* server.relay.drain;
          yield* TestClock.adjust("10 seconds");
          yield* server.relay.drain;
          return server;
        });
        const after = yield* start(before.stored);
        assert.deepEqual(
          after.publications.map(({ state }) => state?.phase ?? null),
          [told],
        );
        // Told once: later starts stay quiet about it.
        const later = yield* start(after.stored);
        assert.deepEqual(later.publications, []);
      }).pipe(Effect.scoped),
  );

  it.effect("checks an unlinked environment once a minute and still catches up once linked", () =>
    Effect.gen(function* () {
      const { relay, secrets, secretReads, catchUp } = yield* makeTestRelay({ linked: false });
      yield* enablePublishing(secrets);
      yield* relay.start();

      // Get past the backoff ramp, then count checks in a steady window.
      yield* TestClock.adjust("10 minutes");
      const checksBeforeWindow = linkChecks(secretReads);
      yield* TestClock.adjust("10 minutes");
      assert.equal(linkChecks(secretReads) - checksBeforeWindow, 10);
      assert.equal(catchUp.shellSnapshotReads, 0);

      yield* link(secrets);
      yield* TestClock.adjust("1 minute");
      assert.equal(catchUp.shellSnapshotReads, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("publishes at once when this process links while the check is backed off", () =>
    Effect.gen(function* () {
      const { relay, secrets, catchUp } = yield* makeTestRelay({ linked: false });
      yield* enablePublishing(secrets);
      yield* relay.start();

      // Backed off to 60 s: the next check is still seconds away.
      yield* TestClock.adjust("10 minutes");
      yield* link(secrets);
      yield* TestClock.adjust("1 second");
      assert.equal(catchUp.shellSnapshotReads, 0);

      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      assert.equal(catchUp.shellSnapshotReads, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("says nothing about chats that finished hours before publishing was turned on", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        linked: false,
        listCurrentShell: true,
      });
      yield* link(secrets);
      yield* relay.start();
      yield* TestClock.adjust("1 minute");
      const now = yield* DateTime.now;
      yield* Ref.set(
        currentShell,
        shell({ status: "completed", latestRunCompletedAt: now, updatedAt: now }),
      );
      yield* TestClock.adjust("5 hours");
      yield* enablePublishing(secrets);
      yield* relay.requestCatchUp();
      // The check itself, then the wait that confirms a finish.
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepStrictEqual(publications, []);
    }).pipe(Effect.scoped),
  );

  it.effect("tells of a chat that finished shortly before publishing was turned on", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        linked: false,
        listCurrentShell: true,
      });
      yield* link(secrets);
      yield* relay.start();
      yield* TestClock.adjust("1 minute");
      const now = yield* DateTime.now;
      yield* Ref.set(
        currentShell,
        shell({ status: "completed", latestRunCompletedAt: now, updatedAt: now }),
      );
      yield* TestClock.adjust("1 minute");
      yield* enablePublishing(secrets);
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepStrictEqual(
        publications.map(({ state }) => state?.phase),
        ["completed"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("tells a new link about a chat at work without waiting for its next event", () =>
    Effect.gen(function* () {
      const { relay, secrets, publications } = yield* makeTestRelay({ listCurrentShell: true });
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepStrictEqual(
        publications.map(({ authorization }) => authorization),
        ["Bearer credential-1", "Bearer credential-2"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("catches up within 5 s when another process enables publishing on a link", () =>
    Effect.gen(function* () {
      const { relay, secrets, catchUp } = yield* makeTestRelay({ linked: false });
      yield* link(secrets);
      yield* relay.start();

      yield* TestClock.adjust("10 minutes");
      assert.equal(catchUp.shellSnapshotReads, 0);

      // `sshcode connect publish` writes the opt-in without waking this process.
      yield* enablePublishing(secrets);
      yield* TestClock.adjust("5 seconds");
      assert.equal(catchUp.shellSnapshotReads, 1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "caches file-backed relay secrets while .bin file stats are unchanged and reloads on change or max age",
    () =>
      Effect.gen(function* () {
        const baseSecrets = yield* ServerSecretStore.ServerSecretStore;
        const enc = new TextEncoder();
        yield* baseSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, enc.encode("true"));
        yield* baseSecrets.set(RELAY_URL_SECRET, enc.encode("https://relay.example.test"));
        yield* baseSecrets.set(RELAY_ISSUER_SECRET, enc.encode("https://relay.example.test"));
        yield* baseSecrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, enc.encode("cred-1"));

        const secretReads: Array<string> = [];
        const countingSecrets = ServerSecretStore.ServerSecretStore.of({
          ...baseSecrets,
          get: (name, options) =>
            Effect.sync(() => {
              secretReads.push(name);
            }).pipe(Effect.andThen(baseSecrets.get(name, options))),
        });

        const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
        const threads = ThreadManagementService.ThreadManagementService.of({
          mayHaveThreadLink: () => Effect.succeed(false),
          getOwnSubagentIds: () => Effect.succeed([]),
          getThreadShell: () => Ref.get(currentShell),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 2,
              snapshotSequence: 1,
              threads: [],
              archivedThreads: [],
            }),
          getPhoneAlertBaseline: unused,
          readShellSnapshot: unused,
          ensureLegacyTranscript: unused,
          dispatch: unused,
          searchThread: () => Effect.die("unused"),
          searchThreadStream: () => Stream.empty,
          getThreadHistoryPage: () => Effect.die("unused"),
          getThreadMediaPage: () => Effect.die("unused"),
          getTimelinePage: () => Effect.die("Unused timeline read"),
          getMessageCount: () => Effect.die("unused message count"),
          getTurnItem: () => Effect.die("unused turn item read"),
          getThreadRecords: () => Effect.die("unused record read"),
          getThreadProjection: unused,
          getCheckpointContext: unused,
          getThreadSnapshot: unused,
          getThreadTranscript: unused,
          getThreadSnapshotWindow: unused,
          getProjectThreadRecords: () => Effect.die("unused project record read"),
          getProjectThread: unused,
          listProjectThreads: unused,
          sendToThread: unused,
          assertProviderInstanceEnabled: unused,
          isProviderInstanceEnabledForProject: unused,
          hasReceipt: unused,
          withIntakeReceipt: unused,
          waitForThreadStartup: unused,
          waitForThread: unused,
          settleAfterRun: unused,
          archiveThread: unused,
          updateChatTabs: () => Effect.void,
          settleThread: unused,
          interruptThread: unused,
          stopWorkflow: () => Effect.die("unused stopWorkflow"),
          backgroundToolCall: () => Effect.die("unused backgroundToolCall"),
          stopDelegatedTasks: unused,
          deleteDelegatedTasks: unused,
          getThreadEventSequence: unused,
          recoverCheckpointDelegation: unused,
          recoverDelegatedTask: unused,
          delegatedTaskResultPending: unused,
          streamStoredEvents: Stream.empty,
          streamStoredEventsFrom: () => Stream.empty,
          streamDomainEvents: Stream.empty,
        });

        const authorizations: Array<string | null> = [];
        const fetch: typeof globalThis.fetch = Object.assign(
          (
            _input: Parameters<typeof globalThis.fetch>[0],
            init?: Parameters<typeof globalThis.fetch>[1],
          ) => {
            authorizations.push(new Headers(init?.headers).get("authorization"));
            return Promise.resolve(Response.json({ ok: true, deliveries: [] }));
          },
          { preconnect: () => {} },
        );

        const relay = yield* AgentAwarenessRelay.make.pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, countingSecrets),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-env-cache")),
            getDescriptor: unused(),
          }),
          Effect.provideService(ProjectService.ProjectService, {
            create: unused,
            bootstrap: unused,
            update: unused,
            delete: unused,
            getByWorkspaceRoot: unused,
            snapshot: Effect.succeed({ projects: [] } as never),
            getShell: unused,
            listShells: unused,
            getById: () =>
              Effect.succeed(
                Option.some({
                  id: PROJECT_ID,
                  title: "Project",
                  workspaceRoot: "/tmp/project",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: NOW,
                  updatedAt: NOW,
                  deletedAt: null,
                }),
              ),
          }),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
          Effect.provide(NodeCrypto.layer),
        );

        // Clear key-pair initialization reads; measure only publishThread secret reads.
        secretReads.length = 0;

        // First publish reads the 4 relay secrets once.
        yield* relay.publishThread(THREAD_ID);
        assert.equal(secretReads.length, 4);
        assert.deepStrictEqual(authorizations, ["Bearer cred-1"]);

        // 50 burst publishes within max age while .bin stats are unchanged do 0 secret reads.
        yield* TestClock.adjust(
          `${AgentAwarenessRelay.RELAY_SECRET_CACHE_MAX_AGE_MS - 1_000} millis`,
        );
        for (let i = 0; i < 50; i += 1) {
          yield* relay.publishThread(THREAD_ID);
        }
        assert.equal(secretReads.length, 4);

        // Rotating the credential file immediately invalidates only that secret on the next publish.
        yield* baseSecrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, enc.encode("cred-2"));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(secretReads.length, 5);
        assert.deepStrictEqual(authorizations, ["Bearer cred-1", "Bearer cred-2"]);

        // Advancing past max age with unchanged files re-reads all 4 once.
        yield* TestClock.adjust(`${AgentAwarenessRelay.RELAY_SECRET_CACHE_MAX_AGE_MS} millis`);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(secretReads.length, 9);

        // A catch-up request (a link or pairing change) drops every cached secret.
        yield* relay.publishThread(THREAD_ID);
        assert.equal(secretReads.length, 9);
        yield* relay.requestCatchUp();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(secretReads.length, 13);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(
              Layer.fresh(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3code-relay-secret-cache-" }),
              ),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
        Effect.scoped,
      ),
  );
});
