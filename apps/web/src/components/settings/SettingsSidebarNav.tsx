import { focusFieldOnPress } from "../../lib/focusFieldOnPress";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
} from "react";
import {
  ArchiveIcon,
  BotIcon,
  createLucideIcon,
  CalendarClockIcon,
  GitBranchIcon,
  GlobeIcon,
  HardDriveIcon,
  ListOrderedIcon,
  MessagesSquareIcon,
  PanelsTopLeftIcon,
  KeyboardIcon,
  Link2Icon,
  MonitorIcon,
  PaletteIcon,
  PartyPopperIcon,
  SearchIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { fixedShortcutKey } from "@t3tools/shared/keybindings";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
  SidebarInput,
} from "../ui/sidebar";
import { SidebarUtilityMenu } from "../sidebar/SidebarChrome";
import { scrollToSettingsTarget } from "./settingsLayout";
import {
  isSettingsOverviewVisible,
  searchSettingsAndSections,
  settingsNavGroupLabel,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTION_LABELS,
  type SettingsPath,
  type SettingsSearchItem,
  type SettingsSearchResult,
} from "./settingsSearch";
import { useAvailableSettingsSearchItems } from "./useAvailableSettingsSearchItems";
import { BotsIcon } from "../Icons";
import { validateSettingsScopeSearch } from "./settingsScope";

const SnapShotIcon = createLucideIcon("snap-shot", [
  [
    "path",
    {
      d: "M8 3H6a3 3 0 0 0-3 3v2M16 3h2a3 3 0 0 1 3 3v2M21 16v2a3 3 0 0 1-3 3h-2M8 21H6a3 3 0 0 1-3-3v-2",
      key: "capture-frame",
    },
  ],
  ["rect", { width: "10", height: "8", x: "7", y: "8", rx: "2", key: "window" }],
  ["circle", { cx: "12", cy: "12", r: "1.5", key: "lens" }],
]);

const T3ConnectSidebarSignIn = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarSignIn,
  })),
);
const T3ConnectSidebarAvatar = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarAvatar,
  })),
);

const SETTINGS_SECTION_ICONS: Readonly<
  Record<SettingsPath, ComponentType<{ className?: string }>>
> = {
  "/settings/projects": PanelsTopLeftIcon,
  "/settings/general": Settings2Icon,
  "/settings/chats": MessagesSquareIcon,
  "/settings/appearance": PaletteIcon,
  "/settings/fun": PartyPopperIcon,
  "/settings/keybindings": KeyboardIcon,
  "/settings/archived": ArchiveIcon,
  "/settings/providers": BotIcon,
  "/settings/model-rankings": ListOrderedIcon,
  "/settings/agents": SlidersHorizontalIcon,
  "/settings/bots": BotsIcon,
  "/settings/tools": WrenchIcon,
  "/settings/computer-use": MonitorIcon,
  "/settings/scheduled-tasks": CalendarClockIcon,
  "/settings/connections": Link2Icon,
  "/settings/storage": HardDriveIcon,
  "/settings/diagnostics": Settings2Icon,
  "/settings/source-control": GitBranchIcon,
  "/settings/integrations": GlobeIcon,
  "/settings/snap-shot": SnapShotIcon,
};

function SettingsSectionIcon({ to }: { to: SettingsPath }) {
  const Icon = SETTINGS_SECTION_ICONS[to];
  return <Icon className="mt-0.5 size-3.5 shrink-0 text-sidebar-muted-foreground/60" />;
}

function searchResultDomId(result: SettingsSearchResult): string {
  return result.kind === "page"
    ? `settings-search-page-${result.to.replace("/settings/", "")}`
    : `settings-search-result-${result.item.id}`;
}

