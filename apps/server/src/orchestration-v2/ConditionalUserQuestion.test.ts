import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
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
import { AttachmentClaimError } from "./AttachmentClaims.ts";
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
    Layer.provide(
      Layer.mock(LocalFiles.LocalFileAttachments)({ storeQuestionImages: fakeQuestionImages }),
    ),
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

/** Each ask's workspace, and whether its pictures were confined to it. */
const pictureConfinements: Array<readonly [string | null, boolean]> = [];

/** Stands in for the copy into the attachment store; relative paths fail as the real one does. */
const fakeQuestionImages: LocalFiles.LocalFileAttachments["Service"]["storeQuestionImages"] = (
  input,
) => {
  pictureConfinements.push([input.workspaceRoot, input.shared]);
  const relative = input.paths.find((path) => !path.startsWith("/"));
  if (relative !== undefined)
    return Effect.fail(
      new AttachmentClaimError({ message: `Image ${relative}: use an absolute path.` }),
    );
  return Effect.succeed(
    input.paths.map((path) => {
      const name = path.slice(path.lastIndexOf("/") + 1);
      return {
        attachmentId: ChatAttachmentId.make(`card-${name.replace(".", "-")}`),
        name,
        mimeType: "image/png",
      };
    }),
  );
};

const threadScope = (
  threadId: ThreadId,
  requestNamespace = `session:${threadId}`,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:test"),
  requestNamespace,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const createThreadWithRun = (threadKey: string, worktreePath: string | null = null) =>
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
      worktreePath,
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
  requestNamespace?: string,
) =>
  Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    return yield* mcp.askUser(threadScope(threadId, requestNamespace), {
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

it.effect.each(["interrupted", "completed", "failed"] as const)(
  "a late answer before card cleanup needs a subagent with work left (%s)",
  (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const lead = yield* createThreadWithRun("late-answer");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:late-answer"),
        parentThreadId: lead.threadId,
        parentRunId: lead.runId,
        parentNodeId: lead.rootNodeId,
        task: "Review",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadRecords(lead.threadId, ["subagents"]))
        .subagents[0]!;
      const threadId = task.childThreadId!;
      const { requestId } = yield* askViaMcp(threadId, "question", [{ question: "Which file?" }]);
      const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      // The run has ended but the parent's cleanup has not yet taken the child lock.
      yield* projections.apply({
        id: EventId.make("end-before-answer"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          status,
          startedAt: now,
          completedAt: now,
          ...(status === "failed" && {
            automaticProviderRetry: {
              status: "scheduled",
              attempt: 1,
              scheduledAt: DateTime.formatIso(DateTime.add(now, { seconds: 5 })),
            },
          }),
        },
      });
      assert.lengthOf(yield* pendingUserInputs(threadId), 1);
      const answer = yield* Effect.exit(
        orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("late-answer"),
          threadId,
          requestId,
          mcpCallerThreadId: lead.threadId,
          answers: { q1: "Example" },
        }),
      );
      if (status === "failed") {
        assert.isTrue(Exit.isSuccess(answer));
        assert.lengthOf(yield* asyncAnswerMessages(threadId), 1);
        return;
      }
      assert.isTrue(Exit.isFailure(answer));
      assert.isEmpty(yield* asyncAnswerMessages(threadId));
      assert.lengthOf((yield* projections.getThreadRecords(threadId, ["runs"])).runs, 1);
      yield* orchestrator.recoverDelegatedTask(threadId, run.id);
      assert.isEmpty(yield* pendingUserInputs(threadId));
    }).pipe(Effect.provide(makeLayer())),
);

describe("ask_user with a key used before", () => {
  it.effect("finds its card after a restart, and refuses the key for another question", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId } = yield* createThreadWithRun("asked-before");
      const questions = [
        { question: "Which target?", options: [askOption("Web"), askOption("Phone")] },
        { question: "Which phone?", when: "Phone" },
        { question: "When?" },
      ];
      const first = yield* askViaMcp(threadId, "target", questions);
      // The agent's program came back with new credentials.
      const again = yield* askViaMcp(threadId, "target", questions, "session:after-restart");
      assert.deepEqual(again, first);
      assert.lengthOf(yield* pendingUserInputs(threadId), 1);

      const other = yield* askViaMcp(threadId, "target", [{ question: "Ship it now?" }]).pipe(
        Effect.flip,
      );
      assert.equal(
        other.message,
        `clientRequestId already used for ${first.requestId}. Use a new key for a different card.`,
      );

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:asked-before"),
        threadId,
        requestId: first.requestId,
        answers: { q1: "Web", q3: "Today" },
      });
      const answered = yield* askViaMcp(threadId, "target", questions);
      assert.equal(answered.requestId, first.requestId);
      assert.equal(answered.note, "The user already answered or closed this card.");
      assert.lengthOf(yield* pendingUserInputs(threadId), 0);
    }).pipe(Effect.provide(makeLayer())),
  );
});

