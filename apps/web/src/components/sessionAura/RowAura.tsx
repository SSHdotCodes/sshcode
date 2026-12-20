import {
  resolveSessionAuraEffect,
  type SessionBoxIconId,
  type SessionBoxTopic,
} from "@t3tools/shared/sessionBoxes";
import type { SessionBoxPresentation } from "@t3tools/client-runtime/state/session-boxes";
import { memo, useRef } from "react";

import { SessionAura, type SessionAuraTone, useAuraPause } from "./SessionAura";

/** What a list row needs to draw its aura: the chat's topic, color and what it is doing. */
export interface RowAuraBase {
  readonly topic: SessionBoxTopic;
  readonly hue: number;
  readonly tone: SessionAuraTone;
  /** The chat's topic face: its line icon stands in when it has no picture of its own. */
  readonly face: SessionBoxIconId;
}

const rowAuraBases = new WeakMap<object, RowAuraBase>();

/** The same object while topic, hue, tone and face hold, so memoized rows don't re-render. */
export function rowAuraBase(
  owner: object,
  presentation: SessionBoxPresentation | undefined,
): RowAuraBase | undefined {
  if (presentation === undefined) return undefined;
  const { topic, hue, tone, face } = presentation;
  const previous = rowAuraBases.get(owner);
  if (
    previous?.topic === topic &&
    previous.hue === hue &&
    previous.tone === tone &&
    previous.face === face
  ) {
    return previous;
  }
  const base = { topic, hue, tone, face };
  rowAuraBases.set(owner, base);
  return base;
}

/**
 * A color taken from a picture, brightened to glow: its hue, at a lightness and strength that
 * read on both themes (a logo's own green can be nearly black).
 */
export const glowColor = (color: string) => `oklch(from ${color} 0.78 clamp(0.12, c, 0.22) h)`;

/** The chat's color when nobody picked one and its picture has none: its box hue. */
export const hueAuraColor = (hue: number) => `oklch(0.76 0.16 ${hue})`;

/**
 * A list row's background: a still wash of the chat's color, and its effect while `live`. Draws
 * nothing when the chat's background is off.
 */
export const RowAura = memo(function RowAura({
  base,
  seed,
  effectSetting,
  tuning,
  color,
  picture,
  live = true,
  showEmblem = true,
}: {
  readonly base: RowAuraBase;
  readonly seed: string;
  /** The chat's stored background ("auto", "none" or an effect id); absent = auto. */
  readonly effectSetting?: string | null | undefined;
  readonly tuning?: string | undefined;
  /** A picked or picture color; falls back to the box hue. */
  readonly color?: string | null | undefined;
  /** The chat's own picture (a found logo or an upload); falls back to its topic icon. */
  readonly picture?: string | null | undefined;
  /** Play the effect (the chat is working or open); otherwise only its still wash shows. */
  readonly live?: boolean;
  readonly showEmblem?: boolean;
}) {
  const effect = resolveSessionAuraEffect(effectSetting, base.topic, seed);
  if (effect === null) return null;
  return (
    <SessionAura
      effect={effect}
      tuning={tuning}
      seed={seed}
      tone={base.tone}
      presence={live ? "live" : "rest"}
      color={color ?? hueAuraColor(base.hue)}
      emblem={showEmblem ? picture : null}
    />
  );
});

/**
 * The row's aura inputs from a chat's appearance: a color picked by hand is used as is; one
 * taken from its picture is brightened.
 */
export function auraLookProps(appearance: {
  readonly background: { readonly color: string };
  readonly suggestedBackground?: { readonly color: string } | null;
  readonly rowAuraProps: {
    readonly tuning?: string | undefined;
    readonly effectSetting: string;
    readonly color: string | null;
    readonly picture: string | null;
  };
}) {
  const { effectSetting, color, picture } = appearance.rowAuraProps;
  return {
    effectSetting,
    ...(appearance.rowAuraProps.tuning ? { tuning: appearance.rowAuraProps.tuning } : {}),
    picture,
    color:
      color && !appearance.suggestedBackground && appearance.background.color === "auto"
        ? glowColor(color)
        : color,
  };
}

/**
 * The one glow every working list row shares, whatever the chat: color and motion in the list
 * mean what a chat is doing, never which chat it is. A slow opacity breath at the row's right,
 * held still while the window is hidden or the row is off screen, and still under reduced motion.
 */
export const RowWorkingGlow = memo(function RowWorkingGlow() {
  const ref = useRef<HTMLSpanElement | null>(null);
  useAuraPause(ref, true, true);
  return <span ref={ref} aria-hidden data-row-glow="working" />;
});
