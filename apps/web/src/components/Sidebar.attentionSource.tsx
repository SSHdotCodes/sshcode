import { useEffect, useMemo } from "react";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useUiMode } from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useServerConfigs, useTopLevelThreadShells } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { useUiStateStore } from "../uiStateStore";
import { useHiddenWorkflowChatKeys } from "./workflows/WorkflowRunChatsTracker";
import {
  useSidebarChatTabCatalog,
  useSidebarChatTabSelection,
} from "./sidebar/useSidebarChatTabSelection";
import { sidebarAttentionSourceAtom, sidebarAttentionThreads } from "./Sidebar.attention";

/** Lives beside the shell controls, outside the narrow sidebar's unmounting sheet. */
export function SidebarAttentionSource() {
  const allThreads = useTopLevelThreadShells();
  const { environments } = useEnvironments();
  const [uiMode] = useUiMode();
  const discordMode = uiMode === "discord";
  const [machineSelection] = useLocalStorage(
    "t3code:sidebar:machine-filter:v1",
    "all",
    Schema.String,
  );
  const { selected: chatTabSelection } = useSidebarChatTabSelection();
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hiddenWorkflowChats = useHiddenWorkflowChatKeys();
  const chatTabCatalog = useSidebarChatTabCatalog(useServerConfigs());
  // A snooze ends and an old failure stops needing you as time passes, as in the list.
  const now = useNowMinuteMs();
  const threads = useMemo(
    () =>
      sidebarAttentionThreads({
        allThreads,
        environments,
        hiddenWorkflowChats,
        machineSelection,
        chatTabSelection,
        chatTabCatalog,
      }),
    [
      allThreads,
      environments,
      machineSelection,
      chatTabSelection,
      chatTabCatalog,
      hiddenWorkflowChats,
    ],
  );
  useEffect(() => {
    appAtomRegistry.set(sidebarAttentionSourceAtom, { threads, visits, discordMode, now });
  }, [threads, visits, discordMode, now]);
  return null;
}
