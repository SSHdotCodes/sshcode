import {
  starWorth,
  treeWorth,
  type Look,
  type Rgb,
  type Summit,
  type View,
} from "@t3tools/client-runtime/wrapped/story";

/**
 * The year as a mountain range, drawn pixel by pixel. Everything in it is counted: a peak is a day
 * and its height the day's turns, the pale range behind is a week's tokens, a tree is some
 * subagents and a star some messages, which can move to the hour they were sent at.
 */
export interface Stencil {
  readonly mask: Uint8Array;
  readonly width: number;
  readonly height: number;
}
export interface SceneDay {
  readonly turns: number;
  readonly subagents: number;
  readonly tokens: number;
}

const BAYER = (() => {
  const base = [0, 2, 3, 1];
  const out = new Float32Array(64);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      let value = 0;
      for (let bit = 0; bit < 3; bit++) {
        const cell = base[((y >> bit) & 1) * 2 + ((x >> bit) & 1)]!;
        value += cell * 4 ** (2 - bit);
      }
      out[y * 8 + x] = (value + 0.5) / 64;
    }
  return out;
})();

/** The same number for the same input, on every draw and every computer. */
const hash = (a: number, b = 0) => {
  let value = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
};
/** Where the land begins, as a share of the picture, unless the words on it need more room. */
export const LAND = 0.8;
/** How high a summit given apart can stand, as a share of what is above the land. */
export const SUMMIT_RISE = 0.575;
const NOISE = 256;
const noise2 = (() => {
  // Tiles of soft noise, so a pixel only looks it up.
  const make = (cell: number, seed: number) => {
    const out = new Float32Array(NOISE * NOISE);
    const cells = NOISE / cell;
    for (let y = 0; y < NOISE; y++)
      for (let x = 0; x < NOISE; x++) {
        const cx = Math.floor(x / cell);
        const cy = Math.floor(y / cell);
        const fx = (x / cell) % 1;
        const fy = (y / cell) % 1;
        const sx = fx * fx * (3 - 2 * fx);
        const sy = fy * fy * (3 - 2 * fy);
        const at = (i: number, j: number) => hash(((cx + i) % cells) + seed, (cy + j) % cells);
        const top = at(0, 0) + (at(1, 0) - at(0, 0)) * sx;
        const low = at(0, 1) + (at(1, 1) - at(0, 1)) * sx;
        out[y * NOISE + x] = top + (low - top) * sy;
      }
    return out;
  };
  const layers = [make(32, 11), make(16, 37), make(8, 71), make(4, 113)];
  const out = new Float32Array(NOISE * NOISE);
  for (let i = 0; i < out.length; i++)
    out[i] =
      layers[0]![i]! * 0.5 + layers[1]![i]! * 0.26 + layers[2]![i]! * 0.15 + layers[3]![i]! * 0.09;
  return out;
})();
const soft = (x: number, y: number) =>
  noise2[(Math.floor(y) & (NOISE - 1)) * NOISE + (Math.floor(x) & (NOISE - 1))]!;
const line = (x: number, row: number) => {
  const at = Math.floor(x);
  const a = soft(at, row);
  return a + (soft(at + 1, row) - a) * (x - at);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  mix(a[0], b[0], t),
  mix(a[1], b[1], t),
  mix(a[2], b[2], t),
];
export const mixLook = (a: Look, b: Look, t: number): Look => {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const colors = (from: ReadonlyArray<Rgb>, to: ReadonlyArray<Rgb>) =>
    from.map((color, index) => mixRgb(color, to[index]!, t));
  return {
    sky: colors(a.sky, b.sky),
    far: colors(a.far, b.far),
    rock: colors(a.rock, b.rock),
    ground: colors(a.ground, b.ground),
    orb: mixRgb(a.orb, b.orb, t),
    digits: [mixRgb(a.digits[0], b.digits[0], t), mixRgb(a.digits[1], b.digits[1], t)],
    stars: mix(a.stars, b.stars, t),
  };
};
export const mixView = (a: View, b: View, t: number): View => {
  const out: Record<string, number> = {};
  for (const key of Object.keys(a) as Array<keyof View>) out[key] = mix(a[key], b[key], t);
  // Widths grow by the same share each moment, so a pull back never seems to brake.
  out.dayWidth = a.dayWidth * (b.dayWidth / a.dayWidth) ** t;
  return out as unknown as View;
};

