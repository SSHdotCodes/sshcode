/**
 * Seeded shapes for a chat's aura, so each chat keeps its own lightning, stars and embers
 * across renders and devices while two chats with the same effect still look different.
 */

function hashSeed(text: string) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** mulberry32: small, fast and good enough for placing sparks. */
export function auraRandom(seed: string) {
  let state = hashSeed(seed) || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (value: number) => Math.round(value * 10) / 10;

export interface AuraBolt {
  /** Main channel, in a 100 x 54 box. */
  readonly path: string;
  /** A short fork off the main channel, or null. */
  readonly branch: string | null;
  /** Where the bolt strikes across the row, in percent. */
  readonly x: number;
  /** Seconds into the cycle when it strikes. */
  readonly delay: number;
}

/** Bolts strike in the right half, where the row has the least text. */
export function auraBolts(seed: string, count = 3): AuraBolt[] {
  const random = auraRandom(`${seed}:bolts`);
  const bolts: AuraBolt[] = [];
  for (let index = 0; index < count; index++) {
    const x = 50 + index * (46 / count) + random() * (34 / count);
    const points: Array<[number, number]> = [[x + (random() - 0.5) * 6, -2]];
    const steps = 5 + Math.floor(random() * 3);
    for (let step = 1; step <= steps; step++) {
      const [lastX] = points[points.length - 1]!;
      points.push([lastX + (random() - 0.5) * 9, -2 + (58 * step) / steps]);
    }
    const path = points
      .map(([px, py], at) => `${at ? "L" : "M"}${round(px)} ${round(py)}`)
      .join("");
    let branch: string | null = null;
    if (random() > 0.35) {
      const from = points[1 + Math.floor(random() * (points.length - 3))]!;
      const direction = random() > 0.5 ? 1 : -1;
      const mid: [number, number] = [from[0] + direction * (4 + random() * 5), from[1] + 8];
      const end: [number, number] = [mid[0] + direction * (2 + random() * 4), mid[1] + 9];
      branch = `M${round(from[0])} ${round(from[1])}L${round(mid[0])} ${round(mid[1])}L${round(end[0])} ${round(end[1])}`;
    }
    bolts.push({ path, branch, x: round(x), delay: round(random() * 9) });
  }
  return bolts;
}

export interface AuraSpark {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly delay: number;
  readonly duration: number;
  readonly drift: number;
}

/** Points scattered toward the right of the row (stars, embers, glyph columns). */
export function auraSparks(seed: string, kind: string, count: number): AuraSpark[] {
  const random = auraRandom(`${seed}:${kind}`);
  // The square root leans the points right, away from the title.
  return Array.from({ length: count }, () => ({
    x: round(20 + Math.sqrt(random()) * 78),
    y: round(random() * 100),
    size: round(1 + random() * 2.4),
    delay: round(random() * 6),
    duration: round(3.2 + random() * 3.4),
    drift: round((random() - 0.5) * 16),
  }));
}

/** Each chat rains its own alphabet. */
const GLYPH_SETS = [
  "ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄ01",
  "01",
  "0123456789ABCDEF",
  "ᚠᚢᚦᚨᚱᚲᚷᚹᚺᚾᛁᛃᛇᛈᛉᛊ",
  "∑∫∂∇λπΩΔ≈≠±√∞",
  "<>/{}[]=+*#$%&;",
].map((set) => Array.from(set));

/** Columns of characters for the glyph rain. */
export function auraGlyphColumns(seed: string, count = 6) {
  const random = auraRandom(`${seed}:glyphs`);
  const glyphs = GLYPH_SETS[Math.floor(random() * GLYPH_SETS.length)]!;
  return Array.from({ length: count }, (_, index) => ({
    x: round(46 + index * (50 / count) + random() * 4),
    delay: round(random() * 5),
    duration: round(3.4 + random() * 3),
    text: Array.from({ length: 9 }, () => glyphs[Math.floor(random() * glyphs.length)]).join(""),
  }));
}

/**
 * What makes one chat's aura its own beyond its effect and color: shading, where its
 * light sits, how fast it moves and which way things lean.
 */
export interface AuraLook {
  /** Lightness difference between layers, keeping the chosen hue even at the edges. */
  readonly shade: number;
  /** Multiplies every duration: 0.85 (lively) to 1.2 (calm). */
  readonly tempo: number;
  /** The light source, in percent of the row. */
  readonly lightX: number;
  readonly lightY: number;
  /** Seconds before the shine first crosses the row. */
  readonly sheenDelay: number;
  /** Rain, drift and swells lean the other way. */
  readonly flip: boolean;
}

export function auraLook(seed: string): AuraLook {
  const random = auraRandom(`${seed}:look`);
  // Keep the two original draws so the positions and timing of existing effects stay stable.
  const depth = Math.round(28 + random() * 48) / 1000;
  return {
    shade: random() > 0.5 ? depth : -depth,
    tempo: round(0.85 + random() * 0.35),
    lightX: round(62 + random() * 30),
    lightY: round(22 + random() * 56),
    sheenDelay: round(random() * 12),
    flip: random() > 0.5,
  };
}

/** Short jagged arcs that crackle around the light source between strikes (100 x 54 box). */
export function auraCrackles(seed: string, look: AuraLook, count = 8) {
  const random = auraRandom(`${seed}:crackles`);
  const centerX = look.lightX;
  const centerY = (look.lightY / 100) * 54;
  return Array.from({ length: count }, () => {
    const angle = random() * Math.PI * 2;
    const reach = 7 + random() * 11;
    const steps = 3 + Math.floor(random() * 2);
    let x = centerX + Math.cos(angle) * 2;
    let y = centerY + Math.sin(angle) * 2;
    let path = `M${round(x)} ${round(y)}`;
    for (let step = 1; step <= steps; step++) {
      const along = (reach * step) / steps;
      const wobble = (random() - 0.5) * 5;
      x = centerX + Math.cos(angle) * along - Math.sin(angle) * wobble;
      y = centerY + (Math.sin(angle) * along + Math.cos(angle) * wobble) * 0.8;
      path += `L${round(x)} ${round(y)}`;
    }
    return { path, delay: round(random() * 2.4) };
  });
}
