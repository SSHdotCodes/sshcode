/** This device's copy of the choices shared with the phone and other computers. */
import { chooseFollowUp } from "@t3tools/client-runtime/state/shared-choices";
import { SharedChoices } from "@t3tools/contracts/settings";

import {
  dispatchLocalStorageChange,
  getLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
} from "../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:shared-choices:v1";
const NONE: SharedChoices = {};

function readSharedChoices(): SharedChoices {
  try {
    return getLocalStorageItem(STORAGE_KEY, SharedChoices) ?? NONE;
  } catch {
    return NONE;
  }
}

export function useSharedChoices(): SharedChoices {
  return useLocalStorage(STORAGE_KEY, NONE, SharedChoices)[0];
}

/** Saves a change here; `SharedChoicesSync` sends it to the connected computers. */
export function updateSharedChoices(change: (choices: SharedChoices) => SharedChoices): void {
  const current = readSharedChoices();
  const next = change(current);
  if (next === current) return;
  try {
    setLocalStorageItem(STORAGE_KEY, next, SharedChoices);
    dispatchLocalStorageChange(STORAGE_KEY);
  } catch (error) {
    console.error("[SHARED_CHOICES] Could not save the choice.", error);
  }
}

/** Notes a new steer-or-wait choice; adopting another device's choice is not a new one. */
export function noteFollowUpChoice(value: "queue" | "steer", now = Date.now()): void {
  updateSharedChoices((choices) =>
    choices.followUp?.value === value ? choices : chooseFollowUp(choices, value, now),
  );
}
