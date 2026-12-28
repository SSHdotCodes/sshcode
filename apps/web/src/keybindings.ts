import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type ModelPickerJumpKeybindingCommand,
  type ThreadJumpKeybindingCommand,
} from "@t3tools/contracts";
import {
  createKeybindingShortcutMatcher,
  fixedShortcutKey,
  isMacPlatform,
  matchesKeybindingShortcutModifiers,
  normalizeEventKey,
  physicalLetterFallback,
  resolveEventKeys,
  type ShortcutEventLike,
  type ShortcutModifierStateLike,
} from "@t3tools/shared/keybindings";
import { isElectron } from "./env";
import { projectScriptIdFromCommand } from "./projectScripts";

export type { ShortcutEventLike, ShortcutModifierStateLike } from "@t3tools/shared/keybindings";
export { shortcutKeyFromEvent } from "@t3tools/shared/keybindings";

/** A client-only help chord yields to every configured command. */
export function isKeyboardShortcutsHelpEvent(event: ShortcutEventLike, platform: string): boolean {
  return (
    event.shiftKey &&
    !event.altKey &&
    (isMacPlatform(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    (event.key === "?" ||
      event.key === "/" ||
      // The key it is on in the US layout, unless that types a minus: German zooms out with it.
      (event.code === "Slash" && event.key !== "_" && event.key !== "-"))
  );
}

export interface ShortcutMatchContext {
  terminalFocus: boolean;
  terminalOpen: boolean;
  previewFocus: boolean;
  previewOpen: boolean;
  isWeb: boolean;
  isDesktop: boolean;
  /** A text field, textarea, select or rich-text editor owns the keyboard.
      Optional: only chords that collide with native editing consult it. */
  editableFocus?: boolean;
  [key: string]: boolean;
}

interface ShortcutMatchOptions {
  platform?: string;
  context?: Partial<ShortcutMatchContext>;
}

export interface ShortcutResolveOptions extends ShortcutMatchOptions {
  /** Context that is costly to read; only read once a shortcut matches the key. */
  readContext?: () => Partial<ShortcutMatchContext>;
  /** The commands the caller handles; when no binding for the key is one, context is never read. */
  matchCommand?: (command: KeybindingCommand) => boolean;
}

interface ResolvedShortcutLabelOptions extends ShortcutMatchOptions {
  platform?: string;
}

const TERMINAL_WORD_BACKWARD = "\u001bb";
const TERMINAL_WORD_FORWARD = "\u001bf";
const TERMINAL_LINE_START = "\u0001";
const TERMINAL_LINE_END = "\u0005";
const TERMINAL_DELETE_TO_LINE_START = "\u0015";
function resolvePlatform(options: ShortcutMatchOptions | undefined): string {
  return options?.platform ?? navigator.platform;
}

function resolveContext(options: ShortcutMatchOptions | undefined): ShortcutMatchContext {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
    editableFocus: false,
    ...options?.context,
  };
}

function evaluateWhenNode(node: KeybindingWhenNode, context: ShortcutMatchContext): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Object.hasOwn(context, node.name) && Boolean(context[node.name]);
    case "not":
      return !evaluateWhenNode(node.node, context);
    case "and":
      return evaluateWhenNode(node.left, context) && evaluateWhenNode(node.right, context);
    case "or":
      return evaluateWhenNode(node.left, context) || evaluateWhenNode(node.right, context);
  }
}

function matchesWhenClause(
  whenAst: KeybindingWhenNode | undefined,
  context: ShortcutMatchContext,
): boolean {
  if (!whenAst) return true;
  return evaluateWhenNode(whenAst, context);
}

export function shortcutConflictKey(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const useMetaForMod = isMacPlatform(platform);
  const metaKey = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const ctrlKey = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return [
    shortcut.key,
    metaKey ? "meta" : "",
    ctrlKey ? "ctrl" : "",
    shortcut.shiftKey ? "shift" : "",
    shortcut.altKey ? "alt" : "",
  ].join("|");
}

