import { BookmarkIcon, FileIcon, SearchIcon } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";

import { RelativeTimeLabel } from "~/components/RelativeTimeLabel";
import { usePrivacyMode } from "~/hooks/usePrivacyMode";
import { promptPreviewText } from "./composerPromptHistory";
import { cn } from "~/lib/utils";
import { type PromptStashEntry } from "../../promptStashStore";
import { ComposerBanner } from "./ComposerBanner";

const SNIPPET_MAX_CHARS = 90;
/** Up to here the list is read at a glance; a longer one gets a search row. */
const SEARCHABLE_ENTRIES = 5;

/** Images that did not make it into the entry, whatever the reason. */
function missingImageCount(entry: PromptStashEntry): number {
  return entry.droppedImageNames.length + (entry.unreadableImageNames?.length ?? 0);
}

function stashText(entry: PromptStashEntry, privacy = false) {
  return promptPreviewText(assistantCitationsToPlainText(entry.prompt), entry.records, privacy);
}

export function stashEntrySnippet(
  entry: PromptStashEntry,
  trimmed = stashText(entry),
  maxChars = SNIPPET_MAX_CHARS,
): string {
  if (trimmed.length > 0) {
    if (trimmed.length <= maxChars) return trimmed;
    // Never end on a lone high surrogate, the first half of an emoji.
    const last = trimmed.charCodeAt(maxChars - 1);
    const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
    return `${trimmed.slice(0, end).trimEnd()}…`;
  }
  const imageCount =
    entry.attachments.length + missingImageCount(entry) + (entry.pendingImageCount ?? 0);
  const fileCount = entry.files?.length ?? 0;
  const attachmentCount = imageCount + fileCount;
  if (attachmentCount === 0) {
    return "(empty)";
  }
  const label = imageCount > 0 && fileCount > 0 ? "attachment" : fileCount > 0 ? "file" : "image";
  return `(${attachmentCount} ${label}${attachmentCount === 1 ? "" : "s"})`;
}

// Search only visible words and file names. Keep a match beyond the preview distinguishable.
function searchStash(entries: readonly PromptStashEntry[], query: string, privacy: boolean) {
  const needle = query.trim().toLowerCase();
  return entries.flatMap((entry) => {
    let text = stashText(entry, privacy);
    if (!text && !privacy && entry.attachments.length + (entry.files?.length ?? 0) === 1) {
      text = entry.files?.[0]?.name ?? entry.attachments[0]?.name ?? "";
    }
    const index = needle ? text.toLowerCase().indexOf(needle) : 0;
    if (index >= 0) {
      let start = Math.max(0, index - 20);
      if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
      const snippet = stashEntrySnippet(
        entry,
        start && index + needle.length > SNIPPET_MAX_CHARS ? `…${text.slice(start)}` : text,
        2 * SNIPPET_MAX_CHARS,
      );
      return [{ entry, snippet }];
    }
    const file = [...entry.attachments, ...(entry.files ?? [])].find(({ name }) =>
      name.toLowerCase().includes(needle),
    );
    return file ? [{ entry, snippet: file.name }] : [];
  });
}

/**
 * Attached banner listing the stashed prompts. Opened by the stash badge or ⌘S
 * when the empty composer cannot restore a single entry. Navigated with arrows,
 * restored with Enter, dismissed with Escape. The listener runs capture-phase
 * on window so it wins over the composer's handlers while the menu is open.
 */