describe("ask_user pictures", () => {
  it.effect("put each picture on its question or option and keep the picked one in history", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* createThreadWithRun("pictures", "/work/pictures");
      const asked = yield* askViaMcp(threadId, "pictures", [
        {
          question: "Which looks better?",
          image: "/shots/current.png",
          options: [
            { label: "A", image: "/shots/a.png" },
            { label: "B", image: "/shots/b.png" },
            { label: "Neither" },
          ],
        },
      ]);
      const card = (yield* pendingUserInputs(threadId))[0]?.item;
      assert.equal(card?.type, "user_input_request");
      if (card?.type !== "user_input_request") return;
      const question = card.questions[0]!;
      assert.equal(question.image?.name, "current.png");
      assert.deepEqual(
        question.options.map((option) => option.image?.name),
        ["a.png", "b.png", undefined],
      );

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:pictures"),
        threadId,
        requestId: asked.requestId,
        answers: { q1: "B" },
      });
      const answered = (yield* projections.getThreadRecords(threadId, [
        "turnItems",
      ])).turnItems.find(
        (item) => item.type === "user_input_request" && item.requestId === asked.requestId,
      );
      assert.deepEqual(
        answered?.type === "user_input_request"
          ? answered.questionAnswer?.pickedImagesByQuestionId
          : undefined,
        { q1: [question.options[1]!.image!] },
      );
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("does not confine an unshared chat's pictures to its workspace", () =>
    Effect.gen(function* () {
      const picture = [{ question: "Which looks better?", image: "/shots/a.png" }];
      const own = yield* createThreadWithRun("own-pictures", "/work/own");
      pictureConfinements.length = 0;
      yield* askViaMcp(own.threadId, "own", picture);
      assert.deepEqual(pictureConfinements, [["/work/own", false]]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("refuse the whole card when one picture is bad", () =>
    Effect.gen(function* () {
      const { threadId } = yield* createThreadWithRun("bad-picture", "/work/bad-picture");
      const exit = yield* Effect.exit(
        askViaMcp(threadId, "bad-picture", [
          {
            question: "Which looks better?",
            options: [
              { label: "A", image: "/shots/a.png" },
              { label: "B", image: "shots/b.png" },
            ],
          },
        ]),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "shots/b.png");
      assert.equal((yield* pendingUserInputs(threadId)).length, 0);
    }).pipe(Effect.provide(makeLayer())),
  );
});

describe("server-stepped conditional ask_user", () => {
  it.effect("keeps a call without when on the exact old path through real askUser", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* createThreadWithRun("no-when");
      const asked = yield* askViaMcp(threadId, "no-when", [
        { question: "Ship it?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        { question: "Notes?" },
      ]);
      assert.equal(asked.status, "asked");
      assert.include(asked.note, "Card sent.");
      assert.include(asked.note, "unless any question is important");
      assert.include(asked.note, "over 70 min old at restart");

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:no-when"),
        threadId,
        requestId: asked.requestId,
        answers: { q1: "Yes (Recommended)", q2: "Looks good" },
      });

      const records = yield* projections.getThreadRecords(threadId, [
        "runtimeRequests",
        "messages",
      ]);
      assert.equal(records.runtimeRequests.length, 1);
      assert.equal(records.runtimeRequests[0]?.status, "resolved");
      const answers = yield* asyncAnswerMessages(threadId);
      assert.equal(answers.length, 1);
      assert.equal(answers[0]?.id, `async-answer:${asked.requestId}`);
      assert.equal(answers[0]?.text, "Ship it?\nYes (Recommended)\n\nNotes?\nLooks good");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("steps through one follow-up, keeps original keys, and omits unasked questions", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* createThreadWithRun("one-followup");
      const { requestId: step1Id } = yield* askViaMcp(threadId, "one-followup", [
        { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        {
          question: "Which environment?",
          options: [askOption("Staging"), askOption("Prod")],
          when: "Yes",
        },
        { question: "Release notes?" },
        {
          question: "Prod region?",
          options: [askOption("us-east-1"), askOption("eu-west-1")],
          when: "Prod",
        },
      ]);

      const pending1 = yield* pendingUserInputs(threadId);
      assert.equal(pending1.length, 1);
      assert.equal(pending1[0]?.request.id, step1Id);
      assert.equal(pending1[0]?.item?.type, "user_input_request");
      if (pending1[0]?.item?.type === "user_input_request") {
        // Original keys q1 and q3 are preserved on step 1, with no `when` on the card.
        assert.deepEqual(
          pending1[0].item.questions.map((question) => question.id),
          ["q1", "q3"],
        );
        for (const question of pending1[0].item.questions) {
          assert.isFalse("when" in question);
        }
      }

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:one-followup:1"),
        threadId,
        requestId: step1Id,
        answers: { q1: "Yes (Recommended)", q3: "Cut 1.2" },
      });

      // Step 1 resolved without delivering a premature message; Step 2 appears with original key q2.
      assert.equal((yield* asyncAnswerMessages(threadId)).length, 0);
      const pending2 = yield* pendingUserInputs(threadId);
      assert.equal(pending2.length, 1);
      const step2Id = pending2[0]!.request.id;
      assert.notEqual(step2Id, step1Id);
      if (pending2[0]?.item?.type === "user_input_request") {
        assert.deepEqual(
          pending2[0].item.questions.map((question) => question.id),
          ["q2"],
        );
        assert.isFalse("when" in pending2[0].item.questions[0]!);
      }

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:one-followup:2"),
        threadId,
        requestId: step2Id,
        answers: { q2: "Staging" },
      });

      assert.equal((yield* pendingUserInputs(threadId)).length, 0);
      const messages = yield* asyncAnswerMessages(threadId);
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.id, `async-answer:${step2Id}`);
      // Original order (q1, q2, q3) with unasked q4 absent.
      assert.equal(
        messages[0]?.text,
        "Deploy?\nYes (Recommended)\n\nWhich environment?\nStaging\n\nRelease notes?\nCut 1.2",
      );

      // History retains each answered card under its original question keys.
      const records = yield* projections.getThreadRecords(threadId, ["turnItems"]);
      const cards = records.turnItems.filter((item) => item.type === "user_input_request");
      assert.equal(cards.length, 2);
      assert.deepEqual(cards[0]?.questionAnswer?.answers, {
        q1: "Yes (Recommended)",
        q3: "Cut 1.2",
      });
      assert.deepEqual(cards[1]?.questionAnswer?.answers, { q2: "Staging" });
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("steps through a chain of two follow-ups (3 cards total)", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId } = yield* createThreadWithRun("chain-two");
      const { requestId: step1Id } = yield* askViaMcp(threadId, "chain-two", [
        { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        {
          question: "Environment?",
          options: [askOption("Staging"), askOption("Prod")],
          when: "Yes",
        },
        {
          question: "Region?",
          options: [askOption("us-east-1"), askOption("eu-west-1")],
          when: "Prod",
        },
      ]);

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:chain:1"),
        threadId,
        requestId: step1Id,
        answers: { q1: "Yes (Recommended)" },
      });
      const step2Id = (yield* pendingUserInputs(threadId))[0]!.request.id;

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:chain:2"),
        threadId,
        requestId: step2Id,
        answers: { q2: "Prod" },
      });
      const pending3 = yield* pendingUserInputs(threadId);
      assert.equal(pending3.length, 1);
      const step3Id = pending3[0]!.request.id;
      if (pending3[0]?.item?.type === "user_input_request") {
        assert.deepEqual(
          pending3[0].item.questions.map((question) => question.id),
          ["q3"],
        );
      }
      assert.equal((yield* asyncAnswerMessages(threadId)).length, 0);

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:chain:3"),
        threadId,
        requestId: step3Id,
        answers: { q3: "us-east-1" },
      });

      assert.equal((yield* pendingUserInputs(threadId)).length, 0);
      const messages = yield* asyncAnswerMessages(threadId);
      assert.equal(messages.length, 1);
      assert.equal(
        messages[0]?.text,
        "Deploy?\nYes (Recommended)\n\nEnvironment?\nProd\n\nRegion?\nus-east-1",
      );
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "triggers follow-up when any option of a multi-select answer matches, including with an added typed note",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId } = yield* createThreadWithRun("multi-select");
        const { requestId: step1Id } = yield* askViaMcp(threadId, "multi-select", [
          {
            question: "Targets?",
            options: [askOption("Web"), askOption("Mobile (Recommended)"), askOption("Desktop")],
            multiSelect: true,
          },
          {
            question: "iOS or Android?",
            options: [askOption("iOS"), askOption("Android")],
            when: "Mobile",
          },
        ]);

        // Both web and phone send `[...selectedOptionValues, customAnswer]` for multi-select + note.
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:multi:1"),
          threadId,
          requestId: step1Id,
          answers: { q1: ["Web", "Mobile (Recommended)", "also verify dark mode"] },
        });

        const pending2 = yield* pendingUserInputs(threadId);
        assert.equal(pending2.length, 1);
        assert.equal(pending2[0]?.item?.type, "user_input_request");
        if (pending2[0]?.item?.type === "user_input_request") {
          assert.deepEqual(
            pending2[0].item.questions.map((question) => question.id),
            ["q2"],
          );
        }

        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:multi:2"),
          threadId,
          requestId: pending2[0]!.request.id,
          answers: { q2: "iOS" },
        });
        const messages = yield* asyncAnswerMessages(threadId);
        assert.equal(messages.length, 1);
        assert.equal(
          messages[0]?.text,
          "Targets?\n- Web\n- Mobile (Recommended)\n- also verify dark mode\n\niOS or Android?\niOS",
        );
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "typed text matching no label (and typed text marked unselected) triggers nothing, while legacy answer equal to a label triggers",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;

        // 1. Typed text that equals no label triggers nothing.
        const typedNoMatch = yield* createThreadWithRun("typed-no-match");
        const { requestId: req1 } = yield* askViaMcp(typedNoMatch.threadId, "typed-no-match", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "When?",
            options: [askOption("Tonight"), askOption("Tomorrow")],
            when: "Yes",
          },
        ]);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:typed-no-match"),
          threadId: typedNoMatch.threadId,
          requestId: req1,
          answers: { q1: "Wait until after the meeting" },
        });
        assert.equal((yield* pendingUserInputs(typedNoMatch.threadId)).length, 0);
        const msgs1 = yield* asyncAnswerMessages(typedNoMatch.threadId);
        assert.equal(msgs1.length, 1);
        assert.equal(msgs1[0]?.text, "Deploy?\nWait until after the meeting");

        // 2. Explicit empty selection metadata prevents typed text from triggering even if it spells a label.
        const typedExplicit = yield* createThreadWithRun("typed-explicit");
        const { requestId: req2 } = yield* askViaMcp(typedExplicit.threadId, "typed-explicit", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "When?",
            options: [askOption("Tonight"), askOption("Tomorrow")],
            when: "Yes",
          },
        ]);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:typed-explicit"),
          threadId: typedExplicit.threadId,
          requestId: req2,
          answers: { q1: "Yes" },
          selectedOptionLabelsByQuestionId: { q1: [] },
        });
        assert.equal((yield* pendingUserInputs(typedExplicit.threadId)).length, 0);
        assert.equal((yield* asyncAnswerMessages(typedExplicit.threadId)).length, 1);

        // 3. Legacy answer without selection metadata equal to an option label (without Recommended suffix) triggers.
        const legacy = yield* createThreadWithRun("legacy-trigger");
        const { requestId: req3 } = yield* askViaMcp(legacy.threadId, "legacy-trigger", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "When?",
            options: [askOption("Tonight"), askOption("Tomorrow")],
            when: "Yes",
          },
        ]);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:legacy-trigger:1"),
          threadId: legacy.threadId,
          requestId: req3,
          answers: { q1: "Yes" },
        });
        const legacyPending = yield* pendingUserInputs(legacy.threadId);
        assert.equal(legacyPending.length, 1);
        if (legacyPending[0]?.item?.type === "user_input_request") {
          assert.deepEqual(
            legacyPending[0].item.questions.map((question) => question.id),
            ["q2"],
          );
        }
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "automatic pick triggers the follow-up and the follow-up's own 10-minute timer applies",
    () =>
      Effect.gen(function* () {
        const reactor = yield* UnansweredQuestionReactor.UnansweredQuestionReactor;
        yield* reactor.start();
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        const { threadId } = yield* createThreadWithRun("auto-pick");
        const { requestId: step1Id } = yield* askViaMcp(threadId, "auto-pick", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "When?",
            options: [askOption("Tonight (Recommended)"), askOption("Tomorrow")],
            when: "Yes",
          },
        ]);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        // After 10 minutes, Step 1 auto-picks "Yes (Recommended)" and reveals Step 2.
        yield* TestClock.adjust("10 minutes");
        yield* Effect.repeat(
          pendingUserInputs(threadId).pipe(Effect.map((items) => items[0]?.request.id)),
          { until: (id) => id !== undefined && id !== step1Id },
        );
        const step2Id = (yield* pendingUserInputs(threadId))[0]!.request.id;
        assert.equal((yield* asyncAnswerMessages(threadId)).length, 0);

        // After 9 more minutes, Step 2 is still waiting on its own 10-minute timer.
        yield* TestClock.adjust("9 minutes");
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        assert.equal((yield* pendingUserInputs(threadId))[0]?.request.id, step2Id);
        assert.equal((yield* asyncAnswerMessages(threadId)).length, 0);

        // At 10 minutes for Step 2, Step 2 auto-picks and delivers the combined answer.
        yield* TestClock.adjust("1 minute");
        yield* Effect.repeat(
          asyncAnswerMessages(threadId).pipe(Effect.map((items) => items.length)),
          { until: (count) => count === 1 },
        );
        assert.equal((yield* pendingUserInputs(threadId)).length, 0);
        const messages = yield* asyncAnswerMessages(threadId);
        assert.include(
          messages[0]!.text,
          "Deploy?\nNo answer after 10 minutes, so going with the recommended option: Yes (Recommended)",
        );
        assert.include(
          messages[0]!.text,
          "When?\nNo answer after 10 minutes, so going with the recommended option: Tonight (Recommended)",
        );
      }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.effect("important on a follow-up holds only that card, not step 1", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const reactor = yield* UnansweredQuestionReactor.UnansweredQuestionReactor;
      yield* reactor.start();
      yield* Effect.repeat(Effect.yieldNow, { times: 20 });

      const { threadId } = yield* createThreadWithRun("important-followup");
      const { requestId: step1Id } = yield* askViaMcp(threadId, "important-followup", [
        { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        {
          question: "Confirm spend?",
          options: [askOption("Approve"), askOption("Cancel")],
          when: "Yes",
          important: true,
        },
      ]);
      yield* Effect.repeat(Effect.yieldNow, { times: 20 });

      // Step 1 is not important: auto-picks after 10 minutes and reveals Step 2.
      yield* TestClock.adjust("10 minutes");
      yield* Effect.repeat(
        pendingUserInputs(threadId).pipe(Effect.map((items) => items[0]?.request.id)),
        { until: (id) => id !== undefined && id !== step1Id },
      );
      const step2Id = (yield* pendingUserInputs(threadId))[0]!.request.id;

      // Step 2 IS important: stays pending even after an hour.
      yield* TestClock.adjust("1 hour");
      yield* Effect.repeat(Effect.yieldNow, { times: 20 });
      assert.equal((yield* pendingUserInputs(threadId))[0]?.request.id, step2Id);
      assert.equal((yield* asyncAnswerMessages(threadId)).length, 0);

      // Answering Step 2 manually completes the chain.
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:important-followup:2"),
        threadId,
        requestId: step2Id,
        answers: { q2: "Approve" },
      });
      assert.equal((yield* pendingUserInputs(threadId)).length, 0);
      assert.equal((yield* asyncAnswerMessages(threadId)).length, 1);
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.effect(
    "dismiss/cancel ends a chain while Stop and Stop-and-send leave the pending step alive to continue when answered",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        // 1. Dismiss on step 2 ends the chain with no pending request and no message.
        const cancelled = yield* createThreadWithRun("cancel-between");
        const { requestId: cancelStep1 } = yield* askViaMcp(cancelled.threadId, "cancel-between", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "Environment?",
            options: [askOption("Staging"), askOption("Prod")],
            when: "Yes",
          },
          { question: "Region?", options: [askOption("us-east-1")], when: "Prod" },
        ]);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:cancel-between:1"),
          threadId: cancelled.threadId,
          requestId: cancelStep1,
          answers: { q1: "Yes" },
        });
        const cancelStep2 = (yield* pendingUserInputs(cancelled.threadId))[0]!.request.id;
        yield* orchestrator.dispatch({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make("dismiss:cancel-between:2"),
          threadId: cancelled.threadId,
          requestId: cancelStep2,
        });
        assert.equal((yield* pendingUserInputs(cancelled.threadId)).length, 0);
        assert.equal((yield* asyncAnswerMessages(cancelled.threadId)).length, 0);

        // 2. Stop (run.interrupt with holdQueue) on step 2 leaves the step pending; answering later continues to step 3 and delivers all answers.
        const interrupted = yield* createThreadWithRun("interrupt-between");
        const { requestId: intStep1 } = yield* askViaMcp(
          interrupted.threadId,
          "interrupt-between",
          [
            { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
            {
              question: "Environment?",
              options: [askOption("Staging"), askOption("Prod")],
              when: "Yes",
            },
            { question: "Region?", options: [askOption("us-east-1")], when: "Prod" },
          ],
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:interrupt-between:1"),
          threadId: interrupted.threadId,
          requestId: intStep1,
          answers: { q1: "Yes" },
        });
        const intStep2 = (yield* pendingUserInputs(interrupted.threadId))[0]!.request.id;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:between"),
          threadId: interrupted.threadId,
          runId: interrupted.runId,
          holdQueue: true,
        });
        assert.deepEqual(
          (yield* pendingUserInputs(interrupted.threadId)).map((entry) => entry.request.id),
          [intStep2],
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:interrupt-between:2"),
          threadId: interrupted.threadId,
          requestId: intStep2,
          answers: { q2: "Prod" },
        });
        const intStep3 = (yield* pendingUserInputs(interrupted.threadId))[0]!.request.id;
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:interrupt-between:3"),
          threadId: interrupted.threadId,
          requestId: intStep3,
          answers: { q3: "us-east-1" },
        });
        assert.equal((yield* pendingUserInputs(interrupted.threadId)).length, 0);
        const intMessages = yield* asyncAnswerMessages(interrupted.threadId);
        assert.equal(intMessages.length, 1);
        assert.equal(
          intMessages[0]?.text,
          "Deploy?\nYes\n\nEnvironment?\nProd\n\nRegion?\nus-east-1",
        );

        // 3. Stop-and-send (run.interrupt with keepHelpers + sendQueuedRunId) leaves step 2 alive.
        const stopAndSend = yield* createThreadWithRun("stop-and-send");
        const { requestId: sasStep1 } = yield* askViaMcp(stopAndSend.threadId, "stop-and-send", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "Environment?",
            options: [askOption("Staging"), askOption("Prod")],
            when: "Yes",
          },
        ]);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:sas:1"),
          threadId: stopAndSend.threadId,
          requestId: sasStep1,
          answers: { q1: "Yes" },
        });
        const sasStep2 = (yield* pendingUserInputs(stopAndSend.threadId))[0]!.request.id;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queue:sas"),
          threadId: stopAndSend.threadId,
          messageId: MessageId.make("queue:sas"),
          text: "Also check migrations",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const sasRuns = (yield* projections.getThreadRecords(stopAndSend.threadId, ["runs"])).runs;
        const sasActiveRun = sasRuns.find((run) => run.id === stopAndSend.runId)!;
        const queuedRun = sasRuns.find((run) => run.status === "queued")!;
        // Stop-and-send requires the active run to have reached `running`.
        yield* projections.apply({
          id: EventId.make("run-running:sas"),
          type: "run.updated",
          threadId: stopAndSend.threadId,
          runId: sasActiveRun.id,
          providerInstanceId: sasActiveRun.providerInstanceId,
          occurredAt: yield* DateTime.now,
          payload: { ...sasActiveRun, status: "running" },
        });
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-and-send:interrupt"),
          threadId: stopAndSend.threadId,
          runId: stopAndSend.runId,
          keepHelpers: true,
          sendQueuedRunId: queuedRun.id,
        });
        assert.deepEqual(
          (yield* pendingUserInputs(stopAndSend.threadId)).map((entry) => entry.request.id),
          [sasStep2],
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:sas:2"),
          threadId: stopAndSend.threadId,
          requestId: sasStep2,
          answers: { q2: "Staging" },
        });
        const sasMessages = yield* asyncAnswerMessages(stopAndSend.threadId);
        assert.equal(sasMessages.length, 1);
        assert.equal(sasMessages[0]?.text, "Deploy?\nYes\n\nEnvironment?\nStaging");

        // 4. thread.stop on step 2 also leaves the step pending; answering delivers the combined q1+q2 message.
        const stopped = yield* createThreadWithRun("stop-between");
        const { requestId: stopStep1 } = yield* askViaMcp(stopped.threadId, "stop-between", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "Environment?",
            options: [askOption("Staging"), askOption("Prod")],
            when: "Yes",
          },
        ]);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:stop-between:1"),
          threadId: stopped.threadId,
          requestId: stopStep1,
          answers: { q1: "Yes" },
        });
        const stopStep2 = (yield* pendingUserInputs(stopped.threadId))[0]!.request.id;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:between"),
          threadId: stopped.threadId,
        });
        assert.deepEqual(
          (yield* pendingUserInputs(stopped.threadId)).map((entry) => entry.request.id),
          [stopStep2],
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:stop-between:2"),
          threadId: stopped.threadId,
          requestId: stopStep2,
          answers: { q2: "Staging" },
        });
        assert.equal((yield* pendingUserInputs(stopped.threadId)).length, 0);
        const stopMessages = yield* asyncAnswerMessages(stopped.threadId);
        assert.equal(stopMessages.length, 1);
        assert.equal(stopMessages[0]?.text, "Deploy?\nYes\n\nEnvironment?\nStaging");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("thread.settle and thread.delete end active chains cleanly", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;

      // 1. thread.settle cancels the pending step 2 card and drops the chain.
      const settled = yield* createThreadWithRun("settle-chain");
      const { requestId: settleStep1 } = yield* askViaMcp(settled.threadId, "settle-chain", [
        { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        {
          question: "Environment?",
          options: [askOption("Staging"), askOption("Prod")],
          when: "Yes",
        },
        { question: "Region?", options: [askOption("us-east-1")], when: "Prod" },
      ]);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:settle-chain:1"),
        threadId: settled.threadId,
        requestId: settleStep1,
        answers: { q1: "Yes" },
      });
      const settleStep2 = (yield* pendingUserInputs(settled.threadId))[0]!.request.id;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:settle-chain"),
        threadId: settled.threadId,
        runId: settled.runId,
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle:chain"),
        threadId: settled.threadId,
      });
      assert.equal((yield* pendingUserInputs(settled.threadId)).length, 0);
      assert.equal((yield* asyncAnswerMessages(settled.threadId)).length, 0);
      const lateReply = yield* Effect.exit(
        orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:settle-chain:late"),
          threadId: settled.threadId,
          requestId: settleStep2,
          answers: { q2: "Prod" },
        }),
      );
      assert.isTrue(Exit.isFailure(lateReply));
      assert.equal((yield* pendingUserInputs(settled.threadId)).length, 0);

      // 2. thread.delete ends the chain and leaves no pending user inputs.
      const deleted = yield* createThreadWithRun("delete-chain");
      const { requestId: delStep1 } = yield* askViaMcp(deleted.threadId, "delete-chain", [
        { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        {
          question: "Environment?",
          options: [askOption("Staging"), askOption("Prod")],
          when: "Yes",
        },
      ]);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:delete-chain:1"),
        threadId: deleted.threadId,
        requestId: delStep1,
        answers: { q1: "Yes" },
      });
      assert.equal((yield* pendingUserInputs(deleted.threadId)).length, 1);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:chain"),
        threadId: deleted.threadId,
      });
      assert.equal((yield* pendingUserInputs(deleted.threadId)).length, 0);
      assert.equal((yield* asyncAnswerMessages(deleted.threadId)).length, 0);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("two simultaneous answers to one card accept only one and emit one follow-up", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId } = yield* createThreadWithRun("race-two-answers");
      const { requestId: step1Id } = yield* askViaMcp(threadId, "race-two-answers", [
        { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
        {
          question: "Environment?",
          options: [askOption("Staging"), askOption("Prod")],
          when: "Yes",
        },
      ]);

      const [first, second] = yield* Effect.all(
        [
          Effect.exit(
            orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make("respond:race:a"),
              threadId,
              requestId: step1Id,
              answers: { q1: "Yes" },
            }),
          ),
          Effect.exit(
            orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make("respond:race:b"),
              threadId,
              requestId: step1Id,
              answers: { q1: "Yes" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal([first, second].filter(Exit.isSuccess).length, 1);
      assert.equal([first, second].filter(Exit.isFailure).length, 1);
      const pending = yield* pendingUserInputs(threadId);
      assert.equal(pending.length, 1);

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:race:step2"),
        threadId,
        requestId: pending[0]!.request.id,
        answers: { q2: "Staging" },
      });
      const messages = yield* asyncAnswerMessages(threadId);
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.text, "Deploy?\nYes\n\nEnvironment?\nStaging");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "after a server restart with step 1 pending, answering never spawns a follow-up; with step 2 pending, earlier answers are recovered in original question order",
    () =>
      Effect.gen(function* () {
        const persistence = yield* Layer.build(Layer.fresh(SqlitePersistence.layerMemory));
        const dbLayer = Layer.succeedContext(persistence);

        // Part A: restart while step 1 is pending -> no follow-up spawned.
        let step1ThreadId!: ThreadId;
        let step1Id!: RuntimeRequestId;
        // Part B: restart while step 2 is pending -> step 1's q1 and q3 recovered around step 2's q2 in original order, no step 3 spawned.
        let step2ThreadId!: ThreadId;
        let step2Id!: RuntimeRequestId;

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          const first = yield* createThreadWithRun("restart-step1");
          step1ThreadId = first.threadId;
          step1Id = (yield* askViaMcp(first.threadId, "restart-step1", [
            { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
            {
              question: "Environment?",
              options: [askOption("Staging"), askOption("Prod")],
              when: "Yes",
            },
          ])).requestId;

          const second = yield* createThreadWithRun("restart-step2-order");
          step2ThreadId = second.threadId;
          const secondStep1Id = (yield* askViaMcp(second.threadId, "restart-step2-order", [
            { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
            {
              question: "Environment?",
              options: [askOption("Staging"), askOption("Prod")],
              when: "Yes",
            },
            { question: "Notes?" },
            {
              question: "Prod region?",
              options: [askOption("us-east-1"), askOption("eu-west-1")],
              when: "Prod",
            },
          ])).requestId;
          yield* orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("respond:restart-step2-order:1"),
            threadId: second.threadId,
            requestId: secondStep1Id,
            answers: { q1: "Yes (Recommended)", q3: "Ship tonight" },
          });
          step2Id = (yield* pendingUserInputs(second.threadId))[0]!.request.id;
        }).pipe(Effect.provide(makeLayer(dbLayer)));

        // Fresh Orchestrator instance = post-restart process (empty in-memory chain store).
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          yield* orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("respond:restart-step1"),
            threadId: step1ThreadId,
            requestId: step1Id,
            answers: { q1: "Yes (Recommended)" },
          });
          assert.equal((yield* pendingUserInputs(step1ThreadId)).length, 0);
          const msgs1 = yield* asyncAnswerMessages(step1ThreadId);
          assert.equal(msgs1.length, 1);
          assert.equal(msgs1[0]?.text, "Deploy?\nYes (Recommended)");

          yield* orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("respond:restart-step2-order:2"),
            threadId: step2ThreadId,
            requestId: step2Id,
            answers: { q2: "Prod" },
          });
          // No step 3 spawned after restart, and q1/q2/q3 appear in original question order.
          assert.equal((yield* pendingUserInputs(step2ThreadId)).length, 0);
          const msgs2 = yield* asyncAnswerMessages(step2ThreadId);
          assert.equal(msgs2.length, 1);
          assert.equal(
            msgs2[0]?.text,
            "Deploy?\nYes (Recommended)\n\nEnvironment?\nProd\n\nNotes?\nShip tonight",
          );
        }).pipe(Effect.provide(makeLayer(dbLayer)));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "lets a real lead answer a delegated subagent's two stepped cards through t3_pending_request_respond",
    () => {
      const base = makeLayer();
      const toolkitLayer = McpHttpServer.layerPendingRequestToolkit.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(base),
        Layer.provide(NodeCrypto.layer),
      );
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "test-lead", version: "1.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test-lead", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      });

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const server = yield* McpServer.McpServer;
        const questionReactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
        yield* questionReactor.start();
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        // Create a real lead thread and delegate a real child subagent under it.
        const lead = yield* createThreadWithRun("real-lead-mcp");
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:real-subagent"),
          parentThreadId: lead.threadId,
          parentRunId: lead.runId,
          parentNodeId: lead.rootNodeId,
          task: "Deploy the service",
          completionWake: "always",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const task = (yield* projections.getThreadProjection(lead.threadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const childRef = taskReference(task.id);

        const leadScope = threadScope(lead.threadId);
        const invoke = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, leadScope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        // Subagent calls real askUser with a conditional follow-up.
        const { requestId: askedStep1Id } = yield* askViaMcp(childThreadId, "subagent-ask", [
          { question: "Deploy?", options: [askOption("Yes (Recommended)"), askOption("No")] },
          {
            question: "Target?",
            options: [askOption("Staging"), askOption("Prod")],
            when: "Yes",
          },
        ]);

        // DelegatedTaskQuestionReactor wakes the lead for step 1.
        yield* Effect.repeat(
          projections
            .getThreadRecords(lead.threadId, ["messages"])
            .pipe(
              Effect.map((records) =>
                records.messages.filter((message) =>
                  message.id.startsWith(`message:delegated-task-question:${lead.threadId}:`),
                ),
              ),
            ),
          { until: (notices) => notices.length === 1 },
        );

        const list1 = yield* invoke("t3_pending_request_list", { threadId: childRef });
        assert.isFalse(list1.isError, JSON.stringify(list1.content));
        const step1Ids = (list1.structuredContent as { readonly requestIds: ReadonlyArray<string> })
          .requestIds;
        assert.deepEqual(step1Ids, [askedStep1Id]);

        const read1 = yield* invoke("t3_pending_request_read", {
          threadId: childRef,
          requestId: askedStep1Id,
        });
        assert.isFalse(read1.isError, JSON.stringify(read1.content));
        const read1Questions = (
          read1.structuredContent as {
            readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
          }
        ).questions;
        assert.deepEqual(
          read1Questions.map((question) => question.id),
          ["q1"],
        );
        assert.isFalse("when" in read1Questions[0]!);

        const respond1 = yield* invoke("t3_pending_request_respond", {
          threadId: childRef,
          requestId: askedStep1Id,
          answers: { q1: "Yes" },
        });
        assert.isFalse(respond1.isError, JSON.stringify(respond1.content));

        // Step 2 is pending AND DelegatedTaskQuestionReactor wakes the lead for step 2 too.
        yield* Effect.repeat(
          projections
            .getThreadRecords(lead.threadId, ["messages"])
            .pipe(
              Effect.map((records) =>
                records.messages.filter((message) =>
                  message.id.startsWith(`message:delegated-task-question:${lead.threadId}:`),
                ),
              ),
            ),
          { until: (notices) => notices.length === 2 },
        );

        const list2 = yield* invoke("t3_pending_request_list", { threadId: childRef });
        assert.isFalse(list2.isError, JSON.stringify(list2.content));
        const step2Ids = (list2.structuredContent as { readonly requestIds: ReadonlyArray<string> })
          .requestIds;
        assert.equal(step2Ids.length, 1);
        const step2Id = step2Ids[0]!;
        assert.notEqual(step2Id, askedStep1Id);

        const read2 = yield* invoke("t3_pending_request_read", {
          threadId: childRef,
          requestId: step2Id,
        });
        assert.isFalse(read2.isError, JSON.stringify(read2.content));
        const read2Questions = (
          read2.structuredContent as {
            readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
          }
        ).questions;
        assert.deepEqual(
          read2Questions.map((question) => question.id),
          ["q2"],
        );
        assert.isFalse("when" in read2Questions[0]!);

        const respond2 = yield* invoke("t3_pending_request_respond", {
          threadId: childRef,
          requestId: step2Id,
          answers: { q2: "Staging" },
        });
        assert.isFalse(respond2.isError, JSON.stringify(respond2.content));

        const list3 = yield* invoke("t3_pending_request_list", { threadId: childRef });
        assert.isFalse(list3.isError, JSON.stringify(list3.content));
        assert.deepEqual(
          (list3.structuredContent as { readonly requestIds: ReadonlyArray<string> }).requestIds,
          [],
        );

        const messages = yield* asyncAnswerMessages(childThreadId);
        assert.equal(messages.length, 1);
        assert.equal(messages[0]?.text, "Deploy?\nYes\n\nTarget?\nStaging");
      }).pipe(Effect.scoped, Effect.provide(toolkitLayer));
    },
  );

  it("bounds ConditionalQuestionStore to 256 chains and drops the oldest first", () => {
    const store = new ConditionalQuestionStore();
    assert.equal(MAX_CONDITIONAL_QUESTION_CHAINS, 256);

    const threadId = ThreadId.make("thread:bound");
    const runId = "run:bound" as RunId;
    const rootNodeId = NodeId.make("node:bound");
    const q1: OrchestrationV2UserInputQuestion = {
      id: "q1",
      header: "Question",
      question: "Deploy?",
      options: [
        { label: "Yes", description: "Yes" },
        { label: "No", description: "No" },
      ],
      allowCustomAnswer: true,
    };
    const q2 = {
      id: "q2",
      header: "Question",
      question: "Env?",
      options: [{ label: "Staging", description: "Staging" }],
      allowCustomAnswer: true,
      when: "Yes",
    };

    for (let i = 1; i <= 257; i++) {
      store.set(
        initialConditionalQuestionChain({
          rootRequestId: RuntimeRequestId.make(`request:bound:${i}`),
          threadId,
          runId,
          rootNodeId,
          questions: [q1, q2],
          initialQuestions: [q1],
        }),
      );
    }

    assert.equal(store.size, 256);
    assert.isUndefined(store.get(RuntimeRequestId.make("request:bound:1")));
    assert.isDefined(store.get(RuntimeRequestId.make("request:bound:2")));
    assert.isDefined(store.get(RuntimeRequestId.make("request:bound:257")));

    // Advancing refreshes order and inserting one more evicts the next oldest (request:bound:2).
    const chain257 = store.get(RuntimeRequestId.make("request:bound:257"))!;
    const step2Id = RuntimeRequestId.make("request:bound:257:step:2");
    store.advance(chain257.currentRequestId, {
      ...chain257,
      currentRequestId: step2Id,
      stepIndex: 2,
    });
    store.set(
      initialConditionalQuestionChain({
        rootRequestId: RuntimeRequestId.make("request:bound:258"),
        threadId,
        runId,
        rootNodeId,
        questions: [q1, q2],
        initialQuestions: [q1],
      }),
    );

    assert.equal(store.size, 256);
    assert.isUndefined(store.get(RuntimeRequestId.make("request:bound:2")));
    assert.isDefined(store.get(RuntimeRequestId.make("request:bound:3")));
    assert.isDefined(store.get(step2Id));
    assert.isDefined(store.get(RuntimeRequestId.make("request:bound:258")));
  });
});
