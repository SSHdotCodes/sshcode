import type { SessionAuraEffect } from "./aura.ts";

// These letters are persisted. Keep blue and amber free for working and needs-you states.
export const TITLE_COLORS = {
  R: { name: "rust", hex: "#d96f51" },
  T: { name: "teal", hex: "#40b9aa" },
  F: { name: "fern", hex: "#8bb96b" },
  J: { name: "jade", hex: "#53bc87" },
  L: { name: "lilac", hex: "#b399e4" },
  M: { name: "mulberry", hex: "#ce739e" },
  C: { name: "coral", hex: "#eb8077" },
  P: { name: "peony", hex: "#de86b2" },
  S: { name: "sage", hex: "#9dbb95" },
  V: { name: "violet", hex: "#a581de" },
  H: { name: "heather", hex: "#b994bb" },
  A: { name: "aloe", hex: "#6ccca0" },
  D: { name: "rosewood", hex: "#bf6579" },
  O: { name: "orchid", hex: "#c786d7" },
  Q: { name: "sea glass", hex: "#76cebd" },
  K: { name: "moss", hex: "#aaba77" },
} as const;

export const TITLE_EFFECTS = {
  A: "aurora",
  E: "embers",
  G: "grid",
  N: "nebula",
  R: "rain",
  W: "waves",
  F: "fireflies",
  B: "lightning",
  Y: "glyphs",
  P: "prism",
} as const satisfies Record<string, SessionAuraEffect>;

/** The first two characters are the earlier on-disk format. */
export interface AuraDetail {
  readonly accent: string;
  readonly intensity: "calm" | "normal" | "vivid";
  readonly speed: "slow" | "normal" | "fast";
  readonly density: "sparse" | "normal" | "dense";
}

export function titleLook(
  code: string | null | undefined,
): { color: string; effect: SessionAuraEffect; detail?: AuraDetail } | null {
  if (!code || (code.length !== 2 && !/^[A-Z]{3}[123]{3}$/.test(code))) return null;
  const color = TITLE_COLORS[code.charAt(0) as keyof typeof TITLE_COLORS];
  const effect = TITLE_EFFECTS[code.charAt(1) as keyof typeof TITLE_EFFECTS];
  if (!color || !effect) return null;
  if (code.length === 2) return { color: color.hex, effect };
  const accent = TITLE_COLORS[code.charAt(2) as keyof typeof TITLE_COLORS];
  if (!accent || accent === color) return null;
  return {
    color: color.hex,
    effect,
    detail: {
      accent: accent.hex,
      intensity: (["calm", "normal", "vivid"] as const)[Number(code[3]) - 1]!,
      speed: (["slow", "normal", "fast"] as const)[Number(code[4]) - 1]!,
      density: (["sparse", "normal", "dense"] as const)[Number(code[5]) - 1]!,
    },
  };
}

/** Restrained ranges. Normal keeps the existing seeded timing. */
export function auraTuning(code?: string) {
  const detail = titleLook(code)?.detail;
  return {
    accent: detail?.accent,
    strength: detail?.intensity === "calm" ? 0.72 : detail?.intensity === "vivid" ? 1.22 : 1,
    tempo: detail?.speed === "slow" ? 1.38 : detail?.speed === "fast" ? 0.82 : 1,
    density: detail?.density === "sparse" ? 0.68 : detail?.density === "dense" ? 1.24 : 1,
  };
}
