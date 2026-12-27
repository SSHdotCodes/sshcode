/** During sleep wall time can advance while browser timers stand still. */
export function onClockResume(sample: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const refresh = () => {
    if (!document.hidden) sample();
  };
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}
