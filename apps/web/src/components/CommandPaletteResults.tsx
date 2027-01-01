import { useAtomValue } from "@effect/atom-react";
import type { Atom } from "effect/reactivity";
import { RelativeTimeLabel } from "./RelativeTimeLabel";
import { usePrivacyMode } from "~/hooks/usePrivacyMode";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { ChevronRightIcon } from "lucide-react";
import { type ComponentProps, type RefObject, memo, useCallback, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { shortcutLabelForCommand } from "../keybindings";
import {
  paletteItemKey,
  presentCommandPaletteItem,
  privatePaletteTitle,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteItem,
  type CommandPaletteRow,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  CommandCollection,
  CommandGroup,
  CommandGroupLabel,
  CommandItem,
  CommandList,
  CommandListHeading,
  CommandListVirtualized,
  CommandShortcut,
} from "./ui/command";
import { getVirtualizedScrollFadeClassName } from "./ui/scroll-area";
import { HighlightedSearchText, ThreadSearchMatchExcerpt } from "./ThreadSearchMatch";

interface CommandPaletteResultsProps {
  emptyStateMessage?: string;
  groups: ReadonlyArray<CommandPaletteGroup>;
  highlightedItemValue?: string | null;
  isActionsOnly: boolean;
  keybindings: ResolvedKeybindingsConfig;
  onExecuteItem: (item: CommandPaletteActionItem | CommandPaletteSubmenuItem) => void;
}

function CommandPaletteEmptyState(props: { emptyStateMessage?: string; isActionsOnly: boolean }) {
  return (
    <div className="py-10 text-center text-sm text-muted-foreground">
      {props.emptyStateMessage ??
        (props.isActionsOnly
          ? "No matching actions."
          : "No matching commands, projects, or chats.")}
    </div>
  );
}

export function CommandPaletteResults(props: CommandPaletteResultsProps) {
  if (props.groups.length === 0) {
    return <CommandPaletteEmptyState {...props} />;
  }

  return (
    <CommandList>
      {props.groups.map((group) => (
        <CommandGroup items={group.items} key={group.value}>
          {group.label ? <CommandGroupLabel>{group.label}</CommandGroupLabel> : null}
          <CommandCollection>
            {(item) =>
              item.disabled ? (
                <DisabledCommandPaletteResultRow item={item} key={paletteItemKey(item)} />
              ) : (
                <CommandPaletteResultRow
                  item={item}
                  key={paletteItemKey(item)}
                  keybindings={props.keybindings}
                  isActive={props.highlightedItemValue === paletteItemKey(item)}
                  onExecuteItem={props.onExecuteItem}
                />
              )
            }
          </CommandCollection>
        </CommandGroup>
      ))}
    </CommandList>
  );
}

/**
 * Scrolls a keyboard highlight into view the way the unvirtualized list did:
 * nearest edge, clear of the scroll fade. Rows outside the rendered window
 * fall back to the list's own scrolling.
 */
export function scrollCommandPaletteRowIntoView(list: LegendListRef | null, rowIndex: number) {
  const element = list?.getState?.().elementAtIndex(rowIndex);
  if (element instanceof HTMLElement) {
    element.scrollIntoView({ block: "nearest" });
    return;
  }
  void list?.scrollIndexIntoView?.({ index: rowIndex, animated: false });
}

interface CommandPaletteVirtualizedResultsProps extends Omit<
  CommandPaletteResultsProps,
  "groups" | "highlightedItemValue"
> {
  highlight: Atom.Atom<string | null>;
  onPointAtChat?: ((key: string | null) => void) | undefined;
  rows: ReadonlyArray<CommandPaletteRow>;
  listRef: RefObject<LegendListRef | null>;
}

/**
 * Renders only the visible rows. The parent passes the flat item order to the
 * Command root as `items` with `virtualized`, scrolls keyboard highlights into
 * view through `listRef`, and runs Enter itself since the row may be unmounted.
 */
export function CommandPaletteVirtualizedResults(props: CommandPaletteVirtualizedResultsProps) {
  const { listRef } = props;
  // The search can get a newer answer without changing a chat's row.
  const executeItem = useStableCallback(props.onExecuteItem);
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false });
  const updateScrollFade = useCallback(() => {
    const scrollElement = listRef.current?.getScrollableNode?.();
    if (!(scrollElement instanceof HTMLElement)) return;
    const top = scrollElement.scrollTop > 1;
    const bottom =
      scrollElement.scrollHeight - scrollElement.clientHeight - scrollElement.scrollTop > 1;
    setScrollFade((current) =>
      current.top === top && current.bottom === bottom ? current : { top, bottom },
    );
  }, [listRef]);

  if (props.rows.length === 0) {
    return <CommandPaletteEmptyState {...props} />;
  }

  return (
    <CommandListVirtualized onMouseLeave={() => props.onPointAtChat?.(null)}>
      <LegendList<CommandPaletteRow>
        ref={listRef}
        data={props.rows}
        keyExtractor={(row) => row.key}
        getItemType={(row) => row.kind}
        renderItem={({ item: row }) =>
          row.kind === "label" ? (
            <div className={row.first ? undefined : "pt-1.5"}>
              <CommandListHeading>{row.label}</CommandListHeading>
            </div>
          ) : row.itemIndex === null ? (
            <DisabledCommandPaletteResultRow item={row.item} />
          ) : (
            <VirtualizedResultRow
              index={row.itemIndex}
              item={row.item}
              keybindings={props.keybindings}
              highlight={props.highlight}
              onExecuteItem={executeItem}
              onPointAtChat={props.onPointAtChat}
            />
          )
        }
        estimatedItemSize={40}
        // Four rows ahead for a quick wheel. Every keystroke can replace the whole buffer.
        drawDistance={160}
        onLayout={updateScrollFade}
        onScroll={updateScrollFade}
        contentContainerClassName="px-2"
        className={cn(
          "min-h-0 scroll-py-6 overflow-x-hidden overscroll-y-contain py-2 [&::-webkit-scrollbar-track]:my-2",
          getVirtualizedScrollFadeClassName(scrollFade),
        )}
      />
    </CommandListVirtualized>
  );
}