export class YearScene {
  width = 0;
  height = 0;
  pixels = new Uint8ClampedArray(0);
  /** Where the land begins. Everything over it keeps its place between there and the top. */
  land = LAND;
  /** The day with the pennant. */
  flagDay = 0;
  /** No stars behind the words that stand in the sky: left, top, right, bottom. */
  quiet: readonly [number, number, number, number] = [0, 0, 0, 0];
  private words = new Uint32Array(0);
  private readonly heights: ReadonlyArray<number>;
  private readonly farHeights: ReadonlyArray<number>;
  private readonly trees: ReadonlyArray<{ day: number; row: number; size: number }>;
  private readonly stars: ReadonlyArray<{ x: number; y: number; hour: number; shine: number }>;
  private summits: ReadonlyArray<Summit> = [];
  private digits: Stencil | null = null;
  private digitsX = 0;
  private digitsFoot = 0;
  private lanternPlaces: ReadonlyArray<{ readonly x: number; readonly y: number }> = [];
  private ridge = new Float32Array(0);
  /** For each column, the middle of the peak it belongs to, and a number that is only that peak's. */
  private middles = new Float32Array(0);
  private seeds = new Float32Array(0);

  constructor(days: ReadonlyArray<SceneDay>, hours: ReadonlyArray<number>) {
    const most = Math.max(1, ...days.map((day) => day.turns));
    this.heights = days.map((day) => day.turns / most);
    const tokens = days.map((_, index) => {
      const near = days.slice(Math.max(0, index - 3), index + 4);
      return near.reduce((sum, day) => sum + day.tokens, 0) / near.length;
    });
    const mostTokens = Math.max(1, ...tokens);
    this.farHeights = tokens.map((value) => value / mostTokens);
    const worthTree = treeWorth(days.reduce((sum, day) => sum + day.subagents, 0));
    const worthStar = starWorth(hours.reduce((sum, count) => sum + count, 0));
    this.trees = days
      .flatMap((day, index) =>
        Array.from({ length: Math.round(day.subagents / worthTree) }, (_, tree) => ({
          day: index - 0.5 + hash(index * 131 + tree, 5),
          row: hash(index * 71 + tree, 9),
          size: 0.62 + hash(index * 37 + tree, 3) * 0.6,
        })),
      )
      .sort((a, b) => a.row - b.row);
    this.stars = hours.flatMap((count, hour) =>
      Array.from({ length: Math.round(count / worthStar) }, (_, star) => ({
        x: hash(hour * 977 + star, 21),
        y: hash(hour * 613 + star, 33) ** 1.25,
        hour: (hour + hash(hour * 331 + star, 8)) / 24,
        shine: hash(hour * 211 + star, 14),
      })),
    );
  }

  resize(width: number, height: number) {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    this.words = new Uint32Array(this.pixels.buffer);
    this.ridge = new Float32Array(width);
    this.middles = new Float32Array(width);
    this.seeds = new Float32Array(width);
  }

  setSummits(summits: ReadonlyArray<Summit>) {
    this.summits = summits;
  }

  /** The number standing behind the mountains, as a stencil. */
  setDigits(stencil: Stencil | null, x: number, foot: number) {
    this.digits = stencil;
    this.digitsX = x;
    this.digitsFoot = foot;
  }

  setLanterns(count: number) {
    this.lanternPlaces = Array.from({ length: count }, (_, index) => ({
      x: 0.08 + ((index * 0.618034) % 1) * 0.84,
      y: 0.05 + hash(index, 61) * 0.85,
    }));
  }

