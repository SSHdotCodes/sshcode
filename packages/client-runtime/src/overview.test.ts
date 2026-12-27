import {
  EnvironmentId,
  ComposerContextId,
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  currentOverviewThread,
  makeOverviewThreadId,
  overviewEntries,
  overviewBriefingPrompt,
  overviewConversation,
  overviewAskModel,
  overviewModelCandidates,
  overviewRetryMessageId,
  overviewFailure,
  overviewMessageText,
  OVERVIEW_MODEL_SELECTION,
} from "./overview.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = Date.parse("2026-11-28T12:00:00.000Z");

function message(
  id: string,
  role: OrchestrationV2ConversationMessage["role"],
  text: string,
  runId: string | null,
  streaming = false,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId: ThreadId.make("overview-1"),
    runId: runId === null ? null : RunId.make(runId),
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming,
    createdBy: "user",
    creationSource: "web",
    createdAt: at("2026-10-18T10:00:00.000Z"),
    updatedAt: at("2026-10-18T10:00:00.000Z"),
  };
}

describe("Overview", () => {
  it("continues the newest Overview conversation that is still around", () => {
    const older = {
      ...v2ThreadShell,
      id: makeOverviewThreadId("a"),
      createdAt: at("2026-10-18T09:00:00.000Z"),
    };
    const newer = {
      ...older,
      id: makeOverviewThreadId("b"),
      createdAt: at("2026-10-18T10:00:00.000Z"),
    };
    const deleted = {
      ...older,
      id: makeOverviewThreadId("c"),
      createdAt: at("2026-10-18T11:00:00.000Z"),
      deletedAt: at("2026-10-18T11:30:00.000Z"),
    };
    const chat = { ...v2ThreadShell, createdAt: at("2026-10-18T12:00:00.000Z") };
    expect(currentOverviewThread([older, chat, newer, deleted])?.id).toBe("overview-b");
    expect(currentOverviewThread([chat])).toBeNull();
  });

  it("shows each question and only the latest words of each answer", () => {
    const entries = overviewEntries({
      messages: [
        message("m1", "user", "What's going on?", "run-1"),
        message("m2", "assistant", "Let me look at that chat.", "run-1"),
        message("m3", "assistant", "Two chats are working.", "run-1"),
        message("m4", "system", "internal", "run-1"),
        message("m5", "user", "Anything need me?", "run-2"),
        message("m6", "assistant", "No", "run-2", true),
      ],
    });
    expect(entries).toEqual([
      { id: "m1", role: "user", text: "What's going on?", streaming: false },
      { id: "m3", role: "assistant", text: "Two chats are working.", streaming: false },
      { id: "m5", role: "user", text: "Anything need me?", streaming: false },
      { id: "m6", role: "assistant", text: "No", streaming: true },
    ]);
  });

  it("keeps briefing prompts and replies out of the normal conversation", () => {
    const prompt = overviewBriefingPrompt("6:40 PM");
    const conversation = overviewConversation({
      messages: [
        message("q1", "user", "What's going on?", "run-1"),
        message("a1", "assistant", "One chat is working.", "run-1"),
        message("brief", "user", prompt, "run-2"),
        message("aside", "assistant", "I'll look.", "run-2"),
        message("answer", "assistant", "Build finished.", "run-2"),
        message("q2", "user", "Any errors?", "run-3"),
      ],
    });
    expect(conversation.entries.map(({ id }) => id)).toEqual(["q1", "a1", "q2"]);
    expect(conversation.latestBriefingPromptId).toBe("brief");
    expect(conversation.briefing).toMatchObject({ id: "answer", text: "Build finished." });
  });

  it("keeps a failed briefing in its slot and ignores old continuations", () => {
    const messages = [
      message("question", "user", "What's working?", "run-1"),
      message("answer", "assistant", "One chat.", "run-1"),
      message("brief", "user", overviewBriefingPrompt("6:40 PM"), "run-2"),
      message("partial", "assistant", "Let me check.", "run-2"),
      {
        ...message("wake", "user", "Background task completed.", "run-3"),
        createdBy: "agent" as const,
        creationSource: "provider" as const,
      },
      {
        ...message("notice", "user", "Scheduled work finished.", "run-4"),
        createdBy: "system" as const,
        creationSource: "server" as const,
      },
    ];
    const run = (
      ordinal: number,
      userMessageId: string,
      status: OrchestrationV2Run["status"],
      queueHeld = false,
    ) =>
      ({
        id: RunId.make(`run-${ordinal}`),
        userMessageId: MessageId.make(userMessageId),
        status,
        queueHeld,
      }) as OrchestrationV2Run;
    const runs = [
      run(1, "question", "completed"),
      run(2, "brief", "failed"),
      run(3, "wake", "queued", true),
      run(4, "notice", "queued"),
    ];
    expect(overviewConversation({ messages, runs })).toMatchObject({
      entries: [{ id: "question" }, { id: "answer" }],
      working: false,
      briefingWorking: false,
      briefingFailed: true,
      questionFailed: false,
    });
    const question = message("next", "user", "Can you check again?", "run-5");
    expect(
      overviewConversation({
        messages: [...messages, question],
        runs: [...runs, run(5, "next", "running")],
      }),
    ).toMatchObject({ working: true, briefingWorking: false, questionFailed: false });
    expect(
      overviewConversation({
        messages: [...messages, question],
        runs: [...runs, run(5, "next", "failed")],
      }),
    ).toMatchObject({ working: false, briefingWorking: false, questionFailed: true });
  });

  it("shows one question when Neon answers after a failed Claude attempt", () => {
    const question = message("question", "user", "What's working?", "claude");
    const retry = {
      ...question,
      id: overviewRetryMessageId(question.id),
      runId: RunId.make("neon"),
    };
    const conversation = overviewConversation({
      messages: [
        question,
        message("partial", "assistant", "Let me check.", "claude"),
        retry,
        message("answer", "assistant", "One chat.", "neon"),
      ],
    });
    expect(conversation.entries.map(({ id }) => id)).toEqual(["question", "answer"]);
  });
});

