import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  createHarnessMascotPlayer,
  harnessMascotRun,
  harnessMascotVariants,
  HARNESS_MASCOTS,
  resolveHarnessMascotPosterFrame,
  type HarnessMascotId,
  type HarnessMascotState,
} from "@t3tools/shared/harnessMascots";
import { HarnessMascotTurnDuration } from "./HarnessMascot";
import {
  appHasAttention,
  MOTION_STEP_MS,
  motionStep,
  subscribeAppAttention,
} from "../appAttention";
import { useResolvedTheme } from "../hooks/useTheme";

type MascotFrame = ReturnType<typeof resolveHarnessMascotPosterFrame>;

// Even between steps a running compositor animation wakes the GPU at the display rate.
// When every idle pose lasts hundreds of milliseconds, seek the paused sheet instead.
const slowIdle = (frame: MascotFrame) =>
  frame.state === "idle" && frame.durations.every((ms) => ms >= 400);

const clockTime = ({ elapsed, since }: { elapsed: number; since: number | null }) =>
  elapsed + (since === null ? 0 : performance.now() - since);

/** Running mascots move their legs faster than the strolling ones the sheets are timed for. */
const RUN_PACE = 1.6;

/** Where the decoded sheet stands to show one of its frames. */
const sheetPlace = (columns: number, index: number, spriteSize: number) =>
  `translate3d(${-(index % columns) * spriteSize}px, ${-Math.floor(index / columns) * spriteSize}px, 0)`;

// A card's poses can change on the same 30 Hz ticks as its badge and paint. An 820 ms
// loop, for example, lands back on a tick after five turns. Never round the period:
// that would drift further away from the player's clock on every turn.
function cardCycles(durations: readonly number[], period: number, repeats: number | null) {
  if (durations.some((ms) => ms < MOTION_STEP_MS)) return 0;
  for (let count = 1; count <= 5; count++) {
    const ms = count * period;
    if (count === repeats || Math.abs(motionStep(ms) - ms) < 0.001) return count;
  }
  return 0;
}

/**
 * Plays an animation's frames, each held until the next, from `playedMs` on. The compositor moves
 * the sheet by itself: placed by a timer, every frame of a mascot made the main thread draw the
 * whole window again, twelve times a second for as long as the mascot was in view.
 */
function playSheet(
  sheet: HTMLElement,
  frame: Pick<MascotFrame, "columns" | "durations" | "repeats">,
  spriteSize: number,
  playedMs: number,
  workingCard = false,
) {
  const { columns, durations } = frame;
  const period = durations.reduce((sum, ms) => sum + ms, 0);
  const cycles = workingCard ? cardCycles(durations, period, frame.repeats) : 0;
  const turns = cycles || 1;
  const total = period * turns;
  const now = document.timeline?.currentTime;
  const start = typeof now === "number" ? now - playedMs : 0;
  const aligned = motionStep(start);
  let before = 0;
  const keyframes: Keyframe[] = Array.from({ length: durations.length * turns }, (_, i) => {
    const index = i % durations.length;
    const offset = (cycles ? motionStep(start + before) - aligned : before) / total;
    before += durations[index]!;
    return {
      offset,
      easing: "steps(1, end)",
      transform: sheetPlace(columns, index, spriteSize),
    };
  });
  keyframes.push({ offset: 1, transform: sheetPlace(columns, durations.length - 1, spriteSize) });
  const animation = sheet.animate(keyframes, {
    duration: total,
    iterations: (frame.repeats ?? Infinity) / turns,
    // The last frame stays until the next animation is there.
    fill: "forwards",
  });
  if (cycles && typeof now === "number") animation.startTime = aligned;
  else animation.currentTime = playedMs;
  return animation;
}

type MascotSheet = Pick<MascotFrame, "columns" | "rows" | "file"> & {
  readonly darkFile?: string | undefined;
};

export const mascotSheetUrl = (
  { file, darkFile }: Pick<MascotSheet, "file" | "darkFile">,
  dark: boolean,
) => `/mascots/${(dark && darkFile) || file}`;

/** The largest size up to `size` at which each of a pixel drawing's squares fills whole pixels. */
function sharpSpriteSize(size: number, pixelSize: number | null) {
  if (!pixelSize) return size;
  const density = window.devicePixelRatio || 1;
  return (Math.max(1, Math.floor((size * density) / pixelSize)) * pixelSize) / density;
}

const sheetPicture = (
  sheet: MascotSheet,
  spriteSize: number,
  pixelArt: boolean,
  dark: boolean,
) => ({
  width: sheet.columns * spriteSize,
  height: sheet.rows * spriteSize,
  backgroundImage: `url(${mascotSheetUrl(sheet, dark)})`,
  backgroundSize: "100% 100%",
  backgroundRepeat: "no-repeat",
  imageRendering: pixelArt ? ("pixelated" as const) : ("auto" as const),
});

