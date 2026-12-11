import { resolveSessionAuraEffect } from "@t3tools/shared/sessionBoxes";
import { describe, expect, it } from "vite-plus/test";

import { auraLookProps, resolveRowAura, restingWash, type RowAuraBase } from "./rowAuraLook";

const base: RowAuraBase = { topic: "bot", hue: 210, tone: "working", face: "topic-bot" };

const appearance = (overrides: {
  readonly effectSetting?: string;
  readonly color?: string | null;
  readonly background?: string;
  readonly picture?: string | null;
  readonly kind?: string;
}) => ({
  picture: { kind: overrides.kind ?? "topic" },
  background: { color: overrides.background ?? "auto" },
  rowAuraProps: {
    effectSetting: overrides.effectSetting ?? "auto",
    color: overrides.color ?? null,
    picture: overrides.picture ?? null,
  },
});

describe("row aura", () => {
  it("draws the same effect as the Mac for a chat with no pick", () => {
    for (const seed of ["a", "b", "thread-1", "thread-2"]) {
      expect(resolveRowAura(base, seed, {})?.effect).toBe(
        resolveSessionAuraEffect("auto", "bot", seed),
      );
    }
  });

  it("honours a picked effect and draws nothing for none", () => {
    expect(resolveRowAura(base, "a", { effectSetting: "embers" })?.effect).toBe("embers");
    expect(resolveRowAura(base, "a", { effectSetting: "none" })).toBeNull();
  });

  it("falls back to the box hue, with no emblem without a picture", () => {
    expect(resolveRowAura(base, "a", {})).toMatchObject({
      color: "oklch(0.76 0.16 210)",
      emblem: null,
    });
  });

  it("shows a real picture faintly, and nothing when the picture is none", () => {
    expect(resolveRowAura(base, "a", { picture: "file:///logo.png" })?.emblem).toBe(
      "file:///logo.png",
    );
    expect(
      resolveRowAura(base, "a", { picture: "file:///logo.png", showEmblem: false })?.emblem,
    ).toBeNull();
  });

  it("brightens a picture's color but uses a picked color as is", () => {
    expect(auraLookProps(appearance({ color: "#0a2a12" })).color).toMatch(/^oklch\(0\.78 /);
    expect(auraLookProps(appearance({ color: "#ff4d5e", background: "#ff4d5e" })).color).toBe(
      "#ff4d5e",
    );
    expect(auraLookProps(appearance({})).color).toBeNull();
    expect(auraLookProps(appearance({ kind: "none" })).showEmblem).toBe(false);
  });

  it("keeps a resting row plain unless it needs you or has something unread", () => {
    expect(restingWash("quiet", true)).toBeNull();
    expect(restingWash("working", true)).toBeNull();
    expect(restingWash("failed", false)).toBeNull();
    expect([restingWash("asking", true), restingWash("asking", false)]).toEqual([0.2, 0.16]);
    expect([restingWash("unread", true), restingWash("unread", false)]).toEqual([0.11, 0.09]);
  });
});
