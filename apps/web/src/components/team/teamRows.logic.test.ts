import { describe, expect, it } from "vite-plus/test";

import { RuntimeRequestId, ThreadId, type NeedsYouItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  groupTeamRows,
  teamAsk,
  teamCosts,
  teamPlaceholder,
  teamSummary,
  type TeamRowFacts,
} from "./teamRows.logic";

const row = (name: string, facts: Partial<TeamRowFacts>) => ({
  name,
  needsYou: false,
  working: false,
  away: false,
  paused: false,
  failed: false,
  stopped: false,
  startedAt: 0,
  finishedAt: 0,
  ...facts,
});

describe("teamCosts", () => {
  const used = (threadId: string, costUsd: number, unpricedTokens = 0) => ({
    threadId: ThreadId.make(threadId),
    costUsd,
    unpricedTokens,
  });

  it("says what each cost and what they came to, and nothing for what has no price", () => {
    const costs = teamCosts([used("big", 12.3), used("tiny", 0.002), used("local", 0, 900)]);
    expect([...costs.byChat]).toEqual([
      ["big", "$12.30"],
      ["tiny", "<$0.01"],
    ]);
    // The local model's tokens are not in the sum, which the "+" says.
    expect(costs.total).toBe("$12.30 +");
    expect(teamSummary([row("done", {})], 0, costs.total)).toBe(
      "1 finished · $12.30 + at API prices",
    );
  });

  it("says that the sum leaves out the ones on another computer", () => {
    expect(teamCosts([used("here", 2)], true).total).toBe("$2.00 +");
    expect(teamCosts([used("here", 2), used("local", 0, 9)], true).total).toBe("$2.00 +");
  });

  it("has no total while nothing with a price was used, or the computer does not say", () => {
    expect(teamCosts(undefined, true).total).toBeNull();
    expect(teamCosts([used("local", 0, 900)])).toEqual({ byChat: new Map(), total: null });
  });
});

describe("groupTeamRows", () => {
  it("leads with who waits on the owner, even when that subagent still counts as working", () => {
    const groups = groupTeamRows([
      row("works", { working: true, startedAt: 1 }),
      row("asks", { working: true, needsYou: true, startedAt: 2 }),
      row("done", { finishedAt: 9 }),
    ]);
    expect(groups.needsYou.map((entry) => entry.name)).toEqual(["asks"]);
    expect(groups.working.map((entry) => entry.name)).toEqual(["works"]);
    expect(groups.finished.map((entry) => entry.name)).toEqual(["done"]);
  });

  it("keeps working subagents in the order they started", () => {
    const groups = groupTeamRows([
      row("third", { working: true, startedAt: 30 }),
      row("first", { working: true, startedAt: 10 }),
      row("second", { working: true, startedAt: 20 }),
    ]);
    expect(groups.working.map((entry) => entry.name)).toEqual(["first", "second", "third"]);
  });

  it("keeps stops apart from results, the newest first in each", () => {
    const groups = groupTeamRows([
      row("old result", { finishedAt: 10 }),
      row("new result", { finishedAt: 30 }),
      row("old stop", { failed: true, finishedAt: 5 }),
      row("new stop", { failed: true, finishedAt: 20 }),
    ]);
    expect(groups.failed.map((entry) => entry.name)).toEqual(["new stop", "old stop"]);
    expect(groups.finished.map((entry) => entry.name)).toEqual(["new result", "old result"]);
  });

  it("has as many rows in each group as the summary counts", () => {
    const rows = [
      row("asks", { working: true, needsYou: true }),
      row("works", { working: true }),
      row("done", {}),
      row("done too", {}),
      row("stopped", { failed: true }),
      row("waits for its limit", { working: true, paused: true }),
    ];
    const groups = groupTeamRows(rows);
    expect(groups.paused.map((entry) => entry.name)).toEqual(["waits for its limit"]);
    expect(
      `${groups.needsYou.length} needs you · ${groups.working.length} running · ${groups.paused.length} paused · ${groups.finished.length} finished · ${groups.failed.length} failed`,
    ).toBe(teamSummary(rows));
  });
});

describe("teamAsk", () => {
  const item = (fields: Partial<NeedsYouItem> & Pick<NeedsYouItem, "kind">): NeedsYouItem => ({
    id: "item",
    threadId: ThreadId.make("child"),
    at: DateTime.makeUnsafe("2026-12-24T23:00:00.000Z"),
    ...fields,
  });

  it("gives the kind and the first line of what is asked", () => {
    expect(
      teamAsk(
        [item({ kind: "question", text: "Which account?\nThe second line is left out." })],
        "child",
        null,
      ),
    ).toEqual({ kind: "Question", text: "Which account?" });
    expect(teamAsk([item({ kind: "secret", text: "Modal token" })], "child", null)).toEqual({
      kind: "Needs a key",
      text: "Modal token",
    });
    expect(
      teamAsk([item({ kind: "secret", detail: "API key", text: "OPENAI" })], "child", null),
    ).toEqual({ kind: "API key", text: "OPENAI" });
    expect(teamAsk([item({ kind: "approval" })], "child", null)).toEqual({
      kind: "Approval",
      text: null,
    });
  });

  it("never shows another subagent's question, an earlier request or something that is no ask", () => {
    const items = [
      item({ kind: "question", text: "For the sibling", threadId: ThreadId.make("sibling") }),
      item({ kind: "failed", text: "Stopped" }),
      item({
        kind: "question",
        text: "The earlier one",
        requestId: RuntimeRequestId.make("request-1"),
      }),
    ];
    expect(teamAsk(items, "child", "request-2")).toBeNull();
    expect(teamAsk(items, "child", "request-1")).toEqual({
      kind: "Question",
      text: "The earlier one",
    });
    expect(teamAsk(null, "child", null)).toBeNull();
  });
});

describe("teamSummary", () => {
  it("counts each subagent once and leaves out empty parts", () => {
    expect(
      teamSummary([
        row("asks", { working: true, needsYou: true }),
        row("works", { working: true }),
        row("works too", { working: true }),
        row("done", {}),
        row("stopped", { failed: true }),
      ]),
    ).toBe("1 needs you · 2 running · 1 finished · 1 failed");
    expect(
      teamSummary([row("asks", { needsYou: true }), row("asks too", { needsYou: true })]),
    ).toBe("2 need you");
  });

  it("says so when the lead has started nobody", () => {
    expect(teamSummary([])).toBe("No subagents yet");
  });
});

describe("teamPlaceholder", () => {
  const reading = {
    subagentsLoaded: false,
    lead: "unknown",
    chatListLive: true,
    leadStatus: "synchronizing",
  } as const;

  it("says the lead is gone once its computer's live chat list lacks it, not Loading for ever", () => {
    expect(teamPlaceholder({ ...reading, leadStatus: "deleted" })).toBe("gone");
    expect(teamPlaceholder({ ...reading, lead: "deleted", leadStatus: "live" })).toBe("gone");
  });

  it("keeps loading while the chat list is not live or the lead is still asked for", () => {
    expect(teamPlaceholder(reading)).toBe("loading");
    expect(teamPlaceholder({ ...reading, leadStatus: "empty" })).toBe("loading");
    expect(teamPlaceholder({ ...reading, chatListLive: false, leadStatus: "deleted" })).toBe(
      "loading",
    );
    expect(teamPlaceholder({ ...reading, lead: "known" })).toBe("loading");
  });

  it("says a lead has started nobody only after its subagents were read", () => {
    expect(
      teamPlaceholder({ ...reading, lead: "known", subagentsLoaded: true, leadStatus: "live" }),
    ).toBe("nobody");
  });
});