/** The mascot running to the right on the spot for `ms`. Its animations must be loaded. */
export function MascotRunner({
  id,
  size,
  ms,
}: {
  readonly id: HarnessMascotId;
  readonly size: number;
  readonly ms: number;
}) {
  const dark = useResolvedTheme() === "dark";
  const sheet = useRef<HTMLSpanElement>(null);
  const { animation, mirrored } = harnessMascotRun(id);
  const { pixelArt } = HARNESS_MASCOTS[id];
  const spriteSize = sharpSpriteSize(size, pixelArt ? animation.pixelSize : null);
  useLayoutEffect(() => {
    if (sheet.current === null) return;
    const cycle = animation.durations.reduce((sum, frameMs) => sum + frameMs, 0);
    const run = playSheet(
      sheet.current,
      { ...animation, repeats: Math.ceil((ms * RUN_PACE) / cycle) },
      spriteSize,
      0,
    );
    run.playbackRate = RUN_PACE;
    return () => run.cancel();
  }, [animation, ms, spriteSize]);
  return (
    <span
      className="block overflow-hidden"
      data-mascot-runner={id}
      style={{
        width: spriteSize,
        height: spriteSize,
        transform: mirrored ? "scaleX(-1)" : undefined,
      }}
    >
      <span
        ref={sheet}
        className="block will-change-transform"
        style={sheetPicture(animation, spriteSize, pixelArt, dark)}
      />
    </span>
  );
}

export function MascotSprite({
  id,
  state,
  size,
  still,
  workingCard,
  pixelArt,
}: {
  readonly id: HarnessMascotId;
  readonly state: HarnessMascotState;
  readonly size: number;
  readonly still: boolean;
  readonly workingCard: boolean;
  readonly pixelArt: boolean;
}) {
  const completedTurnMs = useContext(HarnessMascotTurnDuration);
  // A flat pet has a second sheet in light ink for dark themes.
  const dark = useResolvedTheme() === "dark";
  const host = useRef<HTMLSpanElement>(null);
  const sheet = useRef<HTMLSpanElement>(null);
  const [player] = useState(() => createHarnessMascotPlayer(id));
  /** The time the mascot has been in view: how much of it is over, and since when it runs. */
  const clock = useRef({ elapsed: 0, since: null as number | null });
  const playing = useRef<Animation | null>(null);
  /** The animation shown, by the frame it was at when it came, and that moment on the clock. */
  const [shown, setShown] = useState(() => ({
    frame: still
      ? resolveHarnessMascotPosterFrame(id, state)
      : player.frame(state, 0, completedTurnMs),
    playsSince: null as number | null,
  }));
  useEffect(() => {
    if (still) return;
    for (const animation of [
      ...harnessMascotVariants(id, state),
      ...harnessMascotVariants(id, "idle"),
    ]) {
      new Image().src = mascotSheetUrl(animation, dark);
    }
  }, [id, state, still, dark]);
  useEffect(() => {
    const node = host.current;
    if (!node || still) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heldFile: string | undefined;
    const pause = () => {
      clearTimeout(timer);
      clock.current = { elapsed: clockTime(clock.current), since: null };
      playing.current?.pause();
    };
    const play = () => {
      const now = clockTime(clock.current);
      const frame = player.frame(state, now, completedTurnMs);
      const slow = !workingCard && slowIdle(frame);
      if (slow && heldFile === frame.file && playing.current) {
        playing.current.currentTime = frame.playedMs;
      } else {
        setShown({ frame, playsSince: now });
      }
      heldFile = slow ? frame.file : undefined;
      const next = slow ? frame.nextMs : frame.playingMs;
      if (next < Infinity) timer = setTimeout(play, next);
    };
    const sync = () => {
      pause();
      if (motion.matches) {
        setShown({ frame: resolveHarnessMascotPosterFrame(id, state), playsSince: null });
      } else if (visible && appHasAttention()) {
        clock.current.since = performance.now();
        play();
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      sync();
    });
    observer.observe(node);
    const unsubscribeAttention = subscribeAppAttention(sync);
    motion.addEventListener("change", sync);
    return () => {
      pause();
      observer.disconnect();
      unsubscribeAttention();
      motion.removeEventListener("change", sync);
    };
  }, [id, state, still, workingCard, player, completedTurnMs]);
  const displayed = still ? resolveHarnessMascotPosterFrame(id, state) : shown.frame;
  const density = window.devicePixelRatio || 1;
  const spriteSize = sharpSpriteSize(size, pixelArt ? displayed.pixelSize : null);
  const inset = Math.round(((size - spriteSize) / 2) * density) / density;
  useLayoutEffect(() => {
    const { frame, playsSince } = shown;
    if (still || playsSince === null || sheet.current === null) return;
    const animation = playSheet(
      sheet.current,
      frame,
      spriteSize,
      frame.playedMs + clockTime(clock.current) - playsSince,
      workingCard,
    );
    if (clock.current.since === null || (!workingCard && slowIdle(frame))) animation.pause();
    playing.current = animation;
    return () => {
      // The visibility effect cleans up later. Pausing a cancelled animation would
      // put it back on the timeline and keep the detached chat alive.
      playing.current = null;
      animation.cancel();
    };
  }, [shown, spriteSize, still, workingCard]);
  return (
    <span
      ref={host}
      aria-hidden="true"
      data-harness-mascot={id}
      data-mascot-state={displayed.state}
      style={{
        display: "inline-block",
        width: size,
        height: size,
        flexShrink: 0,
        pointerEvents: "none",
        overflow: "hidden",
        position: "relative",
        contain: "strict",
      }}
    >
      <span
        style={{
          position: "absolute",
          width: spriteSize,
          height: spriteSize,
          left: inset,
          top: inset,
          overflow: "hidden",
        }}
      >
        <span
          ref={sheet}
          data-harness-mascot-sheet=""
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            // A 3D transform gives even a poster its own compositor layer.
            transform: still
              ? `translate(${-displayed.column * spriteSize}px, ${-displayed.row * spriteSize}px)`
              : sheetPlace(displayed.columns, displayed.index, spriteSize),
            ...sheetPicture(displayed, spriteSize, pixelArt, dark),
            willChange: still ? "auto" : "transform",
          }}
        />
      </span>
    </span>
  );
}
