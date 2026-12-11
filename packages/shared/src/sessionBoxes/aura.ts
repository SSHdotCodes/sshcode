import type { SessionBoxTopic } from "./taxonomy.ts";

/**
 * A chat's aura: the animated background behind its row in the chat lists. Chosen and drawn
 * entirely on the device from the chat's topic, id and picture; nothing here reaches an agent.
 * Ids are stable: chats store them.
 */
export const SESSION_AURA_EFFECTS = [
  "lightning",
  "aurora",
  "nebula",
  "embers",
  "rain",
  "waves",
  "glyphs",
  "fireflies",
  "prism",
  "grid",
] as const;
export type SessionAuraEffect = (typeof SESSION_AURA_EFFECTS)[number];

export const SESSION_AURA_EFFECT_NAMES: Record<SessionAuraEffect, string> = {
  lightning: "Lightning",
  aurora: "Aurora",
  nebula: "Nebula",
  embers: "Embers",
  rain: "Rain",
  waves: "Waves",
  glyphs: "Glyphs",
  fireflies: "Fireflies",
  prism: "Prism",
  grid: "Synth grid",
};

/**
 * The effects that suit each topic, best fit first. A chat with no pick gets one of them,
 * chosen by its id: the first half the time, so a topic keeps a recognisable look, while two
 * chats on one topic often differ.
 */
const TOPIC_EFFECTS: Record<SessionBoxTopic, readonly SessionAuraEffect[]> = {
  bot: ["lightning", "glyphs", "grid"],
  agents: ["lightning", "fireflies", "glyphs"],
  network: ["lightning", "grid", "rain"],
  security: ["lightning", "glyphs", "grid"],
  devices: ["lightning", "grid", "waves"],
  website: ["aurora", "prism", "grid"],
  design: ["prism", "aurora", "nebula"],
  app: ["aurora", "prism", "grid"],
  mobile: ["prism", "aurora", "fireflies"],
  media: ["aurora", "prism", "nebula"],
  writing: ["fireflies", "aurora", "rain"],
  gpu: ["nebula", "embers", "lightning"],
  training: ["nebula", "glyphs", "aurora"],
  model: ["nebula", "glyphs", "aurora"],
  science: ["nebula", "fireflies", "prism"],
  bug: ["embers", "lightning", "glyphs"],
  test: ["embers", "rain", "glyphs"],
  review: ["embers", "fireflies", "rain"],
  build: ["embers", "grid", "lightning"],
  data: ["rain", "glyphs", "grid"],
  research: ["rain", "nebula", "fireflies"],
  question: ["fireflies", "rain", "aurora"],
  benchmark: ["grid", "rain", "lightning"],
  server: ["waves", "grid", "glyphs"],
  cleanup: ["waves", "rain", "fireflies"],
  settings: ["waves", "grid", "prism"],
  general: ["waves", "fireflies", "aurora", "nebula"],
  money: ["waves", "prism", "fireflies"],
};

function seedNumber(seed: string) {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index++) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}

/** The effect a chat gets when nobody picked one: one that suits its topic, by its id. */
export function defaultSessionAuraEffect(
  topic: SessionBoxTopic | null | undefined,
  seed?: string | null,
): SessionAuraEffect {
  const family = TOPIC_EFFECTS[topic ?? "general"] ?? TOPIC_EFFECTS.general;
  if (!seed) return family[0]!;
  const pick = seedNumber(`${seed}:effect`);
  if (pick < 0.5) return family[0]!;
  const rest = family.slice(1);
  return rest[Math.min(rest.length - 1, Math.floor(((pick - 0.5) / 0.5) * rest.length))]!;
}

export function isSessionAuraEffect(value: unknown): value is SessionAuraEffect {
  return typeof value === "string" && (SESSION_AURA_EFFECTS as readonly string[]).includes(value);
}

/** A stored effect setting ("auto", "none" or an id) as the effect to draw, or null for none. */
export function resolveSessionAuraEffect(
  setting: string | null | undefined,
  topic: SessionBoxTopic | null | undefined,
  seed?: string | null,
): SessionAuraEffect | null {
  if (setting === "none") return null;
  if (isSessionAuraEffect(setting)) return setting;
  return defaultSessionAuraEffect(topic, seed);
}

export function isSessionAuraColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

const hex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;

/** Saturation and lightness of an sRGB color, 0..1. */
function saturationLightness(r: number, g: number, b: number) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const lightness = (max + min) / 2;
  const saturation =
    max === min ? 0 : (max - min) / (1 - Math.abs(2 * lightness - 1) || Number.EPSILON);
  return { saturation, lightness };
}

/**
 * The picture's most vivid color from RGBA pixels: colors are binned, near-gray, near-black,
 * near-white and transparent pixels are skipped, and each bin scores by how vivid it is times
 * how much of the picture it covers. Null when the picture has no vivid color (a gray logo).
 */
export function vividColorFromRgba(pixels: ArrayLike<number>): string | null {
  const bins = new Map<number, { r: number; g: number; b: number; count: number }>();
  for (let at = 0; at + 3 < pixels.length; at += 4) {
    if ((pixels[at + 3] ?? 0) < 128) continue;
    const r = pixels[at] ?? 0;
    const g = pixels[at + 1] ?? 0;
    const b = pixels[at + 2] ?? 0;
    const { saturation, lightness } = saturationLightness(r, g, b);
    if (saturation < 0.28 || lightness < 0.12 || lightness > 0.9) continue;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bin = bins.get(key);
    if (bin) {
      bin.r += r;
      bin.g += g;
      bin.b += b;
      bin.count += 1;
    } else bins.set(key, { r, g, b, count: 1 });
  }
  let best: { color: string; score: number } | null = null;
  for (const bin of bins.values()) {
    const r = bin.r / bin.count;
    const g = bin.g / bin.count;
    const b = bin.b / bin.count;
    const { saturation, lightness } = saturationLightness(r, g, b);
    const score = Math.sqrt(bin.count) * saturation * (1 - Math.abs(lightness - 0.55));
    if (!best || score > best.score) best = { color: hex(r, g, b), score };
  }
  return best?.color ?? null;
}

/** The most vivid fill or stroke color written in an SVG's text, or null. */
export function vividColorFromSvgText(svg: string): string | null {
  const counts = new Map<string, number>();
  for (const match of svg.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const raw = match[1]!;
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((digit) => digit + digit)
            .join("")
        : raw;
    const color = `#${full.toLowerCase()}`;
    counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  for (const match of svg.matchAll(/rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/gi)) {
    const color = hex(Number(match[1]), Number(match[2]), Number(match[3]));
    counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  const pixels: number[] = [];
  for (const [color, count] of counts) {
    const value = Number.parseInt(color.slice(1), 16);
    for (let copy = 0; copy < count; copy++)
      pixels.push((value >> 16) & 255, (value >> 8) & 255, value & 255, 255);
  }
  return vividColorFromRgba(pixels);
}
