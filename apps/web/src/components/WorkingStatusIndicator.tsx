import {
  sampleWorkingDash,
  WORKING_CYCLE_MS,
  WORKING_DASH_TRACKS,
  WORKING_VARIATIONS,
} from "@t3tools/client-runtime/working-indicator-motion";
import { cn } from "../lib/utils";
import { observeVisibleAnimation } from "../lib/visibleAnimation";

const LOOP_MS = WORKING_CYCLE_MS * WORKING_VARIATIONS;
/** 30 pictures a second, the pace `appAttention` keeps for every loop that runs beside work. */
export const WORKING_STRIP_FRAMES = Math.round((LOOP_MS * 30) / 1000);
const OPACITY_LEVELS = 50;

const round = (value: number) => Math.round(value * 100) / 100;

let strip: ReadonlyArray<{ readonly opacity: number; readonly d: string }> | undefined;

/**
 * Every picture of the loop side by side, 24 units each, the dashes of one opacity in one path.
 * Made once, when the first spinner shows.
 */
export function workingStrip() {
  if (strip) return strip;
  const paths = new Map<number, string>();
  for (let frame = 0; frame < WORKING_STRIP_FRAMES; frame++) {
    const phase = (frame / WORKING_STRIP_FRAMES) * WORKING_VARIATIONS;
    for (const track of WORKING_DASH_TRACKS) {
      const { x, y, rotation, opacity } = sampleWorkingDash(track, phase);
      const angle = (rotation * Math.PI) / 180;
      const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
      // The ends of WORKING_DASH_PATH, turned and moved to the dash's place in this picture.
      const end = (side: number) =>
        `${round(frame * 24 + 12 + x + side * 1.9 * cos - 0.182 * sin)} ${round(12 + y + side * 1.9 * sin + 0.182 * cos)}`;
      const level = Math.round(opacity * OPACITY_LEVELS) / OPACITY_LEVELS;
      paths.set(level, `${paths.get(level) ?? ""}M${end(-1)}A10 10 0 0 1 ${end(1)}`);
    }
  }
  strip = Array.from(paths, ([opacity, d]) => ({ opacity, d }));
  return strip;
}

const styles = `@keyframes working-strip { to { transform: translateX(-100%); } }
  @media (prefers-reduced-motion: no-preference) {
    [data-working-indicator][data-in-sight] > span {
      animation: working-strip ${LOOP_MS}ms steps(${WORKING_STRIP_FRAMES}) infinite;
    }
  }`;

/** Out of sight the strip has no animation. A paused one still has a drawing layer, and lifts the
 * rest of its row into another, which the main thread goes through in every frame it draws. */
const watchSpinner = (spinner: HTMLSpanElement | null) =>
  observeVisibleAnimation(spinner, (visible) => spinner?.toggleAttribute("data-in-sight", visible));

/**
 * A strip of pictures that the compositor moves on by one picture at a time. One animation per
 * spinner is the point: the main thread goes through every running animation in every frame it
 * draws, so eight moving dashes in each working row made typing and scrolling slower the more
 * chats were working.
 */
export function WorkingStatusIndicator({ className }: { readonly className?: string }) {
  return (
    <>
      {/* React hoists and deduplicates this stylesheet across every visible indicator. */}
      <style href="sshcode-working-indicator" precedence="default">
        {styles}
      </style>
      <span
        ref={watchSpinner}
        data-working-indicator=""
        className={cn("relative block size-6 overflow-hidden", className)}
        aria-hidden="true"
      >
        {/* Chromium can move the strip on the compositor when its transform belongs to
            an HTML box. Moving the SVG itself wakes the main thread at every refresh. */}
        <span
          className="absolute top-0 left-0 h-full"
          style={{ width: `${WORKING_STRIP_FRAMES * 100}%` }}
        >
          <svg
            className="block size-full max-w-none"
            viewBox={`0 0 ${WORKING_STRIP_FRAMES * 24} 24`}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            {workingStrip().map(({ opacity, d }) => (
              <path key={opacity} d={d} strokeOpacity={opacity} />
            ))}
          </svg>
        </span>
      </span>
    </>
  );
}
