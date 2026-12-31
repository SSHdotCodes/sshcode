import { useEffect, useRef, useState } from "react";

const DURATION_MS = 700;

/**
 * Show the first total immediately. Ease later changes from the figure on screen
 * unless the user prefers less motion.
 */
export function useCountUp(target: number): number {
  const [value, setValue] = useState(target);
  const valueRef = useRef(value);
  // Runs before the effect below, so a new target starts from the figure on screen.
  useEffect(() => {
    valueRef.current = value;
  });

  useEffect(() => {
    const still =
      !Number.isFinite(target) ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const from = valueRef.current;
    if (still || from === target) {
      setValue(target);
      return;
    }
    const start = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      // The frame timestamp can predate this effect when both run in the same frame.
      const progress = Math.min(1, Math.max(0, now - start) / DURATION_MS);
      setValue(from + (target - from) * (1 - (1 - progress) ** 4));
      if (progress < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);

  return value;
}
