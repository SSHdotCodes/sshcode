import { useState } from "react";

// Keep the signed source, so the encryption hook continues to own any blob URL.
// A replacement file can wait for Pause. Renewing a grant alone need not seek to zero.
export function useMediaSource(
  latest: string | null,
  revision: string | null,
  { failed = false, holdPending = false }: { failed?: boolean; holdPending?: boolean } = {},
) {
  // Hold the first download even before its metadata arrives. After an error or retry
  // (null), a player can take a renewed link until it loads successfully.
  const [held, setHeld] = useState<{
    src: string;
    revision: string | null;
    playing: boolean;
  } | null>();
  if (
    !held &&
    (held === undefined || holdPending) &&
    !failed &&
    latest !== null &&
    revision !== null
  ) {
    setHeld({ src: latest, revision, playing: false });
  } else if (held && (failed || (!held.playing && latest !== null && held.revision !== revision))) {
    setHeld(
      !failed && latest !== null && revision !== null
        ? { src: latest, revision, playing: false }
        : null,
    );
  }
  const src = held?.src ?? latest;
  // Refresh can deliver a new link before the retry callback returns. Only reload the failed link.
  const [retry, setRetry] = useState<{ src: string | null; count: number } | null>(null);
  const attempt = retry?.src === src ? retry.count : 0;
  return {
    src,
    attempt,
    retry() {
      setHeld((current) => (current?.src === src ? null : current));
      setRetry({ src, count: attempt + 1 });
    },
    // While playing, positions still belong to the old file even if a new one is ready.
    revision: held ? held.revision : revision,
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
