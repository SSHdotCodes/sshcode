import type { TextStyle } from "react-native";

/** Text over a playing effect keeps a soft shadow so it reads on any effect. */
export function auraTextShadow(dark: boolean): TextStyle {
  return dark
    ? {
        textShadowColor: "rgba(0, 0, 0, 0.75)",
        textShadowOffset: { width: 0, height: 1 },
        textShadowRadius: 3,
      }
    : {
        textShadowColor: "rgba(255, 255, 255, 0.9)",
        textShadowOffset: { width: 0, height: 0 },
        textShadowRadius: 6,
      };
}
