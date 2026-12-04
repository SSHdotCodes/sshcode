import { useLayoutEffect, useRef } from "react";
import {
  emberField,
  emberMosaicAt,
  emberRamp,
  type EmberField,
  MOSAIC_CELL,
  MOSAIC_GAP,
  MOSAIC_STEPS,
  mosaicRamp,
  smokeDissolveOrder,
  smokeMosaic,
  smokeRamp,
} from "@t3tools/client-runtime/new-chat-smoke";

import { observeResize } from "../../lib/observeResize";

/** CSS pixels from one mosaic tile to the next. */
const CELL = MOSAIC_CELL;
/** How long the cloud takes to settle into embers after the first message. */
const DISSOLVE_MS = 900;
/** How far ahead of going out a dense cell flares to the full tint. */
const SPARK = 0.045;
/** Frames a second for the working embers: chunky cells read fine at a slow rate. */
const PULSE_FPS = 10;
/** How far the wave swings each cell's light while the agent works, as a fraction of it. */
const PULSE_SWELL = 0.16;
/** How long the wave takes to rise when work starts, or to settle when it stops. */
const PULSE_EASE_MS = 700;
/** The embers brighten this much once when the agent needs you, and fade back over FLARE_MS. */
const FLARE = 0.4;
const FLARE_MS = 1100;

export type ChatDitherMode = "cloud" | "embers";
/** What the chat's agent is doing: the embers drift while it works and flare when it needs you. */
export type ChatDitherActivity = "idle" | "working" | "needsYou";

type Rgb = readonly [number, number, number];

/** Small caches: reopening a chat at the same size costs nothing. */
function cached<T>(cache: Map<string, T>, key: string, make: () => T): T {
  let value = cache.get(key);
  if (value === undefined) {
    if (cache.size >= 4) cache.delete(cache.keys().next().value!);
    value = make();
    cache.set(key, value);
  }
  return value;
}
const cloudCache = new Map<string, Uint8Array>();
const emberCache = new Map<string, EmberField>();
const orderCache = new Map<string, Float32Array>();

let gapTile: { pitch: number; gap: number; canvas: HTMLCanvasElement } | null = null;
/**
 * The lines between mosaic tiles, as a pattern that clears them: one tile's square with
 * its right and bottom `gap` device pixels opaque, repeated every `pitch`.
 */
function gapPattern(
  context: CanvasRenderingContext2D,
  pitch: number,
  gap: number,
): CanvasPattern | string {
  if (gapTile === null || gapTile.pitch !== pitch || gapTile.gap !== gap) {
    const canvas = document.createElement("canvas");
    canvas.width = pitch;
    canvas.height = pitch;
    const tile = canvas.getContext("2d");
    if (tile !== null) {
      tile.fillStyle = "#000";
      tile.fillRect(pitch - gap, 0, gap, pitch);
      tile.fillRect(0, pitch - gap, pitch, gap);
    }
    gapTile = { pitch, gap, canvas };
  }
  return context.createPattern(gapTile.canvas, "repeat") ?? "transparent";
}

let swatch: CanvasRenderingContext2D | null = null;
/**
 * A CSS colour (a variable, hex, oklch, anything the page can resolve) as sRGB bytes. The
 * computed colour keeps the theme's own notation, so a 1px canvas does the conversion.
 */
