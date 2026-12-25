import { useEffect, useState } from "react";
import { hasEmojiShortcode } from "@t3tools/shared/emoji";

type EmojiMarkdown = typeof import("@t3tools/shared/emojiMarkdown");
let support: Promise<EmojiMarkdown> | undefined;
/** Set once loaded, so text that comes back into view draws its emoji at once. */
let loaded: EmojiMarkdown | null = null;

export function useEmojiSupport(text: string): EmojiMarkdown | null {
  const [emoji, setEmoji] = useState<EmojiMarkdown | null>(null);
  const needsEmoji = hasEmojiShortcode(text);
  if (needsEmoji && emoji === null && loaded !== null) setEmoji(loaded);
  useEffect(() => {
    if (!needsEmoji || emoji) return;
    let active = true;
    (support ??= import("@t3tools/shared/emojiMarkdown"))
      .then((module) => {
        loaded = module;
        if (active) setEmoji(module);
      })
      .catch(() => {
        support = undefined;
      });
    return () => {
      active = false;
    };
  }, [emoji, needsEmoji]);
  return emoji;
}