  /** How much of the number the mountains would hide, 0 to 1. */
  hidden(stencil: Stencil, x: number, foot: number, view: View) {
    const offset = Math.round(view.day * view.dayWidth - this.width / 2);
    this.traceRidge(view, offset, this.height * this.land);
    const left = Math.round(x * this.width);
    const top = Math.round((foot * this.land * this.height) / LAND - stencil.height);
    let all = 0;
    let covered = 0;
    for (let row = 0; row < stencil.height; row++)
      for (let column = 0; column < stencil.width; column++) {
        if (stencil.mask[row * stencil.width + column] === 0) continue;
        all++;
        if (top + row > (this.ridge[left + column] ?? this.height)) covered++;
      }
    return all === 0 ? 0 : covered / all;
  }

  private traceRidge(view: View, offset: number, base: number) {
    const { width, heights, ridge, middles, seeds } = this;
    const height = base / LAND;
    const count = heights.length;
    const wide = 1.25 + 11 / view.dayWidth;
    for (let x = 0; x < width; x++) {
      const day = (x + offset) / view.dayWidth;
      const world = day * 24;
      let best = 0;
      let from = day;
      const reach = Math.ceil(wide * 1.7);
      const first = Math.max(0, Math.floor(day) - reach);
      const last = Math.min(count - 1, Math.ceil(day) + reach);
      for (let index = first; index <= last; index++) {
        const share = heights[index]!;
        const half = wide * (0.62 + share * 0.95);
        const away = Math.abs(day - index) / half;
        if (away >= 1) continue;
        const rise = (share * view.rise + 0.05) * (1 - away) ** 1.18;
        const rough = (line(world * 3.1, 40) - 0.5) * Math.min(1, away * 3) * share * 0.1;
        if (rise + rough > best) {
          best = rise + rough;
          from = index;
        }
      }
      // Past the first and last day the land runs out into low hills.
      const hills = 0.045 + line(world * 0.9 + 60, 90) * 0.055;
      if (hills > best) {
        best = hills;
        from = Math.round(day * 0.5) * 2 + 0.7;
      }
      let rise = best;
      let middle = from * view.dayWidth - offset;
      let seed = from * 7;
      if (view.summits > 0 && this.summits.length > 0) {
        let other = 0.04 + line(x * 0.9 + 400, 90) * 0.05;
        let otherMiddle = 0;
        for (const summit of this.summits) {
          const half = 0.13 + summit.height * 0.09;
          const away = Math.abs(x / width - summit.x) / half;
          if (away >= 1) continue;
          const slope = summit.height * SUMMIT_RISE * LAND * (1 - away) ** 1.12;
          const rough = (line(x * 1.9 + summit.x * 900, 140) - 0.5) * Math.min(1, away * 5) * 0.07;
          if (slope + rough > other) {
            other = slope + rough;
            otherMiddle = summit.x * width;
          }
        }
        rise = mix(best, other, view.summits);
        if (view.summits > 0.5 && otherMiddle > 0) {
          middle = otherMiddle;
          seed = otherMiddle;
        }
      }
      ridge[x] = base - rise * height;
      middles[x] = middle;
      seeds[x] = seed;
    }
  }