export function effectiveShortcutsForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut[] {
  // Only bindings for the same key at or after the command's first rule can claim or shadow it.
  let singleKey: string | null = null;
  let boundKeys: Set<string> | null = null;
  let firstCommandIndex = -1;
  for (let index = 0; index < keybindings.length; index += 1) {
    const binding = keybindings[index];
    if (!binding || binding.command !== command) continue;
    if (firstCommandIndex === -1) firstCommandIndex = index;
    const key = binding.shortcut.key;
    if (singleKey === null) {
      singleKey = key;
    } else if (singleKey !== key) {
      boundKeys ??= new Set([singleKey]);
      boundKeys.add(key);
    }
  }
  if (singleKey === null) return [];

  const platform = resolvePlatform(options);
  const context = resolveContext(options);
  const claimedShortcuts = new Set<string>();
  const effective: KeybindingShortcut[] = [];

  for (let index = keybindings.length - 1; index >= firstCommandIndex; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    const key = binding.shortcut.key;
    if (boundKeys === null ? key !== singleKey : !boundKeys.has(key)) continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const conflictKey = shortcutConflictKey(binding.shortcut, platform);
    if (claimedShortcuts.has(conflictKey)) {
      continue;
    }

    claimedShortcuts.add(conflictKey);
    if (binding.command === command) {
      effective.push(binding.shortcut);
    }
  }

  return effective;
}

function findEffectiveShortcutForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut | null {
  return effectiveShortcutsForCommand(keybindings, command, options)[0] ?? null;
}

function matchesCommandShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutResolveOptions,
): boolean {
  return (
    resolveShortcutCommand(event, keybindings, {
      ...options,
      matchCommand: (candidate) => candidate === command,
    }) === command
  );
}

const bindingIndexesByKeyCache = new WeakMap<
  ResolvedKeybindingsConfig,
  ReadonlyMap<string, readonly number[]>
>();

function bindingIndexesByKey(
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyMap<string, readonly number[]> {
  let indexesByKey = bindingIndexesByKeyCache.get(keybindings);
  if (indexesByKey) return indexesByKey;
  const built = new Map<string, number[]>();
  keybindings.forEach((binding, index) => {
    const indexes = built.get(binding.shortcut.key);
    if (indexes) indexes.push(index);
    else built.set(binding.shortcut.key, [index]);
  });
  indexesByKey = built;
  bindingIndexesByKeyCache.set(keybindings, indexesByKey);
  return indexesByKey;
}

export function resolveShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const {
    keys,
    fallbackKey,
    matches: matchesEvent,
  } = createKeybindingShortcutMatcher(event, resolvePlatform(options));
  const indexesByKey = bindingIndexesByKey(keybindings);
  const candidates: number[] = [];
  for (const key of keys) {
    const indexes = indexesByKey.get(key);
    if (indexes) candidates.push(...indexes);
  }
  if (candidates.length === 0) return null;
  const isFallback = (index: number) =>
    fallbackKey !== null && keybindings[index]?.shortcut.key === fallbackKey;
  candidates.sort(
    (left, right) => Number(isFallback(left)) - Number(isFallback(right)) || right - left,
  );
  const matchCommand = options?.matchCommand;
  if (
    matchCommand &&
    !candidates.some((index) => {
      const binding = keybindings[index];
      return (
        binding !== undefined && matchCommand(binding.command) && matchesEvent(binding.shortcut)
      );
    })
  ) {
    return null;
  }
  // Most keydowns match no shortcut, so the when-clause context is only built once one does.
  let context: ShortcutMatchContext | undefined;
  const readContext = () => {
    if (context) return context;
    const extraContext = options?.readContext?.();
    context = resolveContext(
      extraContext ? { ...options, context: { ...options?.context, ...extraContext } } : options,
    );
    // A focused Electron guest can hand a shortcut to any window listener.
    // Even listeners outside the panel must resolve the same preview overrides.
    if (
      "target" in event &&
      typeof HTMLElement !== "undefined" &&
      event.target instanceof HTMLElement &&
      event.target.tagName === "WEBVIEW"
    ) {
      context.previewFocus = context.previewOpen = context.rightPanelOpen = true;
    }
    return context;
  };

  for (const index of candidates) {
    const binding = keybindings[index];
    if (!binding) continue;
    if (!matchesEvent(binding.shortcut)) continue;
    if (!matchesWhenClause(binding.whenAst, readContext())) continue;
    return binding.command;
  }
  return null;
}

