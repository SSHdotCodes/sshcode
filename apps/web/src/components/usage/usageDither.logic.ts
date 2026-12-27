import {
  bayerThreshold,
  MOSAIC_CELL,
  MOSAIC_GAP,
  MOSAIC_STEPS,
  mosaicGapPixels,
  mosaicShade,
} from "@t3tools/client-runtime/new-chat-smoke";

export { bayerThreshold, MOSAIC_CELL, MOSAIC_GAP, MOSAIC_STEPS, mosaicGapPixels, mosaicShade };

/** Tone levels per series in usage mosaic canvases (`USAGE_MOSAIC_LEVELS * MOSAIC_STEPS` shades). */
export const USAGE_MOSAIC_LEVELS = 3;

/** How lit a bar's block is right under its bright top row, and at its foot. */
const BLOCK_HEAD = 0.62;
const BLOCK_FOOT = 0.34;
/** The share of a period's width its bar takes, up to `BAR_MAX` tiles. */
const BAR_SHARE = 0.72;
const BAR_MAX = 12;

/**
 * How lit a tile is, `depth` rows under the top of a block `span` rows tall: a solid edge,
 * then a body that thins a little toward its foot, so blocks stacked on each other stay apart.
 */
export function blockLevel(depth: number, span: number): number {
  if (depth === 0) return 1;
  return BLOCK_HEAD - (BLOCK_HEAD - BLOCK_FOOT) * ((depth - 1) / Math.max(1, span - 1));
}

export interface BarLayout {
  /** One tile with the lines to its right and below it, in device pixels. */
  readonly pitch: number;
  /** Tiles across one bar. */
  readonly tiles: number;
  /** The left edge of each period's bar, in device pixels. */
  readonly lefts: readonly number[];
}

/**
 * Evenly wide bars, each centred in its period's share of `width` device pixels. Tiles are whole
 * pixels and belong to their bar, so no bar comes out a tile wider than the next.
 */
export function barLayout(periods: number, width: number, cell: number): BarLayout {
  const slot = width / Math.max(1, periods);
  const pitch = Math.max(1, Math.min(Math.round(cell), Math.floor(slot)));
  const tiles = Math.max(1, Math.min(BAR_MAX, Math.floor((slot * BAR_SHARE) / pitch)));
  return {
    pitch,
    tiles,
    lefts: Array.from({ length: periods }, (_, period) =>
      Math.round((period + 0.5) * slot - (tiles * pitch) / 2),
    ),
  };
}

/** From which row up to which (exclusive), counted from the baseline, each block of a bar goes. */
export function blockRows(
  shares: readonly number[],
  rows: number,
): readonly { readonly from: number; readonly to: number }[] {
  let sum = 0;
  let from = 0;
  return shares.map((share) => {
    sum += Math.max(0, share);
    // Rounding the running sum keeps the bar as tall as its total.
    const block = { from, to: Math.max(from, Math.min(rows, Math.round(sum * rows))) };
    from = block.to;
    return block;
  });
}
