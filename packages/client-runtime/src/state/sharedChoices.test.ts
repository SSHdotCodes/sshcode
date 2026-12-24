import type { SharedChoices } from "@t3tools/contracts/settings";
import { mergeSharedChoices } from "@t3tools/shared/sharedChoices";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseFollowUp,
  chooseUsageRing,
  chooseUsageShownAs,
  markOverviewDone,
  reconcileSharedChoices,
  seedSharedChoices,
} from "./sharedChoices.ts";

const server = (sharedChoices: SharedChoices, supported = true) => ({
  settings: { sharedChoices },
  environment: { capabilities: supported ? { sharedChoices: true } : {} },
});

describe("reconcileSharedChoices", () => {
  it("takes a newer choice from one server and sends it to the other", () => {
    const old: SharedChoices = { followUp: { value: "steer", at: 10 } };
    const newer: SharedChoices = { followUp: { value: "queue", at: 20 } };
    const result = reconcileSharedChoices(
      old,
      new Map([
        ["mac", server(newer)],
        ["tower", server(old)],
      ]),
    );
    expect(result).toEqual({ choices: newer, behind: ["tower"] });
  });

  it("sends a choice made offline and then has nothing left to do", () => {
    const saved = chooseFollowUp({ followUp: { value: "steer", at: 10 } }, "queue", 30);
    const mac = server({ followUp: { value: "steer", at: 10 }, overviewDone: { a: 1 } });
    const first = reconcileSharedChoices(saved, new Map([["mac", mac]]));
    expect(first.behind).toEqual(["mac"]);
    const stored = mergeSharedChoices(mac.settings.sharedChoices, first.choices);
    const second = reconcileSharedChoices(first.choices, new Map([["mac", server(stored)]]));
    expect(second.behind).toEqual([]);
    expect(second.choices).toBe(first.choices);
  });

  it("leaves servers that predate shared choices alone", () => {
    const saved: SharedChoices = { followUp: { value: "queue", at: 30 } };
    const result = reconcileSharedChoices(saved, new Map([["old", server({}, false)]]));
    expect(result.behind).toEqual([]);
    expect(result.choices).toBe(saved);
  });
});

describe("choosing", () => {
  it("beats the choice it replaces even from a device whose clock runs ahead", () => {
    const ahead: SharedChoices = { followUp: { value: "queue", at: 9_000 } };
    const mine = chooseFollowUp(ahead, "steer", 100);
    expect(mergeSharedChoices(ahead, mine).followUp?.value).toBe("steer");
  });

  it("changes one ring or one provider and keeps the rest", () => {
    const start = chooseUsageRing({}, { ring: "codex:a", shown: false }, 1);
    const both = chooseUsageRing(start, { driver: "codex", combined: true }, 2);
    expect(both.usageRings).toEqual({ shown: { "codex:a": false }, combined: ["codex"], at: 2 });
    expect(chooseUsageRing(both, { driver: "codex", combined: false }, 3).usageRings).toEqual({
      shown: { "codex:a": false },
      combined: [],
      at: 3,
    });
  });

  it("shows usage as bars on every computer, whatever an older phone does to the rings", () => {
    const rings = chooseUsageRing({}, { ring: "codex:a", shown: false }, 1);
    const bars = chooseUsageShownAs(rings, "bars", 2);
    expect(bars.usageShownAs).toEqual({ value: "bars", at: 2 });
    expect(bars.usageRings).toEqual(rings.usageRings);
    // An older phone knows only the rings and sends back a later pick of them.
    const phone = chooseUsageRing(rings, { ring: "codex:a", shown: true }, 9);
    const { choices } = reconcileSharedChoices(bars, new Map([["tower", server(phone)]]));
    expect(choices.usageShownAs?.value).toBe("bars");
    expect(choices.usageRings?.shown).toEqual({ "codex:a": true });
    expect(chooseUsageShownAs(choices, "rings", 1).usageShownAs).toEqual({ value: "rings", at: 3 });
  });

  it("remembers every Overview offer acted on", () => {
    expect(markOverviewDone({ overviewDone: { a: 1 } }, "b", 2).overviewDone).toEqual({
      a: 1,
      b: 2,
    });
  });
});

describe("seedSharedChoices", () => {
  it("fills an empty server but never beats a dated choice", () => {
    const seeded = seedSharedChoices({}, { followUp: "queue", rings: { codex: false } });
    expect(reconcileSharedChoices(seeded, new Map([["mac", server({})]])).behind).toEqual(["mac"]);
    const dated: SharedChoices = { followUp: { value: "steer", at: 50 } };
    expect(
      reconcileSharedChoices(seeded, new Map([["mac", server(dated)]])).choices.followUp,
    ).toEqual(dated.followUp);
    expect(seedSharedChoices(dated, { followUp: "queue" }).followUp).toEqual(dated.followUp);
    expect(seedSharedChoices({}, {})).toEqual({});
  });
});
