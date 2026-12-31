import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as CodexSchema from "./schema.ts";

const isGetAccountResponse = Schema.is(CodexSchema.V2GetAccountResponse);
const isCommandExecutionRequestApprovalParams = Schema.is(
  CodexSchema.CommandExecutionRequestApprovalParams,
);
const isThreadReadResponse = Schema.is(CodexSchema.V2ThreadReadResponse);
const isThreadResumeResponse = Schema.is(CodexSchema.V2ThreadResumeResponse);
const isThreadForkResponse = Schema.is(CodexSchema.V2ThreadForkResponse);
const decodeTurnCompleted = Schema.decodeUnknownSync(CodexSchema.V2TurnCompletedNotification);
const decodeContentItem = Schema.decodeUnknownSync(CodexSchema.ClientRequest__ContentItem);
const isUserInput = Schema.is(CodexSchema.ClientRequest__UserInput);
const isContentItem = Schema.is(CodexSchema.ClientRequest__ContentItem);
const isTurnCompletedNotification = Schema.is(CodexSchema.V2TurnCompletedNotification);
const decodeThreadResumeResponse = Schema.decodeUnknownSync(CodexSchema.V2ThreadResumeResponse);
const isServerNotificationCollabAgentTool = Schema.is(
  CodexSchema.ServerNotification__CollabAgentTool,
);
const isThreadResumeResponseCollabAgentTool = Schema.is(
  CodexSchema.V2ThreadResumeResponse__CollabAgentTool,
);
const isServerNotificationCollabAgentToolCallStatus = Schema.is(
  CodexSchema.ServerNotification__CollabAgentToolCallStatus,
);
const isThreadResumeResponseCollabAgentToolCallStatus = Schema.is(
  CodexSchema.V2ThreadResumeResponse__CollabAgentToolCallStatus,
);

it("keeps async questions in live notifications and thread history", () => {
  const item = {
    type: "agentMessage",
    id: "question-1",
    text: "Which package?\n- pnpm\n- npm\n\nWhat should it be named?",
    phase: "final_answer",
    delivery: "async",
    questions: [
      { title: "Which package manager?", options: ["pnpm", "npm"] },
      { title: "What should it be named?" },
    ],
  } as const;
  for (const schema of [
    CodexSchema.ServerNotification__ThreadItem,
    CodexSchema.V2ItemStartedNotification__ThreadItem,
    CodexSchema.V2ItemCompletedNotification__ThreadItem,
    CodexSchema.V2ThreadReadResponse__ThreadItem,
    CodexSchema.V2ThreadResumeResponse__ThreadItem,
  ]) {
    assert.deepEqual(Schema.decodeSync(schema)(item), item);
  }
});

it("decodes a whole turn when Codex 0.180 stores user and tool audio by file id", () => {
  const items = [
    {
      type: "userMessage",
      id: "prompt",
      content: [
        { type: "audio", fileId: "file-prompt" },
        { type: "audio", url: "data:audio/wav;base64,AA==" },
      ],
    },
    {
      type: "functionCallOutput",
      id: "tool",
      name: "listen",
      output: [{ type: "input_audio", file_id: "file-output" }],
    },
    { type: "agentMessage", id: "answer", text: "Finished.", phase: "final_answer" },
  ] as const;
  const turn = { id: "turn", items, itemsView: "full", status: "completed" } as const;
  const payload = { threadId: "chat", turn };
  assert.deepEqual(decodeTurnCompleted(payload), payload);
  for (const item of items) {
    for (const schema of [
      CodexSchema.V2ItemCompletedNotification__ThreadItem,
      CodexSchema.V2ThreadReadResponse__ThreadItem,
      CodexSchema.V2ThreadResumeResponse__ThreadItem,
      CodexSchema.V2ThreadForkResponse__ThreadItem,
    ]) {
      assert.deepEqual(Schema.decodeUnknownSync(schema)(item), item);
    }
  }
  const content = { type: "input_audio", file_id: "file-message" } as const;
  assert.deepEqual(decodeContentItem(content), content);
  assert.isFalse(isUserInput({ type: "audio" }));
  assert.isFalse(isContentItem({ type: "input_audio" }));
});

it("accepts generated images identified by fileId without inline result", () => {
  const item = {
    type: "imageGeneration",
    id: "image-1",
    status: "completed",
    fileId: "file-1",
    savedPath: "/tmp/generated.png",
    revisedPrompt: null,
  } as const;
  for (const schema of [
    CodexSchema.ServerNotification__ThreadItem,
    CodexSchema.V2ItemStartedNotification__ThreadItem,
    CodexSchema.V2ItemCompletedNotification__ThreadItem,
    CodexSchema.V2ThreadReadResponse__ThreadItem,
    CodexSchema.V2ThreadResumeResponse__ThreadItem,
    CodexSchema.V2ThreadForkResponse__ThreadItem,
    CodexSchema.V2TurnCompletedNotification__ThreadItem,
  ]) {
    assert.deepEqual(Schema.decodeSync(schema)(item), item);
  }
});

