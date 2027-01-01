import { assert, describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { OrchestratorProjectionError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { answersToQuestions, normalizeAnswerKeys } from "../../pendingQuestions.ts";
import * as ThreadHandlers from "./handlers.ts";
import { PendingRequestToolkit } from "./tools.ts";

const now = DateTime.makeUnsafe("2026-12-04T04:00:00.000Z");
const parentId = ThreadId.make("thread:parent");
const childId = ThreadId.make("thread:delegated-task:command%3Amcp%3A1%3Adelegate-task%3Achild-1");
const child2Id = ThreadId.make("thread:delegated-task:command%3Amcp%3A1%3Adelegate-task%3Achild-2");
const unrelatedId = ThreadId.make("thread:unrelated");

const question = {
  id: "q1",
  header: "Scope",
  question: "Allow fetch loop?",
  options: [{ label: "Allow (Recommended)", description: "Continue fetching" }],
};

function makePendingUserInput(
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  kind: "user_input" | "permission" = "user_input",
): {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: OrchestrationV2TurnItem;
} {
  return {
    request: {
      id: requestId,
      nodeId: NodeId.make(`node:${requestId}`),
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    },
    item: {
      id: TurnItemId.make(`item:${requestId}`),
      threadId,
      runId: RunId.make(`run:${threadId}`),
      nodeId: NodeId.make(`node:${requestId}`),
      providerTurnId: null,
      ordinal: 1,
      type: "user_input_request",
      status: "waiting",
      requestId,
      questions: [question],
      createdAt: now,
      updatedAt: now,
    } as unknown as OrchestrationV2TurnItem,
  };
}

function makeSubagent(
  overrides: Partial<OrchestrationV2Subagent> & { readonly id: NodeId },
): OrchestrationV2Subagent {
  return {
    threadId: parentId,
    runId: RunId.make("run:parent"),
    parentNodeId: NodeId.make("node:parent"),
    childThreadId: null,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    origin: "app_owned",
    role: "research",
    status: "waiting",
    title: "Child",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    ...overrides,
  } as unknown as OrchestrationV2Subagent;
}

const callerScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:test"),
  thread: {
    threadId: parentId,
    providerSessionId: "session:parent",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  requestNamespace: "session:parent",
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
};

function makeHarness(options: {
  readonly unreadable?: ThreadId;
  readonly parentShell?: OrchestrationV2ThreadShell;
  readonly childShell?: OrchestrationV2ThreadShell;
  readonly parentSubagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly requestsByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<{
      readonly request: OrchestrationV2RuntimeRequest;
      readonly item: OrchestrationV2TurnItem;
    }>
  >;
}) {
  const parentShell = options.parentShell ?? liveThreadShell(parentId);
  const childShell: OrchestrationV2ThreadShell = options.childShell ?? {
    ...liveThreadShell(childId),
    lineage: {
      rootThreadId: parentId,
      parentThreadId: parentId,
      relationshipToParent: "subagent",
    },
  };
  const child2Shell: OrchestrationV2ThreadShell = {
    ...liveThreadShell(child2Id),
    lineage: {
      rootThreadId: parentId,
      parentThreadId: parentId,
      relationshipToParent: "subagent",
    },
  };
  const unrelatedShell = liveThreadShell(unrelatedId);
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [parentId, parentShell],
    [childId, childShell],
    [child2Id, child2Shell],
    [unrelatedId, unrelatedShell],
  ]);
  const dispatched: OrchestrationV2Command[] = [];

  const projectionFor = (threadId: ThreadId): OrchestrationV2ThreadProjection => {
    const shell = shells.get(threadId)!;
    const entries = options.requestsByThread?.get(threadId) ?? [];
    const activeRun =
      threadId === parentId
        ? [
            {
              id: RunId.make("run:parent"),
              threadId: parentId,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: shell.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("msg:owner"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running" as const,
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ]
        : [];
    const messages =
      threadId === parentId
        ? [
            {
              id: MessageId.make("msg:owner"),
              threadId: parentId,
              runId: RunId.make("run:parent"),
              nodeId: null,
              role: "user" as const,
              text: "go",
              attachments: [],
              createdAt: now,
              updatedAt: now,
            },
          ]
        : [];
    return {
      thread: {
        id: shell.id,
        projectId: shell.projectId,
        title: shell.title,
        providerInstanceId: shell.providerInstanceId,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        branch: null,
        worktreePath: null,
        lineage: shell.lineage,
        createdAt: now,
        updatedAt: now,
        archivedAt: shell.archivedAt,
        deletedAt: shell.deletedAt,
        settledAt: null,
        snoozedUntil: null,
      },
      runs: activeRun,
      attempts: [],
      nodes: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: entries.map((entry) => entry.request),
      messages,
      plans: [],
      turnItems: entries.map((entry) => entry.item),
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      subagents: threadId === parentId ? [...(options.parentSubagents ?? [])] : [],
      nextRunOrdinal: 2,
      nextMessageOrdinal: 2,
      nextTurnItemOrdinal: 2,
    } as unknown as OrchestrationV2ThreadProjection;
  };

  const dependencies = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      mayHaveThreadLink: () => Effect.succeed(false),
      getOwnSubagentIds: (id) => Effect.succeed(projectionFor(id).subagents),
      getThreadRecords: (id) => Effect.succeed(projectionFor(id)),
      getProjectThreadRecords: ({ projectId, threadId }) =>
        threadId === options.unreadable
          ? Effect.fail(
              new ThreadManagementService.ThreadManagementProjectionLoadError({
                projectId,
                threadId,
                cause: new OrchestratorProjectionError({ threadId }),
              }),
            )
          : Effect.succeed(projectionFor(threadId)),
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command as unknown as OrchestrationV2Command);
          return { sequence: dispatched.length, storedEvents: [] };
        }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, callerScope),
  );

  const runList = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const toolkit = yield* PendingRequestToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ThreadHandlers.layerPendingRequests).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_pending_request_list", { threadId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return result.at(-1)?.result;
    });
  const runRead = (args: { readonly threadId?: ThreadId; readonly requestId: RuntimeRequestId }) =>
    Effect.gen(function* () {
      const toolkit = yield* PendingRequestToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ThreadHandlers.layerPendingRequests).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_pending_request_read", args)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return result.at(-1)?.result;
    });

  const runRespond = (args: {
    readonly threadId?: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly answers: Record<string, string>;
  }) =>
    Effect.gen(function* () {
      const toolkit = yield* PendingRequestToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ThreadHandlers.layerPendingRequests).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_pending_request_respond", args)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return result.at(-1)?.result;
    });

  return { runList, runRead, runRespond, dispatched };
}

