/**
 * Keep room for the search text even with the clear button present. At large
 * text sizes, recent searches and new chat wrap together below the field.
 */
import { HistoryIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { focusFieldOnPress } from "../../lib/focusFieldOnPress";
import { useSearchQueryHistoryStore } from "../../searchQueryHistoryStore";

export interface SidebarThreadHeaderProps {
  /** Receives the click so Shift+click can start in the current project. */
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadShortcutLabel: string | null | undefined;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  searchLabel?: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
  showSearchHistory: boolean;
}

export function SidebarThreadHeader({
  onNewThread,
  newThreadShortcutLabel,
  searchInputRef,
  searchQuery,
  searchLabel = "Search chats",
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
  showSearchHistory,
}: SidebarThreadHeaderProps) {
  const queries = useSearchQueryHistoryStore((state) => state.queries);
  const resultsVisible = isSearching && searchResultCount > 0;
  // Results shrink as the query narrows, so the active index can outrun the
  // list; pointing aria-activedescendant at a removed option strands the
  // screen reader on nothing.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadShortcutLabel
    ? `New chat (${newThreadShortcutLabel})`
    : "New chat";

  return (
    <div className="@container flex flex-wrap items-center justify-end gap-1.5">
      <div
        className="flex h-7.5 min-w-[min(100%,7.25rem)] flex-1 cursor-text items-center gap-1.75 rounded-lg bg-sidebar-foreground/5 px-2.25 @max-[10rem]:px-1.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-row-hover focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/60"
        onMouseDown={focusFieldOnPress}
      >
        <SearchIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
        <SidebarInput
          ref={searchInputRef}
          nativeInput
          type="search"
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
          onKeyDown={onSearchKeyDown}
          placeholder="Search"
          aria-label={searchLabel}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={resultsVisible}
          aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
          aria-activedescendant={
            activeResultExists
              ? `sidebar-thread-search-result-${activeSearchResultIndex}`
              : undefined
          }
          className="min-w-0 flex-1"
        />
        {isSearching ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={
              searchLabel === "Search chats" ? "Clear chat search" : "Clear terminal search"
            }
            onClick={() => {
              onClearSearch();
              searchInputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {showSearchHistory && queries.length > 0 ? (
          <Menu>
            <MenuTrigger
              render={<SidebarHeaderIconButton label="Recent searches" className="size-7.5" />}
            >
              <HistoryIcon />
            </MenuTrigger>
            <MenuPopup align="end" finalFocus={searchInputRef}>
              {queries.map((query) => (
                <MenuItem key={query} onClick={() => onSearchQueryChange(query)}>
                  <MenuItemLabel>{query}</MenuItemLabel>
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem
                onClick={() => {
                  onSearchQueryChange("");
                  useSearchQueryHistoryStore.getState().clear();
                }}
              >
                Clear search history
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
        <SidebarHeaderIconButton
          label="New chat"
          tooltip={newThreadLabel}
          onClick={onNewThread}
          className="size-7.5"
        >
          <SquarePenIcon />
        </SidebarHeaderIconButton>
      </div>
    </div>
  );
}

/**
 * Icon button with a tooltip, sized for the header's segmented pair. Spreads
 * unknown props through so it can serve as a popup trigger's render target,
 * which injects its own handlers, ref and aria state.
 */
export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  /** Accessible name; also the tooltip unless `tooltip` says more. */
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <SidebarMenuButton
            size="icon"
            type="button"
            aria-label={label}
            {...rest}
            className={cn("relative size-7 shrink-0", className)}
          />
        }
      >
        {children}
        {/* Coarse-pointer hit area, matching the rest of the sidebar chrome. */}
        <span
          aria-hidden
          className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
        />
      </TooltipTrigger>
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
