import type { SharedChoices } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { mergeSharedChoices, OVERVIEW_DONE_LIMIT } from "./sharedChoices.ts";

const rings = (at: number, shown: Record<string, boolean>, combined: string[] = []) => ({
  usageRings: { at, shown, combined },
});

it("keeps the newest of each choice, wherever it was made", () => {
  const phone: SharedChoices = {
    followUp: { value: "queue", at: 5 },
    ...rings(9, { codex: false }),
  };
  const mac: SharedChoices = {
    followUp: { value: "steer", at: 7 },
    ...rings(3, { claude: false }),
  };
  expect(mergeSharedChoices(phone, mac)).toEqual({
    followUp: { value: "steer", at: 7 },
    ...rings(9, { codex: false }),
  });
});

it("keeps how usage is shown apart from which plans show", () => {
  const tower: SharedChoices = { usageShownAs: { value: "bars", at: 4 }, ...rings(1, {}) };
  const mac: SharedChoices = {
    usageShownAs: { value: "rings", at: 2 },
    ...rings(8, { codex: false }),
  };
  const merged = { usageShownAs: { value: "bars", at: 4 }, ...rings(8, { codex: false }) };
  expect(mergeSharedChoices(tower, mac)).toEqual(merged);
  expect(mergeSharedChoices(mac, tower)).toEqual(merged);
});

it("gives every copy the same answer in any order", () => {
  const done = (from: number, count: number) => ({
    overviewDone: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`offer-${from + i}`, (from + i) % 97]),
    ),
  });
  const copies: SharedChoices[] = [
    {},
    {
      followUp: { value: "queue", at: 1 },
      usageShownAs: { value: "rings", at: 1 },
      ...rings(1, { a: true, b: false }),
      ...done(0, 150),
    },
    { followUp: { value: "steer", at: 1 }, ...rings(1, { b: false, a: false }), ...done(100, 180) },
    {
      usageShownAs: { value: "bars", at: 1 },
      ...rings(1, { b: false, a: true }, ["codex"]),
      ...done(250, 60),
    },
  ];
  const all = (order: number[]) =>
    order.map((i) => copies[i]!).reduce((a, b) => mergeSharedChoices(a, b), {} as SharedChoices);
  const expected = all([0, 1, 2, 3]);
  expect(Object.keys(expected.overviewDone!)).toHaveLength(OVERVIEW_DONE_LIMIT);
  for (const order of [
    [3, 2, 1, 0],
    [2, 0, 3, 1],
    [1, 3, 2, 0],
    [1, 2, 3, 1, 2, 3],
  ]) {
    expect(all(order)).toEqual(expected);
  }
  expect(mergeSharedChoices(expected, copies[2]!)).toEqual(expected);
});
