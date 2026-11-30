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
  overviewIsWorking,
  overviewAskModel,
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

  it("is working while any run is active", () => {
    const run = (status: OrchestrationV2Run["status"]) => ({ status }) as OrchestrationV2Run;
    expect(overviewIsWorking({ runs: [run("completed"), run("running")] })).toBe(true);
    expect(overviewIsWorking({ runs: [run("completed"), run("failed")] })).toBe(false);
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
      ...overrides,
    }) as unknown as ServerProvider;

  it("runs on Claude, then another signed-in Claude account, never another provider", () => {
    expect(overviewAskModel(null, NOW)).toBeNull();
    expect(overviewAskModel([claude("claudeAgent")], NOW)).toEqual({
      selection: OVERVIEW_MODEL_SELECTION,
    });
    const signedOut = claude("claudeAgent", { auth: { status: "unauthenticated" } });
    expect(overviewAskModel([signedOut, claude("claude_work")], NOW)).toEqual({
      selection: { ...OVERVIEW_MODEL_SELECTION, instanceId: "claude_work" },
    });
    const codex = claude("codex", { driver: "codex" });
    expect(overviewAskModel([signedOut, codex], NOW)).toEqual({
      unavailable: "Asking needs Claude signed in on this machine.",
    });
    expect(overviewAskModel([claude("claudeAgent", { enabled: false })], NOW)).toMatchObject({
      unavailable: expect.any(String),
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
});
