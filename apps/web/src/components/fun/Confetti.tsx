import { HARNESS_MASCOTS } from "@t3tools/shared/harnessMascots";
import { useEffect, type CSSProperties } from "react";

import styles from "./shows.module.css";
import { scatter, type ShowProps } from "./shows";

const PIECES = 90;
const FALL_MS = 2600;
const SPREAD_MS = 900;
/** The pets' own colors. */
const COLORS = [
  HARNESS_MASCOTS.claude,
  HARNESS_MASCOTS.codex,
  HARNESS_MASCOTS.opencode,
  HARNESS_MASCOTS.muse,
  HARNESS_MASCOTS.kimi,
  HARNESS_MASCOTS.mistral,
  HARNESS_MASCOTS.pi,
].map(({ tint }) => tint);

export const CONFETTI_MS = SPREAD_MS + FALL_MS * 1.35;

/** Falls once. Transforms only, so the page underneath is neither laid out nor painted again. */
export function Confetti() {
  return Array.from({ length: PIECES }, (_, index) => (
    <span
      key={index}
      className={styles.piece}
      style={
        {
          left: `${scatter(index, 1) * 100}%`,
          width: 6 + Math.round(scatter(index, 2) * 5),
          height: 9 + Math.round(scatter(index, 3) * 7),
          background: COLORS[index % COLORS.length],
          borderRadius: index % 5 === 0 ? "50%" : 2,
          "--wait-ms": `${Math.round(scatter(index, 4) * SPREAD_MS)}ms`,
          "--fall-ms": `${Math.round(FALL_MS * (0.8 + scatter(index, 5) * 0.55))}ms`,
          "--drift": `${Math.round((scatter(index, 6) - 0.5) * 220)}px`,
          "--spin": `${Math.round((scatter(index, 7) - 0.5) * 1800)}deg`,
        } as CSSProperties
      }
    />
  ));
}

export function ConfettiShow({ onDone }: ShowProps) {
  useEffect(() => {
    const timer = setTimeout(onDone, CONFETTI_MS);
    return () => clearTimeout(timer);
  }, [onDone]);
  return (
    <div
      aria-hidden="true"
      data-show="merge-confetti"
      className="pointer-events-none fixed inset-0 z-100 overflow-hidden"
    >
      <Confetti />
    </div>
  );
}
