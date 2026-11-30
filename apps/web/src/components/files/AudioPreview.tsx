import { useEnvironmentObjectUrl } from "~/assets/useEnvironmentObjectUrl";

/** Native playback controls for a captured or workspace audio file. */
export function AudioPreview(props: {
  readonly src: string;
  readonly name: string;
  readonly onError?: () => void;
}) {
  const { url, error, encrypted } = useEnvironmentObjectUrl(props.src);
  if (error) return <p role="alert">Unable to load audio.</p>;
  if (url === null) return <p role="status">Loading audio…</p>;
  const Player = encrypted ? "video" : "audio";
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Player
        controls
        preload="metadata"
        src={url}
        aria-label={props.name}
        className="w-full max-w-xl"
        onError={props.onError}
      />
    </div>
  );
}
