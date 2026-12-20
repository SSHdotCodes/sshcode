import { describe, expect, it } from "vite-plus/test";

import { resolveSidebarRowStatePlacement, waitDetailAfterWaitingState } from "./Sidebar.rowState";

describe("resolveSidebarRowStatePlacement", () => {
  it("ends an idle title with its time and leaves the line below to the preview", () => {
    expect(
      resolveSidebarRowStatePlacement({
        statusIcon: null,
        statusCounts: false,
        progressShown: false,
      }),
    ).toEqual({ titleEnd: "time", stateBelow: false, stateClock: false });
  });

  it("moves a working chat's state below the title and lets its clock stand in for the time", () => {
    expect(
      resolveSidebarRowStatePlacement({
        statusIcon: "working",
        statusCounts: true,
        progressShown: false,
      }),
    ).toEqual({ titleEnd: null, stateBelow: true, stateClock: true });
  });

  it.each(["input", "approval", "failed"] as const)(
    "keeps the time beside the title of a %s row, whose state has no clock",
    (statusIcon) => {
      expect(
        resolveSidebarRowStatePlacement({ statusIcon, statusCounts: false, progressShown: false }),
      ).toEqual({ titleEnd: "time", stateBelow: true, stateClock: false });
    },
  );

  it("reads a reconnecting chat below its title without a running clock", () => {
    // A cached run cannot report progress while its computer is away.
    expect(
      resolveSidebarRowStatePlacement({
        statusIcon: "waiting",
        statusCounts: false,
        progressShown: false,
      }),
    ).toEqual({ titleEnd: "time", stateBelow: true, stateClock: false });
  });

  it("shows one elapsed time when a progress line already says how long", () => {
    // "Waiting 12m" over "2 subagents running · longest 12m" counted the same wait twice.
    expect(
      resolveSidebarRowStatePlacement({
        statusIcon: "waiting",
        statusCounts: true,
        progressShown: true,
      }),
    ).toEqual({ titleEnd: null, stateBelow: true, stateClock: false });
    // An idle lead with subagents out: the progress line's age replaces the row's time.
    expect(
      resolveSidebarRowStatePlacement({
        statusIcon: null,
        statusCounts: false,
        progressShown: true,
      }),
    ).toEqual({ titleEnd: null, stateBelow: false, stateClock: false });
  });

  it("keeps Woke where the time goes, since it is a reminder rather than work", () => {
    expect(
      resolveSidebarRowStatePlacement({
        statusIcon: "woke",
        statusCounts: false,
        progressShown: true,
      }),
    ).toEqual({ titleEnd: "woke", stateBelow: false, stateClock: false });
  });
});

describe("waitDetailAfterWaitingState", () => {
  it("does not say Waiting twice after the row's Waiting state", () => {
    expect(waitDetailAfterWaitingState("Waiting on 1 background command")).toBe(
      "1 background command",
    );
    expect(waitDetailAfterWaitingState("Waiting on 2 subagents and 1 command")).toBe(
      "2 subagents and 1 command",
    );
    expect(waitDetailAfterWaitingState("Waiting on a timer · 5:00 AM")).toBe("Timer · 5:00 AM");
    expect(waitDetailAfterWaitingState("Waiting on subagent Review src/math.ts")).toBe(
      "Subagent Review src/math.ts",
    );
    expect(waitDetailAfterWaitingState("Waiting on another chat")).toBe("Another chat");
  });

  it("leaves other lines alone", () => {
    expect(waitDetailAfterWaitingState("Next run Tue 5:00 AM")).toBe("Next run Tue 5:00 AM");
    expect(waitDetailAfterWaitingState("Waiting")).toBe("Waiting");
  });
});
