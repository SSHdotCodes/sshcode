import type { SessionBoxPresentation } from "@t3tools/client-runtime/state/session-boxes";
import {
  resolveSessionAuraEffect,
  type SessionAuraEffect,
  type SessionBoxIconId,
  type SessionBoxTopic,
} from "@t3tools/shared/sessionBoxes";

import { glowColor, hueAuraColor } from "./auraColors";

export type SessionAuraTone = "asking" | "working" | "failed" | "unread" | "quiet";

/** What a list row needs to draw its aura: the chat's topic, color and what it is doing. */
export interface RowAuraBase {
  readonly topic: SessionBoxTopic;
  readonly hue: number;
  readonly tone: SessionAuraTone;
  /** The chat's painted face, shown large and faint when it has no picture of its own. */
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

export interface RowAuraLook {
  /** The chat's stored background ("auto", "none" or an effect id); absent = auto. */
  readonly effectSetting?: string | null | undefined;
  readonly tuning?: string | undefined;
  /** A picked or picture color; falls back to the box hue. */
  readonly color?: string | null | undefined;
  /** The chat's own picture URL (a found logo or an upload). */
  readonly picture?: string | null | undefined;
  /** False when the chat's picture is set to none. */
  readonly showEmblem?: boolean;
}

/** The effect, color and emblem a row draws, or null when its background is off. */
export function resolveRowAura(
  base: RowAuraBase,
  seed: string,
  look: RowAuraLook,
): {
  readonly effect: SessionAuraEffect;
  readonly color: string;
  /** The chat's own picture, shown large and faint; none without one. */
  readonly emblem: string | null;
} | null {
  const effect = resolveSessionAuraEffect(look.effectSetting, base.topic, seed);
  if (effect === null) return null;
  const shows = look.showEmblem !== false;
  return {
    effect,
    color: look.color ?? hueAuraColor(base.hue),
    emblem: shows ? (look.picture ?? null) : null,
  };
}

/**
 * The row's aura inputs from a chat's appearance (useThreadAppearance): a color picked by hand
 * is used as is; one taken from its picture is brightened to glow. A picture set to none hides
 * the emblem too.
 */
export function auraLookProps(appearance: {
  readonly picture: { readonly kind: string };
  readonly background: { readonly color: string };
  readonly suggestedBackground?: { readonly color: string } | null;
  readonly rowAuraProps: {
    readonly tuning?: string | undefined;
    readonly effectSetting: string;
    readonly color: string | null | undefined;
    readonly picture: string | null;
  };
}): RowAuraLook {
  const { effectSetting, color, picture } = appearance.rowAuraProps;
  return {
    effectSetting,
    ...(appearance.rowAuraProps.tuning ? { tuning: appearance.rowAuraProps.tuning } : {}),
    picture,
    color:
      color && !appearance.suggestedBackground && appearance.background.color === "auto"
        ? glowColor(color)
        : color,
    showEmblem: appearance.picture.kind !== "none",
  };
}

/**
 * A resting row (not working, not the open chat) draws no effect. Two resting states keep a still
 * wash of the chat's color at the row's right end, because they want the user: it needs them, or
 * it has something unread. The wash's strength, or null for a plain row.
 */
export function restingWash(tone: SessionAuraTone, dark: boolean): number | null {
  if (tone === "asking") return dark ? 0.2 : 0.16;
  if (tone === "unread") return dark ? 0.11 : 0.09;
  return null;
}
