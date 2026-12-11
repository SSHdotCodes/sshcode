import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { type ChatRowLook, WEBSITE_ICONS_DEFAULT } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useMemo } from "react";
import {
  chatRowDetailVisibility,
  toggleChatRowDetail,
  type ChatRowDetailId,
  type ChatRowDetailVisibility,
} from "@t3tools/client-runtime/chat-row-details";

import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";

/** On unless this device switched it off; wait for preferences before displaying it. */
export function useNewChatDashboardEnabled(): readonly [boolean, (enabled: boolean) => void] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const enabled =
    AsyncResult.isSuccess(preferences) && preferences.value.newChatDashboardEnabled !== false;
  const setEnabled = useCallback(
    (value: boolean) => save({ newChatDashboardEnabled: value }),
    [save],
  );
  return [enabled, setEnabled];
}

/** Independent of the empty-chat cards, and opt-in on each device. */
export function useChatBackdropEnabled(): readonly [boolean, (enabled: boolean) => void] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const enabled =
    AsyncResult.isSuccess(preferences) && preferences.value.chatBackdropEnabled === true;
  const setEnabled = useCallback((value: boolean) => save({ chatBackdropEnabled: value }), [save]);
  return [enabled, setEnabled];
}

/**
 * Whether tool activity loads site icons from the network on this device. Unset
 * follows `WEBSITE_ICONS_DEFAULT`; until preferences load it is off, so a device
 * that turned icons off never fetches one during startup.
 */
export function useWebsiteIconsEnabled(): readonly [boolean, (enabled: boolean) => void] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const enabled =
    AsyncResult.isSuccess(preferences) &&
    (preferences.value.websiteIconsEnabled ?? WEBSITE_ICONS_DEFAULT);
  const setEnabled = useCallback((value: boolean) => save({ websiteIconsEnabled: value }), [save]);
  return [enabled, setEnabled];
}

const NO_HIDDEN_DETAILS: ReadonlyArray<string> = [];

/** Which extras chat list rows show on this device, and a setter for one of them. */
export function useChatRowDetails(): readonly [
  ChatRowDetailVisibility,
  (id: ChatRowDetailId, shown: boolean) => void,
  () => void,
] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const hidden = AsyncResult.isSuccess(preferences)
    ? (preferences.value.hiddenChatRowDetails ?? NO_HIDDEN_DETAILS)
    : NO_HIDDEN_DETAILS;
  const shown = useMemo(() => chatRowDetailVisibility(hidden), [hidden]);
  const setShown = useCallback(
    (id: ChatRowDetailId, value: boolean) =>
      save({ hiddenChatRowDetails: toggleChatRowDetail(hidden, id, value) }),
    [hidden, save],
  );
  const reset = useCallback(() => save({ hiddenChatRowDetails: [] }), [save]);
  return [shown, setShown, reset];
}

/**
 * How chat list rows look on this device: bold auras (the default), quiet ones, or plain rows
 * with paintings. Bold while preferences load.
 */
export function useChatRowLook(): readonly [ChatRowLook, (look: ChatRowLook) => void] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const look = AsyncResult.isSuccess(preferences)
    ? (preferences.value.chatRowLook ?? "bold")
    : "bold";
  const setLook = useCallback((value: ChatRowLook) => save({ chatRowLook: value }), [save]);
  return [look, setLook];
}
