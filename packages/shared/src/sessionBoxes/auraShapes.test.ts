import { describe, expect, it } from "vite-plus/test";

import {
  auraBolts,
  auraCrackles,
  auraGlyphColumns,
  auraLook,
  auraRandom,
  auraSparks,
} from "./auraShapes.ts";

const shapesOf = (seed: string) => {
  const look = auraLook(seed);
  return {
    look,
    bolts: auraBolts(seed),
    crackles: auraCrackles(seed, look),
    sparks: auraSparks(seed, "embers", 14),
    glyphs: auraGlyphColumns(seed),
  };
};

describe("aura shapes", () => {
  it("draws the same shapes for the same chat on every device", () => {
    expect(shapesOf("thread-a")).toEqual(shapesOf("thread-a"));
    // Pinned so a change to the generator, which would move every chat's lightning and light
    // on one device but not another until both update, is a deliberate one.
    expect(auraLook("thread-a")).toMatchInlineSnapshot(`
      {
        "flip": true,
        "lightX": 76.2,
        "lightY": 60.4,
        "shade": 0.064,
        "sheenDelay": 1,
        "tempo": 1,
      }
    `);
  });

  it("gives different chats their own shapes", () => {
    const a = shapesOf("thread-a");
    const b = shapesOf("thread-b");
    expect(a.bolts.map((bolt) => bolt.path)).not.toEqual(b.bolts.map((bolt) => bolt.path));
    expect(a.sparks).not.toEqual(b.sparks);
    expect(a.look).not.toEqual(b.look);
    const lights = new Set(
      Array.from({ length: 40 }, (_, index) => auraLook(`chat-${index}`).lightX),
    );
    expect(lights.size).toBeGreaterThan(30);
  });

  it("keeps shapes inside the row where the text is least", () => {
    for (let index = 0; index < 50; index++) {
      const seed = `chat-${index}`;
      const look = auraLook(seed);
      expect(look.lightX).toBeGreaterThanOrEqual(62);
      expect(look.lightX).toBeLessThanOrEqual(92);
      expect(look.tempo).toBeGreaterThanOrEqual(0.85);
      expect(look.tempo).toBeLessThanOrEqual(1.2);
      for (const bolt of auraBolts(seed)) expect(bolt.x).toBeGreaterThanOrEqual(50);
      for (const spark of auraSparks(seed, "stars", 9)) {
        expect(spark.x).toBeGreaterThanOrEqual(20);
        expect(spark.x).toBeLessThanOrEqual(98);
      }
      for (const column of auraGlyphColumns(seed)) expect(Array.from(column.text)).toHaveLength(9);
    }
  });

  it("is a steady stream per seed", () => {
    const first = auraRandom("seed");
    const second = auraRandom("seed");
    const values = Array.from({ length: 5 }, () => first());
    expect(Array.from({ length: 5 }, () => second())).toEqual(values);
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
