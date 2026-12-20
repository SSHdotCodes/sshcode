/**
 * The aura's colors, computed the way the web's CSS does it (oklch shades and color-mix in
 * oklch), so a chat glows in the same colors on the phone as on the Mac.
 */

type Rgb = readonly [number, number, number];
type Oklch = readonly [l: number, c: number, h: number];

const toLinear = (channel: number) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

const fromLinear = (value: number) => {
  const encoded = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
};

function rgbToOklch([r, g, b]: Rgb): Oklch {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const hue = (Math.atan2(B, A) * 180) / Math.PI;
  return [L, Math.hypot(A, B), hue < 0 ? hue + 360 : hue];
}

/** Out-of-gamut channels clip, as Chromium draws oklch() today. */
function oklchToRgb([L, C, h]: Oklch): Rgb {
  const radians = (h * Math.PI) / 180;
  const A = C * Math.cos(radians);
  const B = C * Math.sin(radians);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** "#rgb", "#rrggbb", "rgb(r g b)" or "oklch(l c h)"; null for anything else. */
export function parseAuraColor(color: string): Oklch | null {
  const text = color.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
    const value = Number.parseInt(full, 16);
    return rgbToOklch([(value >> 16) & 255, (value >> 8) & 255, value & 255]);
  }
  const oklch = /^oklch\(\s*([\d.]+)(%?)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:deg)?\s*\)$/.exec(text);
  if (oklch) {
    const lightness = Number(oklch[1]) / (oklch[2] ? 100 : 1);
    return [lightness, Number(oklch[3]), Number(oklch[4])];
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(text);
  if (rgb) return rgbToOklch([Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]);
  return null;
}

/** The chat's color when nobody picked one and its picture has none: its box hue. */
export const hueAuraColor = (hue: number) => `oklch(0.76 0.16 ${hue})`;

const mixWith = ([L, C, h]: Oklch, share: number, toward: 0 | 1): Oklch => [
  L * share + toward * (1 - share),
  C * share,
  h,
];

/** An aura color as "rgba(r, g, b, alpha)": `color-mix(in oklch, color alpha%, transparent)`. */
export type AuraTint = (alpha?: number) => string;

const tint = (rgb: Rgb): AuraTint => {
  const prefix = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, `;
  return (alpha = 1) => `${prefix}${Math.round(alpha * 1000) / 1000})`;
};

export interface AuraPalette {
  /** Preserve the original hue when tinting the neutral selection. */
  readonly wash: AuraTint;
  /** The chat's color. */
  readonly aura: AuraTint;
  /** Its second shade. */
  readonly aura2: AuraTint;
  /** The opposite side of the lightness range. */
  readonly aura3: AuraTint;
  /** Toward white on dark screens, toward black on light ones: bolt cores, drops, glyphs. */
  readonly core: AuraTint;
  readonly hot: AuraTint;
  /** The second glyph color. */
  readonly glyphAlt: AuraTint;
  /** Stops of the prism's turning light, as solid colors. */
  readonly prism: readonly Rgb[];
}

const FALLBACK: Oklch = [0.76, 0.16, 150];

/**
 * Every color an aura draws with, from the chat's color and shading. The chat's color is
 * quieted (same hue, restrained strength) so rows stay dark and serious.
 */
export function auraPalette(
  color: string,
  shade: number,
  dark: boolean,
  accent?: string,
): AuraPalette {
  const source = parseAuraColor(color) ?? FALLBACK;
  const h = source[2];
  const base: Oklch = [0.74, Math.min(source[1], 0.11), h];
  const [L, C] = base;
  const secondary = accent ? parseAuraColor(accent) : null;
  const second: Oklch = [
    L - shade,
    secondary ? Math.min(secondary[1], 0.11) : C,
    secondary?.[2] ?? h,
  ];
  const third: Oklch = [L + shade * 0.6, C, h];
  const core = dark ? mixWith(base, 0.55, 1) : mixWith(base, 0.72, 0);
  const hot = dark ? mixWith(base, 0.2, 1) : mixWith(base, 0.6, 0);
  const glyphAlt = dark ? mixWith(second, 0.55, 1) : mixWith(second, 0.7, 0);
  const rgb = {
    aura: oklchToRgb(base),
    aura2: oklchToRgb(second),
    aura3: oklchToRgb(third),
    hot: oklchToRgb(hot),
  };
  return {
    wash: tint(
      oklchToRgb([Math.max(0.55, Math.min(0.74, source[0])), Math.min(0.17, source[1]), h]),
    ),
    aura: tint(rgb.aura),
    aura2: tint(rgb.aura2),
    aura3: tint(rgb.aura3),
    core: tint(oklchToRgb(core)),
    hot: tint(rgb.hot),
    glyphAlt: tint(oklchToRgb(glyphAlt)),
    prism: [rgb.aura, rgb.aura2, rgb.hot, rgb.aura3, rgb.aura, rgb.aura2, rgb.aura],
  };
}

/** A solid color between two, in sRGB, for drawing a conic gradient as wedges. */
export function blendRgb(from: Rgb, to: Rgb, amount: number): string {
  const channel = (index: 0 | 1 | 2) =>
    Math.round(from[index] + (to[index] - from[index]) * amount);
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
}

/** Any aura color as a plain rgb() a React Native view can paint (it cannot paint oklch). */
export function auraSwatch(color: string): string {
  const [r, g, b] = oklchToRgb(parseAuraColor(color) ?? FALLBACK);
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * A color taken from a picture, brightened to glow: its hue at a lightness and strength that
 * read on both themes (a logo's own green can be nearly black). The web's glowColor.
 */
export function glowColor(color: string): string {
  const parsed = parseAuraColor(color);
  if (!parsed) return color;
  const [, chroma, hue] = parsed;
  const clamped = Math.min(0.22, Math.max(0.12, chroma));
  return `oklch(0.78 ${Math.round(clamped * 1000) / 1000} ${Math.round(hue * 10) / 10})`;
}
