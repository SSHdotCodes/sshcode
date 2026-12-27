import type { WrappedComputer } from "@t3tools/client-runtime/state/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { missingNotice } from "@t3tools/client-runtime/wrapped/story";

const computer = (label: string, state: WrappedComputer["state"], counted = false) =>
  ({ environmentId: label, label, state, counted }) as unknown as WrappedComputer;

describe("the computers a year is told without", () => {
  it("says nothing when all are in it, or an earlier answer is", () => {
    expect(missingNotice([computer("Mac", "ready", true)])).toBeUndefined();
    expect(missingNotice([computer("Mac", "ready", true), computer("Desk", "away", true)])).toBe(
      undefined,
    );
  });
  it("names the missing ones, and why when it is one", () => {
    expect(missingNotice([computer("Mac", "ready", true), computer("Desk", "old")])).toBe(
      "Without Desk: it needs an SSHCode update",
    );
    expect(
      missingNotice([computer("Desk", "away"), computer("Box", "failed"), computer("Pi", "old")]),
    ).toBe("Without Desk, Box and Pi, which did not answer");
  });
  it("does not name a computer that belongs to someone else", () => {
    expect(missingNotice([computer("Mac", "ready", true), computer("Friend", "refused")])).toBe(
      undefined,
    );
  });
});
