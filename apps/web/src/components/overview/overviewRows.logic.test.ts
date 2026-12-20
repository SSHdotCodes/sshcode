import type { NeedsYouRow } from "@t3tools/client-runtime/needsYou";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  needsYouLeadTitle,
  overviewNamesComputers,
  withoutRepeatedRequests,
} from "./overviewRows.logic";

const mac = EnvironmentId.make("mac");
const workstation = EnvironmentId.make("workstation");

type Request = Pick<
  NeedsYouRow,
  "key" | "environmentId" | "threadId" | "kind" | "text" | "actions"
>;

function request(key: string, overrides: Partial<Request> = {}): Request {
  return {
    key,
    environmentId: mac,
    threadId: ThreadId.make("chat"),
    kind: "monitor-died",
    text: "Stopped: deploy watch",
    actions: [{ type: "open", label: "Open" }],
    ...overrides,
  };
}

describe("overviewNamesComputers", () => {
  it("leaves the name off while everything is on one computer", () => {
    expect(overviewNamesComputers([mac], [{ environmentId: mac }, { environmentId: mac }])).toBe(
      false,
    );
    expect(overviewNamesComputers([], [])).toBe(false);
  });

  it("names every row once a second computer is connected or still listed", () => {
    expect(overviewNamesComputers([mac, workstation], [{ environmentId: mac }])).toBe(true);
    // Workstation went offline, but its cached chat still shows beside the Mac's.
    expect(overviewNamesComputers([mac], [{ environmentId: mac }, { environmentId: workstation }])).toBe(
      true,
    );
  });
});

describe("withoutRepeatedRequests", () => {
  it("keeps the first of rows that would read the same and open the same chat", () => {
    const rows = [request("first"), request("again"), request("other", { text: "Stopped: tests" })];
    expect(withoutRepeatedRequests(rows).map((row) => row.key)).toEqual(["first", "other"]);
  });

  it("keeps same words from different chats and different computers apart", () => {
    const rows = [
      request("mac"),
      request("workstation", { environmentId: workstation }),
      request("sibling", { threadId: ThreadId.make("sibling") }),
    ];
    expect(withoutRepeatedRequests(rows)).toBe(rows);
  });

  it("never folds rows that each answer their own request", () => {
    const answer = { type: "approval", decision: "accept", label: "Approve" } as const;
    const rows = [
      request("one", { kind: "approval", text: "Wants to run a command", actions: [answer] }),
      request("two", { kind: "approval", text: "Wants to run a command", actions: [answer] }),
    ];
    expect(withoutRepeatedRequests(rows)).toBe(rows);
  });
});

describe("needsYouLeadTitle", () => {
  it("drops a lead title that only repeats the row's title", () => {
    expect(needsYouLeadTitle({ title: "Release", leadTitle: "Release" })).toBeNull();
    expect(needsYouLeadTitle({ title: "Check logs", leadTitle: "Release" })).toBe("Release");
    expect(needsYouLeadTitle({ title: "Release", leadTitle: null })).toBeNull();
  });
});
