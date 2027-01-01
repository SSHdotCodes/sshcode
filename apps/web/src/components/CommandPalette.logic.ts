import { displayThreadTitle, privacyLabel } from "@t3tools/client-runtime/privacy";
import { resolveChatStatus } from "@t3tools/client-runtime/state/chat-order";
import { turnWait } from "@t3tools/shared/chatControls";
import { hasPausedSubagents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import type { CommandPaletteLinkedThreads } from "../commandPaletteBus";
import {
  type EnvironmentId,
  type FilesystemBrowseEntry,
  type KeybindingCommand,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";
import {
  filterFilesystemBrowseEntries,
  findBrowseEntryNamed,
} from "@t3tools/client-runtime/state/filesystem";
import {
  makeChatTitleStrength,
  resolveThreadSearchActivityAt,
  threadSearchContextTerms,
  threadSearchMatchKey,
  placeLiveChatsFirst,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import {
  compareThreadSearchOrder,
  makeThreadSearchContextMatcher,
} from "@t3tools/shared/threadSearch";
import type { SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";
import { type ReactNode } from "react";
import { sortThreads } from "../lib/threadSort";
import { normalizeSearchText } from "../lib/utils";
import { type Project, type SidebarThreadSummary, type Thread } from "../types";

export const RECENT_THREAD_LIMIT = 12;
export const THREAD_SEARCH_RESULT_LIMIT = 100;
export const ITEM_ICON_CLASS = "size-4 text-icon-muted";
export const ADDON_ICON_CLASS = "size-4";

/** Only leading filters change the search. The words after them search chat metadata locally. */
export function parsePaletteChatFilter(query: string) {
  const text = query.trimStart();
  const subagents = /^is:subagent(?:\s+|$)/i.exec(text);
  const rest = subagents ? text.slice(subagents[0].length) : text;
  const status =
    /^(?:is:(working|waiting|failed|limited|approval|input|ready|muted)|has:(draft|pins)|pr:(open|merged|failing))(?:\s+|$)/i.exec(
      rest,
    );
  if (!subagents && !status) return null;
  return {
    subagents: subagents !== null,
    prefix: [subagents && "is:subagent", status?.[0].trim().toLowerCase()]
      .filter(Boolean)
      .join(" "),
    status: (status?.[1] ?? status?.[2])?.toLowerCase(),
    pr: status?.[3]?.toLowerCase(),
    query: status ? rest.slice(status[0].length) : rest,
  };
}

export function paletteChatStatus(thread: SidebarThreadSummary) {
  const status = resolveChatStatus(thread);
  const waits =
    (status === "working" && turnWait(thread.source) !== null) ||
    // Its subagents go on once their usage limit resets.
    (status === "ready" && hasPausedSubagents(thread.source.pendingBackgroundTasks));
  return waits ? "waiting" : status;
}

/** A PR's relations include archived threads that normal palette search omits. */
export function buildLinkedThreadActionItems(
  input: CommandPaletteLinkedThreads & {
    query: string;
    icon: ReactNode;
    runThread: (thread: Pick<SidebarThreadSummary, "environmentId" | "id">) => Promise<void>;
  },
): CommandPaletteActionItem[] {
  return input.threads.map((thread) => ({
    kind: "action",
    value: `thread:${input.environmentId}:${thread.id}`,
    title: thread.title ? displayThreadTitle(thread.title) : "Untitled chat",
    description: thread.archivedAt === null ? "Linked chat" : "Archived chat",
    searchTerms: [input.query, thread.title],
    icon: input.icon,
    run: () => input.runThread({ environmentId: input.environmentId, id: thread.id }),
  }));
}

export function browseInputEndPaddingClass(input: {
  readonly willCreateProjectPath: boolean;
  readonly hasHighlightedBrowseItem: boolean;
}): string {
  if (input.willCreateProjectPath) {
    return "*:data-[slot=autocomplete-input]:pe-38!";
  }
  if (input.hasHighlightedBrowseItem) {
    return "*:data-[slot=autocomplete-input]:pe-30!";
  }
  return "*:data-[slot=autocomplete-input]:pe-24!";
}

/**
 * The global search overlay hosts three mutually exclusive surfaces: the
 * command palette (⌘K), the project file picker (⌘P), and project content
 * search (⇧⌘F). One reducer owns open/mode state so the surfaces can never
 * stack and re-triggering a mode's shortcut toggles it closed.
 */
export type SearchOverlayMode = "command" | "files" | "content" | "shortcuts";

export type CommandPaletteOpenIntent =
  | { readonly kind: "add-project" | "new-thread-in" | "change-theme" | "pinned-messages" }
  | {
      readonly kind: "search";
      readonly query: string;
      readonly linkedThreads?: CommandPaletteLinkedThreads;
    };

export interface CommandPaletteUiState {
  readonly open: boolean;
  readonly mode: SearchOverlayMode;
  readonly openIntent: CommandPaletteOpenIntent | null;
}

export type CommandPaletteUiAction =
  | { readonly _tag: "SetOpen"; readonly open: boolean }
  | { readonly _tag: "ToggleMode"; readonly mode: SearchOverlayMode }
  | {
      readonly _tag: "OpenSearch";
      readonly query: string;
      readonly linkedThreads?: CommandPaletteLinkedThreads;
    }
  | { readonly _tag: "OpenAddProject" }
  | { readonly _tag: "OpenNewThreadIn" }
  | { readonly _tag: "OpenChangeTheme" }
  | { readonly _tag: "OpenPinnedMessages" }
  | { readonly _tag: "ClearOpenIntent" };

export function reduceCommandPaletteUiState(
  state: CommandPaletteUiState,
  action: CommandPaletteUiAction,
): CommandPaletteUiState {
  switch (action._tag) {
    case "SetOpen":
      return action.open
        ? { open: true, mode: "command", openIntent: state.openIntent }
        : { ...state, open: false, openIntent: null };
    case "ToggleMode":
      return state.open && state.mode === action.mode
        ? { ...state, open: false, openIntent: null }
        : { open: true, mode: action.mode, openIntent: null };
    case "OpenSearch":
      return {
        open: true,
        mode: "command",
        openIntent: {
          kind: "search",
          query: action.query,
          ...(action.linkedThreads ? { linkedThreads: action.linkedThreads } : {}),
        },
      };
    case "OpenAddProject":
      return { open: true, mode: "command", openIntent: { kind: "add-project" } };
    case "OpenNewThreadIn":
      return { open: true, mode: "command", openIntent: { kind: "new-thread-in" } };
    case "OpenPinnedMessages":
      return { open: true, mode: "command", openIntent: { kind: "pinned-messages" } };
    case "OpenChangeTheme":
      return { open: true, mode: "command", openIntent: { kind: "change-theme" } };
    case "ClearOpenIntent":
      return state.openIntent ? { ...state, openIntent: null } : state;
  }
}

export interface CommandPaletteThreadContentMatch {
  readonly about?: boolean;
  readonly literal?: boolean;
  readonly matchStrength?: number;
  readonly closeness?: number;
  readonly activityAt?: string;
  readonly messageCreatedAt?: string | null;
  readonly archived?: boolean;
  readonly source: "user" | "assistant";
  readonly snippet: string;
  readonly query: string;
  readonly messageId?: string | null;
  readonly matchedPullRequest?: string;
  readonly matchedModel?: string;
  readonly matchedHarness?: string;
  readonly titleCorrection?: string;
  readonly movedTo?: EnvironmentThreadSearchMatch["movedTo"];
}

export interface CommandPaletteItem {
  readonly kind: "action" | "submenu";
  readonly value: string;
  readonly searchTerms: ReadonlyArray<string>;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly threadContentMatch?: CommandPaletteThreadContentMatch;
  readonly activityAt?: string;
  readonly presentation?: () => Pick<
    CommandPaletteItem,
    "icon" | "description" | "activityAt" | "titleLeadingContent" | "titleTrailingContent"
  >;
  readonly searchRecency?: number;
  readonly searchAboutTerms?: ReadonlyArray<string>;
  readonly threadSearchKey?: string;
  readonly projectId?: Project["id"];
  /** `threadSearchKey` of the chat this one was before it moved, or became when it did. */
  readonly movedFromKey?: string;
  readonly movedToKey?: string;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  /** Optional content rendered inline before the title text. */
  readonly titleLeadingContent?: ReactNode;
  /** Optional content rendered inline after the title text (before the timestamp). */
  readonly titleTrailingContent?: ReactNode;
  readonly shortcutCommand?: KeybindingCommand;
  /** Sorts after every other match in its group; see `SettingsSearchItem.secondary`. */
  readonly secondary?: boolean;
}

export interface CommandPaletteActionItem extends CommandPaletteItem {
  readonly kind: "action";
  readonly keepOpen?: boolean;
  readonly run: () => Promise<void>;
}

export type CommandPaletteSubmenuItem = CommandPaletteItem & {
  readonly kind: "submenu";
  readonly addonIcon: ReactNode;
  readonly initialQuery?: string;
} & (
    | {
        readonly groups: ReadonlyArray<CommandPaletteGroup>;
        /** Makes a small, stable action submenu searchable directly from the root. */
        readonly searchChildren?: boolean;
      }
    // A long list that isn't searched from the root can wait until the submenu opens.
    | {
        readonly buildGroups: () => ReadonlyArray<CommandPaletteGroup>;
        readonly searchChildren?: false;
      }
  );

export interface CommandPaletteGroup {
  readonly value: string;
  readonly label: string;
  readonly items: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
}

export interface CommandPaletteView {
  readonly addonIcon: ReactNode;
  readonly groups: ReadonlyArray<CommandPaletteGroup>;
  readonly initialQuery?: string;
}

export type CommandPaletteRow =
  | {
      readonly kind: "label";
      readonly key: string;
      readonly label: string;
      readonly first: boolean;
    }
  | {
      readonly kind: "item";
      readonly key: string;
      readonly item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
      /** Position among enabled items, or null for disabled rows the keyboard skips. */
      readonly itemIndex: number | null;
    };

/** Chat IDs can repeat on another computer. Keep the bare ID for search and privacy labels. */
export function paletteItemKey(item: CommandPaletteItem) {
  return item.threadSearchKey ?? item.value;
}

/** Keep the pointed chat at its row. If an earlier chat leaves, fill its hole
 * from the remaining results instead of moving every later chat up. */
export function holdChatRows<T extends CommandPaletteItem>(
  items: readonly T[],
  keys: readonly string[] | undefined,
) {
  if (!keys?.some((key, i) => !items[i] || paletteItemKey(items[i]) !== key)) return items;
  const positions = new Map(keys.slice(0, items.length).map((key, i) => [key, i]));
  const held = new Map<number, T>();
  const rest = items.filter((item) => {
    const index = positions.get(paletteItemKey(item));
    if (index === undefined || held.has(index)) return true;
    held.set(index, item);
    return false;
  });
  let next = 0;
  return items.map((_, i) => held.get(i) ?? rest[next++]!);
}

/**
 * Flattens groups into the rows a virtualized list renders. `itemValues` is the
 * highlightable item order Base UI navigates; `rowIndexByItemIndex` maps a
 * highlight back to its row for scrolling.
 */
export function buildCommandPaletteRows(groups: ReadonlyArray<CommandPaletteGroup>) {
  const rows: CommandPaletteRow[] = [];
  const itemValues: string[] = [];
  const rowIndexByItemIndex: number[] = [];
  for (const group of groups) {
    if (group.label) {
      rows.push({
        kind: "label",
        key: `group:${group.value}`,
        label: group.label,
        first: rows.length === 0,
      });
    }
    for (const item of group.items) {
      const key = paletteItemKey(item);
      const itemIndex = item.disabled ? null : itemValues.length;
      if (itemIndex !== null) {
        itemValues.push(key);
        rowIndexByItemIndex.push(rows.length);
      }
      rows.push({ kind: "item", key: `${group.value}:${key}`, item, itemIndex });
    }
  }
  return { rows, itemValues, rowIndexByItemIndex };
}

/** The enabled item Enter should run for a highlight, whether or not its row is mounted. */
export function findHighlightedCommandPaletteItem(
  groups: ReadonlyArray<CommandPaletteGroup>,
  highlightedItemValue: string | null,
): CommandPaletteActionItem | CommandPaletteSubmenuItem | null {
  if (highlightedItemValue === null) return null;
  for (const group of groups) {
    for (const item of group.items) {
      if (paletteItemKey(item) === highlightedItemValue && !item.disabled) return item;
    }
  }
  return null;
}

export function enumerateCommandPaletteItems(
  items: ReadonlyArray<CommandPaletteActionItem>,
): CommandPaletteActionItem[] {
  return items.map((item, index) => {
    const shortcutCommand = THREAD_JUMP_KEYBINDING_COMMANDS[index];
    if (shortcutCommand) return { ...item, shortcutCommand };

    const { shortcutCommand: _shortcutCommand, ...itemWithoutShortcut } = item;
    return itemWithoutShortcut;
  });
}

export type CommandPaletteMode = "root" | "root-browse" | "submenu" | "submenu-browse";

// A project as the palette shows it. `displayName` is the grouped label (for
// example "owner/repo" when projects are merged across machines). Keep `title`
// as the real project title: the automatic project icon is derived from it, and
// every other surface uses the real title, so overriding it desyncs the icon.
export type CommandPaletteProject = Project & { readonly displayName: string };

export function buildCommandPaletteProjectMetadata(input: {
  readonly projects: ReadonlyArray<Pick<Project, "environmentId" | "title" | "workspaceRoot">>;
  readonly locationByEnvironmentId: ReadonlyMap<EnvironmentId, { readonly label: string }>;
}) {
  const searchTerms: string[] = [];
  const environmentLabels = new Set<string>();

  for (const project of input.projects) {
    const label = input.locationByEnvironmentId.get(project.environmentId)?.label ?? "Remote";
    searchTerms.push(project.title, project.workspaceRoot, label);
    environmentLabels.add(label);
  }

  return { searchTerms, environmentLabels: [...environmentLabels] };
}

export function buildProjectActionItems(input: {
  projects: ReadonlyArray<CommandPaletteProject>;
  valuePrefix: string;
  icon: (project: CommandPaletteProject) => ReactNode;
  runProject: (project: CommandPaletteProject) => Promise<void>;
  searchTerms?: (project: CommandPaletteProject) => ReadonlyArray<string>;
  renderDescription?: (project: CommandPaletteProject) => ReactNode;
  shortcutCommand?: KeybindingCommand;
}): CommandPaletteActionItem[] {
  return input.projects.map((project) => ({
    kind: "action",
    value: `${input.valuePrefix}:${project.environmentId}:${project.id}`,
    projectId: project.id,
    searchTerms: [
      project.displayName,
      project.title,
      project.workspaceRoot,
      ...(input.searchTerms?.(project) ?? []),
    ],
    title: project.displayName,
    description: input.renderDescription?.(project) ?? project.workspaceRoot,
    icon: input.icon(project),
    ...(input.shortcutCommand !== undefined ? { shortcutCommand: input.shortcutCommand } : {}),
    run: async () => {
      await input.runProject(project);
    },
  }));
}

/**
 * The chats offered for a second pane: the most recently used first, and subagents' chats
 * (usually most of them) after the person's own.
 */
export function threadsForSecondPane<
  TThread extends Pick<
    SidebarThreadSummary,
    "archivedAt" | "createdAt" | "deletedAt" | "id" | "lineage"
  > & {
    updatedAt: string;
    latestUserMessageAt?: string | null;
    source: Pick<SidebarThreadSummary["source"], "comparison">;
  },
>(threads: ReadonlyArray<TThread>): TThread[] {
  const isSubagent = (thread: TThread) => thread.lineage.relationshipToParent === "subagent";
  const newestFirst = sortThreads(
    threads.filter(
      (thread) => !thread.archivedAt && !thread.deletedAt && !thread.source.comparison,
    ),
    "updated_at",
  );
  return [
    ...newestFirst.filter((thread) => !isSubagent(thread)),
    ...newestFirst.filter(isSubagent),
  ];
}

export type BuildThreadActionItemsThread = Pick<
  SidebarThreadSummary,
  | "archivedAt"
  | "branch"
  | "createdAt"
  | "environmentId"
  | "id"
  | "modelSelection"
  | "projectId"
  | "runtime"
  | "title"
  | "worktreePath"
> & {
  pullRequests?: SidebarThreadSummary["pullRequests"];
  updatedAt: string;
  latestUserMessageAt?: string | null;
  latestRun?: SidebarThreadSummary["latestRun"];
  unsettledAt?: string | null;
  source?: Pick<SidebarThreadSummary["source"], "movedFrom" | "movedTo">;
};

export function buildThreadActionItems<TThread extends BuildThreadActionItemsThread>(input: {
  threads: ReadonlyArray<TThread>;
  activeThreadId?: Thread["id"];
  projectTitleById: ReadonlyMap<Project["id"], string>;
  sortOrder: SidebarThreadSortOrder;
  icon: ReactNode;
  renderIcon?: (thread: TThread) => ReactNode;
  /** Optional content rendered inline before the title text per-thread. */
  renderLeadingContent?: (thread: TThread) => ReactNode;
  /** Optional content rendered inline after the title text per-thread. */
  renderTrailingContent?: (thread: TThread) => ReactNode;
  /** Optional rich description (e.g. favicon + workspace icons). Falls back to text. */
  renderDescription?: (thread: TThread, meta: { projectTitle: string | undefined }) => ReactNode;
  getContentMatch?: (thread: TThread) => CommandPaletteThreadContentMatch | undefined;
  projectOf?: (thread: TThread) => Parameters<typeof threadSearchContextTerms>[1];
  runThread: (thread: Pick<SidebarThreadSummary, "environmentId" | "id">) => Promise<void>;
  limit?: number;
  deferPresentation?: boolean;
}): CommandPaletteActionItem[] {
  const sortedThreads = sortThreads(
    input.threads.filter((thread) => thread.archivedAt === null),
    input.sortOrder,
  );
  const visibleThreads =
    input.limit === undefined ? sortedThreads : sortedThreads.slice(0, input.limit);

  return visibleThreads.map((thread) => {
    const projectTitle = input.projectTitleById.get(thread.projectId);
    const descriptionParts: string[] = [];

    if (projectTitle) {
      descriptionParts.push(projectTitle);
    }
    if (thread.branch) {
      descriptionParts.push(`#${thread.branch}`);
    }
    if (thread.id === input.activeThreadId) {
      descriptionParts.push("Current chat");
    }

    const contentMatch = input.getContentMatch?.(thread);
    const project = input.projectOf?.(thread);
    const searchAboutTerms = threadSearchContextTerms(thread, project);
    if (!project && projectTitle) searchAboutTerms.push(projectTitle);
    const activityAt = resolveThreadSearchActivityAt(thread) ?? thread.createdAt;
    const presentation = () => {
      const leadingContent = input.renderLeadingContent?.(thread);
      const trailingContent = input.renderTrailingContent?.(thread);
      return {
        icon: input.renderIcon?.(thread) ?? input.icon,
        description: input.renderDescription
          ? input.renderDescription(thread, { projectTitle })
          : descriptionParts.join(` · `),
        activityAt,
        ...(leadingContent ? { titleLeadingContent: leadingContent } : {}),
        ...(trailingContent ? { titleTrailingContent: trailingContent } : {}),
      };
    };

    return Object.assign(
      {
        kind: "action" as const,
        value: `thread:${thread.id}`,
        searchTerms: [
          thread.title,
          ...threadPullRequestSearchTerms(thread),
          projectTitle ?? ``,
          thread.branch ?? ``,
          contentMatch?.snippet ?? ``,
          // Last so pasted IDs never outrank title matches for shared substrings.
          thread.id,
        ],
        title: displayThreadTitle(thread.title),

        activityAt,
        searchRecency: Date.parse(activityAt),
        searchAboutTerms,
        threadSearchKey: threadSearchMatchKey({
          environmentId: thread.environmentId,
          threadId: thread.id,
        }),
        ...(thread.source?.movedFrom
          ? { movedFromKey: threadSearchMatchKey(thread.source.movedFrom) }
          : {}),
        ...(thread.source?.movedTo
          ? { movedToKey: threadSearchMatchKey(thread.source.movedTo) }
          : {}),
        icon: input.icon,
      },
      input.deferPresentation ? { presentation } : presentation(),
      contentMatch ? { threadContentMatch: contentMatch } : {},
      {
        run: async () => {
          await input.runThread(thread);
        },
      },
    );
  });
}

function rankSearchFieldMatch(
  normalizedField: string,
  normalizedQuery: string,
  queryTokens: ReadonlyArray<string>,
): number {
  if (
    normalizedField.length === 0 ||
    !queryTokens.every((token) => normalizedField.includes(token))
  ) {
    return Number.NEGATIVE_INFINITY;
  }
  if (normalizedField === normalizedQuery) {
    return 3;
  }
  if (normalizedField.startsWith(normalizedQuery)) {
    return 2;
  }
  if (normalizedField.includes(normalizedQuery)) {
    return 1;
  }
  return 0;
}

function rankCommandPaletteItemMatch(
  item: CommandPaletteActionItem | CommandPaletteSubmenuItem,
  terms: ReadonlyArray<string>,
  shown: string,
  normalizedQuery: string,
  queryTokens: ReadonlyArray<string>,
): number {
  // The words on an action's row count as much as its first term when they are all typed, and as
  // its second when some are.
  const shownMatch = rankSearchFieldMatch(shown, normalizedQuery, queryTokens);
  const shownRank = shownMatch === 3 ? 1_003 : 900 + shownMatch;

  // Exact IDs and other fields must survive a broad fuzzy search's result cap.
  const exactFieldRank = terms.includes(normalizedQuery) ? 975 : 0;
  for (const [index, field] of terms.entries()) {
    const fieldRank = rankSearchFieldMatch(field, normalizedQuery, queryTokens);
    if (fieldRank !== Number.NEGATIVE_INFINITY) {
      if (index === 0 && item.searchRecency !== undefined) {
        // All non-exact thread title matches share a tier so recency breaks the tie.
        return 1_000 + Number(fieldRank === 3);
      }
      return Math.max(exactFieldRank, shownRank, 1_000 - index * 100 + fieldRank);
    }
  }

  return Math.max(0, shownRank);
}

/** Index the same name the row shows, including in a submenu opened before privacy changed. */
export function privatePaletteTitle(item: CommandPaletteItem) {
  if (/^(thread|open-beside):/.test(item.value) || item.threadSearchKey !== undefined) {
    return privacyLabel(true, "Chat", item.value.replace(/^(?:thread|open-beside:[^:]+):/, ""), "");
  }
  return /^(project|new-thread-in):(?!no-project)/.test(item.value)
    ? privacyLabel(true, "Project", item.projectId ?? item.value, "")
    : null;
}

const itemSearchCache = new WeakMap<
  CommandPaletteItem,
  { fields: string[]; shown: string; haystack: string; title: string; privacy: boolean }
>();

function itemSearchData(item: CommandPaletteItem, privacy: boolean) {
  const cached = itemSearchCache.get(item);
  if (cached?.privacy === privacy) return cached;
  const normalized = item.searchTerms.map(normalizeSearchText);
  const fields = normalized.filter(Boolean);
  // An action's own terms leave out words of its row, such as "Open" in "Open settings". A chat's
  // first term is its title, which the row may show in other words.
  const isChat = item.searchRecency !== undefined || item.threadSearchKey !== undefined;
  const alias = privacy ? privatePaletteTitle(item) : null;
  const shown =
    alias !== null
      ? normalizeSearchText(alias)
      : !isChat && typeof item.title === "string"
        ? normalizeSearchText(item.title)
        : "";
  const data = {
    privacy,
    fields,
    shown,
    haystack: [...fields, shown].join(" "),
    title: normalized[0] ?? "",
  };
  itemSearchCache.set(item, data);
  return data;
}

/** Content search only replaces matching rows, preserving the title index for every other chat. */
export function withThreadContentSearchMatches(
  items: ReadonlyArray<CommandPaletteActionItem>,
  matches: ReadonlyMap<string, CommandPaletteThreadContentMatch>,
): ReadonlyArray<CommandPaletteActionItem> {
  if (matches.size === 0) return items;
  return items.map((item) => {
    const match = item.threadSearchKey ? matches.get(item.threadSearchKey) : undefined;
    return match
      ? {
          ...item,
          searchTerms: [
            ...item.searchTerms.slice(0, -1),
            match.snippet,
            ...item.searchTerms.slice(-1),
          ],
          threadContentMatch: match,
        }
      : item;
  });
}

export function filterCommandPaletteGroups(input: {
  activeGroups: ReadonlyArray<CommandPaletteGroup>;
  query: string;
  privacy?: boolean;
  isInSubmenu: boolean;
  onlyChats?: boolean;
  heldChatKeys?: readonly string[] | undefined;
  projectSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  settingsSearchItems?: ReadonlyArray<CommandPaletteActionItem>;
  threadSearchItems: ReadonlyArray<CommandPaletteActionItem>;
}): CommandPaletteGroup[] {
  const privacy = input.privacy ?? false;
  const isActionsFilter = !input.onlyChats && input.query.startsWith(">");
  const searchQuery = isActionsFilter ? input.query.slice(1) : input.query;
  const normalizedQuery = normalizeSearchText(searchQuery);
  const chatGroup = { value: "threads-search", label: "Chats", items: input.threadSearchItems };

  if (normalizedQuery.length === 0) {
    if (input.onlyChats) {
      return chatGroup.items.length
        ? [{ ...chatGroup, items: holdChatRows(chatGroup.items, input.heldChatKeys) }]
        : [];
    }
    if (isActionsFilter) {
      return input.activeGroups.filter((group) => group.value === "actions");
    }
    const recentValues = new Set(
      input.activeGroups
        .find((group) => group.value === "recent-actions")
        ?.items.map((item) => item.value),
    );
    return input.activeGroups
      .map((group) =>
        group.value === "actions"
          ? { ...group, items: group.items.filter((item) => !recentValues.has(item.value)) }
          : group,
      )
      .filter((group) => group.items.length > 0);
  }
  const queryTokens = normalizedQuery.split(" ");
  const fuzzyQuery = normalizedQuery.replaceAll(" ", "");

  let baseGroups = input.onlyChats ? [] : [...input.activeGroups];
  if (isActionsFilter) {
    baseGroups = baseGroups.filter((group) => group.value === "actions");
  } else if (!input.isInSubmenu) {
    baseGroups = baseGroups.filter(
      (group) => group.value !== "recent-threads" && group.value !== "recent-actions",
    );
  }

  const searchableGroups = [...baseGroups];
  if (!input.isInSubmenu) {
    for (let index = 0; index < searchableGroups.length; index += 1) {
      const group = searchableGroups[index];
      if (group?.value !== "actions") continue;
      const items = group.items.flatMap((item) =>
        item.kind === "submenu" && item.searchChildren
          ? [item, ...item.groups.flatMap((childGroup) => childGroup.items)]
          : [item],
      );
      searchableGroups[index] = { ...group, items };
    }
  }
  if (!input.isInSubmenu && !isActionsFilter) {
    if (!input.onlyChats && input.projectSearchItems.length > 0) {
      searchableGroups.push({
        value: "projects-search",
        label: "Projects",
        items: input.projectSearchItems,
      });
    }
    if (!input.onlyChats && input.settingsSearchItems && input.settingsSearchItems.length > 0) {
      searchableGroups.push({
        value: "settings-search",
        label: "Settings",
        items: input.settingsSearchItems,
      });
    }
    if (input.threadSearchItems.length > 0) {
      searchableGroups.push(chatGroup);
    }
  }

  const results = searchableGroups.flatMap((group) => {
    const isThreadGroup = group.value === "threads-search";
    const recent = groupSearchCache.get(group.items);
    // Workspace matches distinguish spellings that normalizeSearchText folds together.
    const cached = recent?.find(
      (entry) =>
        entry.query === searchQuery &&
        entry.isThreadGroup === isThreadGroup &&
        entry.privacy === privacy,
    );
    let items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
    if (cached) {
      items = cached.items;
    } else {
      const ranked: Array<{
        item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
        index: number;
        rank: number;
        fuzzyScore: number;
        about: boolean;
        literal: boolean;
        matchStrength: number;
        closeness: number;
        activityAt: string | null;
      }> = [];
      const matchesContext = makeThreadSearchContextMatcher(searchQuery);
      // Once a ranked answer includes the exact title, leave any other copies of
      // that title in activity order. Moved chats are paired after ranking.
      const rankedTitle =
        isThreadGroup &&
        group.items.some(
          (item) =>
            item.threadContentMatch?.matchStrength !== undefined &&
            normalizeSearchText(item.threadContentMatch.query) === normalizedQuery &&
            itemSearchData(item, privacy).title === normalizedQuery,
        );
      const titleStrength = isThreadGroup
        ? makeChatTitleStrength(searchQuery, !rankedTitle)
        : undefined;
      for (const [index, item] of group.items.entries()) {
        const data = itemSearchData(item, privacy);
        const contentMatch =
          item.threadContentMatch !== undefined &&
          normalizeSearchText(item.threadContentMatch.query) === normalizedQuery;
        const literalMatch = queryTokens.every((token) => data.haystack.includes(token));
        // Fuzzy matching belongs to chat titles, not IDs, snippets or settings aliases.
        const literalRank = literalMatch
          ? rankCommandPaletteItemMatch(item, data.fields, data.shown, normalizedQuery, queryTokens)
          : Number.NEGATIVE_INFINITY;
        const fuzzyScore =
          literalRank < 950 && item.searchRecency !== undefined && fuzzyQuery.length >= 2
            ? scoreSubsequenceMatch(data.title, fuzzyQuery)
            : null;
        const aliasMatch = isThreadGroup && privacy && matchesContext(data.shown);
        const about =
          isThreadGroup &&
          (aliasMatch ||
            (contentMatch && item.threadContentMatch?.about === true) ||
            (item.searchAboutTerms ?? [item.searchTerms[0] ?? ""]).some(matchesContext));
        if (!literalMatch && !contentMatch && !about && fuzzyScore === null) continue;
        ranked.push({
          item,
          index,
          rank: contentMatch ? Math.max(literalRank, 800) : fuzzyScore === null ? literalRank : 950,
          fuzzyScore: fuzzyScore ?? 0,
          about,
          literal:
            isThreadGroup &&
            (aliasMatch ||
              (contentMatch && item.threadContentMatch?.literal === true) ||
              matchesContext(item.searchTerms[0] ?? "")),
          matchStrength:
            (contentMatch ? item.threadContentMatch?.matchStrength : undefined) ??
            (titleStrength && about
              ? 1 + titleStrength(aliasMatch ? data.shown : (item.searchTerms[0] ?? ""))
              : 0),
          // The typed letters themselves, such as a pasted chat ID, are closer than any meaning.
          closeness: contentMatch ? (item.threadContentMatch?.closeness ?? 0) : 1_000,
          activityAt:
            item.activityAt ??
            item.threadContentMatch?.activityAt ??
            item.threadContentMatch?.messageCreatedAt ??
            null,
        });
      }
      items = ranked
        .sort(
          (left, right) =>
            (isThreadGroup
              ? compareThreadSearchOrder(left, right)
              : Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false)) ||
            right.rank - left.rank ||
            (right.item.searchRecency ?? 0) - (left.item.searchRecency ?? 0) ||
            left.fuzzyScore - right.fuzzyScore ||
            left.index - right.index,
        )
        .map((entry) => entry.item);
      if (isThreadGroup) {
        items = [
          ...placeLiveChatsFirst(items, (item) => ({
            key: item.threadSearchKey ?? item.value,
            movedFrom: item.movedFromKey,
            movedTo:
              item.movedToKey ??
              (item.threadContentMatch?.movedTo &&
                threadSearchMatchKey(item.threadContentMatch.movedTo)),
          })),
        ];
      }

      // React can revisit the visible results while preparing the deferred query.
      // Keep both rankings until a third query or a different group arrives.
      const result = { query: searchQuery, isThreadGroup, privacy, items };
      groupSearchCache.set(group.items, recent?.[0] ? [result, recent[0]] : [result]);
    }

    if (items.length === 0) {
      return [];
    }

    // Keep the pointed chat in reach even if a late page would push it past the cap.
    const ordered = isThreadGroup ? holdChatRows(items, input.heldChatKeys) : items;
    if (group.value === "threads-search" && items.length > THREAD_SEARCH_RESULT_LIMIT) {
      const visible = ordered.slice(0, THREAD_SEARCH_RESULT_LIMIT);
      // A pasted chat ID must still be reachable when a broad match fills the page.
      const directLookup = ordered.find(
        (item, index) =>
          index >= THREAD_SEARCH_RESULT_LIMIT &&
          item.value.startsWith("thread:") &&
          normalizeSearchText(item.value.slice("thread:".length)) === normalizedQuery,
      );
      if (directLookup) visible[visible.length - 1] = directLookup;
      return [
        {
          value: group.value,
          label: `${group.label} · ${THREAD_SEARCH_RESULT_LIMIT} of ${items.length} matches`,
          items: visible,
        },
      ];
    }
    return [{ value: group.value, label: group.label, items: ordered }];
  });

  // Settings list their title and section first, then aliases the row never shows.
  // Keep visible settings matches in place, but let a matching chat lead aliases. Any title
  // counts: a message match that arrives later can become the first chat.
  const chats = results.at(-1);
  const settings = results.at(-2);
  if (
    chats?.value === "threads-search" &&
    settings?.value === "settings-search" &&
    chats.items.some((chat) => {
      const { title } = itemSearchData(chat, privacy);
      return queryTokens.every((word) => title.includes(word));
    }) &&
    !settings.items.some((item) => {
      const visible = itemSearchData(item, privacy).fields.slice(0, 2);
      return queryTokens.every((word) => visible.some((field) => field.includes(word)));
    })
  ) {
    results.splice(-2, 2, chats, settings);
  }
  return results;
}

export function buildBrowseGroups(input: {
  browseEntries: ReadonlyArray<FilesystemBrowseEntry>;
  browseQuery: string;
  canBrowseUp: boolean;
  upIcon: ReactNode;
  directoryIcon: ReactNode;
  browseUp: () => void | Promise<void>;
  browseTo: (name: string) => void | Promise<void>;
}): CommandPaletteGroup[] {
  const items: CommandPaletteActionItem[] = [];

  if (input.canBrowseUp) {
    items.push({
      kind: "action",
      value: "browse:up",
      searchTerms: [input.browseQuery, ".."],
      title: "..",
      icon: input.upIcon,
      keepOpen: true,
      run: async () => {
        await input.browseUp();
      },
    });
  }

  for (const entry of input.browseEntries) {
    items.push({
      kind: "action",
      value: `browse:${entry.fullPath}`,
      searchTerms: [input.browseQuery, entry.fullPath, entry.name],
      title: entry.name,
      icon: input.directoryIcon,
      keepOpen: true,
      run: async () => {
        await input.browseTo(entry.name);
      },
    });
  }

  return [{ value: "directories", label: "Directories", items }];
}

export function filterPinnedBrowseEntries(input: {
  browseEntries: ReadonlyArray<FilesystemBrowseEntry>;
  filterQuery: string;
  pinnedDirectoryName: string;
  caseSensitive: boolean;
}): ReturnType<typeof filterFilesystemBrowseEntries> {
  const namesMatch = (left: string, right: string) =>
    input.caseSensitive ? left === right : left.toLowerCase() === right.toLowerCase();
  const visibleFilterQuery = namesMatch(input.filterQuery, input.pinnedDirectoryName)
    ? ""
    : input.filterQuery;
  const { visibleEntries } = filterFilesystemBrowseEntries(input.browseEntries, visibleFilterQuery);
  const exactEntry =
    input.filterQuery.length > 0
      ? findBrowseEntryNamed(input.browseEntries, input.filterQuery, namesMatch)
      : null;
  return { visibleEntries, exactEntry };
}

export function getCommandPaletteMode(input: {
  currentView: CommandPaletteView | null;
  isBrowsing: boolean;
}): CommandPaletteMode {
  if (input.currentView) {
    return input.isBrowsing ? "submenu-browse" : "submenu";
  }
  return input.isBrowsing ? "root-browse" : "root";
}

export function buildRootGroups(input: {
  actionItems: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
  recentThreadItems: ReadonlyArray<CommandPaletteActionItem>;
  recentActionItems?: ReadonlyArray<CommandPaletteActionItem>;
}): CommandPaletteGroup[] {
  const groups: CommandPaletteGroup[] = [];
  const recentActions = input.recentActionItems ?? [];
  if (recentActions.length > 0) {
    groups.push({ value: "recent-actions", label: "Recent actions", items: recentActions });
  }
  // Keep the full actions group for > search; only hide duplicates at rest.
  if (input.actionItems.length > 0) {
    groups.push({ value: "actions", label: "Actions", items: input.actionItems });
  }
  if (input.recentThreadItems.length > 0) {
    groups.push({
      value: "recent-threads",
      label: "Recent chats",
      items: input.recentThreadItems,
    });
  }
  return groups;
}

export function getCommandPaletteInputPlaceholder(mode: CommandPaletteMode): string {
  switch (mode) {
    case "root":
      return "Search commands, projects, and chats…";
    case "root-browse":
      return "Enter project path (e.g. ~/projects/my-app)";
    case "submenu":
      return "Search…";
    case "submenu-browse":
      return "Enter path (e.g. ~/projects/my-app)";
  }
}

const groupSearchCache = new WeakMap<
  ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>,
  ReadonlyArray<{
    query: string;
    isThreadGroup: boolean;
    privacy: boolean;
    items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
  }>
>();

const itemPresentationCache = new WeakMap<CommandPaletteItem, CommandPaletteItem>();
export function presentCommandPaletteItem<T extends CommandPaletteItem>(item: T): T {
  if (!item.presentation) return item;
  const cached = itemPresentationCache.get(item);
  if (cached) return cached as T;
  const { presentation, ...metadata } = item;
  const presented = { ...metadata, ...presentation() } as T;
  itemPresentationCache.set(item, presented);
  return presented;
}
