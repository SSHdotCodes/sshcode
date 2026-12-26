import {
  harnessMascotRun,
  loadHarnessMascotAnimations,
  type HarnessMascotId,
} from "@t3tools/shared/harnessMascots";
import { useEffect, type CSSProperties } from "react";
import { MascotRunner, mascotSheetUrl } from "./HarnessMascotSprite";
import styles from "./StampedeHerd.module.css";

const SHAKE_MS = 1100;
const SHAKE_STEPS = 24;
const SHAKE_PX = 7;
const HOP_MS = 190;

/** Fetches what a herd needs, so that nobody runs invisibly. */
export async function loadHerd(herd: ReadonlyArray<HarnessMascotId>, dark: boolean) {
  await Promise.all(
    [...new Set(herd)].map(async (id) => {
      await loadHarnessMascotAnimations(id);
      const sheet = new Image();
      sheet.src = mascotSheetUrl(harnessMascotRun(id).animation, dark);
      await sheet.decode();
    }),
  );
}

/** A number from 0 to 1 that looks random, and is the same every time a runner is drawn. */
function scatter(index: number, salt: number) {
  const noise = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return noise - Math.floor(noise);
}

/** Those further down the window are closer: larger, faster and in front. */
function herdPlace(index: number) {
  // The golden ratio spreads any number of them evenly, neighbors in the herd far apart.
  const near = ((index + 1) * 0.618034) % 1;
  return {
    top: `${6 + near * 78}%`,
    zIndex: Math.round(near * 100),
    size: Math.round(56 + near * 56),
    runMs: Math.round(2500 - near * 700 + scatter(index, 1) * 300),
    waitMs: Math.round(scatter(index, 2) * 900),
  };
}

/** Shakes the app once, less and less. A transform moves the finished picture: no layout, no paint. */
function shakeWindow() {
  const frames: Keyframe[] = Array.from({ length: SHAKE_STEPS + 1 }, (_, step) => {
    const force = SHAKE_PX * (1 - step / SHAKE_STEPS);
    const x = step % 2 === 0 ? force : -force;
    const y = (step % 4 < 2 ? force : -force) / 2;
    return { transform: `translate3d(${x}px, ${y}px, 0)` };
  });
  return document.getElementById("root")?.animate(frames, SHAKE_MS);
}

/** Mascots stampede across the window once, over everything and in nobody's way. */
export function StampedeHerd({
  herd,
  onDone,
}: {
  readonly herd: ReadonlyArray<HarnessMascotId>;
  readonly onDone: () => void;
}) {
  useEffect(() => {
    const shake = shakeWindow();
    const places = herd.map((_, index) => herdPlace(index));
    const timer = setTimeout(
      onDone,
      Math.max(...places.map(({ runMs, waitMs }) => runMs + waitMs)),
    );
    return () => {
      shake?.cancel();
      clearTimeout(timer);
    };
  }, [herd, onDone]);
  return (
    <div
      aria-hidden="true"
      data-swarm-stampede=""
      className="pointer-events-none fixed inset-0 z-100 overflow-hidden"
    >
      {herd.map((id, index) => {
        const { top, zIndex, size, runMs, waitMs } = herdPlace(index);
        return (
          <div
            // A herd never changes once it runs.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className={`absolute left-0 ${styles.runner}`}
            style={
              {
                top,
                zIndex,
                "--run-ms": `${runMs}ms`,
                "--wait-ms": `${waitMs}ms`,
                "--hops": Math.ceil(runMs / HOP_MS),
              } as CSSProperties
            }
          >
            <div className={styles.hop}>
              <MascotRunner id={id} size={size} ms={runMs + waitMs} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
