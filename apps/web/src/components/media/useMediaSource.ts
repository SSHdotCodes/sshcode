import { useState } from "react";

// Keep the signed source, so the encryption hook continues to own any blob URL.
// A replacement file can wait for Pause. Renewing a grant alone need not seek to zero.
export function useMediaSource(
  latest: string | null,
  revision: string | null,
  { failed = false, holdPending = false }: { failed?: boolean; holdPending?: boolean } = {},
) {
  const [held, setHeld] = useState<{
    src: string;
    revision: string | null;
    playing: boolean;
  } | null>(null);
  if (!held && holdPending && !failed && latest !== null && revision !== null) {
    setHeld({ src: latest, revision, playing: false });
  } else if (held && (failed || (!held.playing && latest !== null && held.revision !== revision))) {
    setHeld(
      !failed && latest !== null && revision !== null
        ? { src: latest, revision, playing: false }
        : null,
    );
  }
  const src = held?.src ?? latest;
  return {
    src,
    loaded() {
      if (!held && src !== null && revision !== null) setHeld({ src, revision, playing: false });
    },
    play() {
      if (src !== null) setHeld({ src, revision: held ? held.revision : revision, playing: true });
    },
    pause() {
      setHeld((current) =>
        current && current.revision !== null ? { ...current, playing: false } : null,
      );
    },
    reset() {
      setHeld(null);
    },
  };
}
