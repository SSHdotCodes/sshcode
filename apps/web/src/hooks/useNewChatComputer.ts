import { EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type DraftId,
} from "../composerDraftStore";
import { useLocalStorage } from "./useLocalStorage";

const NEW_CHAT_COMPUTER_KEY = "t3code:new-chat-computer";
const StoredComputer = Schema.NullOr(EnvironmentId);

export function useNewChatComputerPreference() {
  return useLocalStorage(NEW_CHAT_COMPUTER_KEY, null, StoredComputer);
}

export function resolveRememberedNewChatComputer(
  remembered: EnvironmentId | null,
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connection: {
      readonly phase: EnvironmentConnectionPhase;
      readonly resting?: boolean | undefined;
    };
  }>,
): EnvironmentId | null {
  return environments.some(
    ({ environmentId, connection }) =>
      environmentId === remembered &&
      connection.phase === "connected" &&
      connection.resting !== true,
  )
    ? remembered
    : null;
}

const FIRST_SCREEN_TOUCH_EVENTS = [
  "keydown",
  "pointerdown",
  "drop",
  "paste",
  "beforeinput",
] as const;

let firstScreenGeneration = 0;
let firstScreenArmed = false;
let firstScreenDraftId: DraftId | null = null;
let stopFirstScreenListeners: (() => void) | null = null;
const firstScreenListeners = new Set<() => void>();

function notifyFirstScreen(): void {
  for (const listener of firstScreenListeners) listener();
}

function detachFirstScreenListeners(): void {
  stopFirstScreenListeners?.();
  stopFirstScreenListeners = null;
}

export function clearFirstScreen(draftId?: DraftId): void {
  if (draftId !== undefined && firstScreenDraftId !== draftId) return;
  firstScreenArmed = false;
  firstScreenDraftId = null;
  detachFirstScreenListeners();
}

function attachFirstScreenListeners(): void {
  if (stopFirstScreenListeners !== null) return;
  const touched = () => clearFirstScreen();
  for (const type of FIRST_SCREEN_TOUCH_EVENTS) window.addEventListener(type, touched, true);
  stopFirstScreenListeners = () => {
    for (const type of FIRST_SCREEN_TOUCH_EVENTS) window.removeEventListener(type, touched, true);
  };
}

/**
 * Starts watching for any input while the first screen opens its initial draft.
 * Pass the returned token to `markFirstScreen(draftId, token)` once the draft exists.
 */
export function beginFirstScreen(): number {
  firstScreenGeneration += 1;
  firstScreenArmed = true;
  firstScreenDraftId = null;
  attachFirstScreenListeners();
  return firstScreenGeneration;
}

/**
 * The first screen opens its chat on a computer that is there, without waiting for the one new
 * chats go to. Until anything is pressed, typed, pasted or dropped, that draft may still follow it.
 */
export function markFirstScreen(draftId: DraftId, token?: number): void {
  if (token !== undefined) {
    if (!firstScreenArmed || token !== firstScreenGeneration) return;
  } else {
    firstScreenGeneration += 1;
    firstScreenArmed = true;
    attachFirstScreenListeners();
  }
  firstScreenDraftId = draftId;
  notifyFirstScreen();
}

/** True when a draft holds user content or an explicit model/computer choice that must not be moved. */
export function draftHasUserChoices(draftId: DraftId): boolean {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(draftId);
  if (
    composerDraftHasUserContent(draft) ||
    draft?.modelSelectionExplicit === true ||
    draft?.modelAccountPinned === true ||
    draft?.runtimeMode != null ||
    draft?.interactionMode != null
  )
    return true;
  const session = store.getDraftSession(draftId);
  return session?.environmentSelection === "manual";
}

/**
 * Moves the first screen's empty chat once `computer`, the one new chats go to, has answered.
 * Null while it has not, or when the chat is there already. Consumed after one move so later
 * preference changes from another window never pull an open chat again.
 */
export function useLateNewChatComputer(
  draftId: DraftId | null,
  computer: EnvironmentId | null,
  move: (computer: EnvironmentId) => void,
): void {
  useEffect(() => {
    if (draftId === null || computer === null) return;
    const tryMove = () => {
      if (!firstScreenArmed || firstScreenDraftId !== draftId) return;
      const untouched = !draftHasUserChoices(draftId);
      clearFirstScreen(draftId);
      if (!untouched) return;
      move(computer);
    };
    tryMove();
    firstScreenListeners.add(tryMove);
    return () => {
      firstScreenListeners.delete(tryMove);
    };
  }, [computer, draftId, move]);
}