  draw(look: Look, view: View, time: number) {
    const { width, height, words } = this;
    if (width === 0) return;
    const pack = (color: Rgb) =>
      (255 << 24) |
      (Math.round(color[2]) << 16) |
      (Math.round(color[1]) << 8) |
      Math.round(color[0]);
    const sky = look.sky.map(pack);
    const rock = look.rock.map(pack);
    const far = look.far.map(pack);
    const ground = look.ground.map(pack);
    const orb = pack(look.orb);
    const digits = look.digits.map(pack);
    const lantern = pack([255, 206, 120]);
    const lanternGlow = pack([176, 112, 48]);
    const flagColor = pack([214, 92, 52]);

    const base = height * this.land;
    /** The picture's height as the sky and the mountains count it. */
    const open = base / LAND;
    // Whole pixels: the grain of a slope stays on it while the camera moves along.
    const offset = Math.round(view.day * view.dayWidth - width / 2);
    this.traceRidge(view, offset, base);
    const { ridge, middles, seeds } = this;
    const orbX = view.orbX * width;
    const orbY = view.orbY * open;
    const orbR = view.orbSize * open;
    const drift = time * 0.0016;
    const skySteps = sky.length - 1;
    const glowReach = open * 0.62;

    // Sky, down to the ridge.
    for (let y = 0; y < height; y++) {
      const down = Math.min(1, y / base);
      const lift = down ** 1.7 * 0.66;
      for (let x = 0; x < width; x++) {
        if (y > ridge[x]! + 1) continue;
        const dx = (x - orbX) * 0.72;
        const dy = y - orbY;
        const away = Math.sqrt(dx * dx + dy * dy);
        if (dx * dx * 1.929 + dy * dy < orbR * orbR) {
          words[y * width + x] = orb;
          continue;
        }
        const glow = Math.max(0, 1 - away / glowReach);
        const cloud = soft(x * 0.55 + drift * 14, y * 3.4 + 30) - 0.5;
        const tone =
          lift + glow * glow * 0.5 + cloud * (0.1 + 0.34 * down * down + glow * 0.22) + 0.02;
        const step = tone * skySteps + BAYER[(y & 7) * 8 + (x & 7)]! - 0.5;
        words[y * width + x] = sky[step < 0 ? 0 : step > skySteps ? skySteps : Math.round(step)]!;
      }
    }

    // Stars: ten messages each, scattered, or each at the hour it was sent.
    if (look.stars > 0.02)
      for (const [index, star] of this.stars.entries()) {
        if (hash(index, 77) > look.stars) continue;
        const sx = Math.round(mix(star.x, 0.04 + star.hour * 0.92, view.starHours) * (width - 1));
        const sy = Math.round((0.02 + star.y * mix(0.68, 0.8, view.starHours)) * base);
        if (sy >= ridge[sx]! - 2) continue;
        if (sx > this.quiet[0] && sx < this.quiet[2] && sy > this.quiet[1] && sy < this.quiet[3])
          continue;
        const ox = (sx - orbX) ** 2 + (sy - orbY) ** 2;
        if (ox < (orbR * 1.35) ** 2) continue;
        const blink = Math.sin(time * 0.0011 * (0.6 + star.shine) + index * 1.7);
        if (star.shine < 0.55 && blink > 0.92) continue;
        const at = sy * width + sx;
        words[at] = star.shine > 0.72 ? orb : star.shine > 0.36 ? sky[6]! : sky[5]!;
        if (star.shine > 0.982 && sx > 0 && sx < width - 1 && sy > 0) {
          words[at - 1] = words[at + 1] = words[at - width] = words[at + width] = sky[4]!;
        }
      }

    // The range behind: a week's tokens.
    const farWidth = view.dayWidth * 0.55 + 2;
    const farOffset = Math.round(view.day * farWidth - width / 2);
    for (let x = 0; x < width; x++) {
      const day = (x + farOffset) / farWidth;
      const index = Math.max(0, Math.min(this.farHeights.length - 1.001, day));
      const low = Math.floor(index);
      const share = mix(this.farHeights[low]!, this.farHeights[low + 1] ?? 0, index - low);
      const jag = line(day * 9 + 300, 200) * 0.6 + line(day * 27, 220) * 0.28;
      const rise = (0.1 + share * view.farRise * (0.45 + jag)) * (1 - view.summits * 0.35);
      const from = Math.max(0, Math.round(base - rise * open));
      const until = Math.min(height, Math.ceil(ridge[x]!) + 1);
      for (let y = from; y < until; y++) {
        const depth = (y - from) / (height * 0.2);
        const grain = soft((x + farOffset) * 1.5 + (y - from) * 0.55, (y - from) * 0.7 + 90) - 0.5;
        const step = 0.9 + depth * 0.7 - grain * 2.1 + BAYER[(y & 7) * 8 + (x & 7)]! - 0.5;
        words[y * width + x] = far[step < 0.5 ? 0 : step < 1.5 ? 1 : 2]!;
      }
    }

    // The number, behind the mountains.
    const stencil = this.digits;
    if (stencil && view.digits > 0) {
      const left = Math.round(this.digitsX * width);
      const topY = Math.round(this.digitsFoot * open - stencil.height);
      for (let y = 0; y < stencil.height; y++) {
        const py = topY + y;
        if (py < 0 || py >= height) continue;
        const shade = (y / stencil.height) * 1.15 - 0.25;
        for (let x = 0; x < stencil.width; x++) {
          if (stencil.mask[y * stencil.width + x] === 0) continue;
          const px = left + x;
          if (px < 0 || px >= width || py > ridge[px]!) continue;
          const grain = BAYER[(py & 7) * 8 + (px & 7)]!;
          if (view.digits < 1 && grain > view.digits) continue;
          words[py * width + px] = digits[shade > grain ? 1 : 0]!;
        }
      }
    }

    // The mountains.
    const rockSteps = rock.length - 1;
    const zoom = Math.min(1, mix(view.dayWidth / 20, 1, view.summits));
    // With the sun or moon under the land no side is the lit one.
    const shining = Math.max(0, Math.min(1, (0.9 - view.orbY) / 0.2));
    for (let x = 0; x < width; x++) {
      const topY = ridge[x]!;
      const from = Math.max(0, Math.round(topY));
      const world = x + offset;
      const tall = (base - topY) / open;
      for (let y = from; y < height; y++) {
        const depth = y - topY;
        // Where two peaks meet, the line between them is as crooked as rock is.
        const bend = Math.round((soft(y * 2.1, 77) - 0.5) * Math.min(26, depth * 0.5) * zoom);
        const owner = Math.max(0, Math.min(width - 1, x + bend));
        const middle = middles[owner]!;
        const sunSide = orbX < middle ? -1 : 1;
        const contrast = shining * Math.min(1, Math.abs(orbX - middle) / (width * 0.12));
        // The edge between the lit and the dark side wanders down from the summit.
        const wander = (soft(y * 1.3, seeds[owner]! + 11) - 0.5) * (10 + depth * 0.9);
        const side = (x - middle - wander * zoom) * sunSide;
        const lit = side > 0 ? 0.5 + contrast / 2 : 0.5 - contrast / 2;
        const skew = depth * 0.62 * (x > middle ? -1 : 1);
        const fold = soft(world * 1.6 + skew * 1.6, depth * 0.5 + 60);
        const next = soft(world * 1.6 + skew * 1.6 + 2.2 * sunSide, depth * 0.5 + 60);
        const above = (base - y) / open;
        const tone =
          0.2 +
          lit * (0.26 + tall * 0.42) +
          (fold - next) * 2.6 +
          (fold - 0.5) * 0.34 +
          above * 0.52 -
          (depth / open) * 0.42;
        const step = tone * rockSteps + BAYER[(y & 7) * 8 + (x & 7)]! - 0.5;
        words[y * width + x] =
          rock[step < 0 ? 0 : step > rockSteps ? rockSteps : Math.round(step)]!;
      }
    }

    // Lanterns: one for every agent that worked at the same moment.
    if (view.lanterns > 0.01) {
      const shown = Math.round(view.lanterns * this.lanternPlaces.length);
      for (let index = 0; index < shown; index++) {
        const place = this.lanternPlaces[index]!;
        const lx = Math.round(place.x * width);
        const slope = ridge[Math.max(0, Math.min(width - 1, lx))]!;
        const ly = Math.round(slope + 5 + place.y * (base - slope + height * 0.03 - 5));
        if (lx < 2 || lx > width - 3 || ly < 2 || ly > height - 3) continue;
        const flicker = Math.sin(time * 0.004 + index * 2.3) > -0.85;
        for (const [gx, gy] of [
          [0, -2],
          [0, 3],
          [-2, 0],
          [3, 0],
          [-1, -1],
          [2, 2],
          [-1, 2],
          [2, -1],
        ] as const)
          words[(ly + gy) * width + lx + gx] = lanternGlow;
        for (let ny = 0; ny < 2; ny++)
          for (let nx = 0; nx < 2; nx++)
            words[(ly + ny) * width + lx + nx] = flicker ? lantern : lanternGlow;
      }
    }

    // A pennant on the day the slide is about.
    if (view.flag > 0.01) {
      const px = Math.round(this.flagDay * view.dayWidth - offset);
      const foot =
        Math.round(base - ((this.heights[this.flagDay] ?? 0) * view.rise + 0.05) * open) + 1;
      const tall = Math.round(13 * view.flag * (height / 250));
      for (let up = 0; up < tall; up++) {
        const y = foot - up;
        if (px < 0 || px >= width || y < 0) continue;
        words[y * width + px] = ground[0]!;
        const flap = up > tall - 7 ? 7 - Math.abs(tall - 4 - up) * 2 + 1 : 0;
        for (let out = 1; out <= flap; out++) {
          const wave = Math.round(Math.sin(time * 0.006 - out * 0.7) * 0.6);
          const at = (y + wave) * width + px + out;
          if (px + out < width && y + wave >= 0) words[at] = flagColor;
        }
      }
    }

    // The woods at the foot, and the dark ground the words stand on.
    const hillAt = (x: number) => {
      const day = (x + offset) / view.dayWidth;
      return base - height * (0.012 + (line(day * 14 + 700, 30) - 0.35) * 0.075);
    };
    for (let x = 0; x < width; x++) {
      const hill = Math.round(hillAt(x));
      const near = Math.round(
        base +
          height * 0.095 -
          (line((x + Math.round(offset * 1.15)) * 0.8 + 90, 170) - 0.5) * height * 0.07,
      );
      for (let y = Math.max(0, hill); y < height; y++) {
        const grain = BAYER[(y & 7) * 8 + (x & 7)]!;
        const depth = (y - hill) / (near - hill + 1);
        words[y * width + x] = ground[y >= near ? 0 : depth + 0.1 < grain ? 2 : 1]!;
      }
    }
    const treeZoom = Math.min(1.15, 0.42 + view.dayWidth / 34) * (height / 250);
    const treeFade = 1 - view.summits;
    for (const [index, tree] of this.trees.entries()) {
      if (treeFade < 1 && hash(index, 41) > treeFade) continue;
      const tx = Math.round(tree.day * view.dayWidth - offset);
      if (tx < -12 || tx > width + 12) continue;
      const tall = Math.max(3, Math.round(15 * tree.size * treeZoom));
      const foot = Math.round(hillAt(tx) + 2 + tree.row * height * 0.072);
      const color = ground[tree.row > 0.45 ? 0 : 1]!;
      for (let up = 0; up < tall; up++) {
        const y = foot - up;
        if (y < 0 || y >= height) continue;
        const share = 1 - up / tall;
        const tier = up % 4 === 0 ? 1 : up % 4 === 1 ? 0.75 : 0.5;
        const half = Math.floor(share * tall * 0.27 * tier + (up < tall - 2 ? 0.55 : 0));
        for (let x = Math.max(0, tx - half); x <= Math.min(width - 1, tx + half); x++)
          words[y * width + x] = color;
      }
    }
  }
}

/** Draws a number as a stencil the scene can stand behind its mountains. */
export function digitStencil(text: string, size: number, font: string): Stencil | null {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) return null;
  const face = `700 ${size}px ${font}`;
  context.font = face;
  context.letterSpacing = `${-size * 0.045}px`;
  const box = context.measureText(text);
  const width = Math.max(1, Math.ceil(box.actualBoundingBoxRight + box.actualBoundingBoxLeft));
  const height = Math.max(1, Math.ceil(box.actualBoundingBoxAscent + box.actualBoundingBoxDescent));
  canvas.width = width;
  canvas.height = height;
  context.font = face;
  context.letterSpacing = `${-size * 0.045}px`;
  context.fillText(text, box.actualBoundingBoxLeft, box.actualBoundingBoxAscent);
  const data = context.getImageData(0, 0, width, height).data;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3]! > 120 ? 1 : 0;
  return { mask, width, height };
}
