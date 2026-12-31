import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";

import {
  type ChatOrderInput,
  CHAT_FINISHED_SETTLE_MS,
  chatIsUnread,
  chatNeedsYou,
  chatPlace,
  chatSettlesAt,
  compareChatPlaces,
  hasUnseenCompletion,
  resolveChatStatus,
} from "./chatOrder.ts";

const START = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse(START);
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + ms));

function chat(id: string, fields: Partial<ChatOrderInput> = {}): ChatOrderInput {
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("mac"),
    createdAt: START,
    updatedAt: START,
    latestUserMessageAt: null,
    latestRun: null,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    lastVisitedAt: START,
    ...fields,
  };
}
const runtime = (status: NonNullable<ChatOrderInput["runtime"]>["status"], extra = {}) => ({
  status,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: START,
  ...extra,
});
const finished = (
  completedAt: string,
  status: NonNullable<ChatOrderInput["latestRun"]>["status"] = "completed",
) => ({
  runId: RunId.make("run"),
  status,
  requestedAt: START,
  startedAt: START,
  completedAt,
  assistantMessageId: null,
});
const tier = (thread: ChatOrderInput, nowMs: number) => chatPlace(thread, { nowMs }).tier;

it("checks the shelf and snooze before reusing an unread completion", () => {
  const done = chat("done", { latestRun: finished(at(1_000)) });
  const sleeping = { ...done, snoozedUntil: at(2_000) };
  const settled = { ...done, settledOverride: "settled" as const };
  for (const messages of [false, true]) {
    expect(chatIsUnread(sleeping, undefined, NOW + 1_500, messages)).toBe(false);
    expect(chatIsUnread(sleeping, undefined, NOW + 2_000, messages)).toBe(true);
    expect(chatIsUnread(sleeping, undefined, NOW + 1_500, messages)).toBe(false);
    expect(chatIsUnread(settled, undefined, NOW + 2_000, messages)).toBe(false);
    expect(
      chatIsUnread({ ...settled, hasPendingApprovals: true }, undefined, NOW + 2_000, messages),
    ).toBe(true);
  }
});

describe("where a chat belongs in the list", () => {
  it("keeps a chat its subagents will wake with the working ones", () => {
    const held = chat("held", {
      runtime: runtime("idle"),
      latestRun: finished(at(1_000)),
    });
    expect(resolveChatStatus(held)).toBe("waiting");
    expect(tier(held, NOW + CHAT_FINISHED_SETTLE_MS * 10)).toBe(1);
  });

  it("keeps a chat whose subagents a usage limit paused with the working ones", () => {
    const pending = { taskId: "a", kind: "subagent" as const };
    const usageLimitPause = { resetAt: at(60 * 60_000), planName: "Codex" };
    const team = (pause: object) =>
      ({
        ...chat("team", { runtime: runtime("completed"), latestRun: finished(at(1_000)) }),
        source: { pendingBackgroundTasks: [{ ...pending, ...pause }] },
      }) as unknown as ChatOrderInput;
    const later = NOW + CHAT_FINISHED_SETTLE_MS * 10;
    // Unread or read: it goes on by itself, so it neither leads the list nor sinks to its end.
    expect(tier(team({ usageLimitPause }), later)).toBe(1);
    expect(tier({ ...team({ usageLimitPause }), lastVisitedAt: at(20_000) }, later)).toBe(1);
    expect(tier({ ...team({}), lastVisitedAt: at(20_000) }, later)).toBe(2);
  });

  it("leads with a plan to review, also while work the chat started still runs", () => {
    const planned = {
      ...chat("planned", { runtime: runtime("idle"), latestRun: finished(at(1_000)) }),
      hasActionableProposedPlan: true,
      lineage: {
        parentThreadId: null,
        rootThreadId: ThreadId.make("p"),
        relationshipToParent: null,
      },
    };
    // It counts under "Needs you", so a long list must not bury it among the working chats.
    expect(chatNeedsYou(planned, undefined, NOW + 2_000)).toBe(true);
    expect(tier(planned, NOW + 2_000)).toBe(0);
    expect(tier({ ...planned, runtime: runtime("running") }, NOW + 2_000)).toBe(1);
  });

  it("holds a finished chat among the working ones, then moves it up until it is opened", () => {
    const done = chat("done", { latestRun: finished(at(10_000)) });
    expect(tier(done, NOW + 11_000)).toBe(1);
    const settles = chatSettlesAt(done, NOW + 11_000);
    expect(settles).toBe(NOW + 10_000 + CHAT_FINISHED_SETTLE_MS);
    expect(tier(done, settles!)).toBe(0);
    expect(chatSettlesAt(done, settles!)).toBeNull();
    expect(tier({ ...done, lastVisitedAt: at(20_000) }, settles!)).toBe(2);
  });

  it("raises a fresh failure only until it is seen, and never a subagent's", () => {
    const failed = chat("failed", {
      runtime: runtime("failed"),
      latestRun: finished(at(1_000), "failed"),
    });
    expect(tier(failed, NOW + 2_000)).toBe(0);
    expect(tier({ ...failed, lastVisitedAt: at(1_500) }, NOW + 2_000)).toBe(2);
    expect(
      tier(
        {
          ...failed,
          lineage: {
            parentThreadId: ThreadId.make("lead"),
            rootThreadId: ThreadId.make("lead"),
            relationshipToParent: "subagent",
          },
        },
        NOW + 2_000,
      ),
    ).toBe(2);
  });

  it("keeps a chat that is about to try again by itself among the working ones", () => {
    const retrying = chat("retrying", {
      runtime: runtime("failed", { lastErrorClass: "transport_error", retryAt: at(60_000) }),
      latestRun: finished(at(1_000), "failed"),
    });
    expect(resolveChatStatus(retrying)).toBe("working");
    expect(hasUnseenCompletion(retrying)).toBe(false);
    expect(hasUnseenCompletion({ ...retrying, runtime: runtime("failed") })).toBe(true);
    expect(tier(retrying, NOW + 2_000)).toBe(1);
    expect(resolveChatStatus({ ...retrying, hasPendingUserInput: true })).toBe("input");
  });

  it("orders working chats by what the user asked, not by what woke them", () => {
    const working = { runtime: runtime("running") };
    const woken = chat("a", {
      ...working,
      latestUserAuthoredMessageAt: at(1_000),
      latestUserMessageAt: at(9_000),
    });
    const asked = chat("b", { ...working, latestUserMessageAt: at(5_000) });
    const places = [woken, asked].map((thread) => chatPlace(thread, { nowMs: NOW + 10_000 }));
    expect(compareChatPlaces(places[0]!, places[1]!)).toBeGreaterThan(0);
  });

  it("does not call a stopped turn unread", () => {
    expect(hasUnseenCompletion(chat("x", { latestRun: finished(at(1_000)) }))).toBe(true);
    expect(hasUnseenCompletion(chat("x", { latestRun: finished(at(1_000), "interrupted") }))).toBe(
      false,
    );
  });
});
