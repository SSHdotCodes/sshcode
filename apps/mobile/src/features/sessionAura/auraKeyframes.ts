/**
 * How an aura moves, written like the web's CSS keyframes and sampled on the UI thread from
 * one clock per aura. The clock runs in "cycle seconds": idle it ticks at the chat's tempo,
 * working about 2.4x faster, so every layer speeds up together without a jump.
 */

export const EASE_LINEAR = 0;
export const EASE_IN_OUT = 1;
export const EASE_OUT = 2;
export const EASE_IN = 3;
/** steps(1, end): each keyframe's value holds until the next. */
export const EASE_STEP = 4;
type Ease = 0 | 1 | 2 | 3 | 4;

/** Keyframes flattened as [offset, value, offset, value, …], offsets 0..1 ascending. */
type Stops = readonly number[];

export interface AuraTrack {
  /** Seconds of the aura's clock per cycle. */
  readonly period: number;
  /** CSS animation-delay: negative starts mid-cycle, positive waits (showing the base style). */
  readonly delay?: number;
  /** Plays forward, then backward. */
  readonly alternate?: boolean;
  readonly ease?: Ease;
  readonly opacity?: Stops;
  readonly tx?: Stops;
  /** Multiplies tx by the aura's width (for CSS percentages); px when absent. */
  readonly txOfWidth?: number;
  readonly ty?: Stops;
  /** Multiplies ty by the aura's height; px when absent. */
  readonly tyOfHeight?: number;
  readonly scale?: Stops;
  readonly scaleX?: Stops;
  /** Degrees. */
  readonly rotate?: Stops;
  readonly skewX?: Stops;
  /** rotate() before translate(), as the meteor's keyframes write it. */
  readonly rotateFirst?: boolean;
}

function ease(kind: number, x: number) {
  "worklet";
  if (kind === EASE_IN_OUT) return x * x * (3 - 2 * x);
  if (kind === EASE_OUT) return 1 - (1 - x) * (1 - x);
  if (kind === EASE_IN) return x * x;
  return x;
}

/** The value of keyframes at progress `p` (0..1). */
export function sampleStops(stops: Stops, p: number, kind: number): number {
  "worklet";
  const last = stops.length - 2;
  if (p <= stops[0]!) return stops[1]!;
  for (let at = 0; at < last; at += 2) {
    const end = stops[at + 2]!;
    if (p <= end) {
      const start = stops[at]!;
      const from = stops[at + 1]!;
      if (kind === EASE_STEP) return p < end ? from : stops[at + 3]!;
      const span = end - start;
      const local = span > 0 ? (p - start) / span : 1;
      return from + (stops[at + 3]! - from) * ease(kind, local);
    }
  }
  return stops[last + 1]!;
}

/** Where a track is in its cycle at clock `t`, or -1 while a positive delay still waits. */
export function trackProgress(track: AuraTrack, t: number): number {
  "worklet";
  const elapsed = (t - (track.delay ?? 0)) / track.period;
  if (elapsed < 0) return -1;
  const cycle = Math.floor(elapsed);
  const p = elapsed - cycle;
  return track.alternate && cycle % 2 === 1 ? 1 - p : p;
}

export interface TrackFrame {
  opacity: number;
  transform: Array<Record<string, number | string>>;
}

/** One frame of a layer's tracks: opacity (1 when no track sets it) and transforms in order. */
export function sampleTracks(
  tracks: readonly AuraTrack[],
  t: number,
  width: number,
  height: number,
): TrackFrame {
  "worklet";
  let opacity = 1;
  let tx = 0;
  let ty = 0;
  let scale = 1;
  let scaleX = 1;
  let rotate = 0;
  let skewX = 0;
  let rotateFirst = false;
  for (const track of tracks) {
    const p = trackProgress(track, t);
    if (p < 0) {
      // Waiting out a positive delay: the element's own style, which hides every flash.
      if (track.opacity) opacity = 0;
      continue;
    }
    const kind = track.ease ?? EASE_LINEAR;
    if (track.opacity) opacity *= sampleStops(track.opacity, p, kind);
    if (track.tx)
      tx = sampleStops(track.tx, p, kind) * (track.txOfWidth ? track.txOfWidth * width : 1);
    if (track.ty)
      ty = sampleStops(track.ty, p, kind) * (track.tyOfHeight ? track.tyOfHeight * height : 1);
    if (track.scale) scale = sampleStops(track.scale, p, kind);
    if (track.scaleX) scaleX = sampleStops(track.scaleX, p, kind);
    if (track.rotate) rotate = sampleStops(track.rotate, p, kind);
    if (track.skewX) skewX = sampleStops(track.skewX, p, kind);
    if (track.rotateFirst) rotateFirst = true;
  }
  const transform: Array<Record<string, number | string>> = [];
  if (rotateFirst && rotate !== 0) transform.push({ rotate: `${rotate}deg` });
  if (tx !== 0) transform.push({ translateX: tx });
  if (ty !== 0) transform.push({ translateY: ty });
  if (!rotateFirst && rotate !== 0) transform.push({ rotate: `${rotate}deg` });
  if (scale !== 1) transform.push({ scale });
  if (scaleX !== 1) transform.push({ scaleX });
  if (skewX !== 0) transform.push({ skewX: `${skewX}deg` });
  return { opacity, transform };
}