const unusedComposerUndos = new WeakSet<object>();

/**
 * For the message box, on a mod+z it has nothing to undo for. Its editor blocks the browser's
 * default for every mod+z, which would otherwise look like a press it had used.
 */
export function markUnusedComposerUndo(event: object): void {
  unusedComposerUndos.add(event);
}

/** Whether something before the window listener already acted on the press. */
export function isShortcutTaken(event: { readonly defaultPrevented: boolean }): boolean {
  return event.defaultPrevented && !unusedComposerUndos.has(event);
}

/**
 * `resolveShortcutCommand` for the window listener, letting the chat actions' undo through from
 * the message box. The editor takes mod+z first while it has something to undo, so a press that
 * is not taken (`isShortcutTaken`) had nothing left to undo there. Archiving the open chat moves
 * to an empty, focused message box, where "Ctrl+Z to undo" has to work.
 */
export function resolveWindowShortcutCommand(
  event: ShortcutEventLike & { readonly target: unknown },
  keybindings: ResolvedKeybindingsConfig,
  options: ShortcutResolveOptions,
): KeybindingCommand | null {
  const command = resolveShortcutCommand(event, keybindings, options);
  if (command !== null) return command;
  const target = event.target as { closest?: (selector: string) => unknown } | null;
  if (!target?.closest?.('[data-testid="composer-editor"]')) return null;
  const outsideEditor = resolveShortcutCommand(event, keybindings, {
    ...options,
    readContext: () => ({ ...options.readContext?.(), editableFocus: false }),
  });
  return outsideEditor === "thread.undo" ? outsideEditor : null;
}

/** App shortcuts use the primary environment; script shortcuts belong to the active project. */
export function resolveChatShortcutCommand(
  event: ShortcutEventLike,
  primaryKeybindings: ResolvedKeybindingsConfig,
  activeKeybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const primaryCommand = resolveShortcutCommand(event, primaryKeybindings, options);
  if (primaryCommand !== null && projectScriptIdFromCommand(primaryCommand) === null) {
    return primaryCommand;
  }

  const activeCommand = resolveShortcutCommand(event, activeKeybindings, options);
  return activeCommand !== null && projectScriptIdFromCommand(activeCommand) !== null
    ? activeCommand
    : null;
}

export function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export function formatShortcutLabel(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const keyLabel = formatShortcutKeyLabel(shortcut.key);
  const useMetaForMod = isMacPlatform(platform);
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;

  if (useMetaForMod) {
    return `${showCtrl ? "\u2303" : ""}${showAlt ? "\u2325" : ""}${showShift ? "\u21e7" : ""}${showMeta ? "\u2318" : ""}${keyLabel}`;
  }

  const parts: string[] = [];
  if (showCtrl) parts.push("Ctrl");
  if (showAlt) parts.push("Alt");
  if (showShift) parts.push("Shift");
  if (showMeta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}

export function shortcutLabelForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand | null,
  options?: string | ResolvedShortcutLabelOptions,
): string | null {
  if (command === null) return null;
  const resolvedOptions =
    typeof options === "string"
      ? ({ platform: options } satisfies ResolvedShortcutLabelOptions)
      : options;
  const platform = resolvePlatform(resolvedOptions);
  const shortcut = findEffectiveShortcutForCommand(keybindings, command, resolvedOptions);
  return shortcut ? formatShortcutLabel(shortcut, platform) : null;
}

