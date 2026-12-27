import {
  STATIC_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
  type ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingRule,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";

import { formatShortcutKeyLabel, shortcutKeyFromEvent } from "../../keybindings";
import { isMacPlatform } from "../../lib/utils";
import { METRIC_OPTIONS, WINDOW_OPTIONS } from "../usage/usageShortcuts";

// Every usage.* command needs a rank. An unranked one falls back to the
// alphabetical compare, which makes the comparator inconsistent and the order
// depend on the input order.
const usageCommandOrder = new Map<KeybindingCommand, number>(
  [
    "usage.open" as const,
    ...[...METRIC_OPTIONS, ...WINDOW_OPTIONS].map((option) => option.command),
  ].map((command, index) => [command, index]),
);

const firstUsageCommand = METRIC_OPTIONS[0].command;

/**
 * Orders commands by `key`, except Usage page commands, which sort as one
 * block in page order where the first of them would sort. A total order, so
 * adding a binding elsewhere cannot reshuffle the Usage rows.
 */
function compareCommands(
  left: KeybindingCommand,
  right: KeybindingCommand,
  key: (command: KeybindingCommand) => string,
): number {
  const leftRank = usageCommandOrder.get(left);
  const rightRank = usageCommandOrder.get(right);
  if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
  return key(leftRank === undefined ? left : firstUsageCommand).localeCompare(
    key(rightRank === undefined ? right : firstUsageCommand),
  );
}

export type KeybindingSource = "Default" | "Custom" | "Project";

export interface KeybindingRow {
  readonly id: string;
  readonly command: KeybindingCommand;
  readonly key: string;
  readonly when: string;
  readonly source: KeybindingSource;
  readonly defaultKey: string | null;
  readonly defaultWhen: string;
  readonly binding: ResolvedKeybindingRule;
  readonly conflicts: ReadonlyArray<string>;
}

export type WhenVariableOption = string;
export type KeybindingCommandOption = KeybindingCommand;

const CORE_WHEN_VARIABLES = [
  "terminalFocus",
  "terminalOpen",
  "isWeb",
  "isDesktop",
  "true",
  "false",
] as const;

const DEFAULT_WHEN_VARIABLES = new Set<string>(CORE_WHEN_VARIABLES);
for (const binding of DEFAULT_RESOLVED_KEYBINDINGS) {
  collectWhenIdentifiersFromNode(binding.whenAst, DEFAULT_WHEN_VARIABLES);
}

export const DEFAULT_WHEN_VARIABLE =
  [...DEFAULT_WHEN_VARIABLES].find(
    (identifier) => identifier !== "true" && identifier !== "false",
  ) ?? "terminalFocus";
const KNOWN_WHEN_VARIABLES = new Set(DEFAULT_WHEN_VARIABLES);

/**
 * What "Condition" adds before a variable is picked: it changes nothing, whatever it joins. A real
 * variable there would quietly narrow the shortcut, or switch it off beside its own opposite.
 */
export function newWhenCondition(operator: "and" | "or" = "and"): KeybindingWhenNode {
  return { type: "identifier", name: operator === "and" ? "true" : "false" };
}

export function shortcutToKeybindingInput(shortcut: KeybindingShortcut): string {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("mod");
  if (shortcut.metaKey) parts.push("meta");
  if (shortcut.ctrlKey) parts.push("ctrl");
  if (shortcut.altKey) parts.push("alt");
  if (shortcut.shiftKey) parts.push("shift");
  parts.push(shortcut.key === " " ? "space" : shortcut.key === "escape" ? "esc" : shortcut.key);
  return parts.join("+");
}

export function whenAstToExpression(node: KeybindingWhenNode | undefined): string {
  if (!node) return "";
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${wrapWhenExpression(node.node)}`;
    case "and":
      return `${wrapWhenExpression(node.left)} && ${wrapWhenExpression(node.right)}`;
    case "or":
      return `${wrapWhenExpression(node.left)} || ${wrapWhenExpression(node.right)}`;
  }
}

// Only describe complete, known conditions. The editor and saved binding keep the expression.
const WHEN_LABELS = new Map([
  ["", "Always"],
  ["true", "Always"],
  ["false", "Never"],
  ["!terminalFocus", "Outside the terminal"],
  ["terminalFocus", "In the terminal"],
  ["rightPanelOpen && !terminalFocus", "Right panel open, outside the terminal"],
  ["previewFocus", "In the browser panel"],
  ["previewFocus && isDesktop", "Desktop · in the browser panel"],
  ["!terminalFocus && !previewFocus", "Outside the terminal and browser panel"],
  [
    "(!terminalFocus && !previewFocus) && !modelPickerOpen",
    "Model picker closed, outside the terminal and browser panel",
  ],
  ["!terminalFocus && !editableFocus", "Outside the terminal and text fields"],
  ["composerFocus", "In the message box"],
  ["composerFocus && turnRunning", "In the message box while working"],
  ["composerFocus && draftThreadRoute", "In a new chat’s message box"],
  ["composerFocus && !draftThreadRoute", "In an existing chat’s message box"],
  ["!modelPickerOpen && isDesktop", "Desktop · model picker closed"],
  ["modelPickerOpen && isDesktop", "Desktop · model picker open"],
  ["modelPickerOpen", "Model picker open"],
  ["usagePageOpen", "On the Usage page"],
]);

export function whenLabel(expression: string) {
  return WHEN_LABELS.get(expression) ?? expression;
}

export function whenNodeRemoveLabel(node: KeybindingWhenNode, depth: number): string {
  if (depth === 0) return "Clear all conditions";
  if (node.type === "identifier" || (node.type === "not" && node.node.type === "identifier")) {
    return "Remove condition";
  }
  return "Remove group and its conditions";
}

function wrapWhenExpression(node: KeybindingWhenNode): string {
  if (node.type === "identifier" || node.type === "not") return whenAstToExpression(node);
  return `(${whenAstToExpression(node)})`;
}

export function parseWhenExpressionDraft(
  expression: string,
): { ok: true; value: KeybindingWhenNode | undefined } | { ok: false; message: string } {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };

  const ast = parseKeybindingWhenExpression(trimmed);
  if (!ast) {
    return {
      ok: false,
      message: "Use variables with !, &&, ||, and parentheses.",
    };
  }

  return { ok: true, value: ast };
}

function sourceForBinding(binding: ResolvedKeybindingRule): KeybindingSource {
  if (String(binding.command).startsWith("script.")) {
    return "Project";
  }

  const isDefault = DEFAULT_RESOLVED_KEYBINDINGS.some((entry) => isSameBinding(entry, binding));

  return isDefault ? "Default" : "Custom";
}

function isSameBinding(left: ResolvedKeybindingRule, right: ResolvedKeybindingRule): boolean {
  return (
    left.command === right.command &&
    shortcutToKeybindingInput(left.shortcut) === shortcutToKeybindingInput(right.shortcut) &&
    whenAstToExpression(left.whenAst) === whenAstToExpression(right.whenAst)
  );
}

/** Another selected computer may never have had the displayed shortcut. Add it there. */
export function keybindingForOtherComputer(
  input: ServerUpsertKeybindingInput,
  bindings: ResolvedKeybindingsConfig,
): ServerUpsertKeybindingInput {
  const { replace, ...add } = input;
  const previous = replace && compileResolvedKeybindingRule(replace);
  return previous && !bindings.some((entry) => isSameBinding(entry, previous)) ? add : input;
}

/**
 * The default a binding goes back to. A command can have several: one that is still in the list
 * is not what this binding was changed from, and resetting to it would only drop the binding.
 */
function defaultBindingForBinding(
  binding: ResolvedKeybindingRule,
  keybindings: ResolvedKeybindingsConfig,
): ResolvedKeybindingRule | undefined {
  const defaults = DEFAULT_RESOLVED_KEYBINDINGS.filter(
    (entry) => entry.command === binding.command,
  );
  const unchanged = defaults.find((entry) => isSameBinding(entry, binding));
  if (unchanged || defaults.length < 2) return unchanged ?? defaults[0];

  const missing = defaults.filter(
    (entry) => !keybindings.some((other) => isSameBinding(other, entry)),
  );
  const candidates = missing.length > 0 ? missing : defaults;
  const bindingWhen = whenAstToExpression(binding.whenAst);
  return (
    candidates.find((entry) => whenAstToExpression(entry.whenAst) === bindingWhen) ?? candidates[0]
  );
}

function keybindingRowId(command: KeybindingCommand, key: string, when: string): string {
  return `${command}\u0000${key}\u0000${when}`;
}

function conflictsWithWhen(leftWhen: string, rightWhen: string): boolean {
  // An empty condition and "true" are both always active.
  const always = (when: string) => when.length === 0 || when === "true";
  return always(leftWhen) || always(rightWhen) || leftWhen === rightWhen;
}

export function keybindingConflictLabels(
  rows: ReadonlyArray<KeybindingRow>,
  input: { readonly rowId: string; readonly key: string; readonly when: string },
): ReadonlyArray<string> {
  if (input.key.trim().length === 0) return [];
  const conflicts: Array<string> = [];
  for (const candidate of rows) {
    if (
      candidate.id !== input.rowId &&
      candidate.key === input.key &&
      conflictsWithWhen(candidate.when, input.when)
    ) {
      conflicts.push(commandLabel(candidate.command));
    }
  }
  return [...new Set(conflicts)].toSorted();
}

export interface KeybindingGroup {
  readonly id: string;
  readonly title: string;
  readonly rows: ReadonlyArray<KeybindingRow>;
}

/** Page sections in display order; a command joins the first group listing its prefix. */
const KEYBINDING_GROUPS = [
  {
    id: "navigation",
    title: "Navigation",
    prefixes: [
      "notes",
      "sidebar",
      "rightPanel",
      "commandPalette",
      "filePicker",
      "projectSearch",
      "editor",
    ],
  },
  { id: "threads", title: "Chats", prefixes: ["thread", "chat", "pullRequest"] },
  { id: "composer", title: "Composer", prefixes: ["composer", "modelPicker"] },
  { id: "terminal", title: "Terminal", prefixes: ["terminal"] },
  { id: "preview", title: "Preview & diff", prefixes: ["preview", "diff"] },
  { id: "appearance", title: "Appearance", prefixes: ["theme", "appearance", "themeEditor"] },
  { id: "scripts", title: "Project scripts", prefixes: ["script"] },
] as const;
const OTHER_KEYBINDING_GROUP = { id: "other", title: "Other" } as const;

function keybindingGroupFor(command: KeybindingCommand): { id: string; title: string } {
  const prefix = String(command).split(".")[0] ?? "";
  return (
    KEYBINDING_GROUPS.find((group) => (group.prefixes as ReadonlyArray<string>).includes(prefix)) ??
    OTHER_KEYBINDING_GROUP
  );
}

/** Splits sorted rows into the page's sections, dropping sections with no rows. */
export function groupKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
): ReadonlyArray<KeybindingGroup> {
  const rowsByGroup = new Map<string, Array<KeybindingRow>>();
  for (const row of rows) {
    const group = keybindingGroupFor(row.command);
    const bucket = rowsByGroup.get(group.id);
    if (bucket) bucket.push(row);
    else rowsByGroup.set(group.id, [row]);
  }
  return [...KEYBINDING_GROUPS, OTHER_KEYBINDING_GROUP].flatMap((group) => {
    const groupRows = rowsByGroup.get(group.id);
    return groupRows ? [{ id: group.id, title: group.title, rows: groupRows }] : [];
  });
}

const MODIFIER_NAMES: ReadonlyMap<string, string> = new Map([
  ["⌘", "cmd"],
  ["command", "cmd"],
  ["cmd", "cmd"],
  ["meta", "cmd"],
  ["⌃", "ctrl"],
  ["control", "ctrl"],
  ["ctrl", "ctrl"],
  ["⌥", "alt"],
  ["option", "alt"],
  ["opt", "alt"],
  ["alt", "alt"],
  ["⇧", "shift"],
  ["shift", "shift"],
]);

export function isShortcutModifier(word: string): boolean {
  return MODIFIER_NAMES.has(word);
}

/** Finds a shortcut by its keys as people write them: "⌘K", "cmd+k" or "ctrl shift p". */
export function shortcutHasKeys(
  shortcut: KeybindingShortcut,
  query: string,
  platform: string,
): boolean {
  const words = query
    .replace(/[⌘⌃⌥⇧]/g, " $& ")
    .split(/[\s+]+/)
    .filter(Boolean);
  // Without a modifier these are ordinary words, not keys.
  if (!words.some(isShortcutModifier)) return false;
  const keys = new Set([
    shortcutToKeybindingInput({ ...NO_MODIFIERS, key: shortcut.key }),
    ...shortcutKeycaps(shortcut, platform).map((cap) => {
      const name = cap.toLowerCase();
      return MODIFIER_NAMES.get(name) ?? name;
    }),
  ]);
  return words.every((word) => keys.has(MODIFIER_NAMES.get(word) ?? word));
}

const NO_MODIFIERS = {
  modKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
} as const;

export function buildKeybindingRows(
  keybindings: ResolvedKeybindingsConfig,
  query: string,
  platform = navigator.platform,
): ReadonlyArray<KeybindingRow> {
  const normalizedQuery = query.trim().toLowerCase();
  // Counted per binding, not by place in the list: saving one binding moves the
  // others, and a row whose id changes loses the shortcut being edited in it.
  const seen = new Map<string, number>();
  const rows = keybindings.map((binding) => {
    const defaultBinding = defaultBindingForBinding(binding, keybindings);
    const key = shortcutToKeybindingInput(binding.shortcut);
    const when = whenAstToExpression(binding.whenAst);
    const rowId = keybindingRowId(binding.command, key, when);
    const occurrence = seen.get(rowId) ?? 0;
    seen.set(rowId, occurrence + 1);
    return {
      id: `${rowId}\u0000${occurrence}`,
      command: binding.command,
      key,
      when,
      source: sourceForBinding(binding),
      defaultKey: defaultBinding ? shortcutToKeybindingInput(defaultBinding.shortcut) : null,
      defaultWhen: whenAstToExpression(defaultBinding?.whenAst),
      binding,
      conflicts: [],
    } satisfies KeybindingRow;
  });

  const rowsWithConflicts = rows.map((row) => {
    const conflicts = keybindingConflictLabels(rows, {
      rowId: row.id,
      key: row.key,
      when: row.when,
    });
    return conflicts.length > 0
      ? Object.assign({}, row, { conflicts: [...new Set(conflicts)].toSorted() })
      : row;
  });

  rowsWithConflicts.sort((left, right) => {
    const commandCompare = compareCommands(left.command, right.command, (command) => command);
    if (commandCompare !== 0) return commandCompare;
    return left.key.localeCompare(right.key);
  });

  if (normalizedQuery.length === 0) {
    return rowsWithConflicts;
  }

  return rowsWithConflicts.filter((row) => {
    return (
      row.command.toLowerCase().includes(normalizedQuery) ||
      commandLabel(row.command).toLowerCase().includes(normalizedQuery) ||
      // Labels say "chat"; people who learned "thread" still find them.
      commandLabel(row.command)
        .toLowerCase()
        .replaceAll("chat", "thread")
        .includes(normalizedQuery) ||
      row.key.toLowerCase().includes(normalizedQuery) ||
      shortcutHasKeys(row.binding.shortcut, normalizedQuery, platform) ||
      row.when.toLowerCase().includes(normalizedQuery) ||
      whenLabel(row.when).toLowerCase().includes(normalizedQuery) ||
      row.source.toLowerCase().includes(normalizedQuery)
    );
  });
}

function collectWhenIdentifiersFromNode(
  node: KeybindingWhenNode | undefined,
  identifiers: Set<string>,
): void {
  if (!node) return;
  switch (node.type) {
    case "identifier":
      identifiers.add(node.name);
      return;
    case "not":
      collectWhenIdentifiersFromNode(node.node, identifiers);
      return;
    case "and":
    case "or":
      collectWhenIdentifiersFromNode(node.left, identifiers);
      collectWhenIdentifiersFromNode(node.right, identifiers);
      return;
  }
}

export function isKnownWhenVariable(identifier: string): boolean {
  return KNOWN_WHEN_VARIABLES.has(identifier);
}

export function unknownWhenVariables(node: KeybindingWhenNode | undefined): ReadonlyArray<string> {
  const identifiers = new Set<string>();
  collectWhenIdentifiersFromNode(node, identifiers);
  return [...identifiers].filter((identifier) => !isKnownWhenVariable(identifier)).toSorted();
}

export function buildWhenVariableOptions(): ReadonlyArray<WhenVariableOption> {
  return [...KNOWN_WHEN_VARIABLES].toSorted((left, right) => {
    const leftCoreIndex = CORE_WHEN_VARIABLES.indexOf(left as (typeof CORE_WHEN_VARIABLES)[number]);
    const rightCoreIndex = CORE_WHEN_VARIABLES.indexOf(
      right as (typeof CORE_WHEN_VARIABLES)[number],
    );
    if (leftCoreIndex !== -1 || rightCoreIndex !== -1) {
      return (
        (leftCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : leftCoreIndex) -
        (rightCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : rightCoreIndex)
      );
    }
    return left.localeCompare(right);
  });
}

export function buildKeybindingCommandOptions(
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyArray<KeybindingCommandOption> {
  const commands = new Set<KeybindingCommand>(STATIC_KEYBINDING_COMMANDS);
  for (const binding of keybindings) {
    commands.add(binding.command);
  }
  return [...commands].toSorted((left, right) => compareCommands(left, right, commandLabel));
}

export function commandLabel(command: KeybindingCommand): string {
  if (command === "thread.nextUnread") return "Chat: Next Needing You or Unread";
  if (command === "thread.previousUnread") return "Chat: Previous Needing You or Unread";
  if (command === "composer.sendAlternate") return "Composer: Opposite Queue or Steer Action";
  if (command === "composer.sendBackground") return "Composer: Start in Background";
  if (command === "composer.sendAndNewThread") return "Composer: Send and Start New Chat";
  if (command === "thread.steerQueuedMessage") return "Queue: Send First Queued Message as Steer";
  if (command === "thread.editQueuedMessage") return "Queue: Edit Last Queued Message";
  if (command === "thread.copyReference") return "Pull Request: Copy Link or Chat ID";
  const usageMetric = METRIC_OPTIONS.find((option) => option.command === command);
  if (usageMetric) return `Usage: ${usageMetric.label}`;
  const usagePeriod = WINDOW_OPTIONS.find((option) => option.command === command);
  if (usagePeriod) return `Usage: Period: ${usagePeriod.label}`;
  if (command === "view.reopenClosed") return "Reopen Closed Tab";
  if (command === "preview.focusUrl") return "Preview: Focus URL";
  const raw = String(command);
  if (raw.startsWith("script.") && raw.endsWith(".run")) {
    return `Run Script: ${titleCaseCommandSegment(raw.slice("script.".length, -".run".length))}`;
  }
  const [area = "", ...rest] = raw.split(".");
  return [
    COMMAND_AREA_LABELS[area] ?? titleCaseCommandSegment(area),
    ...rest.map(titleCaseCommandSegment),
  ].join(": ");
}

// Command ids keep the code's "thread"; the app calls them chats everywhere a user reads.
const COMMAND_AREA_LABELS: Readonly<Record<string, string>> = {
  thread: "Chat",
  threadPanel: "Chat Details",
};

function titleCaseCommandSegment(segment: string): string {
  const words: Array<string> = [];
  for (const part of segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[-_\s]+/)) {
    if (part.length > 0) {
      words.push(part.slice(0, 1).toUpperCase() + part.slice(1));
    }
  }
  return words.join(" ");
}

function normalizeShortcutKeyToken(key: string): string | null {
  const normalized = key.toLowerCase();
  if (
    normalized === "meta" ||
    normalized === "control" ||
    normalized === "ctrl" ||
    normalized === "shift" ||
    normalized === "alt" ||
    normalized === "option"
  ) {
    return null;
  }
  if (normalized === " ") return "space";
  if (normalized === "escape") return "esc";
  if (normalized === "arrowup") return "arrowup";
  if (normalized === "arrowdown") return "arrowdown";
  if (normalized === "arrowleft") return "arrowleft";
  if (normalized === "arrowright") return "arrowright";
  if (normalized.length === 1) return normalized;
  if (/^f\d{1,2}$/.test(normalized)) return normalized;
  if (normalized === "enter" || normalized === "tab" || normalized === "backspace") {
    return normalized;
  }
  if (normalized === "delete" || normalized === "home" || normalized === "end") {
    return normalized;
  }
  if (normalized === "pageup" || normalized === "pagedown") return normalized;
  return null;
}

/**
 * One keycap per part of a shortcut, in the same order as the app's other
 * shortcut labels (⌃⌥⇧⌘ on macOS, Ctrl+Alt+Shift+Meta elsewhere).
 */
export function shortcutKeycaps(shortcut: KeybindingShortcut, platform: string): string[] {
  const mac = isMacPlatform(platform);
  const caps: string[] = [];
  if (shortcut.ctrlKey || (shortcut.modKey && !mac)) caps.push(mac ? "\u2303" : "Ctrl");
  if (shortcut.altKey) caps.push(mac ? "\u2325" : "Alt");
  if (shortcut.shiftKey) caps.push(mac ? "\u21e7" : "Shift");
  if (shortcut.metaKey || (shortcut.modKey && mac)) caps.push(mac ? "\u2318" : "Meta");
  caps.push(formatShortcutKeyLabel(shortcut.key));
  return caps;
}

// macOS US layout Option+letter glyphs (Option+P types "π"). Dead keys (E, I, N, U) are absent.
const US_MAC_OPTION_GLYPH_LETTERS: ReadonlyMap<string, string> = new Map([
  ["å", "a"],
  ["∫", "b"],
  ["ç", "c"],
  ["∂", "d"],
  ["ƒ", "f"],
  ["©", "g"],
  ["˙", "h"],
  ["∆", "j"],
  ["˚", "k"],
  ["¬", "l"],
  ["µ", "m"],
  ["ø", "o"],
  ["π", "p"],
  ["œ", "q"],
  ["®", "r"],
  ["ß", "s"],
  ["†", "t"],
  ["√", "v"],
  ["∑", "w"],
  ["≈", "x"],
  ["¥", "y"],
  ["Ω", "z"],
]);

/** Turns a keydown into a binding such as `mod+shift+k` or `tab`. Null for modifier-only presses. */
export function keybindingFromKeyboardEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  platform: string,
): string | null {
  const mac = isMacPlatform(platform);
  const optionLetter = mac && event.altKey ? US_MAC_OPTION_GLYPH_LETTERS.get(event.key) : undefined;
  const key =
    optionLetter && event.code === `Key${optionLetter.toUpperCase()}`
      ? optionLetter
      : shortcutKeyFromEvent(event);
  const keyToken = normalizeShortcutKeyToken(key);
  if (!keyToken) return null;

  const parts: string[] = [];
  if (mac) {
    if (event.metaKey) parts.push("mod");
    if (event.ctrlKey) parts.push("ctrl");
  } else {
    if (event.ctrlKey) parts.push("mod");
    if (event.metaKey) parts.push("meta");
  }
  if (event.altKey) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  parts.push(keyToken);
  return parts.join("+");
}
