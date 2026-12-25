import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConditionalUserInputQuestion,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UnansweredQuestionReactor from "./UnansweredQuestionReactor.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for conditional question stepping"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

function makeLayer(
  databaseLayer: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) {
  const replay = ProviderReplayHarness.layerWithRegistry(
    { name: "conditional-questions" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer, runEffectWorker: false },
  );
  const core = Layer.mergeAll(
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(databaseLayer));
  const base = replay.pipe(Layer.provideMerge(core));
  return UnansweredQuestionReactor.layer.pipe(Layer.provideMerge(base));
}

const plainOption = (label: string) => ({ label, description: label });

const makeQuestion = (
  id: string,
  question: string,
  options: ReadonlyArray<string>,
  extra: Partial<OrchestrationV2ConditionalUserInputQuestion> = {},
): OrchestrationV2ConditionalUserInputQuestion => ({
  id,
  header: "Question",
  question,
  options: options.map(plainOption),
  allowCustomAnswer: true,
  ...extra,
});

const stripWhen = (
  question: OrchestrationV2ConditionalUserInputQuestion,
): OrchestrationV2UserInputQuestion => {
  const { when: _when, ...plain } = question;
  return plain;
};

const createThreadWithRun = (threadKey: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:${threadKey}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadKey}`),
      threadId,
      projectId: ProjectId.make(`project:${threadKey}`),
      title: threadKey,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${threadKey}`),
      threadId,
      messageId: MessageId.make(`start:${threadKey}`),
      text: "Start work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
    return { threadId, runId: run.id, rootNodeId: run.rootNodeId! };
  });

const askConditional = (input: {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly questions: ReadonlyArray<OrchestrationV2ConditionalUserInputQuestion>;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const requestId = RuntimeRequestId.make(`request:${input.key}`);
    const hasConditional = input.questions.some((question) => question.when !== undefined);
    const initialQuestions = hasConditional
      ? input.questions.filter((question) => question.when === undefined).map(stripWhen)
      : input.questions.map(stripWhen);
    yield* orchestrator.dispatch({
      type: "user_question.ask",
      commandId: CommandId.make(`ask:${input.key}`),
      threadId: input.threadId,
      runId: input.runId,
      nodeId: input.rootNodeId,
      requestId,
      turnItemId: TurnItemId.make(`item:${input.key}`),
      questions: initialQuestions,
      ...(hasConditional ? { conditionalQuestions: input.questions } : {}),
    });
    return requestId;
  });

const pendingUserInputs = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const records = yield* projections.getThreadRecords(threadId, ["runtimeRequests", "turnItems"]);
    return records.runtimeRequests
      .filter((request) => request.kind === "user_input" && request.status === "pending")
      .map((request) => ({
        request,
        item: records.turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === request.id,
        ),
      }));
  });

const asyncAnswerMessages = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const records = yield* projections.getThreadRecords(threadId, ["messages"]);
    return records.messages.filter((message) => message.id.startsWith("async-answer:"));
  });

describe("thread.user-input.keep-open", () => {
  it.effect("starts an open question's wait over, and is no error once it is answered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const created = yield* createThreadWithRun("keep-open");
      const requestId = yield* askConditional({
        key: "keep-open",
        ...created,
        questions: [makeQuestion("q1", "Deploy?", ["Yes (Recommended)", "No"])],
      });
      const before = (yield* pendingUserInputs(created.threadId))[0]!;
      yield* TestClock.adjust("9 minutes");
      yield* orchestrator.dispatch({
        type: "thread.user-input.keep-open",
        commandId: CommandId.make("keep-open:1"),
        threadId: created.threadId,
        requestId,
      });
      const after = (yield* pendingUserInputs(created.threadId))[0]!;
      assert.equal(
        DateTime.toEpochMillis(after.item!.updatedAt) -
          DateTime.toEpochMillis(before.item!.updatedAt),
        9 * 60_000,
      );
      assert.deepEqual(
        { ...after, item: { ...after.item!, updatedAt: before.item!.updatedAt } },
        before,
      );

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("keep-open:answer"),
        threadId: created.threadId,
        requestId,
        answers: { q1: "No" },
      });
      const late = yield* orchestrator.dispatch({
        type: "thread.user-input.keep-open",
        commandId: CommandId.make("keep-open:2"),
        threadId: created.threadId,
        requestId,
      });
      assert.lengthOf(late.storedEvents, 0);
      assert.lengthOf(yield* pendingUserInputs(created.threadId), 0);
    }).pipe(Effect.provide(makeLayer())),
  );
});