it("keeps partial answers in notifications and persisted thread histories", () => {
  const item = {
    type: "agentMessage",
    id: "partial-1",
    text: "A stable answer before more tool work.",
    phase: "partial_answer",
  } as const;
  for (const schema of [
    CodexSchema.ServerNotification__ThreadItem,
    CodexSchema.V2ItemStartedNotification__ThreadItem,
    CodexSchema.V2ItemCompletedNotification__ThreadItem,
    CodexSchema.V2ThreadReadResponse__ThreadItem,
    CodexSchema.V2ThreadResumeResponse__ThreadItem,
    CodexSchema.V2ThreadForkResponse__ThreadItem,
    CodexSchema.V2TurnCompletedNotification__ThreadItem,
  ]) {
    assert.deepEqual(Schema.decodeSync(schema)(item), item);
  }
  const response = {
    approvalPolicy: "never",
    approvalsReviewer: "user",
    cwd: "/tmp/project",
    model: "gpt-5.6-sol",
    modelProvider: "openai",
    sandbox: { type: "dangerFullAccess" },
    thread: {
      cliVersion: "0.162.0",
      createdAt: 0,
      updatedAt: 0,
      cwd: "/tmp/project",
      ephemeral: false,
      id: "thread-1",
      modelProvider: "openai",
      preview: "",
      projectId: null,
      sessionId: "session-1",
      source: "cli",
      status: { type: "idle" },
      turns: [{ id: "turn-1", status: "completed", items: [item] }],
    },
  };
  assert.equal(isThreadForkResponse(response), true);
  assert.equal(isThreadResumeResponse(response), true);
  assert.equal(isThreadReadResponse({ thread: response.thread }), true);
});

it("accepts Codex 0.150 multi-agent values", () => {
  const schemas = [
    CodexSchema.ServerNotification__SubAgentActivityKind,
    CodexSchema.V2ItemStartedNotification__SubAgentActivityKind,
    CodexSchema.V2ItemCompletedNotification__SubAgentActivityKind,
    CodexSchema.V2ThreadReadResponse__SubAgentActivityKind,
    CodexSchema.V2ThreadResumeResponse__SubAgentActivityKind,
  ];

  for (const schema of schemas) {
    assert.equal(Schema.is(schema)("completed"), true);
  }

  for (const tool of ["sendMessage", "followupTask", "interruptAgent", "listAgents"]) {
    assert.equal(isServerNotificationCollabAgentTool(tool), true);
    assert.equal(isThreadResumeResponseCollabAgentTool(tool), true);
  }

  assert.equal(isServerNotificationCollabAgentToolCallStatus("interrupted"), true);
  assert.equal(isThreadResumeResponseCollabAgentToolCallStatus("interrupted"), true);

  const resumeResponse = {
    approvalPolicy: "never",
    approvalsReviewer: "user",
    cwd: "/tmp/project",
    model: "gpt-5.6-sol",
    modelProvider: "openai",
    sandbox: { type: "dangerFullAccess" },
    thread: {
      cliVersion: "0.150.0",
      createdAt: 0,
      cwd: "/tmp/project",
      ephemeral: false,
      id: "root-thread",
      modelProvider: "openai",
      preview: "",
      projectId: null,
      sessionId: "session-1",
      source: "cli",
      status: { type: "idle" },
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [
            {
              agentsStates: {},
              id: "item-1",
              receiverThreadIds: ["child-thread"],
              senderThreadId: "root-thread",
              status: "interrupted",
              tool: "followupTask",
              type: "collabAgentToolCall",
            },
          ],
        },
      ],
      updatedAt: 0,
    },
  };

  assert.equal(isThreadResumeResponse(resumeResponse), true);
});

it("accepts Codex rate limit errors for thread responses", () => {
  const failedThread = {
    cliVersion: "0.150.0",
    createdAt: 0,
    cwd: "/tmp/project",
    ephemeral: false,
    id: "thread-1",
    modelProvider: "openai",
    preview: "",
    projectId: null,
    sessionId: "session-1",
    source: "cli",
    status: { type: "idle" },
    turns: [
      {
        error: {
          codexErrorInfo: "rateLimitExceeded",
          message: "Rate limit exceeded",
        },
        id: "turn-1",
        items: [],
        status: "failed",
      },
    ],
    updatedAt: 0,
  };
  assert.equal(isThreadReadResponse({ thread: failedThread }), true);
  assert.equal(
    isThreadResumeResponse({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: "/tmp/project",
      model: "gpt-5.6-sol",
      modelProvider: "openai",
      sandbox: { type: "dangerFullAccess" },
      thread: failedThread,
    }),
    true,
  );
});