describe("pending request tools fallback to owned subagents", () => {
  it.effect(
    "reads and answers an owned local subagent question when threadId is omitted (ask-user and native ids)",
    () =>
      Effect.gen(function* () {
        const askUserId = RuntimeRequestId.make(
          `runtime-request:ask-user:${encodeURIComponent(childId)}:99d60c5e`,
        );
        const nativeId = RuntimeRequestId.make("native-req-42");
        const { runRead, runRespond, dispatched } = makeHarness({
          parentSubagents: [
            makeSubagent({
              id: NodeId.make("node:delegated-task:child-1"),
              childThreadId: childId,
              status: "waiting",
            }),
          ],
          requestsByThread: new Map([
            [
              childId,
              [makePendingUserInput(childId, askUserId), makePendingUserInput(childId, nativeId)],
            ],
          ]),
        });

        assert.deepEqual(yield* runRead({ requestId: askUserId }), {
          questions: [question],
        });
        assert.deepEqual(
          yield* runRespond({
            requestId: askUserId,
            answers: { q1: "Allow (Recommended)" },
          }),
          { sequence: 1 },
        );
        assert.deepEqual(yield* runRead({ requestId: nativeId }), {
          questions: [question],
        });
        assert.deepEqual(
          yield* runRespond({
            requestId: nativeId,
            answers: { '"q1"': "Allow (Recommended)" },
          }),
          { sequence: 2 },
        );
        assert.equal(dispatched.length, 2);
        const first = dispatched[0];
        const second = dispatched[1];
        assert.equal(first?.type, "runtime-request.respond");
        assert.equal(second?.type, "runtime-request.respond");
        if (first?.type === "runtime-request.respond") assert.equal(first.threadId, childId);
        if (second?.type === "runtime-request.respond") {
          assert.equal(second.threadId, childId);
          assert.deepEqual(second.answers, { q1: "Allow (Recommended)" });
        }
      }),
  );

  it.effect(
    "does NOT find questions on unrelated threads or redirect when an explicit threadId is passed",
    () =>
      Effect.gen(function* () {
        const unrelatedReq = RuntimeRequestId.make(
          `runtime-request:ask-user:${encodeURIComponent(unrelatedId)}:secret-q`,
        );
        const childReq = RuntimeRequestId.make(
          `runtime-request:ask-user:${encodeURIComponent(childId)}:child-q`,
        );
        const permissionReq = RuntimeRequestId.make("permission-req-1");
        const { runRead, runRespond, dispatched } = makeHarness({
          parentSubagents: [
            makeSubagent({
              id: NodeId.make("node:delegated-task:child-1"),
              childThreadId: childId,
              status: "waiting",
            }),
          ],
          requestsByThread: new Map([
            [unrelatedId, [makePendingUserInput(unrelatedId, unrelatedReq)]],
            [
              childId,
              [
                makePendingUserInput(childId, childReq),
                makePendingUserInput(childId, permissionReq, "permission"),
              ],
            ],
          ]),
        });

        // Unrelated thread must never be found when threadId is omitted.
        assert.deepInclude(yield* runRead({ requestId: unrelatedReq }), {
          code: "invalid_request",
          message: "No open question matches, so use a requestId from t3_pending_request_list.",
        });
        assert.deepInclude(
          yield* runRespond({
            requestId: unrelatedReq,
            answers: { q1: "Allow (Recommended)" },
          }),
          {
            code: "invalid_request",
            message: "No open question matches, so use a requestId from t3_pending_request_list.",
          },
        );

        // Explicit threadId pointing at parent must NOT silently redirect to child.
        assert.deepInclude(yield* runRead({ threadId: parentId, requestId: childReq }), {
          code: "invalid_request",
        });

        // Permission requests must never be readable or answerable as user questions.
        assert.deepInclude(yield* runRead({ requestId: permissionReq }), {
          code: "invalid_request",
        });
        assert.deepInclude(
          yield* runRespond({
            requestId: permissionReq,
            answers: { q1: "Allow (Recommended)" },
          }),
          { code: "invalid_request" },
        );
        assert.equal(dispatched.length, 0);
      }),
  );

  it.effect(
    "refuses t3_pending_request_respond without threadId when the owned child runs above caller modes",
    () =>
      Effect.gen(function* () {
        const childReq = RuntimeRequestId.make("child-elevated-req");
        const { runRespond, dispatched } = makeHarness({
          parentShell: liveThreadShell(parentId, {
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
          }),
          childShell: {
            ...liveThreadShell(childId, {
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent",
            },
          },
          parentSubagents: [
            makeSubagent({
              id: NodeId.make("node:delegated-task:child-1"),
              childThreadId: childId,
              status: "waiting",
            }),
          ],
          requestsByThread: new Map([[childId, [makePendingUserInput(childId, childReq)]]]),
        });

        const refused = yield* runRespond({
          requestId: childReq,
          answers: { q1: "Allow (Recommended)" },
        });
        assert.deepInclude(refused, { code: "runtime_mode_escalation_denied" });
        assert.equal(dispatched.length, 0);
      }),
  );

  it.effect(
    "refuses read and respond without threadId when two owned local subagents share the same pending requestId",
    () =>
      Effect.gen(function* () {
        const sharedReq = RuntimeRequestId.make("native-shared-req-1");
        const { runRead, runRespond, dispatched } = makeHarness({
          parentSubagents: [
            makeSubagent({
              id: NodeId.make("node:delegated-task:child-1"),
              childThreadId: childId,
              status: "waiting",
            }),
            makeSubagent({
              id: NodeId.make("node:delegated-task:child-2"),
              childThreadId: child2Id,
              status: "waiting",
            }),
          ],
          requestsByThread: new Map([
            [childId, [makePendingUserInput(childId, sharedReq)]],
            [child2Id, [makePendingUserInput(child2Id, sharedReq)]],
          ]),
        });

        assert.deepInclude(yield* runRead({ requestId: sharedReq }), {
          code: "invalid_request",
          message:
            "More than one subagent has that pending request id. Pass `threadId` to pick one.",
        });
        assert.deepInclude(
          yield* runRespond({
            requestId: sharedReq,
            answers: { q1: "Allow (Recommended)" },
          }),
          {
            code: "invalid_request",
            message:
              "More than one subagent has that pending request id. Pass `threadId` to pick one.",
          },
        );
        assert.equal(dispatched.length, 0);

        // Passing threadId explicitly resolves the ambiguity cleanly.
        assert.deepEqual(
          yield* runRespond({
            threadId: childId,
            requestId: sharedReq,
            answers: { q1: "Allow (Recommended)" },
          }),
          { sequence: 1 },
        );
        assert.equal(dispatched.length, 1);
      }),
  );

  it.effect("does not answer the other local child when a question lookup fails", () =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make("native-shared-req");
      const { runRespond, dispatched } = makeHarness({
        unreadable: childId,
        parentSubagents: [childId, child2Id].map((id) =>
          makeSubagent({ id: NodeId.make("task:" + id), childThreadId: id, status: "waiting" }),
        ),
        requestsByThread: new Map(
          [childId, child2Id].map((id) => [id, [makePendingUserInput(id, requestId)]]),
        ),
      });
      const result = yield* runRespond({ requestId, answers: { q1: "Go" } });
      assert.deepEqual(dispatched, []);
      assert.include(result && "message" in result ? result.message : "", "threadId");
    }),
  );
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"a\\"b"': "Ambiguous" }, ['a"b', 'a\\"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("answers a question named by its text or heading, and names the ids when none fits", () =>
  Effect.gen(function* () {
    const color = { id: "q1", header: "Color", question: "Which color?" };
    const size = { id: "q2", header: "Size", question: "Which size?" };
    const read = (answers: Record<string, string>, second = size) =>
      answersToQuestions(answers, [color, second]);
    const both = { q1: "Red", q2: "L" };

    expect(yield* read({ "Which color?": "Red", Size: "L" })).toEqual(both);
    expect(yield* read({ q1: "Red" })).toEqual({ q1: "Red" });
    expect(yield* read({ ...both, colour: "Red" })).toEqual({ ...both, colour: "Red" });
    expect((yield* Effect.flip(read({ colour: "Red", q2: "L" }))).message).toBe(
      'No question "colour". Answer by id: q1 (Which color?).',
    );
    // Two questions under one heading: neither is meant for certain.
    const alike = read({ Color: "Red", q2: "L" }, { ...size, header: "Color" });
    expect((yield* Effect.flip(alike)).message).toBe(
      'No question "Color". Answer by id: q1 (Which color?).',
    );
  }),
);
