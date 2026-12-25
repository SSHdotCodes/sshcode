import type { ChatTab, EnvironmentId } from "@t3tools/contracts";
import { ALL_CHATS_TAB } from "@t3tools/client-runtime/state/chat-tabs";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useMemo } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useAtomValue } from "@effect/atom-react";
import { chatListTabsEnabledAtom } from "../../state/server";

/** Shared by the chat list and the attention roster, which stays mounted in Settings. */
export function useSidebarChatTabSelection() {
  const enabled = useAtomValue(chatListTabsEnabledAtom);
  const [stored, setStored] = useLocalStorage(
    "t3code:sidebar-chat-tab:v1",
    ALL_CHATS_TAB,
    Schema.String,
  );
  useEffect(() => {
    if (enabled === false && stored !== ALL_CHATS_TAB) setStored(ALL_CHATS_TAB);
  }, [enabled, stored, setStored]);
  const select = useCallback(
    (key: string) => {
      if (enabled) setStored(key);
    },
    [enabled, setStored],
  );
  return { enabled: enabled !== false, selected: enabled ? stored : ALL_CHATS_TAB, select };
}

type ServerChatTabs = ReadonlyMap<EnvironmentId, { readonly chatTabs?: readonly ChatTab[] }>;

/** The tabs each computer keeps, also the empty ones. Shared like the choice above. */
export function useSidebarChatTabCatalog(serverConfigs: ServerChatTabs) {
  const signature = useMemo(
    () => deriveSidebarChatTabCatalogSignature(serverConfigs),
    [serverConfigs],
  );
  return useMemo(() => parseSidebarChatTabCatalog(signature), [signature]);
}

function deriveSidebarChatTabCatalogSignature(serverConfigs: ServerChatTabs): string {
  const entries: Array<readonly [EnvironmentId, readonly ChatTab[]]> = [];
  for (const [envId, config] of serverConfigs) {
    if (config.chatTabs && config.chatTabs.length > 0) {
      entries.push([envId, config.chatTabs]);
    }
  }
  return entries.length === 0 ? "" : JSON.stringify(entries);
}

function parseSidebarChatTabCatalog(
  signature: string,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly tab: ChatTab }> {
  if (!signature) return [];
  const entries = JSON.parse(signature) as ReadonlyArray<
    readonly [EnvironmentId, readonly ChatTab[]]
  >;
  return entries.flatMap(([environmentId, tabs]) => tabs.map((tab) => ({ environmentId, tab })));
}
