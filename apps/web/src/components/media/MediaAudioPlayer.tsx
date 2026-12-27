import { PauseIcon, PlayIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { useEnvironmentObjectUrl } from "../../assets/useEnvironmentObjectUrl";
import { Button } from "../ui/button";
import { MediaActions, type MediaActionSource } from "./MediaActions";
import { mediaDownloadRef } from "./releaseDetachedMedia";
import { useMediaSource } from "./useMediaSource";

/** Two sounds at once are noise: starting one pauses the other. */
let playing: HTMLMediaElement | null = null;

export function audioTime(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const parts = [Math.floor(whole / 60) % 60, whole % 60].map((part) =>
    String(part).padStart(2, "0"),
  );
  const hours = Math.floor(whole / 3600);
  return hours > 0 ? `${hours}:${parts.join(":")}` : parts.join(":").replace(/^0/, "");
}

/** A recording in a transcript: one quiet row to play it and move through it. */
export function MediaAudioPlayer(props: {
  readonly src: string | null;
  readonly label: string;
  readonly sourceFailed?: boolean | undefined;
  /** The file's version: with it, a renewed link to the same file loads nothing again. */
  readonly revision?: string | null | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
  readonly actionsSource: MediaActionSource;
}) {
  const media = useRef<HTMLMediaElement | null>(null);
  const playback = useMediaSource(props.src, props.revision ?? null, {
    failed: props.sourceFailed === true,
  });
  const { attempt } = playback;
  const { url, error, encrypted } = useEnvironmentObjectUrl(playback.src, undefined, attempt);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [place, setPlace] = useState({ time: 0, revision: playback.revision });
  const time = place.revision === playback.revision ? place.time : 0;
  const setTime = (time: number) => setPlace({ time, revision: playback.revision });
  const [duration, setDuration] = useState(0);
  const failed = error !== null || (url === null ? props.sourceFailed === true : failedUrl === url);
  const title = props.label.replace(/^Play\s+(?=\S)/, "").trim() || "Audio";
  const played = duration > 0 ? Math.min(100, (time / duration) * 100) : 0;
  // An encrypted connection serves media to video elements only.
  const Player = encrypted ? "video" : "audio";

  const attach = useCallback((element: HTMLMediaElement | null) => {
    media.current = element;
    if (!element) return;
    // A renewed source can mount a paused player. A hidden chat can reattach a playing one.
    setIsPlaying(!element.paused);
    const release = mediaDownloadRef(element);
    return () => {
      // `playing` stays: a recording goes on in a chat that is only hidden.
      media.current = null;
      release?.();
    };
  }, []);

  const toggle = () => {
    const element = media.current;
    if (!element) return;
    if (!element.paused) return element.pause();
    if (playing !== element) playing?.pause();
    playing = element;
    element.play().catch(() => {
      // A quick pause and play can reject the first request after the next one started.
      if (media.current === element && element.paused) setIsPlaying(false);
    });
  };
  const retry = async () => {
    setRetrying(true);
    try {
      await props.onRetry?.();
      playback.retry();
      setFailedUrl(null);
    } catch {
      setFailedUrl(url);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <MediaActions source={props.actionsSource}>
      <span
        data-markdown-copy={props.copyMarkdown}
        data-thread-find-ignore
        className="my-1 flex w-full max-w-md items-center gap-3 rounded-lg border border-border/40 bg-muted/40 py-2 pr-3 pl-2 text-muted-foreground"
      >
        {failed ? (
          <>
            <span role="alert" className="flex min-w-0 flex-1 items-center gap-1.5 pl-1 text-sm">
              <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">Audio unavailable · {title}</span>
            </span>
            <Button size="sm" variant="secondary" disabled={retrying} onClick={() => void retry()}>
              <RotateCwIcon />
              {retrying ? "Trying again…" : "Try again"}
            </Button>
          </>
        ) : (
          <>
            {url !== null ? (
              <Player
                key={attempt}
                ref={attach}
                src={url}
                preload="metadata"
                className="hidden"
                onLoadedMetadata={(event) => {
                  const element = event.currentTarget;
                  setDuration(element.duration);
                  // Its link was renewed. The recording goes on from where it was.
                  if (time > 0 && time < element.duration) element.currentTime = time;
                  playback.loaded();
                }}
                onEmptied={() => setIsPlaying(false)}
                onDurationChange={(event) => setDuration(event.currentTarget.duration)}
                onTimeUpdate={(event) => {
                  // A new link first reports the start, before anything of it is loaded.
                  if (event.currentTarget.readyState > 0) setTime(event.currentTarget.currentTime);
                }}
                onPlay={() => {
                  setIsPlaying(true);
                  playback.play();
                }}
                onPause={() => {
                  setIsPlaying(false);
                  playback.pause();
                }}
                onEnded={(event) => {
                  event.currentTarget.currentTime = 0;
                  setIsPlaying(false);
                  playback.pause();
                }}
                onError={() => {
                  setIsPlaying(false);
                  playback.reset();
                  if (props.src === null || playback.src === props.src) setFailedUrl(url);
                }}
              />
            ) : null}
            <button
              type="button"
              aria-label={`${isPlaying ? "Pause" : "Play"} ${title}`}
              disabled={url === null}
              onClick={toggle}
              className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-background disabled:cursor-default disabled:opacity-40"
            >
              {isPlaying ? (
                <PauseIcon aria-hidden className="size-4 fill-current" />
              ) : (
                <PlayIcon aria-hidden className="ml-0.5 size-4 fill-current" />
              )}
            </button>
            <span className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="flex items-baseline justify-between gap-3 leading-none">
                <span className="truncate text-sm text-foreground">{title}</span>
                <span className="shrink-0 text-xs tabular-nums">
                  {audioTime(time)} / {audioTime(duration)}
                </span>
              </span>
              <span className="group relative block h-1 rounded-full bg-foreground/15">
                <span
                  className="absolute inset-y-0 left-0 rounded-full bg-foreground/70"
                  style={{ width: `${played}%` }}
                />
                <span
                  aria-hidden
                  className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                  style={{ left: `${played}%` }}
                />
                <input
                  type="range"
                  aria-label={`Position in ${title}`}
                  aria-valuetext={`${audioTime(time)} of ${audioTime(duration)}`}
                  min={0}
                  max={duration > 0 && Number.isFinite(duration) ? duration : 0}
                  step={0.01}
                  value={time}
                  disabled={duration <= 0}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (media.current) media.current.currentTime = next;
                    setTime(next);
                  }}
                  className="absolute -inset-y-2 left-0 m-0 w-full cursor-pointer opacity-0 disabled:cursor-default"
                />
              </span>
            </span>
          </>
        )}
      </span>
    </MediaActions>
  );
}
