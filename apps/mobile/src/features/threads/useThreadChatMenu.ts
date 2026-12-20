import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveSnoozed,
  resolveSnoozePresets,
} from "@t3tools/client-runtime/state/thread-settled";
import type { ServerConfig } from "@t3tools/contracts";
import { useCallback, useMemo, useState } from "react";
import { Alert } from "react-native";

import { useEnvironmentServerConfigValue } from "../../state/entities";
import { usePrivacyMode } from "../../state/use-privacy-mode";
import { useThreadListActions } from "../home/useThreadListActions";
import {
  buildThreadChatMenuItems,
  parseAutoSettleMenuId,
  selectAutoSettleOptOut,
  THREAD_CHAT_DELETE_MENU_ITEM,
} from "./threadChatMenu";
import { resolveThreadListV2SnoozeMenuSelection } from "./threadListV2";
import { useVisibleMinuteClock } from "./use-visible-second-clock";

// Booleans, so the header re-renders only when a capability changes.
const selectPinning = (config: ServerConfig | null) =>
  config?.environment.capabilities.threadPinning === true;
const selectSettlement = (config: ServerConfig | null) =>
  config?.environment.capabilities.threadSettlement === true;
const selectSnooze = (config: ServerConfig | null) =>
  config?.environment.capabilities.threadSnooze === true;
const selectTitleRegeneration = (config: ServerConfig | null) =>
  config?.environment.capabilities.threadTitleRegeneration === true;

/**
 * The open chat's own actions for its More menu (Pin, Settle, Snooze, Rename, Regenerate
 * title, Auto-settle, Delete), as the Mac's chat header menu has them. `enabled` is false
 * where the chat cannot be changed from here; the menu then offers none of them.
 */
export function useThreadChatMenu(thread: EnvironmentThreadShell | null, enabled: boolean) {
  const environmentId = thread?.environmentId ?? null;
  const pinning = useEnvironmentServerConfigValue(environmentId, selectPinning);
  const settlement = useEnvironmentServerConfigValue(environmentId, selectSettlement);
  const snooze = useEnvironmentServerConfigValue(environmentId, selectSnooze);
  const autoSettleOptOut = useEnvironmentServerConfigValue(environmentId, selectAutoSettleOptOut);
  const titleRegeneration = useEnvironmentServerConfigValue(environmentId, selectTitleRegeneration);
  const privacy = usePrivacyMode();
  const actions = useThreadListActions();
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const offered = enabled && thread !== null;
  // Snooze choices read "In 1 hour · 7:15 PM": a minute clock keeps those times true while
  // the chat stays open. It ticks only while the chat is on screen.
  const nowMs = useVisibleMinuteClock(offered && snooze);
  const snoozed =
    thread !== null && snooze && effectiveSnoozed(thread, { now: new Date(nowMs).toISOString() });
  const snoozePresets = useMemo(
    () => (offered && snooze && !snoozed ? resolveSnoozePresets(new Date(nowMs)) : []),
    [nowMs, offered, snooze, snoozed],
  );
  const isPinned = thread?.pinnedAt != null;
  const isSettled = thread?.settledOverride === "settled";
  const autoSettleEnabled = thread?.autoSettleDisabledAt == null;
  const isRegeneratingTitle = thread?.titleRegeneration != null;
  const items = useMemo(
    () =>
      offered
        ? buildThreadChatMenuItems({
            isPinned,
            isSettled: settlement && isSettled,
            isSnoozed: snoozed,
            autoSettleEnabled,
            isRegeneratingTitle,
            privacy,
            supports: { pinning, settlement, snooze, autoSettleOptOut, titleRegeneration },
            snoozePresets,
          })
        : [],
    [
      offered,
      isPinned,
      isSettled,
      snoozed,
      autoSettleEnabled,
      isRegeneratingTitle,
      privacy,
      pinning,
      settlement,
      snooze,
      autoSettleOptOut,
      titleRegeneration,
      snoozePresets,
    ],
  );
  const {
    pinThread,
    unpinThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    renameThread,
    regenerateThreadTitle,
    setThreadAutoSettle,
    confirmDeleteThread,
  } = actions;
  const handle = useCallback(
    (id: string) => {
      if (thread === null) return;
      const autoSettle = parseAutoSettleMenuId(id);
      if (autoSettle !== null) {
        if (autoSettle !== (thread.autoSettleDisabledAt == null))
          void setThreadAutoSettle(thread, autoSettle);
        return;
      }
      if (id === "pin") void pinThread(thread);
      else if (id === "unpin") void unpinThread(thread);
      else if (id === "settle") void settleThread(thread);
      else if (id === "unsettle") void unsettleThread(thread);
      else if (id === "unsnooze") void unsnoozeThread(thread);
      else if (id === "rename") renameThread(thread);
      else if (id === "regenerate-title") void regenerateThreadTitle(thread);
      else if (id === "delete") confirmDeleteThread(thread);
      else if (id === "snooze:custom") setCustomSnoozeOpen(true);
      else {
        const selection = resolveThreadListV2SnoozeMenuSelection({
          event: id,
          displayedPresets: snoozePresets,
          now: new Date(),
        });
        if (selection._tag === "selected") void snoozeThread(thread, selection.preset.snoozedUntil);
        else if (selection._tag === "expired")
          Alert.alert("Could not snooze chat", "That snooze time has passed. Choose another time.");
      }
    },
    [
      thread,
      snoozePresets,
      pinThread,
      unpinThread,
      settleThread,
      unsettleThread,
      snoozeThread,
      unsnoozeThread,
      renameThread,
      regenerateThreadTitle,
      setThreadAutoSettle,
      confirmDeleteThread,
    ],
  );
  const closeCustomSnooze = useCallback(() => setCustomSnoozeOpen(false), []);
  const snoozeUntil = useCallback(
    (snoozedUntil: string) => {
      if (thread !== null) void snoozeThread(thread, snoozedUntil);
    },
    [snoozeThread, thread],
  );
  return {
    items,
    deleteItem: offered ? THREAD_CHAT_DELETE_MENU_ITEM : null,
    handle,
    customSnoozeOpen,
    closeCustomSnooze,
    snoozeUntil,
  };
}

export type ThreadChatMenu = ReturnType<typeof useThreadChatMenu>;
