import { expect, it } from "vite-plus/test";

import { createKeeper, sameFlatEntries } from "./keepValue";

it("hands back the last value until something in it changes", () => {
  const keep = createKeeper<{ readonly id: string; readonly branch: string | null } | null>();
  const first = keep({ id: "a", branch: "main" });
  expect(keep({ id: "a", branch: "main" })).toBe(first);
  const moved = { id: "a", branch: "fix" };
  expect(keep(moved)).toBe(moved);
  expect(keep(null)).toBeNull();
  // Not the first value again: a keeper holds only the last one.
  expect(keep({ id: "a", branch: "main" })).not.toBe(first);
});

it("tells lists of flat objects apart by order, length and fields", () => {
  const rows = [
    { key: "a", section: "pinned" },
    { key: "b", section: "active" },
  ];
  expect(
    sameFlatEntries(
      rows,
      rows.map((row) => ({ ...row })),
    ),
  ).toBe(true);
  expect(sameFlatEntries(rows, rows.toReversed())).toBe(false);
  expect(sameFlatEntries(rows, rows.slice(0, 1))).toBe(false);
  expect(sameFlatEntries(rows, [rows[0]!, { key: "b", section: "settled" }])).toBe(false);
});
