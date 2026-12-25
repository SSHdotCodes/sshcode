import { useMediaSource } from "../media/useMediaSource";
import { mediaDownloadRef } from "../media/releaseDetachedMedia";
import { useEnvironmentObjectUrl } from "~/assets/useEnvironmentObjectUrl";

/** Native playback controls for a captured or workspace audio file. */
export function AudioPreview(props: {
  readonly src: string;
  readonly name: string;
  readonly revision?: string | null;
  readonly onError?: () => void;
}) {
  const playback = useMediaSource(props.src, props.revision ?? null);
  const { url, error, encrypted } = useEnvironmentObjectUrl(playback.src);
  if (error) return <p role="alert">Could not load audio.</p>;
  if (url === null) return <p role="status">Loading audio…</p>;
  const Player = encrypted ? "video" : "audio";
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Player
        ref={mediaDownloadRef}
        controls
        preload="metadata"
        src={url}
        aria-label={props.name}
        className="w-full max-w-xl"
        onLoadedMetadata={playback.loaded}
        onPlay={playback.play}
        onPause={playback.pause}
        onEnded={playback.pause}
        onError={() => {
          playback.reset();
          if (playback.src === props.src) props.onError?.();
        }}
      />
    </div>
  );
}
