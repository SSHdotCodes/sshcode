import { describe, expect, it } from "vite-plus/test";

import { DAYS, dice } from "./accountLoad.simulation.days.ts";
import { idealDay, simulateDay, type SimulatedDay } from "./accountLoad.simulation.testkit.ts";

/** A day of storms and single starts on two or three accounts in any state. */
function anyDay(seed: number): SimulatedDay {
  const roll = dice(seed * 7_919 + 13);
  for (let index = 0; index < 5; index++) roll();
  const between = (from: number, to: number) => from + (to - from) * roll();
  const codex = roll() < 0.4;
  const fiveHours = !codex && roll() < 0.4;
  const fable = !codex && roll() < 0.4;
  const starts: Array<SimulatedDay["starts"][number]> = [];
  const accounts = Array.from({ length: roll() < 0.6 ? 2 : 3 }, (_, index) => ({
    plan: codex ? `ChatGPT Pro ${index === 0 ? 10 : 20}x` : "Claude Ultra",
    driver: codex ? "codex" : "claudeAgent",
    left: between(8, 100),
    resetsIn: between(3, 165),
    busy: roll() < 0.4 ? Math.floor(between(1, 30)) : 0,
    ...(fable ? { fableLeft: between(5, 100) } : {}),
    ...(fiveHours ? { sessionLeft: between(30, 100), sessionResetsIn: between(0.5, 5) } : {}),
  }));
  for (let storms = Math.floor(between(0, 4)); storms > 0; storms--) {
    const at = between(0, 600);
    // Now and then all of them are put on one account by hand.
    const pinned = roll() < 0.2 ? { pinned: Math.floor(between(0, accounts.length)) } : {};
    for (let count = Math.floor(between(5, 60)); count > 0; count--)
      starts.push({
        at,
        hours: between(0.3, 3),
        ...pinned,
        ...(roll() < 0.2 ? { model: "claude-fable-5-2" } : {}),
      });
  }
  for (let count = Math.floor(between(0, 30)); count > 0; count--)
    starts.push({ at: between(0, 1_400), hours: between(0.2, 4) });
  return {
    accounts,
    starts,
    hours: 24,
    // Sessions use a third to three times what a plan's usually do.
    appetite: Math.exp(between(-1.2, 1)),
    readingLate: roll() < 0.3 ? 15 : 0,
    readEvery: roll() < 0.5 ? 5 : 10,
  };
}

describe("a day of sessions, by the readings alone and with the load", () => {
  it.each(Object.entries(DAYS))("%s", (name, day) => {
    const before = simulateDay(day, "readings");
    const after = simulateDay(day, "load");
    expect(after.cut).toBeLessThanOrEqual(before.cut);
    if (before.cut > 0) expect(after.cut).toBeLessThan(before.cut * 0.75);
    // Most of what any choice could have saved is saved.
    const ideal = idealDay(day, 60);
    expect(after.blockedHours).toBeLessThanOrEqual(ideal.blockedHours + 21);
    // A quiet day has nothing to spread: the same accounts, the same quota used.
    if (/slow day/i.test(name)) expect(after).toEqual(before);
    // What a storm leaves unused on the account it no longer fills to the brim stays small.
    expect(after.wasted).toBeLessThanOrEqual(before.wasted + 15);
  });

  it("loses one session at a time, ever more rarely, to an account that keeps refusing", () => {
    for (const name of [
      "One account refuses for 4 hours while it reads 60%",
      "One account refuses only new work for 4 hours, reads 60%",
    ]) {
      const { cut, midway } = simulateDay(DAYS[name]!, "load");
      // The storm that finds out, then the tries.
      expect(cut - midway).toBeLessThanOrEqual(5 + 5);
    }
  });

  it("still fills the account whose week ends first", () => {
    const day = DAYS["60% left resets in 10 hours, 90% in 6 days, a steady day"]!;
    expect(simulateDay(day, "load").started).toEqual([0, 40]);
  });

  it("cuts far fewer sessions over many days, and hardly ever one more", () => {
    let before = 0;
    let after = 0;
    let worse = 0;
    let wasted = 0;
    const days = 150;
    for (let seed = 1; seed <= days; seed++) {
      const day = anyDay(seed);
      const old = simulateDay(day, "readings");
      const now = simulateDay(day, "load");
      before += old.cut;
      after += now.cut;
      wasted += now.wasted - old.wasted;
      if (now.cut > old.cut) worse++;
    }
    expect(after).toBeLessThan(before * 0.85);
    // Days that ask for more than all accounts hold: an even spread runs every one of them dry.
    expect(worse).toBeLessThanOrEqual(days * 0.05);
    expect(wasted / days).toBeLessThan(1);
  });
});
