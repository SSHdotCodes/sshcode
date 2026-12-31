import { BookmarkIcon } from "lucide-react";
import { type RefObject, useMemo } from "react";

import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { type PromptStashEntry, usePromptStashStore } from "../../promptStashStore";
import { stashEntrySnippet } from "../chat/ComposerStashMenu";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

/** A prompt with pictures, files or context links needs a chat's own message box. */
const isPlainText = (entry: PromptStashEntry) =>
  entry.prompt.trim() !== "" &&
  entry.attachments.length === 0 &&
  entry.droppedImageNames.length === 0 &&
  (entry.unreadableImageNames?.length ?? 0) === 0 &&
  (entry.pendingImageCount ?? 0) === 0 &&
  (entry.files?.length ?? 0) === 0 &&
  (entry.records?.length ?? 0) === 0;

/** Puts a stashed prompt into the message. It stays in the stash for the next time. */
export function StashedPromptMenu({
  onPick,
  textRef,
}: {
  readonly onPick: (prompt: string) => void;
  /** The message, which gets the focus back to go on writing. */
  readonly textRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const stash = usePromptStashStore((state) => state.entries);
  const entries = useMemo(() => stash.filter(isPlainText), [stash]);
  const privacy = usePrivacyMode();
  // Private mode hides what was written before, and a list of blanks helps nobody.
  if (entries.length === 0 || privacy) return null;
  return (
    <Menu
      onOpenChangeComplete={(open) => {
        // The menu's own return of the focus comes too early inside a dialog and gets lost.
        if (!open) textRef.current?.focus();
      }}
    >
      <MenuTrigger render={<Button size="xs" variant="ghost-muted" />}>
        <BookmarkIcon aria-hidden />
        Stashed prompts
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-[min(26rem,calc(100vw-2rem))]">
        {entries.map((entry) => (
          <MenuItem key={entry.id} onClick={() => onPick(entry.prompt)}>
            <span className="min-w-0 truncate">{stashEntrySnippet(entry)}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
