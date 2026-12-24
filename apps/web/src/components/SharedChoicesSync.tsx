import { useAtomValue } from "@effect/atom-react";
import {
  reconcileSharedChoices,
  seedSharedChoices,
} from "@t3tools/client-runtime/state/shared-choices";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type SharedChoices,
} from "@t3tools/contracts/settings";
import { mergeSharedChoices } from "@t3tools/shared/sharedChoices";
import { useEffect, useMemo, useRef } from "react";

import {
  persistClientSettingsPatch,
  useClientSettings,
  useClientSettingsHydrated,
  useSharedSettingsSyncTargetIds,
} from "../hooks/useSettings";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { updateSharedChoices, useSharedChoices } from "../state/sharedChoices";
import { useAtomCommand } from "../state/use-atom-command";

const followUpOf = (settings: ClientSettings) => settings.followUpBehavior;

/** Keeps the choices this device shares with the phone and other computers the same everywhere. */
export function SharedChoicesSync() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const saved = useSharedChoices();
  const writable = useSharedSettingsSyncTargetIds();
  const hydrated = useClientSettingsHydrated();
  const followUp = useClientSettings(followUpOf);
  const send = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const { choices, behind } = useMemo(
    () => reconcileSharedChoices(saved, configs),
    [configs, saved],
  );

  useEffect(() => {
    if (choices !== saved) updateSharedChoices((current) => mergeSharedChoices(current, choices));
  }, [choices, saved]);

  const shared = choices.followUp?.value;
  useEffect(() => {
    if (!hydrated) return;
    if (shared !== undefined) {
      if (shared !== followUp) void persistClientSettingsPatch({ followUpBehavior: shared });
    } else if (followUp !== DEFAULT_CLIENT_SETTINGS.followUpBehavior) {
      // This device saves its defaults, so only the other value counts as a choice.
      updateSharedChoices((current) => seedSharedChoices(current, { followUp }));
    }
  }, [followUp, hydrated, shared]);

  // One try per state and connection: a server that refuses is not asked again on every update.
  const sent = useRef(new Map<EnvironmentId, SharedChoices>());
  useEffect(() => {
    for (const id of sent.current.keys()) if (!writable.includes(id)) sent.current.delete(id);
    for (const environmentId of behind) {
      if (!writable.includes(environmentId) || sent.current.get(environmentId) === choices)
        continue;
      sent.current.set(environmentId, choices);
      void send({ environmentId, input: { patch: { sharedChoices: choices } } });
    }
  }, [behind, choices, send, writable]);
  return null;
}
