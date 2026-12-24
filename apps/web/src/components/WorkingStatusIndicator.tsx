import {
  WORKING_CYCLE_MS,
  WORKING_DASH_PATH,
  WORKING_DASH_TRACKS,
  WORKING_VARIATIONS,
} from "@t3tools/client-runtime/working-indicator-motion";
import { cn } from "../lib/utils";
import { observeVisibleAnimation } from "../lib/visibleAnimation";

/** A dash fills the 24-unit box, so shares of its own size are units at every icon size. */
const poseTransform = (pose: (typeof WORKING_DASH_TRACKS)[number][number]) =>
  `translate(${(pose.x / 24) * 100}%, ${(pose.y / 24) * 100}%) rotate(${pose.rotation}deg)`;

const dashStyles = WORKING_DASH_TRACKS.map((frames, index) => {
  const keyframes = frames
    .map(
      (frame) => `${(frame.time / WORKING_VARIATIONS) * 100}% {
        transform: ${poseTransform(frame)};
        opacity: ${frame.opacity};
      }`,
    )
    .join("\n");
  return `@keyframes working-dash-${index} { ${keyframes} }
    [data-working-indicator] > svg:nth-child(${index + 1}) {
      animation-name: working-dash-${index};
    }`;
}).join("\n");

const styles = `${dashStyles}
  @media (prefers-reduced-motion: no-preference) {
    [data-working-indicator] > svg {
      animation-duration: ${WORKING_CYCLE_MS * WORKING_VARIATIONS}ms;
      animation-timing-function: cubic-bezier(.333333, 0, .666667, 1);
      animation-iteration-count: infinite;
      animation-play-state: var(--visible-animation-state, paused);
    }
  }`;

/**
 * Each dash is its own SVG element because only whole elements move on the compositor. As groups
 * inside one SVG they were styled, laid out and painted again on the main thread every frame, all
 * the time any chat was working. The shared observer stops hidden rows.
 */
export function WorkingStatusIndicator({ className }: { readonly className?: string }) {
  return (
    <>
      {/* React hoists and deduplicates this stylesheet across every visible indicator. */}
      <style href="sshcode-working-indicator" precedence="default">
        {styles}
      </style>
      <span
        ref={observeVisibleAnimation}
        data-working-indicator=""
        className={cn("relative block size-6 overflow-hidden", className)}
        aria-hidden="true"
      >
        {WORKING_DASH_TRACKS.map((frames) => (
          <svg
            key={frames[0]!.rotation}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              transform: poseTransform(frames[0]!),
            }}
          >
            <path transform="translate(12 12)" d={WORKING_DASH_PATH} />
          </svg>
        ))}
      </span>
    </>
  );
}