/** What replaces the words of an action that name the open project or pull request. */
const PRIVATE_ACTION_WORDS: Partial<
  Record<string, Pick<Partial<CommandPaletteItem>, "title" | "description">>
> = {
  "action:new-thread": { title: "New chat in this project" },
  "action:project-settings": { description: null },
  "action:copy-thread-reference": { description: null },
};

function usePrivatePaletteItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem) {
  if (!usePrivacyMode()) return presentCommandPaletteItem(item);
  const title = privatePaletteTitle(item);
  if (title === null) return { ...item, ...PRIVATE_ACTION_WORDS[item.value] };
  return {
    ...item,
    title,
    description: null,
    threadContentMatch: undefined,
    titleLeadingContent: null,
    titleTrailingContent: null,
  };
}

function DisabledCommandPaletteResultRow(props: {
  item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
}) {
  const item = usePrivatePaletteItem(props.item);
  return (
    <div className="flex min-h-8 select-none items-center gap-2 rounded-sm px-2 py-1.5 text-base opacity-64 sm:min-h-7 sm:text-sm">
      {item.icon}
      {item.description || item.threadContentMatch ? (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">
            {item.titleLeadingContent}
            <span className={item.threadSearchKey ? "line-clamp-2 wrap-anywhere" : "truncate"}>
              {item.threadContentMatch && typeof item.title === "string" ? (
                <HighlightedSearchText
                  text={item.title}
                  query={item.threadContentMatch.query}
                  correction={item.threadContentMatch.titleCorrection}
                />
              ) : (
                item.title
              )}
            </span>
          </span>
          {item.threadContentMatch ? (
            <ThreadSearchMatchExcerpt match={item.threadContentMatch} />
          ) : null}
          {item.description ? (
            <span className="min-w-0 text-muted-foreground text-xs">{item.description}</span>
          ) : null}
        </span>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-foreground">
          {item.titleLeadingContent}
          <span className="truncate">{item.title}</span>
        </span>
      )}
      {item.titleTrailingContent}
    </div>
  );
}

const VirtualizedResultRow = memo(function VirtualizedResultRow({
  highlight,
  ...props
}: Omit<ComponentProps<typeof CommandPaletteResultRow>, "isActive"> & {
  highlight: Atom.Atom<string | null>;
}) {
  const isActive = useAtomValue(highlight, (value) => value === paletteItemKey(props.item));
  return <CommandPaletteResultRow {...props} isActive={isActive} />;
});

function CommandPaletteResultRow(props: {
  index?: number;
  onPointAtChat?: ((key: string | null) => void) | undefined;
  item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
  isActive: boolean;
  keybindings: ResolvedKeybindingsConfig;
  onExecuteItem: (item: CommandPaletteActionItem | CommandPaletteSubmenuItem) => void;
}) {
  const item = usePrivatePaletteItem(props.item);
  const shortcutLabel = item.shortcutCommand
    ? shortcutLabelForCommand(props.keybindings, item.shortcutCommand)
    : null;

  return (
    <CommandItem
      {...(props.index === undefined ? {} : { index: props.index })}
      value={paletteItemKey(props.item)}
      active={props.isActive}
      onMouseMove={() =>
        props.onPointAtChat?.(
          props.item.threadSearchKey ??
            (props.item.value.startsWith("pin:") ? props.item.value : null),
        )
      }
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        props.onExecuteItem(props.item);
      }}
    >
      {item.icon}
      {item.description || item.threadContentMatch ? (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">
            {item.titleLeadingContent}
            <span className={item.threadSearchKey ? "line-clamp-2 wrap-anywhere" : "truncate"}>
              {item.threadContentMatch && typeof item.title === "string" ? (
                <HighlightedSearchText
                  text={item.title}
                  query={item.threadContentMatch.query}
                  correction={item.threadContentMatch.titleCorrection}
                />
              ) : (
                item.title
              )}
            </span>
          </span>
          {item.threadContentMatch ? (
            <ThreadSearchMatchExcerpt match={item.threadContentMatch} />
          ) : null}
          {item.description ? (
            <span className="min-w-0 text-muted-foreground text-xs">{item.description}</span>
          ) : null}
        </span>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-foreground">
          {item.titleLeadingContent}
          <span className="truncate">{item.title}</span>
        </span>
      )}
      {item.titleTrailingContent}
      {item.activityAt ? (
        <span className="min-w-12 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          <RelativeTimeLabel at={item.activityAt} />
        </span>
      ) : null}
      {shortcutLabel ? <CommandShortcut>{shortcutLabel}</CommandShortcut> : null}
      {item.kind === "submenu" ? (
        <ChevronRightIcon className="-me-0.5 ms-auto size-4 shrink-0 text-muted-foreground/70" />
      ) : null}
    </CommandItem>
  );
}