export const ComposerStashMenu = memo(function ComposerStashMenu(props: {
  entries: ReadonlyArray<PromptStashEntry>;
  stashShortcutLabel: string | null;
  onRestore: (entry: PromptStashEntry) => void;
  onDelete: (entry: PromptStashEntry) => void;
  onClose: () => void;
}) {
  const { entries: allEntries, stashShortcutLabel, onRestore, onDelete, onClose } = props;
  const drawerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const privacy = usePrivacyMode();
  const matches = useMemo(
    () => searchStash(allEntries, query, privacy),
    [allEntries, query, privacy],
  );
  const entries = useMemo(() => matches.map(({ entry }) => entry), [matches]);
  const [highlightedId, setHighlightedId] = useState<string | null>(allEntries[0]?.id ?? null);

  const highlightedEntry = entries.find((entry) => entry.id === highlightedId) ?? entries[0];
  const searchable = allEntries.length > SEARCHABLE_ENTRIES || query.length > 0;

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const drawer = drawerRef.current;
    searchRef.current?.focus({ preventScroll: true });
    return () => {
      if (drawer?.contains(document.activeElement) && previous instanceof HTMLElement) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const drawer = drawerRef.current;
      if (
        (drawer && event.composedPath().includes(drawer)) ||
        (event.target instanceof Element &&
          event.target.closest('[data-prompt-stash-badge="true"]'))
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer, true);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer, true);
  }, [onClose]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // These keys also confirm or drop a Japanese or Chinese word in the message below.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (entries.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        const currentIndex = entries.findIndex((entry) => entry.id === highlightedEntry?.id);
        const offset = event.key === "ArrowDown" ? 1 : -1;
        const normalizedIndex = currentIndex >= 0 ? currentIndex : offset === 1 ? -1 : 0;
        const nextIndex = (normalizedIndex + offset + entries.length) % entries.length;
        setHighlightedId(entries[nextIndex]?.id ?? null);
        const nextButton =
          drawerRef.current?.querySelectorAll<HTMLButtonElement>("[data-stash-restore]")[nextIndex];
        nextButton?.scrollIntoView({ block: "nearest" });
        if (
          document.activeElement !== searchRef.current &&
          drawerRef.current?.contains(document.activeElement)
        ) {
          nextButton?.focus({ preventScroll: true });
        }
        return;
      }
      if (event.key === "Enter") {
        // A focused control inside the row (the delete button) owns its own
        // activation; swallowing Enter here would restore instead of delete.
        if (event.target instanceof HTMLElement && event.target.closest("button[aria-label]")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (highlightedEntry) onRestore(highlightedEntry);
        return;
      }
      if (event.key === "Backspace" && (event.metaKey || event.ctrlKey)) {
        if (!highlightedEntry || event.target === searchRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        onDelete(highlightedEntry);
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [entries, highlightedEntry, onClose, onDelete, onRestore]);

  return (
    <ComposerBanner.Root
      ref={drawerRef}
      data-composer-stash-drawer="true"
      className="flex min-h-0 flex-col after:shrink-0"
    >
      <div className="mb-1 flex shrink-0 items-center gap-1 border-b border-border/60 pb-1">
        {searchable && (
          <label className="flex min-w-0 flex-1 items-center gap-1">
            <ComposerBanner.Icon>
              <SearchIcon />
            </ComposerBanner.Icon>
            <input
              ref={searchRef}
              type="search"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-placeholder"
              aria-label="Search stash"
              placeholder="Search stash"
              autoComplete="off"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setHighlightedId(null);
                // Enter restores the first result, even after scrolling to an older prompt.
                const viewport = drawerRef.current?.querySelector<HTMLElement>(
                  '[data-slot="scroll-area-viewport"]',
                );
                if (viewport) viewport.scrollTop = 0;
              }}
            />
          </label>
        )}
        <button
          type="button"
          aria-label="Close stash"
          aria-expanded="true"
          className={cn(
            "flex cursor-pointer items-center gap-1 rounded-md text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring",
            !searchable && "flex-1",
          )}
          onPointerDown={(event) => event.preventDefault()}
          onClick={onClose}
        >
          {!searchable && (
            <>
              <ComposerBanner.Icon>
                <BookmarkIcon />
              </ComposerBanner.Icon>
              <span className="me-auto">Stash</span>
            </>
          )}
          <ComposerBanner.Count>
            {query.trim() ? `${entries.length} of ${allEntries.length}` : entries.length}
          </ComposerBanner.Count>
          <ComposerBanner.ToggleIcon expanded />
        </button>
      </div>
      <ComposerBanner.Scroll className="flex max-h-[min(24rem,45dvh)] flex-col">
        <ComposerBanner.Children render={<ul role="list" />} aria-label="Stashed prompts">
          {allEntries.length === 0 ? (
            <ComposerBanner.Row render={<li />}>
              <ComposerBanner.Icon />
              <ComposerBanner.Content className="text-muted-foreground">
                Nothing stashed yet.
                {stashShortcutLabel
                  ? ` Press ${stashShortcutLabel} with a prompt in the composer to stash it.`
                  : null}
              </ComposerBanner.Content>
            </ComposerBanner.Row>
          ) : matches.length === 0 ? (
            <ComposerBanner.Row render={<li />}>
              <ComposerBanner.Icon />
              <ComposerBanner.Content className="text-muted-foreground">
                No matches
              </ComposerBanner.Content>
            </ComposerBanner.Row>
          ) : (
            matches.map(({ entry, snippet }) => (
              <ComposerBanner.Row
                render={<li />}
                key={entry.id}
                data-stash-entry={entry.id}
                data-highlighted={highlightedEntry?.id === entry.id || undefined}
                className={cn(
                  "relative rounded-sm",
                  highlightedEntry?.id === entry.id && "bg-accent text-accent-foreground",
                )}
                onMouseMove={() => {
                  if (highlightedId !== entry.id) setHighlightedId(entry.id);
                }}
                onFocus={() => setHighlightedId(entry.id)}
              >
                <ComposerBanner.Content className="py-0.5 pe-1">
                  <button
                    type="button"
                    className="line-clamp-2 min-w-0 flex-1 cursor-pointer text-left text-pretty wrap-anywhere text-foreground outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring @max-[24rem]:line-clamp-4"
                    data-stash-restore={entry.id}
                    aria-label={`Restore stashed prompt: ${snippet}`}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => onRestore(entry)}
                  >
                    {snippet}
                  </button>
                </ComposerBanner.Content>
                <ComposerBanner.Actions>
                  {entry.pendingImageCount ? (
                    <span className="shrink-0 text-muted-foreground">
                      saving {entry.pendingImageCount} image
                      {entry.pendingImageCount === 1 ? "" : "s"}…
                    </span>
                  ) : missingImageCount(entry) > 0 ? (
                    <span className="shrink-0 text-warning-foreground">
                      {missingImageCount(entry)} image
                      {missingImageCount(entry) === 1 ? "" : "s"} dropped
                    </span>
                  ) : null}
                  {entry.attachments.length > 0 ? (
                    <span className="flex shrink-0 items-center -space-x-1.5">
                      {entry.attachments.slice(0, 3).map((attachment) => (
                        <img
                          key={attachment.id}
                          src={attachment.dataUrl}
                          alt=""
                          aria-hidden="true"
                          className="size-4 rounded border border-border/70 object-cover"
                        />
                      ))}
                    </span>
                  ) : null}
                  {(entry.files?.length ?? 0) > 0 ? (
                    <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                      <FileIcon className="size-3" aria-hidden />
                      {entry.files!.length}
                    </span>
                  ) : null}
                  <time
                    dateTime={entry.createdAt}
                    className="min-w-14 shrink-0 text-right text-muted-foreground tabular-nums max-sm:hidden"
                  >
                    <RelativeTimeLabel at={entry.createdAt} />
                  </time>
                  <ComposerBanner.Dismiss
                    className="z-10"
                    aria-label="Delete stashed prompt"
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => onDelete(entry)}
                  />
                </ComposerBanner.Actions>
              </ComposerBanner.Row>
            ))
          )}
        </ComposerBanner.Children>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
});
