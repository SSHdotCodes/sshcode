import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2UserInputQuestion,
  type OrchestratorMcpAskUserInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import {
  ConditionalQuestionStore,
  initialConditionalQuestionChain,
  MAX_CONDITIONAL_QUESTION_CHAINS,
} from "./ConditionalUserQuestion.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as UnansweredQuestionReactor from "./UnansweredQuestionReactor.ts";
import { taskReference } from "./taskReference.ts";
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

const adapterRegistryLayer = ProviderAdapterRegistry.layerFromAdapters([adapter]);

function makeLayer(
  databaseLayer: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) {
  const replay = ProviderReplayHarness.layerWithRegistry(
    { name: "conditional-questions" },
    adapterRegistryLayer,
    { databaseLayer, runEffectWorker: false },
  );
  const core = Layer.mergeAll(
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(databaseLayer));
  const base = replay.pipe(Layer.provideMerge(core));
  const settingsLayer = ServerSettings.layerTest();
  const threadManagementLayer = ThreadManagementService.layer.pipe(
    Layer.provideMerge(base),
    Layer.provide(settingsLayer),
  );
  const mcpServiceLayer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        folderForThread: () => Effect.succeedNone,
      }),
    ),
    Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) })),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getModelFailures: Effect.succeed(new Map()),
      }),
    ),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(adapterRegistryLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(settingsLayer),
    Layer.provideMerge(threadManagementLayer),
  );
  return Layer.mergeAll(UnansweredQuestionReactor.layer, DelegatedTaskQuestionReactor.layer).pipe(
    Layer.provideMerge(mcpServiceLayer),
  );
}

const askOption = (label: string) => ({ label });

const threadScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:test"),
  requestNamespace: `session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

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

const askViaMcp = (
  threadId: ThreadId,
  key: string,
  questions: OrchestratorMcpAskUserInput["questions"],
) =>
  Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    return yield* mcp.askUser(threadScope(threadId), {
      clientRequestId: key,
      questions,
    });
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

const deployQuestions: OrchestratorMcpAskUserInput["questions"] = [
  { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
  {
    question: "Environment?",
    options: [askOption("Staging (Recommended)"), askOption("Prod")],
    when: "Yes",
  },
  { question: "Region?", options: [askOption("us-east-1"), askOption("eu-west-1")], when: "Prod" },
];

describe("review 2: conditional ask_user", () => {
  it.effect(
    "after Stop, answering step 1 opens step 2 on the stopped run and its own timer still delivers one combined message",
    () =>
      Effect.gen(function* () {
        const reactor = yield* UnansweredQuestionReactor.UnansweredQuestionReactor;
        yield* reactor.start();
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, runId } = yield* createThreadWithRun("r2-stop-then-answer");
        const { requestId: step1 } = yield* askViaMcp(
          threadId,
          "r2-stop-then-answer",
          deployQuestions.slice(0, 2),
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("r2-stop"),
          threadId,
          runId,
          holdQueue: true,
        });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-stop-answer-1"),
          threadId,
          requestId: step1,
          answers: { q1: "Yes" },
        });
        const pending = yield* pendingUserInputs(threadId);
        assert.equal(pending.length, 1);
        assert.notEqual(pending[0]!.request.id, step1);
        assert.equal((yield* asyncAnswerMessages(threadId)).length, 0);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        yield* TestClock.adjust("10 minutes");
        yield* Effect.repeat(
          asyncAnswerMessages(threadId).pipe(Effect.map((items) => items.length)),
          { until: (count) => count >= 1 },
        );
        const messages = yield* asyncAnswerMessages(threadId);
        assert.equal(messages.length, 1);
        assert.include(messages[0]!.text, "Deploy?\nYes");
        assert.include(messages[0]!.text, "Environment?\nNo answer after 10 minutes");
        assert.equal((yield* pendingUserInputs(threadId)).length, 0);
      }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.effect("after a restart with step 3 pending, steps 1 and 2 are both recovered", () =>
    Effect.gen(function* () {
      const persistence = yield* Layer.build(Layer.fresh(SqlitePersistence.layerMemory));
      const dbLayer = Layer.succeedContext(persistence);
      let threadId!: ThreadId;
      let step3!: RuntimeRequestId;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const created = yield* createThreadWithRun("r2-restart-step3");
        threadId = created.threadId;
        const { requestId: step1 } = yield* askViaMcp(
          threadId,
          "r2-restart-step3",
          deployQuestions,
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-restart-step3:1"),
          threadId,
          requestId: step1,
          answers: { q1: "Yes" },
        });
        const step2 = (yield* pendingUserInputs(threadId))[0]!.request.id;
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-restart-step3:2"),
          threadId,
          requestId: step2,
          answers: { q2: "Prod" },
        });
        step3 = (yield* pendingUserInputs(threadId))[0]!.request.id;
      }).pipe(Effect.provide(makeLayer(dbLayer)));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-restart-step3:3"),
          threadId,
          requestId: step3,
          answers: { q3: "eu-west-1" },
        });
        const messages = yield* asyncAnswerMessages(threadId);
        assert.equal(messages.length, 1);
        assert.equal(messages[0]!.text, "Deploy?\nYes\n\nEnvironment?\nProd\n\nRegion?\neu-west-1");
      }).pipe(Effect.provide(makeLayer(dbLayer)));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "eviction: an evicted chain at step 2 recovers step 1; an evicted chain at step 1 loses its follow-up",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const atStep1 = yield* createThreadWithRun("r2-evict-step1");
        const atStep2 = yield* createThreadWithRun("r2-evict-step2");
        const { requestId: b1 } = yield* askViaMcp(
          atStep1.threadId,
          "r2-evict-b",
          deployQuestions.slice(0, 2),
        );
        const { requestId: a1 } = yield* askViaMcp(
          atStep2.threadId,
          "r2-evict-a",
          deployQuestions.slice(0, 2),
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-evict-a:1"),
          threadId: atStep2.threadId,
          requestId: a1,
          answers: { q1: "Yes" },
        });
        const a2 = (yield* pendingUserInputs(atStep2.threadId))[0]!.request.id;
        const filler = yield* createThreadWithRun("r2-evict-filler");
        for (let index = 0; index < MAX_CONDITIONAL_QUESTION_CHAINS; index++) {
          yield* askViaMcp(
            filler.threadId,
            `r2-evict-filler-${index}`,
            deployQuestions.slice(0, 2),
          );
        }
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-evict-a:2"),
          threadId: atStep2.threadId,
          requestId: a2,
          answers: { q2: "Prod" },
        });
        const aMessages = yield* asyncAnswerMessages(atStep2.threadId);
        assert.equal(aMessages[0]?.text, "Deploy?\nYes\n\nEnvironment?\nProd");

        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("r2-evict-b:1"),
          threadId: atStep1.threadId,
          requestId: b1,
          answers: { q1: "Yes" },
        });
        // Documents current behavior: the follow-up is skipped and q1 alone is delivered.
        assert.equal((yield* pendingUserInputs(atStep1.threadId)).length, 0);
        assert.equal((yield* asyncAnswerMessages(atStep1.threadId))[0]?.text, "Deploy?\nYes");
      }).pipe(Effect.provide(makeLayer())),
  );
});