it("accepts Codex misalignment policy errors for thread responses", () => {
  const failedThread = {
    cliVersion: "0.150.0",
    createdAt: 0,
    cwd: "/tmp/project",
    ephemeral: false,
    id: "thread-1",
    modelProvider: "openai",
    preview: "",
    projectId: null,
    sessionId: "session-1",
    source: "cli",
    status: { type: "idle" },
    turns: [
      {
        error: {
          codexErrorInfo: "misalignmentPolicyViolation",
          message: "Misalignment policy violation",
        },
        id: "turn-1",
        items: [],
        status: "failed",
      },
    ],
    updatedAt: 0,
  };
  const resumeLikeResponse = {
    approvalPolicy: "never",
    approvalsReviewer: "user",
    cwd: "/tmp/project",
    model: "gpt-5.6-sol",
    modelProvider: "openai",
    sandbox: { type: "dangerFullAccess" },
    thread: failedThread,
  };
  assert.equal(isThreadReadResponse({ thread: failedThread }), true);
  assert.equal(isThreadResumeResponse(resumeLikeResponse), true);
  assert.equal(isThreadForkResponse(resumeLikeResponse), true);
  const decodedResume = decodeThreadResumeResponse(resumeLikeResponse);
  assert.equal(decodedResume.thread.turns[0]?.error?.codexErrorInfo, "misalignmentPolicyViolation");
  assert.equal(
    isTurnCompletedNotification({
      threadId: "thread-1",
      turn: {
        error: {
          codexErrorInfo: "misalignmentPolicyViolation",
          message: "Misalignment policy violation",
        },
        id: "turn-1",
        items: [],
        status: "failed",
      },
    }),
    true,
  );
});

it("accepts account plan slugs newer than the pinned protocol", () => {
  const planTypes = [
    "self_serve_business_prolite",
    "ent26",
    "enterprise_cbp_automation",
    "edu_plus",
    "edu_pro",
    "promax",
    "some_future_plan",
  ];

  for (const planType of planTypes) {
    const accountResponse = {
      account: {
        email: "user@example.com",
        planType,
        type: "chatgpt",
      },
      requiresOpenaiAuth: true,
    };

    assert.equal(isGetAccountResponse(accountResponse), true);
  }
});

it("builds a definition that many protocol files repeat only once", () => {
  assert.strictEqual(
    CodexSchema.V2ItemCompletedNotification__ThreadItem,
    CodexSchema.V2ItemStartedNotification__ThreadItem,
  );
  // More than half of all exports are such repeats.
  const schemas = Object.values(CodexSchema);
  assert.isBelow(new Set(schemas).size, schemas.length / 2);
});

it("accepts human commands and gcp accounts and tolerates a legacy session source", () => {
  assert.equal(
    isCommandExecutionRequestApprovalParams({
      kind: "humanCommand",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      startedAtMs: 0,
      command: "ls",
    }),
    true,
  );
  assert.equal(
    isThreadReadResponse({
      thread: {
        cliVersion: "0.180.0",
        createdAt: 0,
        cwd: "/tmp/project",
        ephemeral: false,
        id: "thread-1",
        modelProvider: "openai",
        preview: "",
        projectId: null,
        sessionId: "session-1",
        source: "mcp",
        status: { type: "idle" },
        turns: [],
        updatedAt: 0,
      },
    }),
    true,
  );
  assert.equal(
    isGetAccountResponse({
      account: { type: "gcp" },
      requiresOpenaiAuth: false,
    }),
    true,
  );
});

it("decodes command approvals of kinds it does not know yet, and of servers that omit the kind", () => {
  const approval = { threadId: "thread", turnId: "turn", itemId: "item", startedAtMs: 0 };
  assert.isTrue(isCommandExecutionRequestApprovalParams(approval));
  for (const kind of ["command", "writeStdin", "humanCommand", "somethingNewer"]) {
    assert.isTrue(isCommandExecutionRequestApprovalParams({ ...approval, kind }));
  }
  assert.isFalse(isCommandExecutionRequestApprovalParams({ ...approval, kind: 7 }));
});

it("keeps v2 thread sources compatible with older Codex clients", () => {
  const source = Schema.is(CodexSchema.V2ThreadReadResponse__SessionSource);
  for (const value of ["cli", "vscode", "exec", "appServer", "unknown", { custom: "editor" }]) {
    assert.isTrue(source(value));
  }
  assert.isFalse(source({ custom: 123 }));
});
