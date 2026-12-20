import { memo, useMemo } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { auraPalette } from "./auraColors";
import { type RowAuraBase, type RowAuraLook, resolveRowAura, restingWash } from "./rowAuraLook";
import { SessionAura, type SessionAuraTone } from "./SessionAura";

export { auraLookProps, rowAuraBase, type RowAuraBase, type RowAuraLook } from "./rowAuraLook";

/**
 * A list row's background: its chat's effect while `live` (the chat is working or open), else at
 * most a still wash of its color (needs you, unread). Draws nothing when the chat's background
 * is off or the row is at rest.
 */
export const RowAura = memo(function RowAura({
  base,
  seed,
  look,
  surface,
  radius,
  active,
  live = true,
  tone,
  list = true,
  fade,
  style,
}: {
  readonly base: RowAuraBase;
  readonly seed: string;
  readonly look?: RowAuraLook;
  /** The color under the row, which the aura fades toward behind the title. */
  readonly surface: string;
  readonly radius: number;
  /** The row is near the screen (the list's swipe activation). */
  readonly active: boolean;
  /** Play the effect; otherwise only the resting wash shows, if any. */
  readonly live?: boolean;
  /** Overrides the chat's own tone (the look sheet's Idle / Working / Needs you preview). */
  readonly tone?: SessionAuraTone;
  readonly list?: boolean;
  readonly fade?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const resolved = useMemo(() => resolveRowAura(base, seed, look ?? {}), [base, seed, look]);
  const emblemUri = resolved?.emblem;
  const emblem = useMemo(() => (emblemUri ? { uri: emblemUri } : null), [emblemUri]);
  const shownTone = tone ?? base.tone;
  if (resolved === null) return null;
  if (!live) {
    const wash = restingWash(shownTone, dark);
    if (wash === null) return null;
    return (
      <RestingWash color={resolved.color} wash={wash} dark={dark} radius={radius} style={style} />
    );
  }
  return (
    <SessionAura
      effect={resolved.effect}
      tuning={look?.tuning}
      color={resolved.color}
      seed={seed}
      tone={shownTone}
      emblem={emblem}
      dark={dark}
      surface={surface}
      radius={radius}
      active={active}
      list={list}
      {...(fade === undefined ? {} : { fade })}
      {...(style === undefined ? {} : { style })}
    />
  );
});

/** The chat's quieted color, still, glowing in from the row's right end. */
function RestingWash({
  color,
  wash,
  dark,
  radius,
  style,
}: {
  readonly color: string;
  readonly wash: number;
  readonly dark: boolean;
  readonly radius: number;
  readonly style: StyleProp<ViewStyle>;
}) {
  const image = useMemo(
    () =>
      `radial-gradient(58% 190% at 100% 50%, ${auraPalette(color, 0, dark).aura(wash)}, transparent 78%)`,
    [color, wash, dark],
  );
  return (
    <View
      pointerEvents="none"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: "hidden" }, style]}
    >
      <View style={[StyleSheet.absoluteFill, { experimental_backgroundImage: image }]} />
    </View>
  );
}