export function threadJumpCommandForIndex(index: number): ThreadJumpKeybindingCommand | null {
  return THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function threadJumpIndexFromCommand(command: string): number | null {
  const index = THREAD_JUMP_KEYBINDING_COMMANDS.indexOf(command as ThreadJumpKeybindingCommand);
  return index === -1 ? null : index;
}

export function threadTraversalDirectionFromCommand(
  command: string | null,
): "previous" | "next" | null {
  if (command === "thread.previous") return "previous";
  if (command === "thread.next") return "next";
  return null;
}

/** Whether a key goes to another chat: the next, the one before, or one by its number. */
export function isThreadNavigationShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  const command = resolveShortcutCommand(event, keybindings, options);
  return (
    threadTraversalDirectionFromCommand(command) !== null ||
    threadJumpIndexFromCommand(command ?? "") !== null
  );
}

export function shouldShowThreadJumpHintsForModifiers(
  modifiers: ShortcutModifierStateLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  // Holding Ctrl or Cmd is routine in a shell (Ctrl+C, Cmd+V), so the hints do not flash over it.
  if (resolveContext(options).terminalFocus) {
    return false;
  }

  const platform = resolvePlatform(options);

  for (const command of THREAD_JUMP_KEYBINDING_COMMANDS) {
    const shortcut = findEffectiveShortcutForCommand(keybindings, command, options);
    if (!shortcut) continue;
    if (matchesKeybindingShortcutModifiers(modifiers, shortcut, platform)) {
      return true;
    }
  }

  return false;
}

export function modelPickerJumpCommandForIndex(
  index: number,
): ModelPickerJumpKeybindingCommand | null {
  return MODEL_PICKER_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function modelPickerJumpIndexFromCommand(command: string): number | null {
  const index = MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.indexOf(
    command as ModelPickerJumpKeybindingCommand,
  );
  return index === -1 ? null : index;
}

export function isTerminalToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.toggle", options);
}

export function isTerminalSplitShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.split", options);
}

export function isTerminalSplitVerticalShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.splitVertical", options);
}

export function isTerminalNewShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.new", options);
}

export function isTerminalCloseShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.close", options);
}

export function isDiffToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "diff.toggle", options);
}

export function isOpenFavoriteEditorShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  return (
    event.repeat !== true &&
    matchesCommandShortcut(event, keybindings, "editor.openFavorite", options)
  );
}

/**
 * Whether the keypress should bold text in the rich-text composer: Mod+B
 * without extra modifiers, with text selected. Tiptap binds the same chord, so
 * app shortcuts captured ahead of the editor yield only in that case. With no
 * selection the chord stays with the app (the sidebar toggle by default).
 */
export function isRichTextBoldShortcut(
  event: ShortcutEventLike,
  selection: Pick<Selection, "isCollapsed"> | null,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }
  return (
    selection !== null &&
    !selection.isCollapsed &&
    (resolveEventKeys(event).has("b") || physicalLetterFallback(event) === "b") &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey
  );
}

export function isTerminalClearShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }

  const key = fixedShortcutKey(event);

  if (key === "l" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    return true;
  }

  return (
    isMacPlatform(platform) &&
    key === "k" &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

export function terminalDeleteShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (!isMacPlatform(platform)) {
    return null;
  }

  const key = normalizeEventKey(event.key);
  if (key !== "backspace") {
    return null;
  }

  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    ? TERMINAL_DELETE_TO_LINE_START
    : null;
}

export function terminalNavigationShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (event.shiftKey) return null;

  const key = normalizeEventKey(event.key);
  if (key !== "arrowleft" && key !== "arrowright") {
    return null;
  }

  const moveWord = key === "arrowleft" ? TERMINAL_WORD_BACKWARD : TERMINAL_WORD_FORWARD;
  const moveLine = key === "arrowleft" ? TERMINAL_LINE_START : TERMINAL_LINE_END;

  if (isMacPlatform(platform)) {
    if (event.altKey && !event.metaKey && !event.ctrlKey) {
      return moveWord;
    }
    if (event.metaKey && !event.altKey && !event.ctrlKey) {
      return moveLine;
    }
    return null;
  }

  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    return moveWord;
  }

  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    return moveWord;
  }

  return null;
}
