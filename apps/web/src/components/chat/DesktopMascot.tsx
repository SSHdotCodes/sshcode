import { useSyncExternalStore } from "react";
import {
  HARNESS_MASCOT_IDS,
  type HarnessMascotId,
  type HarnessMascotState,
} from "@t3tools/shared/harnessMascots";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { HarnessMascot } from "../HarnessMascot";
import { MascotCompanion } from "../MascotCompanion";
import type { MascotMoment } from "@t3tools/client-runtime/mascot-moments";
import { useChatCanvas } from "./ChatCanvasContext";
import styles from "../MascotCompanion.module.css";

const KEY = "sshcode.desktop-mascot";
const EVENT = "sshcode:desktop-mascot";
const subscribe = (changed: () => void) => {
  window.addEventListener(EVENT, changed);
  window.addEventListener("storage", changed);
  return () => {
    window.removeEventListener(EVENT, changed);
    window.removeEventListener("storage", changed);
  };
};
function readEnabled() {
  try {
    return localStorage.getItem(KEY) !== "false";
  } catch {
    return true;
  }
}
export function useDesktopMascotPreference() {
  const enabled = useSyncExternalStore(subscribe, readEnabled, () => true);
  return {
    enabled,
    setEnabled: (value: boolean) => {
      try {
        localStorage.setItem(KEY, String(value));
      } catch {
        return;
      }
      window.dispatchEvent(new Event(EVENT));
    },
  };
}

const petPreference = Schema.NullOr(Schema.String);

/** The pet beside every chat, or null for the one of each chat's harness. Saved on this device. */
export function useChosenPet() {
  const [stored, setStored] = useLocalStorage("sshcode.desktop-pet", null, petPreference);
  // A pet this version does not have leaves the chat its own.
  const pet = HARNESS_MASCOT_IDS.find((id) => id === stored) ?? null;
  return [pet, setStored as (pet: HarnessMascotId | null) => void] as const;
}

export function DesktopMascot({
  state,
  moment,
}: {
  readonly state: HarnessMascotState;
  readonly moment?: MascotMoment | null;
}) {
  const { enabled } = useDesktopMascotPreference();
  const [pet] = useChosenPet();
  const covered = useChatCanvas()?.mascotCovered ?? false;
  return enabled && !covered ? (
    // Global hook for the existing gutter and Discord skin styles.
    <div className={`desktop-harness-mascot ${styles.gutter}`}>
      {moment ? (
        <span key={moment.kind} className={styles.bubble} aria-hidden="true">
          {moment.text}
        </span>
      ) : null}
      <MascotCompanion state={state} size={64}>
        {(pose) => <HarnessMascot id={pet ?? undefined} state={pose} size={64} />}
      </MascotCompanion>
    </div>
  ) : null;
}
