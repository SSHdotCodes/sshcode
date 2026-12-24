import type { SimulatedDay, SimulatedStart } from "./accountLoad.simulation.testkit.ts";

/** The same made-up numbers on every run. */
export function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** `count` sessions within half a minute, each working for half an hour to three hours. */
export function storm(count: number, at = 0, seed = 7): ReadonlyArray<SimulatedStart> {
  const roll = dice(seed);
  return Array.from({ length: count }, () => ({ at, hours: 0.5 + 2.5 * roll() }));
}

const ultra = (left: number, resetsIn: number) => ({ plan: "Claude Ultra", left, resetsIn });
const pro10 = (left: number, resetsIn: number) => ({
  plan: "ChatGPT Pro 10x",
  driver: "codex",
  left,
  resetsIn,
});
const pro20 = (left: number, resetsIn: number) => ({
  ...pro10(left, resetsIn),
  plan: "ChatGPT Pro 20x",
});
/** Every third session on Fable, which counts twice and has a weekly limit of its own. */
const someFable = (starts: ReadonlyArray<SimulatedStart>): ReadonlyArray<SimulatedStart> =>
  starts.map((start, index) => (index % 3 === 0 ? { ...start, model: "claude-fable-5-2" } : start));
const everyHour = (count: number, hours: number): ReadonlyArray<SimulatedStart> =>
  Array.from({ length: count }, (_, index) => ({ at: index * 60, hours }));

export const DAYS: Readonly<Record<string, SimulatedDay>> = {
  "Two Ultras at 25%, 30 at once": {
    accounts: [ultra(25, 100), ultra(25, 100)],
    starts: storm(30),
    hours: 6,
  },
  "Two Ultras at 25%/22%, 60 at once": {
    accounts: [ultra(25, 100), ultra(22, 100)],
    starts: storm(60),
    hours: 6,
  },
  "Ultra at 32% with 25 agents, other at 27% idle, 30 at once": {
    accounts: [{ ...ultra(32, 100), busy: 25 }, ultra(27, 100)],
    starts: storm(30),
    hours: 6,
  },
  "The 10x plan at 60%, the 20x plan at 45%, 60 at once": {
    accounts: [pro10(60, 90), pro20(45, 90)],
    starts: storm(60),
    hours: 6,
  },
  "Three plans, own levels and resets, 60 at once": {
    accounts: [ultra(30, 40), ultra(60, 120), ultra(20, 20)],
    starts: storm(60),
    hours: 24,
  },
  "30% left with 9 hours to go, 30 at once": {
    accounts: [ultra(30, 9), ultra(80, 120)],
    starts: storm(30),
    hours: 12,
  },
  "30% left with 9 hours to go, slow day": {
    accounts: [ultra(80, 120), ultra(30, 9)],
    starts: everyHour(12, 2),
    hours: 24,
  },
  "Slow day, two even Ultras": {
    accounts: [ultra(50, 100), ultra(48, 90)],
    starts: everyHour(24, 1),
    hours: 24,
  },
  "Readings 15 minutes late, 30 and 30 more": {
    accounts: [ultra(30, 100), ultra(28, 100)],
    starts: [...storm(30), ...storm(30, 12, 11)],
    readingLate: 15,
    hours: 6,
  },
  "Five-hour limits, 30 at once": {
    accounts: [
      { ...ultra(70, 100), sessionLeft: 90, sessionResetsIn: 4 },
      { ...ultra(60, 100), sessionLeft: 80, sessionResetsIn: 3 },
    ],
    starts: storm(30),
    hours: 6,
  },
  "60% left resets in 10 hours, 90% in 6 days, 48 at once": {
    accounts: [ultra(90, 144), ultra(60, 10)],
    starts: storm(48),
    hours: 14,
  },
  "60% left resets in 10 hours, 90% in 6 days, a steady day": {
    accounts: [ultra(90, 144), ultra(60, 10)],
    starts: Array.from({ length: 5 }, (_, index) => storm(8, index * 110, 7 + index)).flat(),
    hours: 14,
  },
  "48 at once, three times": {
    accounts: [ultra(80, 60), ultra(75, 110)],
    starts: [...storm(48), ...storm(48, 200, 11), ...storm(48, 420, 13)],
    hours: 14,
  },
  "Five-hour limit nearly full, week with room, 24 at once": {
    accounts: [
      { ...ultra(80, 100), sessionLeft: 35, sessionResetsIn: 4 },
      { ...ultra(45, 100), sessionLeft: 95, sessionResetsIn: 4.5 },
    ],
    starts: storm(24),
    hours: 6,
  },
  "Fable's own week low on the roomier account, 36 mixed": {
    accounts: [
      { ...ultra(70, 100), fableLeft: 12 },
      { ...ultra(50, 100), fableLeft: 70 },
    ],
    starts: someFable(storm(36)),
    hours: 6,
  },
  "Fable only fits on the account light work prefers, 45 then 12 Fable": {
    accounts: [
      { ...ultra(34, 100), fableLeft: 60 },
      { ...ultra(30, 100), fableLeft: 3 },
    ],
    starts: [
      ...storm(45),
      ...storm(12, 45, 11).map((start) => ({ ...start, model: "claude-fable-5-2" })),
    ],
    hours: 6,
  },
  "One account refuses for 4 hours while it reads 60%": {
    accounts: [{ ...ultra(60, 60), refuses: { at: 30, minutes: 240 } }, ultra(50, 110)],
    starts: Array.from({ length: 12 }, (_, index) => storm(5, index * 20, 7 + index)).flat(),
    hours: 8,
  },
  "One account refuses only new work for 4 hours, reads 60%": {
    accounts: [
      { ...ultra(60, 60), busy: 6, refuses: { at: 30, minutes: 240, newOnly: true } },
      ultra(50, 110),
    ],
    starts: Array.from({ length: 12 }, (_, index) => storm(5, index * 20, 7 + index)).flat(),
    hours: 8,
  },
};
