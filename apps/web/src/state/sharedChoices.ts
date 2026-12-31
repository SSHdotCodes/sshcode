/** This device's copy of the choices shared with the phone and other computers. */
import { chooseFollowUp } from "@t3tools/client-runtime/state/shared-choices";
import { SharedChoices } from "@t3tools/contracts/settings";
import { unknownSharedChoices } from "@t3tools/shared/sharedChoices";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useMemo } from "react";

import {
  dispatchLocalStorageChange,
  getLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
} from "../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:shared-choices:v1";
const NONE: SharedChoices = {};

const decodeChoices = Schema.decodeUnknownOption(SharedChoices);
const encodeChoices = Schema.encodeSync(SharedChoices);

/** Each choice this build can read. One that a newer build gave another value is set aside. */
function readChoices(saved: unknown) {
  const whole = decodeChoices(saved);
  if (Option.isSome(whole)) return { choices: whole.value, unreadable: [] };
  const choices: { -readonly [Key in keyof SharedChoices]: SharedChoices[Key] } = {};
  const unreadable: Array<{ readonly entry: string; readonly raw: unknown }> = [];
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    for (const [entry, raw] of Object.entries(saved)) {
      const one = decodeChoices({ [entry]: raw });
      if (Option.isSome(one)) Object.assign(choices, one.value);
      else unreadable.push({ entry, raw });
    }
  }
  return { choices, unreadable };
}

export function useSharedChoices(): SharedChoices {
  const [saved] = useLocalStorage<unknown, unknown>(STORAGE_KEY, NONE, Schema.Unknown);
  return useMemo(() => readChoices(saved).choices, [saved]);
}

/** Saves a change here; `SharedChoicesSync` sends it to the connected computers. */
export function updateSharedChoices(change: (choices: SharedChoices) => SharedChoices): void {
  try {
    const saved = getLocalStorageItem(STORAGE_KEY, Schema.Unknown);
    const { choices: current, unreadable } = readChoices(saved);
    const next = change(current);
    if (next === current) return;
    const extras = unknownSharedChoices(saved);
    if (extras.length === 0 && unreadable.length === 0) {
      setLocalStorageItem(STORAGE_KEY, next, SharedChoices);
    } else {
      const stored = new Map<string, unknown>(Object.entries(encodeChoices(next)));
      const marks = new Map<string, unknown>(Object.entries(next.overviewDone ?? {}));
      for (const { entry, field, raw } of extras) {
        if (field === undefined) stored.set(entry, raw);
        else if (!marks.has(field)) marks.set(field, raw);
      }
      if (marks.size) stored.set("overviewDone", Object.fromEntries(marks));
      for (const { entry, raw } of unreadable) if (!stored.has(entry)) stored.set(entry, raw);
      setLocalStorageItem(STORAGE_KEY, Object.fromEntries(stored), Schema.Unknown);
    }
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