// Review 1 of t3/ask-when-2: each test states the behaviour the brief asks for and fails on 6619f3ce8a.
describe("ask_user when: review 1", () => {
  it.effect("after a restart with step 2 pending, the agent still receives step 1's answer", () =>
    Effect.gen(function* () {
      const persistence = yield* Layer.build(Layer.fresh(SqlitePersistence.layerMemory));
      const dbLayer = Layer.succeedContext(persistence);

      let threadId!: ThreadId;
      let step2Id!: RuntimeRequestId;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const created = yield* createThreadWithRun("restart-step2");
        threadId = created.threadId;
        const step1Id = yield* askConditional({
          key: "restart-step2",
          ...created,
          questions: [
            makeQuestion("q1", "Deploy?", ["Yes (Recommended)", "No"]),
            makeQuestion("q2", "Environment?", ["Staging", "Prod"], { when: "Yes" }),
          ],
        });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:restart-step2:1"),
          threadId,
          requestId: step1Id,
          answers: { q1: "Yes (Recommended)" },
        });
        step2Id = (yield* pendingUserInputs(threadId))[0]!.request.id;
      }).pipe(Effect.provide(makeLayer(dbLayer)));

      // Fresh Orchestrator = the process after a restart; the chain store is empty.
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:restart-step2:2"),
          threadId,
          requestId: step2Id,
          answers: { q2: "Staging" },
        });
        const messages = yield* asyncAnswerMessages(threadId);
        assert.equal(messages.length, 1);
        // On 6619f3ce8a the text is only "Environment?\nStaging": the owner's answer to
        // q1 was recorded on card 1 but never reaches the agent.
        assert.include(messages[0]!.text, "Deploy?\nYes (Recommended)");
      }).pipe(Effect.provide(makeLayer(dbLayer)));
    }).pipe(Effect.scoped),
  );

  it.effect("Stop while step 2 is pending treats the call like an ordinary ask_user card", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;

      // Control: an ordinary card survives Stop and its answer still reaches the agent.
      const plain = yield* createThreadWithRun("stop-plain");
      const plainId = yield* askConditional({
        key: "stop-plain",
        ...plain,
        questions: [makeQuestion("q1", "Deploy?", ["Yes (Recommended)", "No"])],
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:stop-plain"),
        threadId: plain.threadId,
        runId: plain.runId,
        holdQueue: true,
      });
      const plainPending = yield* pendingUserInputs(plain.threadId);
      assert.deepEqual(
        plainPending.map((entry) => entry.request.id),
        [plainId],
      );

      // Conditional: q1 answered, q2 pending, then the same Stop the client sends.
      const chained = yield* createThreadWithRun("stop-chained");
      const step1Id = yield* askConditional({
        key: "stop-chained",
        ...chained,
        questions: [
          makeQuestion("q1", "Deploy?", ["Yes (Recommended)", "No"]),
          makeQuestion("q2", "Environment?", ["Staging", "Prod"], { when: "Yes" }),
        ],
      });
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:stop-chained:1"),
        threadId: chained.threadId,
        requestId: step1Id,
        answers: { q1: "Yes (Recommended)" },
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:stop-chained"),
        threadId: chained.threadId,
        runId: chained.runId,
        holdQueue: true,
      });
      const pending = yield* pendingUserInputs(chained.threadId);
      const messages = yield* asyncAnswerMessages(chained.threadId);
      // Either the step card stays answerable like the ordinary card above, or q1's
      // answer is delivered. On 6619f3ce8a neither happens: the card is cancelled and
      // the owner's answer to q1 is silently dropped.
      assert.isTrue(
        pending.length === 1 ||
          messages.some((message) => message.text.includes("Deploy?\nYes (Recommended)")),
        `pending=${pending.length} messages=${messages.length}`,
      );
    }).pipe(Effect.provide(makeLayer())),
  );
});
