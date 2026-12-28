import { PlayIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import { useEnvironmentObjectUrl } from "../../assets/useEnvironmentObjectUrl";
import { cn } from "../../lib/utils";
import { prepareVideoFirstFrame } from "../../lib/videoFirstFrame";
import { Button } from "../ui/button";
import { useMediaSource } from "./useMediaSource";
import { releaseDetachedMedia } from "./releaseDetachedMedia";
import { OpenMediaLink } from "./OpenMediaLink";
import { MediaActions, type MediaActionSource } from "./MediaActions";

interface MediaVideoPlayerProps {
  readonly src: string | null;
  readonly label: string;
  readonly sourceFailed?: boolean | undefined;
  readonly originalUrl?: string | undefined;
  readonly revision?: string | null | undefined;
  readonly preload?: "visible" | "metadata" | undefined;
  readonly autoPlay?: boolean | undefined;
  /** Presents a still thumbnail whose full surface opens the video in a viewer. */
  readonly onOpen?: (() => void) | undefined;
  readonly className?: string | undefined;
  readonly videoClassName?: string | undefined;
  /** Styles the loading and failure panels, which otherwise assume an inline light surface. */
  readonly stateClassName?: string | undefined;
  /**
   * In a transcript a video that cannot load shows as one short row instead of keeping
   * the player's 16:9 slot, which would stay a large empty box for good.
   */
  readonly compactFailure?: boolean | undefined;
  readonly style?: CSSProperties | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
}

/** Keeps native range streaming and playback state consistent across inline and file previews. */
export function MediaVideoPlayer({
  src: latestSrc,
  label,
  sourceFailed = false,
  originalUrl,
  revision = null,
  preload = "visible",
  autoPlay = false,
  onOpen,
  className,
  videoClassName,
  stateClassName,
  compactFailure = false,
  style,
  copyMarkdown,
  onRetry,
  actionsSource,
}: MediaVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const placeRef = useRef({ time: 0, revision });
  const playback = useMediaSource(latestSrc, revision, { failed: sourceFailed });
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const { attempt: loadAttempt } = playback;
  const [preloadedSrc, setPreloadedSrc] = useState<string | null>(null);
  const { url: src, error: loadError } = useEnvironmentObjectUrl(
    playback.src,
    undefined,
    loadAttempt,
  );
  const failed = loadError !== null || (src !== null ? failedSrc === src : sourceFailed);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || preload === "metadata" || preloadedSrc === src) return;
    if (typeof IntersectionObserver === "undefined") {
      setPreloadedSrc(src);
      return;
    }
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!active || !entries.some((entry) => entry.isIntersecting)) return;
        setPreloadedSrc(src);
        observer.disconnect();
      },
      { rootMargin: "200px" },
    );
    observer.observe(video);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [src, preload, preloadedSrc, failed, loadAttempt]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const document = video.ownerDocument;
    const pauseWhenHidden = () => {
      const showingOutsidePage =
        document.pictureInPictureElement === video ||
        document.fullscreenElement?.contains(video) ||
        ("webkitDisplayingFullscreen" in video && video.webkitDisplayingFullscreen === true);
      if (document.hidden && !showingOutsidePage) video.pause();
    };
    // “Back to tab” exits picture-in-picture just before the page becomes visible.
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    const onLeave = () => {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(pauseWhenHidden, 500);
    };
    video.addEventListener("leavepictureinpicture", onLeave);
    document.addEventListener("visibilitychange", pauseWhenHidden);
    document.addEventListener("fullscreenchange", pauseWhenHidden);
    video.addEventListener("webkitendfullscreen", pauseWhenHidden);
    return () => {
      clearTimeout(leaveTimer);
      video.removeEventListener("leavepictureinpicture", onLeave);
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      document.removeEventListener("fullscreenchange", pauseWhenHidden);
      video.removeEventListener("webkitendfullscreen", pauseWhenHidden);
      video.pause();
      releaseDetachedMedia(video);
    };
  }, [src, failed, loadAttempt]);

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry?.();
      playback.retry();
      setFailedSrc(null);
    } catch {
      setFailedSrc(src);
    } finally {
      setRetrying(false);
    }
  };

  const player = (
    <span
      className={cn("relative inline-block align-middle", className)}
      style={style}
      data-markdown-copy={copyMarkdown}
    >
      {failed && !onOpen ? (
        <span
          role="alert"
          className={cn(
            "flex w-full rounded-lg border border-border/40 bg-muted/40 text-sm text-muted-foreground",
            compactFailure
              ? "flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2"
              : // Same 16:9 slot as the loading and playing states, so a failed or
                // retried video does not move the rows below it.
                "aspect-video max-h-full min-h-28 flex-col items-center justify-center gap-3 p-4 text-center",
            stateClassName,
          )}
        >
          <span className="inline-flex items-center gap-1.5">
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            Video unavailable{label ? ` · ${label}` : ""}
          </span>
          <span className="flex flex-wrap items-center justify-center gap-2">
            {latestSrc !== null || onRetry ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={retrying}
                onClick={() => void retry()}
              >
                <RotateCwIcon />
                {retrying ? "Trying again…" : "Try again"}
              </Button>
            ) : null}
            <OpenMediaLink originalUrl={originalUrl} src={latestSrc ?? src} fileName={label} />
          </span>
        </span>
      ) : src !== null && !failed ? (
        <video
          key={loadAttempt}
          ref={videoRef}
          src={src}
          aria-label={label || "Video preview"}
          aria-hidden={onOpen ? true : undefined}
          autoPlay={onOpen ? false : autoPlay}
          controls={!onOpen}
          muted={onOpen ? true : undefined}
          playsInline
          preload={preload === "metadata" || preloadedSrc === src ? "metadata" : "none"}
          className={cn(
            "aspect-video max-h-full w-full bg-black object-contain",
            onOpen && "pointer-events-none",
            videoClassName,
          )}
          style={style}
          onTimeUpdate={(event) => {
            // A new link first reports the start, before anything of it is loaded.
            if (event.currentTarget.readyState > 0)
              placeRef.current = {
                time: event.currentTarget.currentTime,
                revision: playback.revision,
              };
          }}
          onLoadedMetadata={(event) => {
            // Its link was renewed. The video goes on from where it was.
            const { time, revision: placeRevision } = placeRef.current;
            if (
              placeRevision === playback.revision &&
              time > 0 &&
              time < event.currentTarget.duration
            )
              event.currentTarget.currentTime = time;
            prepareVideoFirstFrame(event.currentTarget);
            playback.loaded();
          }}
          onPlay={playback.play}
          onPause={playback.pause}
          onEnded={playback.pause}
          onError={() => {
            playback.reset();
            if (latestSrc === null || playback.src === latestSrc) setFailedSrc(src);
          }}
        />
      ) : (
        <span
          role="status"
          aria-label={failed ? "Video preview unavailable" : "Loading video"}
          className={cn("block aspect-video w-full rounded-lg bg-muted/60", stateClassName)}
          style={style}
        />
      )}
      {onOpen ? (
        <button
          type="button"
          aria-label={label ? `Play ${label}` : "Play video"}
          onClick={onOpen}
          className="absolute inset-0 flex cursor-pointer items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <span className="flex size-8 items-center justify-center rounded-full bg-black/50 text-white">
            <PlayIcon aria-hidden className="size-4 fill-current" />
          </span>
        </button>
      ) : null}
    </span>
  );
  return actionsSource ? <MediaActions source={actionsSource}>{player}</MediaActions> : player;
}