function rgbOf(color: string, probe: HTMLElement): [number, number, number] {
  probe.style.color = color;
  const resolved = getComputedStyle(probe).color;
  if (swatch === null) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    swatch = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (swatch === null) return [0, 0, 0];
  swatch.clearRect(0, 0, 1, 1);
  swatch.fillStyle = resolved;
  swatch.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = swatch.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** One frame's geometry and colours. */
interface Scene {
  readonly columns: number;
  readonly rows: number;
  readonly ratio: number;
  readonly background: Rgb;
  readonly cloudRamp: ReadonlyArray<Rgb>;
  readonly emberRamp: ReadonlyArray<Rgb>;
}

function cloudTones(scene: Scene) {
  return cached(cloudCache, `${scene.columns}x${scene.rows}`, () =>
    smokeMosaic(scene.columns, scene.rows),
  );
}

const boundsCache = new WeakMap<EmberField, { x: number; y: number; w: number; h: number }>();
/** The rectangle of cells the embers can light: the wave only ever repaints inside it. */
function emberBounds(field: EmberField) {
  let bounds = boundsCache.get(field);
  if (bounds === undefined) {
    let x0 = field.columns;
    let y0 = field.rows;
    let x1 = -1;
    let y1 = -1;
    for (let lit = 0; lit < field.cells.length; lit++) {
      const index = field.cells[lit]!;
      const x = index % field.columns;
      const y = Math.floor(index / field.columns);
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    bounds = x1 < 0 ? { x: 0, y: 0, w: 0, h: 0 } : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    boundsCache.set(field, bounds);
  }
  return bounds;
}

function embersOf(scene: Scene): EmberField {
  return cached(emberCache, `${scene.columns}x${scene.rows}`, () =>
    emberField(scene.columns, scene.rows, CELL),
  );
}

function tonesOf(mode: ChatDitherMode, scene: Scene): Uint8Array {
  if (mode === "cloud") return cloudTones(scene);
  const tones = new Uint8Array(scene.columns * scene.rows);
  emberMosaicAt(embersOf(scene), 0, 0, 1, tones);
  return tones;
}

/** Writes `tones` as RGBA into `pixels`: the ramp's colour, or transparent for none. */
function writePixels(
  tones: Uint8Array,
  ramp: ReadonlyArray<Rgb>,
  pixels: Uint8ClampedArray,
  cells?: Int32Array,
) {
  const count = cells === undefined ? tones.length : cells.length;
  for (let at = 0; at < count; at++) {
    const index = cells === undefined ? at : cells[at]!;
    const tone = tones[index]!;
    const offset = index * 4;
    if (tone === 0) {
      pixels[offset + 3] = 0;
      continue;
    }
    const color = ramp[tone - 1]!;
    pixels[offset] = color[0];
    pixels[offset + 1] = color[1];
    pixels[offset + 2] = color[2];
    pixels[offset + 3] = 255;
  }
}

/** A mode's cells as RGBA, transparent where the background shows. */
function pixelsOf(mode: ChatDitherMode, scene: Scene): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(scene.columns * scene.rows * 4);
  writePixels(tonesOf(mode, scene), mode === "cloud" ? scene.cloudRamp : scene.emberRamp, pixels);
  return pixels;
}

/**
 * The dissolve under way, if any. Sending the first message swaps the draft's view for the
 * thread's mid-dissolve; the new canvas picks the animation up where the old one was.
 */
let running: {
  from: ChatDitherMode;
  to: ChatDitherMode;
  /** Animation time played so far, in ms. */
  elapsed: number;
  /** When it last advanced. */
  at: number;
} | null = null;
/**
 * The most one frame advances the animation. Sending a message keeps the main thread busy
 * for a few hundred ms; a wall clock would spend the dissolve in that stall and jump to
 * the end, so a stall only pauses it.
 */
const MAX_FRAME_MS = 34;

/** Quick at first, slow at the end: the wisps go fast, the core settles. */
const settleCurve = (t: number) => 1 - (1 - t) ** 2;

/**
 * A chat's dithered backdrop, one canvas from the new chat into the conversation. The new
 * chat shows a cloud of the harness's light rising from the lower right; once a chat is
 * open only its embers stay, settled in the lower-right corner away from the text.
 * Sending the first message dissolves the cloud into the embers cell by cell, in dither
 * order: the thin wisps and the far corner go first, dense cells flare once before they
 * go out, and the core sinks into the lower right. While the agent works a slow wave rolls
 * out of the corner through the embers; they flare once when it needs you and go still
 * when it stops. Whole 2px cells, never smoothed.
 */
export function ChatDither(props: {
  mode: ChatDitherMode;
  tint: string;
  /** The cloud's hot core on dark and on light themes. */
  coreDark: string;
  coreLight: string;
  activity?: ChatDitherActivity;
}) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const gapsRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef(props);
  const changeRef = useRef<(from: ChatDitherMode) => void>(() => {});
  const redrawRef = useRef<() => void>(() => {});
  const activityChangeRef = useRef<(from: ChatDitherActivity) => void>(() => {});
  const shownRef = useRef<ChatDitherMode>(props.mode);
  const activityShownRef = useRef<ChatDitherActivity>(props.activity ?? "idle");

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    const gaps = gapsRef.current;
    if (
      frame === null ||
      canvas === null ||
      gaps === null ||
      typeof CanvasRenderingContext2D === "undefined"
    )
      return;
    const context = canvas.getContext("2d");
    const gapContext = gaps.getContext("2d");
    if (context === null || gapContext === null) return;
    let painted = "";
    let gapsPainted = "";
    let animation = 0;
    // The working wave: its timer and frame request, how far it swings, when a flare began.
    let pulse = 0;
    let pulseTimer = 0;
    let pulseAt = 0;
    let swell = 0;
    let flareAt: number | null = null;
    let lastScene: Scene | null = null;
    let pulseTones: Uint8Array | null = null;
    let image: ImageData | null = null;
    const stopPulse = () => {
      if (pulseTimer !== 0) window.clearTimeout(pulseTimer);
      if (pulse !== 0) cancelAnimationFrame(pulse);
      pulseTimer = 0;
      pulse = 0;
    };
    const reduceMotion = () =>
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

    const measure = (): Scene | null => {
      const area = frame.getBoundingClientRect();
      if (area.width === 0 || area.height === 0) return null;
      const { tint, coreDark, coreLight } = propsRef.current;
      const background = rgbOf("var(--background)", canvas);
      const tintRgb = rgbOf(tint, canvas);
      const dark = document.documentElement.classList.contains("dark");
      return {
        columns: Math.ceil(area.width / CELL),
        rows: Math.ceil(area.height / CELL),
        ratio: window.devicePixelRatio || 1,
        background,
        cloudRamp: mosaicRamp(
          background,
          smokeRamp(tintRgb, background, rgbOf(dark ? coreDark : coreLight, canvas)),
        ),
        emberRamp: mosaicRamp(background, emberRamp(tintRgb, background)),
      };
    };

    /**
     * The tiles live on a canvas of one pixel per tile, which the GPU scales up by whole device
     * pixels (`pixelated`), so every tile is the same size and edge. The lines between tiles sit
     * on a second canvas, in the background colour, painted only when the size or theme changes.
     * The wave then touches a small canvas ten times a second instead of redrawing the window.
     */
    const place = (scene: Scene) => {
      const pitch = Math.max(2, Math.round(CELL * scene.ratio));
      const gap = Math.max(1, Math.round(MOSAIC_GAP * scene.ratio));
      // Both canvases cover whole tiles at one canvas pixel per device pixel of lines.
      const deviceWidth = scene.columns * pitch;
      const deviceHeight = scene.rows * pitch;
      const width = `${deviceWidth / scene.ratio}px`;
      const height = `${deviceHeight / scene.ratio}px`;
      for (const layer of [canvas, gaps]) {
        if (layer.style.width !== width) layer.style.width = width;
        if (layer.style.height !== height) layer.style.height = height;
      }
      const key = [deviceWidth, deviceHeight, pitch, gap, ...scene.background].join(",");
      if (key === gapsPainted) return;
      gapsPainted = key;
      gaps.width = deviceWidth;
      gaps.height = deviceHeight;
      gapContext.clearRect(0, 0, deviceWidth, deviceHeight);
      gapContext.fillStyle = gapPattern(gapContext, pitch, gap);
      gapContext.fillRect(0, 0, deviceWidth, deviceHeight);
      // The pattern's opaque lines take the background's colour.
      gapContext.globalCompositeOperation = "source-in";
      gapContext.fillStyle = `rgb(${scene.background.join(" ")})`;
      gapContext.fillRect(0, 0, deviceWidth, deviceHeight);
      gapContext.globalCompositeOperation = "source-over";
    };

    /** The whole grid; `region` (in cells) limits the upload to what changed. */
    const paint = (
      scene: Scene,
      pixels: Uint8ClampedArray | null,
      region?: { x: number; y: number; w: number; h: number },
    ) => {
      if (image === null || canvas.width !== scene.columns || canvas.height !== scene.rows) {
        canvas.width = scene.columns;
        canvas.height = scene.rows;
        image = context.createImageData(scene.columns, scene.rows);
        region = undefined;
      }
      if (pixels !== null) image.data.set(pixels);
      if (region === undefined) context.putImageData(image, 0, 0);
      else if (region.w > 0 && region.h > 0)
        context.putImageData(image, 0, 0, region.x, region.y, region.w, region.h);
      place(scene);
    };

    /** The next wave frame in a tenth of a second, drawn on the display's next frame. */
    const nextPulse = (delay: number) => {
      pulseTimer = window.setTimeout(() => {
        pulseTimer = 0;
        pulse = requestAnimationFrame(pulseTick);
      }, delay);
    };

    const pulseTick = (now: number) => {
      pulse = 0;
      const scene = lastScene;
      if (animation !== 0 || shownRef.current !== "embers" || scene === null) return;
      const elapsed = pulseAt === 0 ? 1000 / PULSE_FPS : Math.min(250, now - pulseAt);
      pulseAt = now;
      const target = propsRef.current.activity === "working" ? PULSE_SWELL : 0;
      const ease = (PULSE_SWELL * elapsed) / PULSE_EASE_MS;
      swell = target > swell ? Math.min(target, swell + ease) : Math.max(target, swell - ease);
      let flare = 0;
      if (flareAt !== null) {
        const t = (now - flareAt) / FLARE_MS;
        if (t >= 1) flareAt = null;
        // Up quickly, down slowly.
        else flare = FLARE * (t < 0.2 ? t / 0.2 : 1 - (t - 0.2) / 0.8);
      }
      const field = embersOf(scene);
      const size = scene.columns * scene.rows;
      if (pulseTones === null || pulseTones.length !== size) pulseTones = new Uint8Array(size);
      emberMosaicAt(field, now / 1000, swell, 1 + flare, pulseTones);
      if (image === null || image.width !== scene.columns || image.height !== scene.rows) {
        // No grid yet at this size: draw it whole once, then only the embers move.
        paint(scene, pixelsOf("embers", scene));
      }
      writePixels(pulseTones, scene.emberRamp, image!.data, field.cells);
      paint(scene, null, emberBounds(field));
      if (swell > 0 || target > 0 || flareAt !== null) {
        nextPulse(1000 / PULSE_FPS);
        return;
      }
      // Still again: back to the plain embers.
      pulseAt = 0;
      painted = "";
      settle();
    };

    /** Starts the wave if the agent works or a flare is due, unless motion is reduced. */
    const kick = () => {
      if (pulse !== 0 || pulseTimer !== 0 || animation !== 0 || shownRef.current !== "embers")
        return;
      if (propsRef.current.activity !== "working" && swell === 0 && flareAt === null) return;
      if (reduceMotion()) {
        swell = 0;
        flareAt = null;
        return;
      }
      pulseAt = 0;
      pulse = requestAnimationFrame(pulseTick);
    };

    const settle = () => {
      if (animation !== 0) return;
      const scene = measure();
      if (scene === null) return;
      lastScene = scene;
      // A running wave paints this scene on its next frame.
      if (pulse !== 0 || pulseTimer !== 0) return;
      const mode = shownRef.current;
      const key = JSON.stringify([mode, scene]);
      if (key !== painted) {
        painted = key;
        paint(scene, pixelsOf(mode, scene));
      }
      kick();
    };

    const dissolve = (from: ChatDitherMode, to: ChatDitherMode, elapsed: number) => {
      if (animation !== 0) cancelAnimationFrame(animation);
      animation = 0;
      const scene = measure();
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
      // Only a canvas redraws, never layout, so it runs unless motion is reduced.
      if (scene === null || from === to || reduce) {
        running = null;
        painted = "";
        settle();
        return;
      }
      const state = { from, to, elapsed, at: performance.now() };
      running = state;
      const before = pixelsOf(from, scene);
      const after = pixelsOf(to, scene);
      const dense = cloudTones(scene);
      const order = cached(orderCache, `${scene.columns}x${scene.rows}`, () =>
        smokeDissolveOrder(scene.columns, scene.rows, dense),
      );
      // The full tint, the fourth of the smoke's five colours.
      const spark = scene.cloudRamp[4 * MOSAIC_STEPS - 1]!;
      const out = to === "embers";
      const pixels = new Uint8ClampedArray(before.length);
      const step = (now: number) => {
        state.elapsed += Math.min(MAX_FRAME_MS, Math.max(0, now - state.at));
        state.at = now;
        const progress = settleCurve(Math.min(1, state.elapsed / DISSOLVE_MS));
        for (let index = 0; index < order.length; index++) {
          const at = out ? order[index]! : 1 - order[index]!;
          const offset = index * 4;
          if (progress >= at) {
            pixels[offset] = after[offset]!;
            pixels[offset + 1] = after[offset + 1]!;
            pixels[offset + 2] = after[offset + 2]!;
            pixels[offset + 3] = after[offset + 3]!;
          } else if (out && progress > at - SPARK && dense[index]! >= 2 * MOSAIC_STEPS) {
            pixels[offset] = spark[0];
            pixels[offset + 1] = spark[1];
            pixels[offset + 2] = spark[2];
            pixels[offset + 3] = 255;
          } else {
            pixels[offset] = before[offset]!;
            pixels[offset + 1] = before[offset + 1]!;
            pixels[offset + 2] = before[offset + 2]!;
            pixels[offset + 3] = before[offset + 3]!;
          }
        }
        paint(scene, pixels);
        if (progress < 1) {
          animation = requestAnimationFrame(step);
          return;
        }
        animation = 0;
        if (running === state) running = null;
        painted = "";
        settle();
      };
      // The first frame now, so a canvas that takes over never shows the end state first.
      step(performance.now());
    };

    changeRef.current = (from) => {
      stopPulse();
      dissolve(from, shownRef.current, 0);
    };
    redrawRef.current = settle;
    activityChangeRef.current = (from) => {
      if (propsRef.current.activity === "needsYou" && from !== "needsYou") {
        flareAt = performance.now();
      }
      kick();
    };
    const inherited = running;
    // A dissolve the previous view was playing, interrupted by the swap a moment ago.
    if (
      inherited !== null &&
      inherited.to === shownRef.current &&
      performance.now() - inherited.at < 1000
    ) {
      dissolve(inherited.from, inherited.to, inherited.elapsed);
    } else {
      settle();
    }

    let queued = 0;
    const schedule = () => {
      if (queued === 0)
        queued = requestAnimationFrame(() => {
          queued = 0;
          settle();
        });
    };
    const stopResize = observeResize(frame, schedule);
    // A theme switch recolours the page without resizing anything.
    const themeObserver = new MutationObserver(schedule);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-theme-id"],
    });
    return () => {
      stopResize();
      themeObserver.disconnect();
      if (queued !== 0) cancelAnimationFrame(queued);
      if (animation !== 0) cancelAnimationFrame(animation);
      stopPulse();
    };
  }, []);

  // Before the mode effect below, so a change reads this render's colours.
  useLayoutEffect(() => {
    propsRef.current = props;
  });
  const { mode, tint, coreDark, coreLight } = props;
  const activity = props.activity ?? "idle";
  useLayoutEffect(() => {
    const from = shownRef.current;
    if (from === mode) return;
    shownRef.current = mode;
    changeRef.current(from);
  }, [mode]);
  useLayoutEffect(() => {
    const from = activityShownRef.current;
    if (from === activity) return;
    activityShownRef.current = activity;
    activityChangeRef.current(from);
  }, [activity]);
  useLayoutEffect(() => {
    redrawRef.current();
  }, [tint, coreDark, coreLight]);

  return (
    <div
      ref={frameRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden bg-background"
    >
      <canvas
        ref={canvasRef}
        className="absolute top-0 left-0"
        style={{ imageRendering: "pixelated" }}
      />
      <canvas
        ref={gapsRef}
        className="absolute top-0 left-0"
        style={{ imageRendering: "pixelated" }}
      />
    </div>
  );
}