export function SettingsSidebarNav({ pathname }: { pathname: string }) {
  const navigate = useNavigate();
  const currentHash = useLocation({ select: (location) => location.hash });
  const currentSearch = useLocation({ select: (location) => location.search });
  const scopeSearch = useMemo(() => validateSettingsScopeSearch(currentSearch), [currentSearch]);
  const navGroups = useMemo(
    () =>
      SETTINGS_NAV_GROUPS.map((group) => ({
        label: group.label,
        paths: group.paths.filter(
          (to) => to !== "/settings/projects" || isSettingsOverviewVisible(scopeSearch),
        ),
      })).filter((group) => group.paths.length > 0),
    [scopeSearch],
  );
  const { isMobile, setOpenMobile, open, setOpen } = useSidebar();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const searchableItems = useAvailableSettingsSearchItems(scopeSearch);
  const visiblePaths = useMemo(() => navGroups.flatMap((group) => group.paths), [navGroups]);
  const results = useMemo(
    () => searchSettingsAndSections(query, searchableItems, visiblePaths),
    [query, searchableItems, visiblePaths],
  );
  const isSearching = query.trim().length > 0;
  const hasResults = results.length > 0;

  useEffect(() => {
    setActiveResultIndex((index) => Math.min(index, Math.max(results.length - 1, 0)));
  }, [results.length]);

  useEffect(() => {
    const result = results[activeResultIndex];
    if (!result) return;
    document.getElementById(searchResultDomId(result))?.scrollIntoView({ block: "nearest" });
  }, [activeResultIndex, results]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const isFindShortcut =
        fixedShortcutKey(event) === "f" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey;
      const isSlashShortcut =
        event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;
      if (!isFindShortcut && !isSlashShortcut) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        ((isSlashShortcut &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)) ||
          // Preserve dialog and popup focus traps, and let shortcut recorders
          // capture the keypress without moving focus into the sidebar search.
          target.closest(
            '[role="dialog"], [aria-modal="true"], [data-slot$="popup"], [data-keybinding-capture]',
          ) !== null)
      ) {
        return;
      }

      event.preventDefault();
      if (isMobile) {
        setOpenMobile(true);
      } else if (!open) {
        setOpen(true);
      }
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isMobile, open, setOpen, setOpenMobile]);

  const handleSectionClick = useCallback(
    (to: SettingsPath) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void navigate({
        to,
        hash: "",
        replace: true,
        hashScrollIntoView: false,
      });
    },
    [isMobile, navigate, setOpenMobile],
  );
  const clearSearch = useCallback(() => {
    setQuery("");
    setActiveResultIndex(0);
  }, []);
  const handleSettingResultClick = useCallback(
    (item: SettingsSearchItem) => {
      clearSearch();
      if (isMobile) {
        setOpenMobile(false);
      }
      const targetId = item.targetId ?? item.id;
      if (pathname === item.to && currentHash.replace(/^#/, "") === targetId) {
        scrollToSettingsTarget(targetId);
        return;
      }
      void navigate({
        to: item.to,
        hash: targetId,
        replace: true,
        hashScrollIntoView: false,
        state: { settingsTargetHighlight: true },
      });
    },
    [clearSearch, currentHash, isMobile, navigate, pathname, setOpenMobile],
  );
  const handleSearchResultClick = useCallback(
    (result: SettingsSearchResult) => {
      if (result.kind === "setting") {
        handleSettingResultClick(result.item);
        return;
      }
      clearSearch();
      handleSectionClick(result.to);
    },
    [clearSearch, handleSectionClick, handleSettingResultClick],
  );
  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && isSearching) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
        return;
      }
      if (results.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveResultIndex((index) => (index + 1) % results.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveResultIndex((index) => (index - 1 + results.length) % results.length);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const result = results[activeResultIndex];
        if (result) handleSearchResultClick(result);
      }
    },
    [activeResultIndex, clearSearch, handleSearchResultClick, isSearching, results],
  );
  return (
    <>
      <SidebarContent scrollCue className="overflow-x-hidden">
        <SidebarGroup>
          <div className="flex flex-col gap-2">
            <div
              className="flex h-8 cursor-text items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/60"
              onMouseDown={focusFieldOnPress}
            >
              <SearchIcon className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
              <SidebarInput
                ref={searchInputRef}
                nativeInput
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                  setActiveResultIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search"
                aria-label="Search settings"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={isSearching && hasResults}
                aria-controls={isSearching && hasResults ? "settings-search-results" : undefined}
                aria-activedescendant={
                  isSearching && results[activeResultIndex]
                    ? searchResultDomId(results[activeResultIndex])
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
                  aria-label="Clear settings search"
                  onClick={() => {
                    clearSearch();
                    searchInputRef.current?.focus();
                  }}
                >
                  <XIcon className="size-3" />
                </Button>
              ) : (
                <Kbd>/</Kbd>
              )}
            </div>
            {isSearching && results.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
                <p
                  role="status"
                  className="max-w-full text-xs wrap-anywhere text-sidebar-muted-foreground"
                >
                  No settings match “{query.trim()}”
                </p>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => {
                    clearSearch();
                    searchInputRef.current?.focus();
                  }}
                >
                  Show all settings
                </Button>
              </div>
            ) : null}
            {isSearching ? (
              <SidebarMenu
                id={hasResults ? "settings-search-results" : undefined}
                role={hasResults ? "listbox" : undefined}
                aria-label={hasResults ? "Settings search results" : undefined}
              >
                {results.map((result, index) => {
                  const to = result.kind === "page" ? result.to : result.item.to;
                  const domId = searchResultDomId(result);
                  return (
                    <SidebarMenuItem key={domId} role="presentation">
                      <SidebarMenuButton
                        id={domId}
                        role="option"
                        aria-selected={index === activeResultIndex}
                        tabIndex={-1}
                        size="sm"
                        isActive={index === activeResultIndex}
                        className="h-auto min-h-10 items-start"
                        onMouseMove={() => setActiveResultIndex(index)}
                        onClick={() => handleSearchResultClick(result)}
                      >
                        <SettingsSectionIcon to={to} />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium wrap-anywhere whitespace-normal text-sidebar-foreground">
                            {result.kind === "page"
                              ? SETTINGS_SECTION_LABELS[to]
                              : result.item.title}
                          </span>
                          <span className="block text-2xs wrap-anywhere whitespace-normal text-sidebar-muted-foreground">
                            {/* A page names its sidebar group; a setting names its page. */}
                            {result.kind === "page"
                              ? (settingsNavGroupLabel(to) ?? "Settings")
                              : SETTINGS_SECTION_LABELS[to]}
                          </span>
                        </span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            ) : (
              <div className="flex flex-col gap-3 pb-4">
                {navGroups.map((group) => (
                  <div key={group.label} role="group" aria-label={group.label}>
                    <SidebarGroupLabel aria-hidden>{group.label}</SidebarGroupLabel>
                    <SidebarMenu>
                      {group.paths.map((to) => {
                        const Icon = SETTINGS_SECTION_ICONS[to];
                        const isGeneralDetailPage =
                          to === "/settings/general" &&
                          (pathname === "/settings/open-source-licenses" ||
                            pathname === "/settings/diagnostics");
                        const isActive =
                          isGeneralDetailPage || pathname === to || pathname.startsWith(`${to}/`);
                        return (
                          <SidebarMenuItem key={to}>
                            <SidebarMenuButton
                              isActive={isActive}
                              aria-current={isActive ? "page" : undefined}
                              onClick={() => handleSectionClick(to)}
                            >
                              <Icon />
                              <span className="truncate">{SETTINGS_SECTION_LABELS[to]}</span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                        );
                      })}
                    </SidebarMenu>
                  </div>
                ))}
              </div>
            )}
          </div>
        </SidebarGroup>
      </SidebarContent>
      <div className="mx-2 h-px shrink-0 bg-sidebar-border/60" aria-hidden />
      <SidebarFooter>
        <Suspense fallback={null}>
          <T3ConnectSidebarSignIn />
        </Suspense>
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <SidebarUtilityMenu />
          </div>
          <Suspense fallback={null}>
            <T3ConnectSidebarAvatar />
          </Suspense>
        </div>
      </SidebarFooter>
    </>
  );
}