it("displays structured chat mentions as openable thread links on every Overview client", () => {
  const context = {
    version: 1 as const,
    records: [
      {
        version: 1 as const,
        kind: "thread" as const,
        contextId: ComposerContextId.make("thread_abc"),
        label: "Fix login flow",
        title: "Fix login flow",
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("abc"),
      },
    ],
  };
  const text = "How is [Fix login flow](t3-context://v1/thread/thread_abc) going?";
  expect(overviewMessageText(text, context)).toBe(
    "How is [Fix login flow](t3-thread://v1/abc) going?",
  );
  expect(overviewMessageText(text)).toBe(text);
  const entry = overviewEntries({
    messages: [{ ...message("m1", "user", text, "r1"), context }],
  })[0];
  expect(entry?.text).toBe("How is [Fix login flow](t3-thread://v1/abc) going?");
});

describe("overviewAskModel", () => {
  const claude = (instanceId: string, overrides: Record<string, unknown> = {}) =>
    ({
      instanceId,
      driver: "claudeAgent",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [],
      ...overrides,
    }) as unknown as ServerProvider;

  it("uses Haiku for questions and summaries, with Neon as a fallback", () => {
    expect(overviewAskModel(null, NOW)).toBeNull();
    expect(overviewAskModel([claude("claudeAgent")], NOW)).toEqual({
      selection: OVERVIEW_MODEL_SELECTION,
    });
    const signedOut = claude("claudeAgent", { auth: { status: "unauthenticated" } });
    expect(overviewAskModel([signedOut, claude("claude_work")], NOW)).toEqual({
      selection: { ...OVERVIEW_MODEL_SELECTION, instanceId: "claude_work" },
    });
    const codex = claude("codex", { driver: "codex" });
    const neon = claude("antigravity", { driver: "antigravity" });
    expect(overviewModelCandidates([claude("claudeAgent"), neon], NOW, "briefing")).toEqual([
      {
        instanceId: "claudeAgent",
        model: "claude-haiku-5-5",
        options: [{ id: "effort", value: "medium" }],
      },
      {
        instanceId: "antigravity",
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "medium" }],
      },
    ]);
    expect(overviewAskModel([signedOut, neon], NOW)).toMatchObject({
      selection: { instanceId: "antigravity", model: "gemini-4-neon" },
    });
    expect(overviewAskModel([signedOut, codex], NOW)).toEqual({
      selection: { instanceId: "codex", model: "gpt-6-luna" },
    });
    expect(overviewModelCandidates([codex], NOW, "briefing")).toEqual([]);
    expect(overviewAskModel([claude("claudeAgent", { enabled: false })], NOW)).toMatchObject({
      unavailable: expect.any(String),
    });
  });

  it("balances Overview only when the environment opts in", () => {
    const account = (id: string, usedPercent: number) =>
      claude(id, {
        models: [{ slug: OVERVIEW_MODEL_SELECTION.model, name: "Haiku", capabilities: null }],
        continuation: { groupKey: "claude:home:/synthetic/.claude" },
        usageLimits: {
          checkedAt: "2026-11-28T12:00:00Z",
          windows: [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent,
              resetsAt: "2026-12-02T12:00:00Z",
              windowDurationMins: 10_080,
            },
          ],
        },
      });
    const providers = [account("claudeAgent", 97), account("claudeAgent_work", 10)];
    for (const purpose of ["question", "briefing"] as const) {
      expect(overviewModelCandidates(providers, NOW, purpose)[0]?.instanceId).toBe("claudeAgent");
      expect(overviewModelCandidates(providers, NOW, purpose, true)[0]?.instanceId).toBe(
        "claudeAgent_work",
      );
    }
  });

  it("does not promise that a quota will reset at the next recheck", () => {
    const limited = claude("claudeAgent", {
      recentFailure: {
        kind: "usage_limit",
        message: "limit",
        occurredAt: "2026-11-28T11:59:00.000Z",
        resetAt: "2026-11-28T12:04:00.000Z",
        resetIsRecheck: true,
      },
    });
    expect(overviewAskModel([limited], NOW)).toEqual({
      unavailable: "Asking is paused: Claude is at its usage limit.",
    });
  });

  it("skips an account out of quota and says when asking comes back", () => {
    const limited = claude("claudeAgent", {
      recentFailure: {
        kind: "usage_limit",
        message: "limit",
        occurredAt: "2026-11-28T11:00:00.000Z",
        resetAt: "2026-11-28T17:40:00.000Z",
      },
    });
    expect(overviewAskModel([limited, claude("claude_work")], NOW)).toEqual({
      selection: { ...OVERVIEW_MODEL_SELECTION, instanceId: "claude_work" },
    });
    expect(overviewAskModel([limited], NOW)).toEqual({
      unavailable: expect.stringMatching(
        /^Asking is paused until .+: Claude is at its usage limit\.$/u,
      ),
    });
    // Past its reset the limit no longer applies.
    expect(overviewAskModel([limited], Date.parse("2026-11-28T18:00:00.000Z"))).toEqual({
      selection: OVERVIEW_MODEL_SELECTION,
    });
    const broke = claude("claudeAgent", {
      recentFailure: {
        kind: "billing_error",
        outOfCredit: true,
        message: "credit",
        occurredAt: "2026-11-28T11:00:00.000Z",
      },
    });
    expect(overviewAskModel([broke], NOW)).toEqual({
      unavailable: "Asking is paused: Claude is out of credit.",
    });
  });

  it("asks an account that refused the model only when nothing else can answer", () => {
    const { model } = OVERVIEW_MODEL_SELECTION;
    const refuses = claude("claudeAgent", {
      models: [{ slug: model, name: "Claude Opus 5.5", unavailableReason: "Not in your plan" }],
    });
    const neon = claude("antigravity", { driver: "antigravity" });
    expect(overviewAskModel([refuses, claude("claude_work")], NOW)).toEqual({
      selection: { ...OVERVIEW_MODEL_SELECTION, instanceId: "claude_work" },
    });
    expect(overviewAskModel([refuses, neon], NOW)).toMatchObject({
      selection: { instanceId: "antigravity", model: "gemini-4-neon" },
    });
    // The refusal can be over, so the only account is still asked.
    expect(overviewAskModel([refuses], NOW)).toEqual({ selection: OVERVIEW_MODEL_SELECTION });
  });

  it("passes over an account a run found signed out, or one with nothing left of its week", () => {
    // Its program's own check still reads "signed in".
    const signedOut = claude("claudeAgent", {
      recentFailure: {
        kind: "authentication_error",
        message: "Not logged in",
        occurredAt: "2026-11-28T11:00:00.000Z",
      },
    });
    const usedUp = claude("claudeAgent", {
      usageLimits: {
        checkedAt: "2026-11-28T11:50:00.000Z",
        windows: [
          {
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "2026-12-01T12:00:00.000Z",
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    });
    const neon = claude("antigravity", { driver: "antigravity" });
    for (const out of [signedOut, usedUp]) {
      expect(overviewAskModel([out, claude("claude_work")], NOW)).toEqual({
        selection: { ...OVERVIEW_MODEL_SELECTION, instanceId: "claude_work" },
      });
      expect(overviewAskModel([out, neon], NOW)).toMatchObject({
        selection: { instanceId: "antigravity" },
      });
      expect(overviewAskModel([out], NOW)).toEqual({ selection: OVERVIEW_MODEL_SELECTION });
    }
  });

  it("leaves a backup account alone until the account it backs up is out", () => {
    const account = (instanceId: string, model: string, usedPercent: number, extra = {}) =>
      claude(instanceId, {
        continuation: { groupKey: "claude:home:/made-up/.claude" },
        models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        usageLimits: {
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
          windows: [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(NOW + 3 * 86_400_000)),
              windowDurationMins: 10_080,
            },
          ],
        },
        ...extra,
      });
    const google = (instanceId: string) => ({
      driver: "antigravity",
      continuation: { groupKey: `antigravity:instance:${instanceId}` },
    });
    const accountsAt = (usedPercent: number) => [
      account("claudeAgent", OVERVIEW_MODEL_SELECTION.model, usedPercent),
      account("claude_small", OVERVIEW_MODEL_SELECTION.model, 10, { backupFor: "claudeAgent" }),
      account("antigravity", "gemini-4-neon", usedPercent, google("antigravity")),
      account("antigravity_pro", "gemini-4-neon", 10, {
        ...google("antigravity_pro"),
        backupFor: "antigravity",
      }),
    ];
    const pickedAt = (usedPercent: number) =>
      overviewModelCandidates(accountsAt(usedPercent), NOW, "question", true).map(
        ({ instanceId }) => instanceId,
      );
    expect(pickedAt(50)).toEqual(["claudeAgent", "antigravity"]);
    expect(pickedAt(100)).toEqual(["claude_small", "antigravity_pro"]);
  });

  it("continues only a conversation on the instance it runs on", () => {
    const older = {
      ...v2ThreadShell,
      id: ThreadId.make("overview-older"),
      createdAt: at("2026-11-01T00:00:00.000Z"),
      modelSelection: OVERVIEW_MODEL_SELECTION,
    };
    const newer = {
      ...v2ThreadShell,
      id: ThreadId.make("overview-newer"),
      createdAt: at("2026-11-02T00:00:00.000Z"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_work"),
        model: "claude-haiku-5-5",
      },
    };
    expect(currentOverviewThread([older, newer])?.id).toBe("overview-newer");
    expect(currentOverviewThread([older, newer], OVERVIEW_MODEL_SELECTION.instanceId)?.id).toBe(
      "overview-older",
    );
  });
});

