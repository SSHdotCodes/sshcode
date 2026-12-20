import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { lookBatches, missingLooks, readPicks } from "./existingLooks.ts";
import { wantsDetailedLook, titleAppearance } from "./boxFaces.ts";
import { titleLook, auraTuning, TITLE_COLORS, TITLE_EFFECTS } from "@t3tools/shared/titleLook";

const date = DateTime.makeUnsafe(100);
const chat = (id: string, props: Record<string, unknown> = {}) =>
  ({
    id,
    title: id,
    updatedAt: date,
    lineage: { relationshipToParent: null },
    ...props,
  }) as OrchestrationV2ThreadShell;
describe("detailed chat looks", () => {
  it("keeps old suggestions readable, recognizes the full palette and all ten effects, and refuses invalid details", () => {
    expect(Object.keys(TITLE_COLORS)).toHaveLength(16);
    expect(Object.keys(TITLE_EFFECTS)).toHaveLength(10);
    for (const main of Object.keys(TITLE_COLORS))
      for (const effect of Object.keys(TITLE_EFFECTS)) {
        const code = main + effect + (main === "T" ? "L" : "T") + "321";
        expect(titleAppearance("mobile-2/" + code.toLowerCase()).look).toBe(code);
        expect(titleLook(code)?.detail).toMatchObject({
          intensity: "vivid",
          speed: "normal",
          density: "sparse",
        });
      }
    for (const code of [
      "TWQ20",
      "TWQ2333",
      "TWQ234",
      "TWT122",
      "XXQ111",
      "TWQ000",
      "TWQ123/",
      "TWQ123\\n",
      "TWR111 ",
    ])
      expect(titleLook(code)).toBeNull();
    expect(wantsDetailedLook({ titleLook: "TW" })).toBe(true);
    expect(wantsDetailedLook({ titleLook: "TWL212" })).toBe(false);
    expect(auraTuning("TWL111").strength).toBeLessThan(auraTuning("TWL222").strength);
    expect(auraTuning("TWL333").tempo).toBeLessThan(auraTuning("TWL111").tempo);
    expect(auraTuning("TWL333").density).toBeGreaterThan(auraTuning("TWL111").density);
  });
  it("puts pinned and active chats first even when child chats inherited a pin", () => {
    const child = { lineage: { relationshipToParent: "subagent" }, pinnedAt: date };
    expect(
      missingLooks([
        chat("child", child),
        chat("archived", { archivedAt: date, pinnedAt: date }),
        chat("closed", { deletedAt: date }),
        chat("moved", { movedTo: {} }),
        chat("auto", { appearance: { background: { color: "auto", effect: "auto" } } }),
        chat("manual", { appearance: { background: { color: "#665544", effect: "auto" } } }),
        chat("off", { appearance: { background: { color: "auto", effect: "none" } } }),
        chat("active", { ...child, activeRunId: "run" }),
        chat("pinned", { pinnedAt: date }),
      ]).map((t) => t.id),
    ).toEqual(["pinned", "active", "auto", "child", "archived"]);
  });
  it("deduplicates by title and model only, and gives each model a small early batch", () => {
    const rows = Array.from({ length: 123 }, (_, i) => chat("item-" + i));
    const batches = lookBatches(
      [
        ...rows,
        chat("again", { title: "item-0" }),
        chat("pin", { pinnedAt: date }),
        chat("other", { activeRunId: "live", title: "item-0" }),
      ],
      (t) => ({ key: t.id === "other" ? "other" : "main", selection: "model" }),
    );
    expect(batches.map((b) => [b.key, b.rows.length])).toEqual([
      ["main", 10],
      ["other", 1],
      ["main", 50],
      ["main", 50],
      ["main", 14],
    ]);
    expect(batches[0]!.rows[1]!.map((t) => t.id)).toEqual(["item-0", "again"]);
  });
  it("accepts spacing in a compact answer without inventing missing choices", () => {
    expect(
      readPicks(
        [
          { id: " c1 ", look: "t-w-a 121" },
          { id: "c2", look: "T-W-T 111" },
          { id: "c3", look: "TWA12" },
          { id: "c4", look: "TWA212" },
          { id: " c4", look: "TWA111" },
        ],
        4,
      ),
    ).toEqual(["TWA121", undefined, undefined, undefined]);
  });
  it("maps out-of-order results and withholds duplicates, omissions, old codes and foreign ids", () => {
    expect(
      readPicks(
        [
          { id: "c2", look: "twa123" },
          { id: "c1", look: "TWL212" },
          { id: "c3", look: "MA" },
          { id: "c1", look: "MAO111" },
          { id: "c5", look: "TWL111" },
        ],
        4,
      ),
    ).toEqual([undefined, "TWA123", undefined, undefined]);
  });
});
