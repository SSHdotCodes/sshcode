import { useAtomValue } from "@effect/atom-react";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isConfirmDialogActive } from "../../confirmDialog";
import {
  resolveShortcutCommand,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { KeptChatPane } from "../chat/KeptChatPane";

type DeliverJump = (handle: (event: KeyboardEvent) => void) => void;
const SettingsJump = createContext<DeliverJump | null>(null);

export const useSettingsJump = () => useContext(SettingsJump);

/** Settings replaces the chat list. Wake it only for a jump, so the real list
 * resolves the key with its filters and order, without showing it first. */
export function ThreadSidebarPane({
  settings,
  children,
}: {
  settings: boolean;
  children: ReactNode;
}) {
  const bindings = useAtomValue(primaryServerKeybindingsAtom);
  const [opened, setOpened] = useState(!settings);
  const [jump, setJump] = useState<DeliverJump | null>(null);
  if (!settings && !opened) setOpened(true);
  if (!settings && jump) setJump(null);

  useEffect(() => {
    if (!settings) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        isCommandPaletteOpen() ||
        isConfirmDialogActive()
      )
        return;
      const command = resolveShortcutCommand(event, bindings, {
        readContext: () => ({ editableFocus: isEditableFocused(event.target) }),
      });
      if (
        command !== "thread.nextUnread" &&
        command !== "thread.previousUnread" &&
        !threadTraversalDirectionFromCommand(command) &&
        threadJumpIndexFromCommand(command ?? "") === null
      )
        return;
      if (event.target instanceof Element && event.target.closest("[data-keybinding-capture]"))
        return;
      event.preventDefault();
      const key = new KeyboardEvent("keydown", event);
      let delivered = false;
      const deliver: DeliverJump = (handle) => {
        if (delivered) return;
        delivered = true;
        setJump(null);
        handle(key);
      };
      setJump(() => deliver);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settings, bindings]);

  if (!opened && !jump) return null;
  return (
    <SettingsJump value={jump}>
      <div className={settings ? "hidden" : "contents"}>
        <KeptChatPane hidden={settings && !jump}>{children}</KeptChatPane>
      </div>
    </SettingsJump>
  );
}
