import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import { getThreadMovedFrom } from "./threadMove.ts";

const parentId = ThreadId.make("on-tower");
const childId = ThreadId.make("child");
const sourceId = ThreadId.make("on-mac");
const movedAt = "2026-12-01T19:20:00Z";
const legacyReceipt = {
  environmentId: EnvironmentId.make("mac"),
  threadId: sourceId,
  label: "Mac",
};
const child = {
  id: childId,
  lineage: { parentThreadId: parentId },
  createdAt: DateTime.makeUnsafe("2026-12-01T19:10:00Z"),
};

describe("move notice ownership", () => {
  it("preserves old imports whose source and destination IDs differ", () => {
    const root = { ...child, id: parentId, lineage: { parentThreadId: null } };
    expect(getThreadMovedFrom(root, legacyReceipt)).toBe(legacyReceipt);
  });

  it("rejects a legacy receipt that points to another chat, even without a move date", () => {
    expect(getThreadMovedFrom(child, legacyReceipt)).toBeUndefined();
  });

  it("rejects a legacy receipt older than the child even when its ID matches", () => {
    const newerChild = { ...child, createdAt: DateTime.makeUnsafe("2026-12-01T19:42:33Z") };
    expect(
      getThreadMovedFrom(newerChild, { ...legacyReceipt, threadId: childId, movedAt }),
    ).toBeUndefined();
  });

  it("preserves a legacy receipt on a child with a matching id and a later move date", () => {
    const receipt = { ...legacyReceipt, threadId: childId, movedAt };
    expect(getThreadMovedFrom(child, receipt)).toBe(receipt);
  });

  it("checks the actual destination ID when a move has one", () => {
    const receipt = { ...legacyReceipt, movedAt, destinationThreadId: childId };
    expect(getThreadMovedFrom(child, receipt)).toBe(receipt);
    const root = { ...child, id: parentId, lineage: { parentThreadId: null } };
    expect(getThreadMovedFrom(root, receipt)).toBeUndefined();
  });
});