describe("overviewFailure", () => {
  it("says in one line why the last question got no answer", () => {
    expect(overviewFailure(null, NOW)).toBeNull();
    expect(
      overviewFailure(
        { status: "completed", lastError: null, lastErrorClass: null, usageLimitResetAt: null },
        NOW,
      ),
    ).toBeNull();
    expect(
      overviewFailure(
        {
          status: "failed",
          lastError: "429",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-11-28T17:40:00.000Z",
        },
        NOW,
      ),
    ).toMatch(/^Couldn't answer\. Hit its usage limit\. Try again after .+\.$/u);
    expect(
      overviewFailure(
        { status: "failed", lastError: "boom.", lastErrorClass: null, usageLimitResetAt: null },
        NOW,
      ),
    ).toBe("Couldn't answer. boom.");
  });

  it("stops asking people to wait once the reset time has passed", () => {
    expect(
      overviewFailure(
        {
          status: "failed",
          lastError: "429",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-11-28T11:59:00.000Z",
        },
        NOW,
      ),
    ).toBe("Couldn't answer. Hit its usage limit.");
  });

  it("does not say the question failed while it is about to be tried again by itself", () => {
    expect(
      overviewFailure(
        {
          status: "failed",
          lastError: "529 Overloaded.",
          lastErrorClass: null,
          usageLimitResetAt: null,
          providerRetryAt: "2026-11-28T17:40:00.000Z",
        },
        NOW,
      ),
    ).toBe("No answer yet. 529 Overloaded. Trying again on its own.");
  });
});
