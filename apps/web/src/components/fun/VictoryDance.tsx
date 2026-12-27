import type { HarnessMascotId } from "@t3tools/shared/harnessMascots";
import { useEffect, type CSSProperties } from "react";

import { HarnessMascot, preloadHarnessMascot } from "../HarnessMascot";
import { Confetti } from "./Confetti";
import styles from "./shows.module.css";
import type { ShowProps } from "./shows";

const DANCERS = 9;
const DANCE_MS = 4400;

/** Every model's pet once, then the rest, as many as fit beside each other. */
const dancers = (herd: ReadonlyArray<HarnessMascotId>) => herd.slice(0, DANCERS);

export async function loadDancers(herd: ReadonlyArray<HarnessMascotId>) {
  await Promise.all([...new Set(dancers(herd))].map(preloadHarnessMascot));
}

/** The pets of a swarm that made it line up along the bottom and dance, once. */
export function VictoryDance({ herd, onDone }: ShowProps) {
  useEffect(() => {
    const timer = setTimeout(onDone, DANCE_MS);
    return () => clearTimeout(timer);
  }, [onDone]);
  return (
    <div
      aria-hidden="true"
      data-show="victory-dance"
      className="pointer-events-none fixed inset-0 z-100 overflow-hidden"
      style={{ "--dance-ms": `${DANCE_MS}ms` } as CSSProperties}
    >
      <Confetti />
      <div className="absolute inset-x-0 bottom-0 flex justify-center gap-2 px-4 pb-3">
        {dancers(herd).map((id, index) => (
          <div
            // The line never changes once it dances.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className={styles.dancer}
            style={{ "--wait-ms": `${index * 70}ms` } as CSSProperties}
          >
            <div className={styles.jump}>
              <HarnessMascot id={id} state="done" size={76} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
