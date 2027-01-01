import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  type TerminalOutputCursor,
  type TerminalOutputUpdate,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import {
  Plus,
  Square,
  SquareSplitHorizontal,
  SquareSplitVertical,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import {
  AuthFilesystemReadScope,
  AuthPreviewOperateScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type ContextMenuItem,
  type ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import { lacksStartOfFullScreen } from "@t3tools/shared/terminalModes";
import * as Schema from "effect/Schema";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { Button } from "~/components/ui/button";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { readTextFromClipboard, writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn, isMacPlatform } from "~/lib/utils";
import { downloadBlob } from "~/lib/environmentDownload";
import {
  normalizeTerminalContextText,
  type TerminalContextSelection,
  type TerminalChatInput,
} from "~/lib/terminalContext";
import {
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import {
  GhosttyTerminalSurface,
  type GhosttyTerminalSurfaceOptions,
} from "~/terminal/ghostty/surface";
export { prepareGhosttyTerminal } from "~/terminal/ghostty/surface";
import { type GhosttyColor, type GhosttyTheme } from "~/terminal/ghostty/core";
import {
  PreferredEditorUnavailableError,
  RemoteEditorOpenError,
  useOpenInPreferredEditor,
} from "../editorPreferences";
import { resolvePathLinkTarget, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { useRightPanelStore } from "../rightPanelStore";
import { isTerminalUrl } from "../terminal-links";
import { isElectron } from "../env";
import {
  isDiffToggleShortcut,
  isTerminalClearShortcut,
  isTerminalNewShortcut,
  isTerminalSplitShortcut,
  isTerminalSplitVerticalShortcut,
  isTerminalToggleShortcut,
  isThreadNavigationShortcut,
  resolveShortcutCommand,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
} from "../keybindings";
import {
  DEFAULT_THREAD_TERMINAL_HEIGHT,
  MAX_TERMINALS_PER_GROUP,
  type ThreadTerminalGroup,
} from "../types";
import { readLocalApi } from "~/localApi";
import { confirmTerminalClose } from "~/lib/terminalCloseConfirm";
import { useClientSettings } from "../hooks/useSettings";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useAttachedTerminalSession } from "../state/terminalSessions";
import { serverEnvironment } from "../state/server";
import { previewEnvironment } from "../state/preview";
import { readEnvironmentScope } from "../state/session";
import { terminalEnvironment } from "../state/terminal";
import { useEnvironmentScope } from "../state/session";
import { openTerminalLinkInPreview } from "./preview/openTerminalLinkInPreview";
import { isUnanswered, isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { useAtomCommand } from "../state/use-atom-command";
import { preventTerminalCloseShortcut } from "../lib/terminalCloseShortcut";
import {
  resolveTerminalFontPreference,
  resolveTerminalFontSizePreference,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
} from "../appearanceFonts";
import { observeResize } from "~/lib/observeResize";

const isPreferredEditorUnavailable = Schema.is(PreferredEditorUnavailableError);
const isRemoteEditorOpenError = Schema.is(RemoteEditorOpenError);

const MIN_DRAWER_HEIGHT = 180;
const COMPACT_MIN_DRAWER_HEIGHT = 96;
/** Keeps the chat header and composer visible above the terminal in short or stacked panes. */
const MIN_CHAT_ABOVE_DRAWER = 240;
/**
 * A short pane, such as a window at 200% zoom, keeps a few lines of the chat too, and its
 * terminal can be dragged smaller for more of them. A tall one leaves that to the person.
 */
const CHAT_LINES_HEIGHT = 100;
const SHORT_PANE_HEIGHT = 600;
const TALL_PANE_HEIGHT = 800;
const MAX_DRAWER_HEIGHT_RATIO = 0.75;
/** Long enough for a program to notice; two sizes at once look to it like none. */
const SMALLER_SIZE_MS = 100;

export interface DrawerHeightBounds {
  readonly minHeight: number;
  readonly maxHeight: number;
}

export function resolveDrawerHeightBounds(containerHeight?: number): DrawerHeightBounds {
  const available =
    typeof containerHeight === "number" && Number.isFinite(containerHeight) && containerHeight > 0
      ? Math.floor(containerHeight)
      : typeof window !== "undefined" &&
          Number.isFinite(window.innerHeight) &&
          window.innerHeight > 0
        ? Math.floor(window.innerHeight)
        : null;
  if (available === null) {
    return { minHeight: MIN_DRAWER_HEIGHT, maxHeight: DEFAULT_THREAD_TERMINAL_HEIGHT * 2 };
  }
  const shortness = (TALL_PANE_HEIGHT - available) / (TALL_PANE_HEIGHT - SHORT_PANE_HEIGHT);
  const chatLines = Math.round(CHAT_LINES_HEIGHT * Math.min(1, Math.max(0, shortness)));
  const maxHeight = Math.max(
    COMPACT_MIN_DRAWER_HEIGHT,
    Math.min(
      Math.floor(available * MAX_DRAWER_HEIGHT_RATIO),
      available - MIN_CHAT_ABOVE_DRAWER - chatLines,
    ),
  );
  const minHeight = available < TALL_PANE_HEIGHT ? COMPACT_MIN_DRAWER_HEIGHT : MIN_DRAWER_HEIGHT;
  return {
    minHeight: Math.min(minHeight, maxHeight),
    maxHeight,
  };
}

export function clampDrawerHeight(
  height: number,
  bounds: DrawerHeightBounds = resolveDrawerHeightBounds(),
): number {
  const safeHeight = Number.isFinite(height) ? height : DEFAULT_THREAD_TERMINAL_HEIGHT;
  return Math.min(Math.max(Math.round(safeHeight), bounds.minHeight), bounds.maxHeight);
}

function findDrawerHostElement(drawer: HTMLElement | null): HTMLElement | null {
  // PersistentThreadTerminalDrawer wraps the aside in two animation wrappers inside
  // the owning chat pane's vertical flex column.
  return drawer?.parentElement?.parentElement?.parentElement ?? null;
}

function measureDrawerHostHeight(drawer: HTMLElement | null): number | undefined {
  const height = findDrawerHostElement(drawer)?.getBoundingClientRect().height;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
}

function writeSystemMessage(terminal: GhosttyTerminalSurface, message: string): void {
  terminal.write(`\r\n[terminal] ${message}\r\n`);
}

export function writeTerminalOutputUpdate(
  terminal: Pick<GhosttyTerminalSurface, "resetAndWrite" | "write">,
  update: TerminalOutputUpdate,
): void {
  if (update.type === "reset") {
    terminal.resetAndWrite(update.data);
  } else if (update.type === "append") {
    terminal.write(update.data);
  }
}

export function terminalPromptNavigationData(
  terminal: Pick<GhosttyTerminalSurface, "isAlternateScreen">,
  event: KeyboardEvent,
  platform?: string,
): string | null {
  return terminal.isAlternateScreen() ? null : terminalNavigationShortcutData(event, platform);
}

export function synchronizeTerminalOutput(
  terminal: Pick<GhosttyTerminalSurface, "resetAndWrite" | "write" | "clearSelection">,
  session: Pick<TerminalSessionState, "output" | "version">,
  cursor: TerminalOutputCursor,
  onDrawnAnew?: (output: string) => void,
): TerminalOutputCursor {
  if (session.version === 0) return cursor;
  const update = readTerminalOutputUpdate(session.output, cursor);
  writeTerminalOutputUpdate(terminal, update);
  // Marked words move along with new output; only a terminal drawn anew loses them.
  if (update.type === "reset") {
    terminal.clearSelection();
    onDrawnAnew?.(update.data);
  }
  return update.cursor;
}

function parseTerminalColor(value: string, fallback: GhosttyColor): GhosttyColor {
  if (typeof document === "undefined") return fallback;

  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;

  context.clearRect(0, 0, 1, 1);
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  if (alpha === 0) return fallback;

  return {
    r: red ?? fallback.r,
    g: green ?? fallback.g,
    b: blue ?? fallback.b,
  };
}

function hexToGhosttyColor(hex: string): GhosttyColor {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

// VS Code's default ANSI colors.
const TERMINAL_PALETTES = {
  light: [
    "#000000",
    "#cd3131",
    "#107c10",
    "#949800",
    "#0451a5",
    "#bc05bc",
    "#0598bc",
    "#555555",
    "#666666",
    "#cd3131",
    "#14ce14",
    "#b5ba00",
    "#0451a5",
    "#bc05bc",
    "#0598bc",
    "#a5a5a5",
  ].map(hexToGhosttyColor),
  dark: [
    "#000000",
    "#cd3131",
    "#0dbc79",
    "#e5e510",
    "#2472c8",
    "#bc3fbc",
    "#11a8cd",
    "#e5e5e5",
    "#666666",
    "#f14c4c",
    "#23d18b",
    "#f5f543",
    "#3b8eea",
    "#d670d6",
    "#29b8db",
    "#e5e5e5",
  ].map(hexToGhosttyColor),
};

function runtimeEnvSignature(runtimeEnv: Record<string, string> | undefined): string {
  if (!runtimeEnv) return "";
  return JSON.stringify(
    Object.entries(runtimeEnv)
      .filter(([key, value]) => key.length > 0 && typeof value === "string")
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)),
  );
}

function normalizeComputedColor(value: string | null | undefined, fallback: string): string {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return fallback;
  }
  return value ?? fallback;
}

function readThemeColor(styles: CSSStyleDeclaration, variable: string, fallback: string): string {
  return normalizeComputedColor(styles.getPropertyValue(variable), fallback);
}

/** The surface treats an omitted family or size as "use the built-in default". */
function terminalFontOptions(family: string, size: number): { family?: string; size: number } {
  const trimmed = family.trim();
  return trimmed.length > 0 ? { family: trimmed, size } : { size };
}

export function terminalThemeFromApp(mountElement?: HTMLElement | null): GhosttyTheme {
  const drawerSurface =
    mountElement?.closest("[data-thread-terminal-drawer]") ??
    document.querySelector("[data-thread-terminal-drawer]") ??
    document.body;
  const drawerStyles = getComputedStyle(drawerSurface);
  const themeStyles = mountElement ? getComputedStyle(mountElement) : drawerStyles;
  const colorScheme = themeStyles.colorScheme;
  const isDark =
    colorScheme === "dark"
      ? true
      : colorScheme === "light"
        ? false
        : document.documentElement.classList.contains("dark");
  const fallbackBackground = isDark ? "rgb(14, 18, 24)" : "rgb(255, 255, 255)";
  const fallbackForeground = isDark ? "rgb(237, 241, 247)" : "rgb(28, 33, 41)";
  const bodyStyles = getComputedStyle(document.body);
  const rootThemeStyles = getComputedStyle(document.documentElement);
  const background = normalizeComputedColor(
    drawerStyles.backgroundColor,
    normalizeComputedColor(bodyStyles.backgroundColor, fallbackBackground),
  );
  const foreground = normalizeComputedColor(
    drawerStyles.color,
    normalizeComputedColor(bodyStyles.color, fallbackForeground),
  );
  const terminalBackground = readThemeColor(
    themeStyles,
    "--terminal-background",
    readThemeColor(rootThemeStyles, "--terminal-background", background),
  );
  const terminalForeground = readThemeColor(
    themeStyles,
    "--terminal-foreground",
    readThemeColor(rootThemeStyles, "--terminal-foreground", foreground),
  );
  const terminalCursor = readThemeColor(
    themeStyles,
    "--terminal-cursor",
    isDark ? "rgb(180, 203, 255)" : "rgb(38, 56, 78)",
  );
  const terminalSelection = readThemeColor(
    themeStyles,
    "--terminal-selection-background",
    isDark ? "rgba(180, 203, 255, 0.25)" : "rgba(37, 63, 99, 0.2)",
  );
  return {
    background: parseTerminalColor(
      terminalBackground,
      isDark ? { r: 14, g: 18, b: 24 } : { r: 255, g: 255, b: 255 },
    ),
    foreground: parseTerminalColor(
      terminalForeground,
      isDark ? { r: 237, g: 241, b: 247 } : { r: 28, g: 33, b: 41 },
    ),
    cursor: parseTerminalColor(
      terminalCursor,
      isDark ? { r: 180, g: 203, b: 255 } : { r: 38, g: 56, b: 78 },
    ),
    palette: TERMINAL_PALETTES[isDark ? "dark" : "light"],
    selectionBackground: terminalSelection,
  };
}

export function terminalSelectionLineRange(position: {
  start: { y: number };
  end: { y: number };
}): { lineStart: number; lineEnd: number } {
  const lineStart = position.start.y + 1;
  return {
    lineStart,
    lineEnd: Math.max(lineStart, position.end.y + 1),
  };
}

export type TerminalContextMenuAction =
  | "add-to-chat"
  | "copy"
  | "paste"
  | "select-all"
  | "save-history"
  | "attach-history"
  | "scroll-to-bottom";

/** Post-selection popup: available selection actions, always enabled. */
export function terminalSelectionMenuItems(options?: {
  canAddToChat?: boolean;
}): ContextMenuItem<"add-to-chat" | "copy">[] {
  return [
    ...(options?.canAddToChat === false
      ? []
      : ([{ id: "add-to-chat", label: "Add to chat" }] satisfies ContextMenuItem<"add-to-chat">[])),
    { id: "copy", label: "Copy" },
  ];
}

/**
 * Right-click menu for selection, clipboard, and local scrollback actions.
 * Paste is always offered: the browser
 * (and Electron's default editing menu) can only paste into an editable
 * element, so a canvas terminal never gets a usable entry from them.
 */
export function terminalContextMenuItems(options: {
  hasSelection: boolean;
  hasLine?: boolean;
  canSaveHistory?: boolean;
  canAttachHistory?: boolean;
  canAddToChat?: boolean;
  readOnly?: boolean;
}): ContextMenuItem<TerminalContextMenuAction>[] {
  const { hasSelection, canAddToChat = true } = options;
  return [
    ...terminalSelectionMenuItems({ canAddToChat }).map((item) =>
      item.id === "add-to-chat" && !hasSelection && options.hasLine
        ? { ...item, label: "Add line to chat", disabled: false }
        : { ...item, disabled: !hasSelection },
    ),
    { id: "paste", label: "Paste", ...(options.readOnly ? { disabled: true } : {}) },
    { id: "select-all", label: "Select all" },
    { id: "scroll-to-bottom", label: "Jump to latest" },
    ...(options.canSaveHistory
      ? [{ id: "save-history" as const, label: "Save history as text" }]
      : []),
    ...(canAddToChat && options.canAttachHistory
      ? [{ id: "attach-history" as const, label: "Attach history to chat" }]
      : []),
  ];
}

/**
 * An empty selection change may only cancel a selection-action flow that is
 * still current: a pending popup timer, or an open popup whose request id has
 * not been superseded. A popup already superseded by a right-click keeps its
 * menu promise unsettled for a moment; treating it as active would cancel the
 * newer context-menu flow instead.
 */
export function shouldClearTerminalSelectionAction(options: {
  actionPending: boolean;
  openMenuRequestId: number | null;
  currentRequestId: number;
}): boolean {
  return options.actionPending || options.openMenuRequestId === options.currentRequestId;
}

export function shouldHandleTerminalExit(
  current: TerminalSessionState["status"],
  synchronized: TerminalSessionState["status"],
  alreadyHandled: boolean,
  version: number,
): boolean {
  return (
    version > 0 &&
    (current === "closed" || current === "exited") &&
    current !== synchronized &&
    !alreadyHandled
  );
}

export interface TerminalSessionEnd {
  readonly status: "closed" | "exited";
  readonly shellId: string | undefined;
}

interface TerminalViewportProps {
  advancedTypography: boolean;
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  terminalId: string;
  terminalLabel: string;
  cwd: string;
  workspaceRoot?: string | undefined;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  providerInstanceId?: ProviderInstanceId;
  onSessionExited: (end: TerminalSessionEnd) => void;
  onAddTerminalContext?: (selection: TerminalChatInput) => void;
  focusRequestId: number;
  autoFocus: boolean;
  visible: boolean;
  resizeEpoch: number;
  drawerHeight: number;
  keybindings: ResolvedKeybindingsConfig;
}

interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly runtimeEnv?: Record<string, string>;
}

export function TerminalViewport({
  advancedTypography,
  threadRef,
  threadId,
  terminalId,
  terminalLabel,
  cwd,
  workspaceRoot,
  worktreePath,
  runtimeEnv,
  providerInstanceId,
  onSessionExited,
  onAddTerminalContext,
  focusRequestId,
  autoFocus,
  visible,
  resizeEpoch,
  drawerHeight,
  keybindings,
}: TerminalViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<GhosttyTerminalSurface | null>(null);
  const visibleRef = useRef(visible);
  const environmentId = threadRef.environmentId;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const hasTerminalWriteAccess = useEffectEvent(() =>
    readEnvironmentScope(environmentId, AuthTerminalOperateScope),
  );
  const canOpenHostEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canActivateTerminalLink = useEffectEvent(
    (text: string) =>
      isTerminalUrl(text) || readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    environmentId,
    serverConfig?.availableEditors ?? [],
  );
  const openTerminalPath = useEffectEvent((target: string) => openInPreferredEditor(target));
  const showTerminalFile = useEffectEvent((target: string) => {
    const { path, line } = splitFilePathPosition(target);
    if (!isAbsolutePath(path) || !readEnvironmentScope(environmentId, AuthFilesystemReadScope)) {
      return false;
    }
    // A terminal can start in a subfolder or outside this chat's checkout.
    useRightPanelStore
      .getState()
      .openFile(threadRef, workspaceRelativeFilePath(path, workspaceRoot) ?? path, line);
    return true;
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const runTerminalWrite = useAtomCommand(terminalEnvironment.write, {
    reportFailure: false,
  });
  const runTerminalResize = useAtomCommand(terminalEnvironment.resize, {
    reportFailure: false,
  });
  const selectionActionRequestIdRef = useRef(0);
  // Holds the request id of the selection popup currently on screen, so a
  // popup that was superseded (but whose menu promise has not settled yet)
  // cannot be mistaken for the active flow.
  const openSelectionMenuRequestIdRef = useRef<number | null>(null);
  const keybindingsRef = useRef(keybindings);
  const runtimeEnvKey = useMemo(() => runtimeEnvSignature(runtimeEnv), [runtimeEnv]);
  const handleAddTerminalContext = useEffectEvent((selection: TerminalChatInput) => {
    onAddTerminalContext?.(selection);
  });
  const canAddSelectionToChat = useEffectEvent(() => onAddTerminalContext !== undefined);
  const historyActions = useEffectEvent(() => {
    const allowed =
      readEnvironmentScope(environmentId, AuthTerminalReadScope) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    return {
      canSaveHistory: allowed && serverConfig?.saveFiles === true,
      canAttachHistory:
        allowed &&
        onAddTerminalContext !== undefined &&
        Boolean(serverConfig?.environment.capabilities.fileAttachments),
    };
  });
  const readTerminalLabel = useEffectEvent(() => terminalLabel);
  const terminalFontFamily = useClientSettings((settings) =>
    resolveTerminalFontPreference({
      advanced: advancedTypography,
      code: settings.fontFamilyCode,
      terminal: settings.fontFamilyTerminal,
    }),
  );
  const terminalFontSize = useClientSettings((settings) =>
    resolveTerminalFontSizePreference({
      advanced: advancedTypography,
      code: settings.fontSizeCode,
      terminal: settings.fontSizeTerminal,
    }),
  );
  const terminalFontRef = useRef({ family: terminalFontFamily, size: terminalFontSize });
  const terminalSession = useAttachedTerminalSession({
    environmentId,
    terminal: {
      threadId,
      terminalId,
      cwd,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(runtimeEnv ? { env: runtimeEnv } : {}),
      ...(providerInstanceId ? { providerInstanceId } : {}),
    },
  });
  const exited = terminalSession.status === "exited" && terminalSession.version > 0;
  const canSendInput = useEffectEvent(() => !exited && hasTerminalWriteAccess());
  const canResizeTerminal =
    canOperateTerminal && terminalSession.version > 0 && terminalSession.status === "running";
  const resizeSessionGeneration = canResizeTerminal ? terminalSession.output.generation : null;
  const resizeTerminal = useEffectEvent((cols: number, rows: number) => {
    if (!canResizeTerminal || !hasTerminalWriteAccess()) return;
    return runTerminalResize({
      environmentId,
      input: { threadId, terminalId, cols, rows },
    });
  });
  const needsRedrawRef = useRef(false);
  const gridRef = useRef<{ readonly cols: number; readonly rows: number } | null>(null);
  /**
   * A full-screen program draws the parts that stay the same only once, so a terminal drawn anew from the
   * end of its output has gaps. Changing the height by one row and back makes it redraw.
   */
  const fillFullScreenGaps = useEffectEvent(async (output?: string) => {
    // A replay can finish before the first measured grid, especially in a hidden drawer.
    if (output !== undefined) needsRedrawRef.current = lacksStartOfFullScreen(output);
    const grid = gridRef.current;
    if (
      !needsRedrawRef.current ||
      !canResizeTerminal ||
      grid === null ||
      grid.rows < 2 ||
      !visibleRef.current ||
      !document.hasFocus()
    )
      return;
    needsRedrawRef.current = false;
    const terminal = terminalRef.current;
    if (!terminal?.isAlternateScreen()) return;
    await resizeTerminal(grid.cols, grid.rows === 2 ? 3 : grid.rows - 1);
    await new Promise((resolve) => window.setTimeout(resolve, SMALLER_SIZE_MS));
    if (terminalRef.current !== terminal || !visibleRef.current || !document.hasFocus()) return;
    const now = gridRef.current ?? grid;
    await resizeTerminal(now.cols, now.rows);
  });
  const { output: sessionOutput, status, version } = terminalSession;
  // The stream emits an empty seed on every reconnect. Bind the surface
  // on the first snapshot and replace it only for another shell.
  const id =
    terminalSession.version === 0
      ? null
      : (terminalSession.shellId ??
        `stream/${sessionOutput.generation}/${terminalSession.lifecycleVersion}`);
  const [attached, setAttached] = useState(() => ({
    id,
    shellId: terminalSession.shellId,
    shell: { environmentId, threadId, terminalId },
  }));
  const { shell, shellId } = attached;
  if (
    environmentId !== shell.environmentId ||
    threadId !== shell.threadId ||
    terminalId !== shell.terminalId
  ) {
    setAttached({
      id,
      shellId: terminalSession.shellId,
      shell: { environmentId, threadId, terminalId },
    });
  } else if (id !== null && id !== attached.id) {
    setAttached({
      id,
      shellId: terminalSession.shellId,
      shell: attached.id === null ? shell : { ...shell },
    });
  }
  // During a reconnect the screen still shows the last shell, even while the stream has no ID.
  const writeTerminal = useEffectEvent((data: string, source: "input" | "reply" = "input") =>
    runTerminalWrite({
      environmentId,
      input: {
        threadId,
        terminalId,
        data,
        ...(shellId
          ? source === "reply"
            ? { replyToShellId: shellId }
            : { expectedShellId: shellId }
          : {}),
      },
    }),
  );
  // A message in the old shell's screen goes with that screen, and an answer can come after it.
  const lostInputRef = useRef<typeof shell | null>(null);
  const hasNewShell = useEffectEvent(
    (previous: typeof shell) =>
      previous !== shell &&
      previous.environmentId === environmentId &&
      previous.threadId === threadId &&
      previous.terminalId === terminalId,
  );
  const reportLostInput = useEffectEvent(() => {
    const lost = lostInputRef.current;
    if (lost === null || lost === shell) return;
    lostInputRef.current = null;
    if (!hasNewShell(lost)) return;
    toastManager.add({
      id: "terminal-input-lost",
      type: "warning",
      title: "The terminal restarted",
      description: "What you typed meanwhile was not sent.",
    });
  });
  // `exit` ends a shell with the code of its last command, so a code tells of a failure only
  // where nobody typed.
  const [enteredCommand, setEnteredCommand] = useState<typeof shell | null>(null);
  // Closing deletes history. Keep the last output of a failed process available to read and copy.
  const failure =
    exited && terminalSession.exitSignal
      ? `Process ended by signal ${terminalSession.exitSignal}`
      : exited && terminalSession.exitCode && enteredCommand !== shell
        ? `Process exited with code ${terminalSession.exitCode}`
        : null;
  const terminalError = terminalSession.error ?? failure;
  const lastError = useRef<string | null>(null);
  const outputCursorRef = useRef<TerminalOutputCursor>(INITIAL_TERMINAL_OUTPUT_CURSOR);
  const exitRef = useRef<{
    shell: typeof shell;
    status: TerminalSessionState["status"];
    handled: boolean;
  }>({ shell, status: "closed", handled: false });
  const handleSessionExited = useEffectEvent((exiting: typeof shell) => {
    const { status, handled } = exitRef.current;
    if (
      shell === exiting &&
      handled &&
      (status === "closed" || status === "exited") &&
      hasTerminalWriteAccess()
    ) {
      onSessionExited({ status, shellId });
    }
  });
  const synchronizeTerminalStatus = useEffectEvent(
    (terminal: GhosttyTerminalSurface, status: TerminalSessionState["status"], version: number) => {
      if (exitRef.current.shell !== shell) {
        exitRef.current = { shell, status: "closed", handled: false };
      }
      const exit = exitRef.current;
      if (version > 0 && (status === "running" || failure !== null)) {
        exit.handled = false;
      } else if (shouldHandleTerminalExit(status, exit.status, exit.handled, version)) {
        exit.handled = true;
        writeSystemMessage(terminal, status === "closed" ? "Terminal closed" : "Process exited");
        window.setTimeout(() => {
          if (terminalRef.current === terminal) handleSessionExited(shell);
        }, 0);
      }
      if (version > 0) exit.status = status;
    },
  );
  // Initial attach and catch-up both draw from the latest committed session.
  const frame = useMemo(
    () => ({ output: sessionOutput, status, version, error: terminalError }),
    [sessionOutput, status, version, terminalError],
  );
  const drawSession = useEffectEvent((terminal: GhosttyTerminalSurface, current = frame) => {
    let replayed = false;
    outputCursorRef.current = synchronizeTerminalOutput(
      terminal,
      current,
      outputCursorRef.current,
      (output) => {
        replayed = true;
        void fillFullScreenGaps(output);
      },
    );
    synchronizeTerminalStatus(terminal, current.status, current.version);
    // An open failure can arrive without a version change.
    if (current.error !== null && (replayed || current.error !== lastError.current)) {
      writeSystemMessage(terminal, current.error);
    }
    lastError.current = current.error;
  });

  useEffect(() => {
    keybindingsRef.current = keybindings;
  }, [keybindings]);

  useLayoutEffect(() => {
    if (terminalRef.current) terminalRef.current.input.readOnly = !canOperateTerminal || exited;
  }, [canOperateTerminal, exited]);

  // A grant can change while the pointer remains over a link.
  useEffect(() => {
    terminalRef.current?.refreshLinkActivation();
  }, [canOpenHostEditor]);

  useEffect(() => {
    if (resizeSessionGeneration === null) return;
    // The first fit can finish before authorization or the attach snapshot.
    // Replay its grid once this writable session exists, including reconnects.
    terminalRef.current?.resendSize();
  }, [resizeSessionGeneration]);

  useLayoutEffect(() => {
    visibleRef.current = visible;
    terminalRef.current?.setVisible(visible);
  }, [visible]);

  useEffect(() => {
    const current = terminalFontRef.current;
    if (current.family === terminalFontFamily && current.size === terminalFontSize) return;
    terminalFontRef.current = { family: terminalFontFamily, size: terminalFontSize };
    void terminalRef.current?.setFont(terminalFontOptions(terminalFontFamily, terminalFontSize));
  }, [terminalFontFamily, terminalFontSize]);

  // Retire the old surface during commit, before an input, clipboard read or
  // pending fit can reach the next shell through the effect events.
  useLayoutEffect(() => {
    reportLostInput();
    const mount = containerRef.current;
    if (!mount) return;

    const localApi = readLocalApi();
    gridRef.current = null;
    needsRedrawRef.current = false;
    let cancelled = false;
    let teardown: (() => void) | null = null;
    let setupTerminal: GhosttyTerminalSurface | null = null;
    let setupCleanups: Array<() => void> = [];
    let selectionActions: ReturnType<typeof observeSelectionActions> | null = null;

    const setup = async (): Promise<(() => void) | null> => {
      const setupFont = terminalFontRef.current;
      const terminalOptions: GhosttyTerminalSurfaceOptions = {
        theme: terminalThemeFromApp(mount),
        font: terminalFontOptions(setupFont.family, setupFont.size),
        get visible() {
          return visibleRef.current;
        },
        onData: (data) => handleData(data, "input"),
        onReply: (data) => handleData(data, "reply"),
        onResize: (cols, rows) => {
          if (cancelled) return;
          gridRef.current = { cols, rows };
          const result = resizeTerminal(cols, rows);
          if (needsRedrawRef.current) void fillFullScreenGaps();
          return result;
        },
        onSelectionChange: () => handleSelectionChange(),
        beforeKey: (event) => handleBeforeKey(event),
        onLinkActivate: (text, event) => handleLinkActivate(text, event),
        canActivateLink: (text) => canActivateTerminalLink(text),
        linkFolder: cwd,
        // The surface listens from construction, so a right-click can land
        // while `create` is still awaiting WASM — before the handler below it
        // exists. The ref is only assigned once that setup has run.
        onContextMenu: (event) => {
          if (terminalRef.current) void showTerminalContextMenu(event);
        },
      };
      const terminal = await GhosttyTerminalSurface.create(mount, terminalOptions);
      if (cancelled) {
        terminal.dispose();
        return null;
      }
      terminal.setVisible(visibleRef.current);
      // The theme observer is not installed yet, so re-read the theme in case
      // the app toggled light/dark while the WASM surface was loading.
      terminal.setTheme(terminalThemeFromApp(mount));
      setupTerminal = terminal;
      terminalRef.current = terminal;
      terminal.input.readOnly = !canSendInput();
      // Client settings hydrate asynchronously; a font preference that landed
      // while the surface was loading found terminalRef null, so its setFont
      // was dropped. Re-apply whatever is current once the terminal exists.
      const currentFont = terminalFontRef.current;
      if (currentFont.family !== setupFont.family || currentFont.size !== setupFont.size) {
        void terminal.setFont(terminalFontOptions(currentFont.family, currentFont.size));
      }
      outputCursorRef.current = INITIAL_TERMINAL_OUTPUT_CURSOR;
      lastError.current = null;
      exitRef.current.status = "closed";
      drawSession(terminal);
      // Startup may finish after the user has returned to the composer.
      if (
        hasTerminalWriteAccess() &&
        visibleRef.current &&
        mount.contains(document.activeElement)
      ) {
        terminal.focus();
      }

      const dismissSelectionAction = (supersede = false) => {
        const ownsMenu =
          openSelectionMenuRequestIdRef.current === selectionActionRequestIdRef.current;
        // Passive cancellation must not invalidate a newer right-click flow.
        if (supersede || ownsMenu) selectionActionRequestIdRef.current += 1;
        if (ownsMenu) void localApi?.contextMenu.close();
      };
      const clearSelectionAction = () => {
        selectionActions?.cancel();
        dismissSelectionAction(true);
      };
      setupCleanups.push(clearSelectionAction);

      const readSelectionAction = (
        pointer: SelectionActionPoint | null = null,
      ): {
        position: { x: number; y: number };
        clipboardText: string;
        selection: TerminalContextSelection;
      } | null => {
        const activeTerminal = terminalRef.current;
        const mountElement = containerRef.current;
        if (!activeTerminal || !mountElement || !activeTerminal.hasSelection()) {
          return null;
        }
        const selectionText = activeTerminal.getSelection();
        const selectionPosition = activeTerminal.getSelectionPosition();
        const normalizedText = normalizeTerminalContextText(selectionText);
        if (!selectionPosition || normalizedText.length === 0) {
          return null;
        }
        const { lineStart, lineEnd } = terminalSelectionLineRange(selectionPosition);
        const bounds = mountElement.getBoundingClientRect();
        const position = resolveSelectionActionPosition({
          bounds,
          selectionRect: activeTerminal.getSelectionEndClientRect(),
          pointer,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        });
        return {
          position,
          clipboardText: selectionText,
          selection: {
            terminalId,
            terminalLabel: readTerminalLabel(),
            lineStart,
            lineEnd,
            text: normalizedText,
          },
        };
      };

      const addSelectionToChat = (selection: TerminalContextSelection) => {
        handleAddTerminalContext(selection);
        terminalRef.current?.clearSelection();
        terminalRef.current?.focus();
      };

      // A selection-action flow that was superseded while its async work ran
      // must go silent: no error message, no focus steal.
      const reportIfCurrent = (requestId: number, error: unknown, fallback: string) => {
        if (requestId !== selectionActionRequestIdRef.current) return;
        const activeTerminal = terminalRef.current;
        if (activeTerminal) {
          writeSystemMessage(activeTerminal, error instanceof Error ? error.message : fallback);
        }
      };

      const focusIfCurrent = (requestId: number) => {
        if (requestId === selectionActionRequestIdRef.current) {
          terminalRef.current?.focus();
        }
      };

      const copySelection = async (text: string, requestId: number) => {
        try {
          await writeTextToClipboard(text, "terminal selection");
        } catch (error) {
          reportIfCurrent(requestId, error, "Could not copy terminal selection");
        }
        focusIfCurrent(requestId);
      };

      const pasteFromClipboard = async (requestId: number) => {
        if (cancelled || !canSendInput()) return;
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        try {
          // The surface owns the read so it can claim the paste race before it
          // starts: a paste shortcut fired while the menu read is in flight
          // supersedes this paste instead of landing alongside it.
          await activeTerminal.pasteFromClipboard(
            () => readTextFromClipboard("terminal input"),
            () => requestId === selectionActionRequestIdRef.current,
          );
        } catch (error) {
          reportIfCurrent(requestId, error, "Could not read the clipboard");
          return;
        }
        focusIfCurrent(requestId);
      };

      const showTerminalContextMenu = async (event: MouseEvent) => {
        if (!localApi || !terminalRef.current) return;
        // Own the gesture before anything async: leaving the default alive lets
        // the browser (or Electron's editing menu) answer with a Paste entry
        // that is permanently disabled over the terminal canvas.
        event.preventDefault();
        // A right-click supersedes a selection popup that is pending or open.
        clearSelectionAction();
        const selectionAction = readSelectionAction();
        // Snapshot the line now. More output can scroll it away while the menu is open.
        const canAddToChat = canAddSelectionToChat();
        const line =
          canAddToChat && !selectionAction && !terminalRef.current.hasSelection()
            ? terminalRef.current.getLineAt(event.clientX, event.clientY)
            : null;
        const context =
          selectionAction?.selection ??
          (line?.text.trim()
            ? {
                terminalId,
                terminalLabel: readTerminalLabel(),
                ...terminalSelectionLineRange(line.range),
                text: normalizeTerminalContextText(line.text),
              }
            : null);
        const requestId = selectionActionRequestIdRef.current;
        let clicked: TerminalContextMenuAction | null;
        try {
          clicked = await localApi.contextMenu.show(
            terminalContextMenuItems({
              hasSelection: selectionAction !== null,
              hasLine: context !== null,
              ...historyActions(),
              canAddToChat,
              readOnly: !canSendInput(),
            }),
            { x: event.clientX, y: event.clientY },
          );
        } catch (error) {
          reportIfCurrent(requestId, error, "Could not open the terminal context menu");
          focusIfCurrent(requestId);
          return;
        }
        if (requestId !== selectionActionRequestIdRef.current || clicked === null) {
          return;
        }
        switch (clicked) {
          case "add-to-chat":
            if (context && canAddSelectionToChat()) {
              addSelectionToChat(context);
            }
            return;
          case "copy":
            if (selectionAction) await copySelection(selectionAction.clipboardText, requestId);
            return;
          case "paste":
            await pasteFromClipboard(requestId);
            return;
          case "save-history":
          case "attach-history": {
            const actions = historyActions();
            if (
              !terminalRef.current ||
              !(clicked === "save-history" ? actions.canSaveHistory : actions.canAttachHistory)
            )
              return;
            try {
              const output = terminalRef.current.historyText();
              if (!output) {
                toastManager.add({ type: "info", title: "No terminal output to save" });
                return;
              }
              const file = new File([output], "terminal-history.txt", { type: "text/plain" });
              if (clicked === "save-history") downloadBlob(file, file.name);
              else handleAddTerminalContext(file);
            } catch {
              toastManager.add({ type: "error", title: "Could not export terminal history" });
            }
            return;
          }
          case "select-all":
            terminalRef.current?.selectAll();
            focusIfCurrent(requestId);
            return;
          case "scroll-to-bottom":
            terminalRef.current?.scrollToBottom();
            focusIfCurrent(requestId);
            return;
        }
      };

      const showSelectionAction = async (pointer: SelectionActionPoint | null) => {
        if (!localApi) {
          clearSelectionAction();
          return;
        }
        if (openSelectionMenuRequestIdRef.current === selectionActionRequestIdRef.current) {
          return;
        }
        const nextAction = readSelectionAction(pointer);
        if (!nextAction) {
          clearSelectionAction();
          return;
        }
        const requestId = ++selectionActionRequestIdRef.current;
        openSelectionMenuRequestIdRef.current = requestId;
        const clicked = await localApi.contextMenu
          .show(
            terminalSelectionMenuItems({ canAddToChat: canAddSelectionToChat() }),
            nextAction.position,
          )
          .finally(() => {
            if (openSelectionMenuRequestIdRef.current === requestId) {
              openSelectionMenuRequestIdRef.current = null;
            }
          });
        if (requestId !== selectionActionRequestIdRef.current || clicked === null) {
          return;
        }
        switch (clicked) {
          case "add-to-chat":
            if (canAddSelectionToChat()) addSelectionToChat(nextAction.selection);
            return;
          case "copy":
            await copySelection(nextAction.clipboardText, requestId);
            return;
        }
      };

      const sendTerminalInput = async (data: string, fallbackError: string) => {
        if (cancelled || !canSendInput()) return;
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        reportWriteFailure(activeTerminal, await writeTerminal(data), fallbackError);
      };

      // One dropped connection can interrupt a whole line of keystrokes. Never echo or replay them.
      let warnedAboutInput = false;
      let saidOffline = false;
      function reportWriteFailure(
        terminal: GhosttyTerminalSurface,
        result: Awaited<ReturnType<typeof writeTerminal>>,
        fallbackError: string,
        source: "input" | "reply" = "input",
      ) {
        if (source === "input") {
          if (isUnconfirmed(result)) {
            if (!warnedAboutInput && (!cancelled || hasNewShell(shell))) {
              warnedAboutInput = true;
              // A restart found afterwards says more, and takes this one's place.
              toastManager.add({
                id: "terminal-input-lost",
                type: "warning",
                title: "Could not confirm the change",
                description: "Check the terminal before typing again. Some input may have arrived.",
              });
            }
            return;
          }
          if (result._tag === "Success") warnedAboutInput = saidOffline = false;
          if (result._tag === "Failure") lostInputRef.current = shell;
          else if (lostInputRef.current === shell) lostInputRef.current = null;
          reportLostInput();
        }
        if (cancelled || result._tag === "Success" || isAtomCommandInterrupted(result)) return;
        // Nothing typed offline leaves this device. The first key says so, not every one.
        if (isUnanswered(result)) {
          if (source === "reply" || saidOffline || warnedAboutInput) return;
          saidOffline = true;
        }
        const error = squashAtomCommandFailure(result);
        writeSystemMessage(terminal, error instanceof Error ? error.message : fallbackError);
      }

      function handleBeforeKey(event: KeyboardEvent): boolean {
        const currentKeybindings = keybindingsRef.current;
        const options = { context: { terminalFocus: true, terminalOpen: true } };
        if (preventTerminalCloseShortcut(event, currentKeybindings)) {
          return false;
        }
        if (
          isTerminalToggleShortcut(event, currentKeybindings, options) ||
          isTerminalSplitShortcut(event, currentKeybindings, options) ||
          isTerminalSplitVerticalShortcut(event, currentKeybindings, options) ||
          isTerminalNewShortcut(event, currentKeybindings, options) ||
          isDiffToggleShortcut(event, currentKeybindings, options)
        ) {
          return false;
        }

        const activeTerminal = terminalRef.current;
        const navigationData = activeTerminal
          ? terminalPromptNavigationData(activeTerminal, event)
          : null;
        if (navigationData !== null) {
          event.preventDefault();
          event.stopPropagation();
          activeTerminal?.revealPrompt();
          void sendTerminalInput(navigationData, "Could not move cursor");
          return false;
        }

        const deleteData = terminalDeleteShortcutData(event);
        if (deleteData !== null) {
          event.preventDefault();
          event.stopPropagation();
          activeTerminal?.revealPrompt();
          void sendTerminalInput(deleteData, "Could not delete terminal input");
          return false;
        }

        if (!isTerminalClearShortcut(event)) {
          // A shell never gets ⌘ with a letter. A program that asked for every key (the Kitty
          // keyboard mode) would, and the app's own shortcuts would then stop while it runs.
          const appOptions = {
            context: { ...options.context, isWeb: !isElectron, isDesktop: isElectron },
          };
          return !(
            isThreadNavigationShortcut(event, currentKeybindings, appOptions) ||
            (event.metaKey &&
              isMacPlatform(navigator.platform) &&
              resolveShortcutCommand(event, currentKeybindings, appOptions) !== null)
          );
        }
        event.preventDefault();
        event.stopPropagation();
        activeTerminal?.revealPrompt();
        void sendTerminalInput("\u000c", "Could not clear terminal");
        return false;
      }

      // Writing a link error to the grid moves the shell cursor and can overwrite a running program.
      function reportLinkError(error: unknown) {
        if (cancelled) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not open link",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }

      let lastPathRequest = 0;
      function handleLinkActivate(text: string, event: MouseEvent): void {
        if (!canActivateTerminalLink(text) || !terminalRef.current) return;
        if (isTerminalUrl(text)) {
          if (!localApi) {
            reportLinkError(new Error("Opening links is unavailable in this browser."));
            return;
          }
          const fallbackToBrowser = (url: string) => {
            void localApi.shell.openExternal(url).catch(reportLinkError);
          };
          void openTerminalLinkInPreview({
            url: text,
            threadRef,
            openPreview,
            fallbackToBrowser,
            forceBrowser:
              event.metaKey ||
              event.ctrlKey ||
              !readEnvironmentScope(environmentId, AuthPreviewOperateScope),
          }).catch(reportLinkError);
          return;
        }
        const target = resolvePathLinkTarget(text, cwd);
        const request = ++lastPathRequest;
        const revision = useRightPanelStore.getState().getUserActionRevision(threadRef);
        void (async () => {
          const result = await openTerminalPath(target);
          if (cancelled || result._tag === "Success" || isAtomCommandInterrupted(result)) {
            return;
          }
          const error = squashAtomCommandFailure(result);
          if (isPreferredEditorUnavailable(error) || isRemoteEditorOpenError(error)) {
            if (
              request !== lastPathRequest ||
              revision !== useRightPanelStore.getState().getUserActionRevision(threadRef)
            )
              return;
            if (canActivateTerminalLink(text) && showTerminalFile(target)) return;
          }
          reportLinkError(error);
        })().catch(reportLinkError);
      }

      function handleData(data: string, source: "input" | "reply"): void {
        if (cancelled || !canSendInput()) return;
        // Return or Ctrl+D.
        if (source === "input" && (data.includes("\r") || data.includes("\x04")))
          setEnteredCommand(shell);
        void writeTerminal(data, source).then((result) =>
          reportWriteFailure(terminal, result, "Terminal write failed", source),
        );
      }

      function handleSelectionChange(): void {
        if (terminalRef.current?.hasSelection()) {
          return;
        }
        const shouldClear = shouldClearTerminalSelectionAction({
          actionPending: selectionActions?.pending ?? false,
          openMenuRequestId: openSelectionMenuRequestIdRef.current,
          currentRequestId: selectionActionRequestIdRef.current,
        });
        if (!shouldClear) return;
        clearSelectionAction();
      }

      selectionActions = observeSelectionActions({
        element: mount,
        onSelection: (pointer) => {
          void showSelectionAction(pointer);
        },
        onDismiss: (reason) => dismissSelectionAction(reason === "interaction"),
      });
      setupCleanups.push(() => selectionActions?.dispose());

      const themeObserver = new MutationObserver(() => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        activeTerminal.setTheme(terminalThemeFromApp(containerRef.current));
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style"],
      });
      setupCleanups.push(() => themeObserver.disconnect());

      const fitTimer = window.setTimeout(() => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        const wasAtBottom = activeTerminal.isAtBottom();
        activeTerminal.fit();
        if (wasAtBottom) {
          activeTerminal.scrollToBottom();
        }
      }, 30);
      setupCleanups.push(() => window.clearTimeout(fitTimer));

      const cleanups = setupCleanups;
      setupCleanups = [];
      setupTerminal = null;
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
        if (terminalRef.current === terminal) terminalRef.current = null;
        terminal.dispose();
      };
    };

    void setup()
      .then((nextTeardown) => {
        if (cancelled) {
          nextTeardown?.();
          return;
        }
        teardown = nextTeardown;
      })
      .catch((error: unknown) => {
        for (const cleanup of setupCleanups.toReversed()) cleanup();
        setupCleanups = [];
        if (terminalRef.current === setupTerminal) terminalRef.current = null;
        setupTerminal?.dispose();
        setupTerminal = null;
        if (cancelled) return;
        mount.textContent = "The terminal could not be shown. Close it and open it again.";
        if (error instanceof Error) mount.title = error.message;
      });

    return () => {
      cancelled = true;
      const hadFocus = mount.contains(document.activeElement);
      teardown?.();
      if (hasTerminalWriteAccess() && hadFocus && mount.isConnected) {
        mount.focus({ preventScroll: true });
      }
    };
  }, [cwd, environmentId, runtimeEnvKey, shell, terminalId, threadId, worktreePath]);

  useEffect(() => {
    if (terminalRef.current) drawSession(terminalRef.current, frame);
  }, [frame]);

  useEffect(() => {
    if (!autoFocus || !canOperateTerminal || !visible) return;
    // Claim focus when requested, then hand it to the terminal once ready only
    // if the user has not focused something else in the meantime.
    (terminalRef.current ?? containerRef.current)?.focus();
  }, [autoFocus, canOperateTerminal, focusRequestId, visible]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || !visibleRef.current) return;
    const wasAtBottom = terminal.isAtBottom();
    // The surface reports grid changes through onResize, which is the single
    // channel for PTY resize RPCs; fitting here only refreshes the layout.
    const frame = window.requestAnimationFrame(() => {
      if (!visibleRef.current) return;
      terminal.fit();
      if (wasAtBottom) {
        terminal.scrollToBottom();
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [drawerHeight, environmentId, resizeEpoch, terminalId, threadId]);
  return (
    // The inset keeps the first column off the pane edge, which sits flush against the sidebar.
    <div className="h-full w-full bg-(--terminal-background) px-2.5 pt-2">
      <div
        ref={containerRef}
        tabIndex={-1}
        className="relative h-full w-full overflow-hidden bg-(--terminal-background)"
      />
    </div>
  );
}

export interface ThreadTerminalDrawerProps {
  /** The loading shell may already have handed the keyboard back to another field. */
  autoFocus?: boolean;
  mode?: "drawer" | "panel";
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  cwd: string;
  workspaceRoot?: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  visible?: boolean;
  height: number;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
  focusRequestId: number;
  onSplitTerminal: () => void;
  onSplitTerminalVertical: () => void;
  onNewTerminal: () => void;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string, end?: TerminalSessionEnd) => void;
  onHeightChange: (height: number) => void;
  onAddTerminalContext: (selection: TerminalChatInput) => void;
  keybindings: ResolvedKeybindingsConfig;
  /** Prefer server-provided tab titles when present (e.g. active subprocess name). */
  terminalLabelsById?: ReadonlyMap<string, string>;
  /** Prefer per-session launch locations when the server already knows a terminal. */
  terminalLaunchLocationsById?: ReadonlyMap<string, TerminalLaunchLocation>;
}

interface TerminalActionButtonProps {
  label: string;
  className: string;
  onClick: () => void;
  children: ReactNode;
  disabled?: boolean;
}

export function TerminalActionButton({
  label,
  className,
  onClick,
  children,
  disabled,
}: TerminalActionButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(className, disabled && "opacity-45 cursor-not-allowed")}
            onClick={disabled ? undefined : onClick}
            aria-label={label}
            aria-disabled={disabled}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
}

export default function ThreadTerminalDrawer({
  autoFocus = true,
  mode = "drawer",
  threadRef,
  threadId,
  cwd,
  workspaceRoot,
  worktreePath,
  runtimeEnv,
  visible = true,
  height,
  terminalIds,
  activeTerminalId,
  terminalGroups,
  activeTerminalGroupId,
  focusRequestId,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  onActiveTerminalChange,
  onCloseTerminal,
  onHeightChange,
  onAddTerminalContext,
  keybindings,
  terminalLabelsById,
  terminalLaunchLocationsById,
}: ThreadTerminalDrawerProps) {
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const isPanel = mode === "panel";
  const [advancedTypography] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  // The stored height is the user's preference; the owning chat pane clamps what renders.
  const controlledDrawerHeight = height;
  const drawerRef = useRef<HTMLElement | null>(null);
  const [drawerBounds, setDrawerBounds] = useState<DrawerHeightBounds>(() =>
    resolveDrawerHeightBounds(),
  );
  const drawerBoundsRef = useRef(drawerBounds);
  const [drawerHeightState, setDrawerHeightState] = useState(() => ({
    threadId,
    height: controlledDrawerHeight,
  }));
  const preferredDrawerHeight =
    drawerHeightState.threadId === threadId ? drawerHeightState.height : controlledDrawerHeight;
  const drawerHeight = clampDrawerHeight(preferredDrawerHeight, drawerBounds);
  const setDrawerHeight = useCallback(
    (update: SetStateAction<number>) => {
      setDrawerHeightState((current) => {
        const currentHeight =
          current.threadId === threadId ? current.height : controlledDrawerHeight;
        const nextHeight = typeof update === "function" ? update(currentHeight) : update;
        return nextHeight === currentHeight && current.threadId === threadId
          ? current
          : { threadId, height: nextHeight };
      });
    },
    [controlledDrawerHeight, threadId],
  );
  const [resizeEpoch, setResizeEpoch] = useState(0);
  const drawerHeightRef = useRef(drawerHeight);
  const preferredDrawerHeightRef = useRef(preferredDrawerHeight);
  const lastSyncedHeightRef = useRef(controlledDrawerHeight);
  const onHeightChangeRef = useRef(onHeightChange);
  const resizeStateRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
    drawer: HTMLElement | null;
  } | null>(null);
  const didResizeDuringDragRef = useRef(false);

  const normalizedTerminalIds = useMemo(() => {
    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of terminalIds) {
      const trimmedId = id.trim();
      if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
      seen.add(trimmedId);
      normalizedIds.push(trimmedId);
    }
    return normalizedIds;
  }, [terminalIds]);

  const resolvedActiveTerminalId =
    normalizedTerminalIds.length === 0
      ? ""
      : normalizedTerminalIds.includes(activeTerminalId)
        ? activeTerminalId
        : (normalizedTerminalIds[0] ?? "");

  const resolvedTerminalGroups = useMemo(() => {
    if (normalizedTerminalIds.length === 0) {
      return [];
    }
    const validTerminalIdSet = new Set(normalizedTerminalIds);
    const assignedTerminalIds = new Set<string>();
    const usedGroupIds = new Set<string>();
    const nextGroups: ThreadTerminalGroup[] = [];

    const assignUniqueGroupId = (groupId: string): string => {
      if (!usedGroupIds.has(groupId)) {
        usedGroupIds.add(groupId);
        return groupId;
      }
      let suffix = 2;
      while (usedGroupIds.has(`${groupId}-${suffix}`)) {
        suffix += 1;
      }
      const uniqueGroupId = `${groupId}-${suffix}`;
      usedGroupIds.add(uniqueGroupId);
      return uniqueGroupId;
    };

    for (const terminalGroup of terminalGroups) {
      const nextTerminalIds: string[] = [];
      const seenGroupTerminalIds = new Set<string>();
      for (const id of terminalGroup.terminalIds) {
        const terminalId = id.trim();
        if (terminalId.length === 0) continue;
        if (seenGroupTerminalIds.has(terminalId)) continue;
        seenGroupTerminalIds.add(terminalId);
        if (!validTerminalIdSet.has(terminalId)) continue;
        if (assignedTerminalIds.has(terminalId)) continue;
        nextTerminalIds.push(terminalId);
      }
      if (nextTerminalIds.length === 0) continue;

      for (const terminalId of nextTerminalIds) {
        assignedTerminalIds.add(terminalId);
      }

      const baseGroupId =
        terminalGroup.id.trim().length > 0
          ? terminalGroup.id.trim()
          : `group-${nextTerminalIds[0] ?? normalizedTerminalIds[0] ?? ""}`;
      nextGroups.push({
        id: assignUniqueGroupId(baseGroupId),
        terminalIds: nextTerminalIds,
        ...(terminalGroup.splitDirection === "vertical"
          ? { splitDirection: "vertical" as const }
          : {}),
      });
    }

    for (const terminalId of normalizedTerminalIds) {
      if (assignedTerminalIds.has(terminalId)) continue;
      nextGroups.push({
        id: assignUniqueGroupId(`group-${terminalId}`),
        terminalIds: [terminalId],
      });
    }

    const terminalOrderIndex = new Map(
      normalizedTerminalIds.map((id, index) => [id, index] as const),
    );
    nextGroups.sort((left, right) => {
      const rank = (ids: readonly string[]) =>
        Math.min(...ids.map((id) => terminalOrderIndex.get(id) ?? Number.POSITIVE_INFINITY));
      return rank(left.terminalIds) - rank(right.terminalIds);
    });

    return nextGroups;
  }, [normalizedTerminalIds, terminalGroups]);

  const resolvedActiveGroupIndex = useMemo(() => {
    const indexById = resolvedTerminalGroups.findIndex(
      (terminalGroup) => terminalGroup.id === activeTerminalGroupId,
    );
    if (indexById >= 0) return indexById;
    const indexByTerminal = resolvedTerminalGroups.findIndex((terminalGroup) =>
      terminalGroup.terminalIds.includes(resolvedActiveTerminalId),
    );
    return indexByTerminal >= 0 ? indexByTerminal : 0;
  }, [activeTerminalGroupId, resolvedActiveTerminalId, resolvedTerminalGroups]);

  const visibleTerminalIds =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.terminalIds ??
    (normalizedTerminalIds.length > 0 ? [resolvedActiveTerminalId] : []);
  const splitDirection =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.splitDirection ?? "horizontal";
  const hasTerminalSidebar = normalizedTerminalIds.length > 1;
  const showGroupHeaders =
    resolvedTerminalGroups.length > 1 ||
    resolvedTerminalGroups.some((terminalGroup) => terminalGroup.terminalIds.length > 1);
  const hasReachedSplitLimit = visibleTerminalIds.length >= MAX_TERMINALS_PER_GROUP;
  const terminalLabelById = useMemo(() => {
    const next = new Map<string, string>();
    for (const terminalId of normalizedTerminalIds) {
      next.set(terminalId, terminalLabelsById?.get(terminalId) ?? getTerminalLabel(terminalId));
    }
    return next;
  }, [normalizedTerminalIds, terminalLabelsById]);
  const resolveTerminalLaunchLocation = useCallback(
    (terminalId: string): TerminalLaunchLocation => {
      return (
        terminalLaunchLocationsById?.get(terminalId) ?? {
          cwd,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(runtimeEnv ? { runtimeEnv } : {}),
        }
      );
    },
    [cwd, runtimeEnv, terminalLaunchLocationsById, worktreePath],
  );
  const splitTerminalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Horizontally (max ${MAX_TERMINALS_PER_GROUP} per group)`
    : splitShortcutLabel
      ? `Split Terminal Horizontally (${splitShortcutLabel})`
      : "Split Terminal Horizontally";
  const splitTerminalVerticalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Vertically (max ${MAX_TERMINALS_PER_GROUP} per group)`
    : splitVerticalShortcutLabel
      ? `Split Terminal Vertically (${splitVerticalShortcutLabel})`
      : "Split Terminal Vertically";
  const newTerminalActionLabel = newShortcutLabel
    ? `New Terminal (${newShortcutLabel})`
    : "New Terminal";
  const closeTerminalActionLabel = closeShortcutLabel
    ? `Close Terminal (${closeShortcutLabel})`
    : "Close Terminal";
  const onSplitTerminalAction = useCallback(() => {
    if (!canOperateTerminal || hasReachedSplitLimit) return;
    onSplitTerminal();
  }, [canOperateTerminal, hasReachedSplitLimit, onSplitTerminal]);
  const onSplitTerminalVerticalAction = useCallback(() => {
    if (!canOperateTerminal || hasReachedSplitLimit) return;
    onSplitTerminalVertical();
  }, [canOperateTerminal, hasReachedSplitLimit, onSplitTerminalVertical]);
  const onNewTerminalAction = useCallback(() => {
    if (!canOperateTerminal) return;
    onNewTerminal();
  }, [canOperateTerminal, onNewTerminal]);
  const confirmCloseTerminal = useCallback(
    (terminalId: string) => {
      if (!canOperateTerminal) return;
      const label = terminalLabelById.get(terminalId) ?? getTerminalLabel(terminalId);
      void confirmTerminalClose([label]).then((confirmed) => {
        if (confirmed && readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)) {
          onCloseTerminal(terminalId);
        }
      });
    },
    [canOperateTerminal, onCloseTerminal, terminalLabelById, threadRef.environmentId],
  );

  useEffect(() => {
    onHeightChangeRef.current = onHeightChange;
  }, [onHeightChange]);

  useLayoutEffect(() => {
    // A render mid-drag (the window cap moved) must not replace the live height.
    const resizeState = resizeStateRef.current;
    if (resizeState) {
      resizeState.drawer?.style.setProperty("height", `${drawerHeightRef.current}px`);
      return;
    }
    drawerHeightRef.current = drawerHeight;
  }, [drawerHeight]);

  useEffect(() => {
    preferredDrawerHeightRef.current = preferredDrawerHeight;
  }, [preferredDrawerHeight]);

  const syncHeight = useCallback((nextHeight: number) => {
    if (lastSyncedHeightRef.current === nextHeight) return;
    lastSyncedHeightRef.current = nextHeight;
    onHeightChangeRef.current(nextHeight);
  }, []);

  useEffect(() => {
    lastSyncedHeightRef.current = controlledDrawerHeight;
  }, [controlledDrawerHeight, threadId]);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    didResizeDuringDragRef.current = false;
    const drawer = event.currentTarget.parentElement;
    drawer?.setAttribute("data-terminal-resizing", "true");
    resizeStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: drawerHeightRef.current,
      drawer,
    };
  }, []);

  // Writes the height straight to the drawer while dragging so the edge lands in
  // the pointer's frame; React state commits once on release.
  const handleResizePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const resizeState = resizeStateRef.current;
    if (!resizeState || resizeState.pointerId !== event.pointerId) return;
    event.preventDefault();
    const clampedHeight = clampDrawerHeight(
      resizeState.startHeight + (resizeState.startY - event.clientY),
      drawerBoundsRef.current,
    );
    if (clampedHeight === drawerHeightRef.current) {
      return;
    }
    didResizeDuringDragRef.current = true;
    drawerHeightRef.current = clampedHeight;
    resizeState.drawer?.style.setProperty("height", `${clampedHeight}px`);
  }, []);

  const handleResizePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) return;
      resizeStateRef.current = null;
      resizeState.drawer?.removeAttribute("data-terminal-resizing");
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      // A drag that ends where it started keeps the stored preference, which may
      // be taller than the pane-capped height the drag started from.
      if (!didResizeDuringDragRef.current || drawerHeightRef.current === resizeState.startHeight) {
        // React skips the write when the rendered height did not change, so put
        // back the preference as the current pane caps it.
        const renderedHeight = clampDrawerHeight(
          preferredDrawerHeightRef.current,
          drawerBoundsRef.current,
        );
        drawerHeightRef.current = renderedHeight;
        resizeState.drawer?.style.setProperty("height", `${renderedHeight}px`);
        return;
      }
      setDrawerHeight(drawerHeightRef.current);
      syncHeight(drawerHeightRef.current);
      setResizeEpoch((value) => value + 1);
    },
    [setDrawerHeight, syncHeight],
  );

  useLayoutEffect(() => {
    drawerBoundsRef.current = drawerBounds;
  }, [drawerBounds]);

  useLayoutEffect(() => {
    if (!visible || isPanel) {
      return;
    }

    const syncBounds = () => {
      const nextBounds = resolveDrawerHeightBounds(measureDrawerHostHeight(drawerRef.current));
      drawerBoundsRef.current = nextBounds;
      // React only renders the stored preference, so clamp a live drag height here.
      const resizeState = resizeStateRef.current;
      const liveHeight = clampDrawerHeight(drawerHeightRef.current, nextBounds);
      if (resizeState && liveHeight !== drawerHeightRef.current) {
        drawerHeightRef.current = liveHeight;
        resizeState.drawer?.style.setProperty("height", `${liveHeight}px`);
      }
      setDrawerBounds((current) =>
        current.minHeight === nextBounds.minHeight && current.maxHeight === nextBounds.maxHeight
          ? current
          : nextBounds,
      );
    };
    const onWindowResize = () => {
      syncBounds();
      setResizeEpoch((value) => value + 1);
    };

    onWindowResize();
    const host = findDrawerHostElement(drawerRef.current);
    const stopObserving = host ? observeResize(host, syncBounds) : undefined;
    window.addEventListener("resize", onWindowResize);
    return () => {
      stopObserving?.();
      window.removeEventListener("resize", onWindowResize);
    };
  }, [isPanel, visible]);

  useEffect(() => {
    return () => {
      syncHeight(preferredDrawerHeightRef.current);
    };
  }, [syncHeight]);

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const direction = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
    if (direction === 0 || resizeStateRef.current) return;
    event.preventDefault();
    const height = clampDrawerHeight(
      drawerHeight + direction * (event.shiftKey ? 96 : 24),
      drawerBounds,
    );
    // At its limit the height says nothing new, and the stored one may be taller than this pane.
    if (height === drawerHeight) return;
    setDrawerHeight(height);
    syncHeight(height);
    setResizeEpoch((value) => value + 1);
  };
  const resizeHandle = isPanel ? null : (
    <div
      role="separator"
      tabIndex={0}
      aria-label="Resize terminal"
      aria-orientation="horizontal"
      aria-valuemin={drawerBounds.minHeight}
      aria-valuemax={drawerBounds.maxHeight}
      aria-valuenow={drawerHeight}
      className="absolute inset-x-0 top-0 z-20 h-1.5 cursor-row-resize outline-none transition-colors hover:bg-primary/25 focus-visible:bg-ring"
      onKeyDown={handleResizeKeyDown}
      onPointerDown={handleResizePointerDown}
      onPointerMove={handleResizePointerMove}
      onPointerUp={handleResizePointerEnd}
      onPointerCancel={handleResizePointerEnd}
      onLostPointerCapture={handleResizePointerEnd}
    />
  );

  if (normalizedTerminalIds.length === 0) {
    return (
      <aside
        ref={drawerRef}
        data-thread-terminal-drawer
        data-terminal-owner={isPanel ? "right-panel" : "drawer"}
        className={cn(
          "relative flex min-w-0 flex-col overflow-hidden bg-background",
          isPanel ? "h-full flex-1" : "shrink-0 border-t border-border/80",
        )}
        style={isPanel ? undefined : { height: `${drawerHeight}px` }}
      >
        {resizeHandle}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm text-muted-foreground">
          <p>No terminal sessions for this chat yet.</p>
          <Button
            size="xs"
            variant="outline"
            onClick={onNewTerminalAction}
            disabled={!canOperateTerminal}
          >
            {newTerminalActionLabel}
          </Button>
        </div>
      </aside>
    );
  }

  return (
    <aside
      ref={drawerRef}
      data-thread-terminal-drawer
      data-terminal-owner={isPanel ? "right-panel" : "drawer"}
      className={cn(
        "group/terminal relative flex min-w-0 flex-col overflow-hidden bg-background",
        isPanel ? "h-full flex-1" : "shrink-0 border-t border-border/80",
      )}
      style={isPanel ? undefined : { height: `${drawerHeight}px` }}
    >
      {resizeHandle}

      {!hasTerminalSidebar && (
        // Over the first lines, so only while the mouse is in the terminal.
        <div className="pointer-events-none absolute right-2.5 top-2 z-20 opacity-0 transition-opacity group-hover/terminal:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <div className="pointer-events-auto inline-flex items-center overflow-hidden rounded-lg border border-border/70 bg-popover/90 shadow-xs backdrop-blur-xs dark:inset-shadow-card-highlight">
            <TerminalActionButton
              disabled={!canOperateTerminal}
              className={`p-1.5 text-muted-foreground transition-colors ${
                hasReachedSplitLimit
                  ? "cursor-not-allowed opacity-64 hover:bg-transparent"
                  : "hover:bg-accent/70 hover:text-foreground"
              }`}
              onClick={onSplitTerminalAction}
              label={splitTerminalActionLabel}
            >
              <SquareSplitHorizontal className="size-3.5" />
            </TerminalActionButton>
            <div className="h-4 w-px bg-border/60" />
            <TerminalActionButton
              disabled={!canOperateTerminal}
              className={`p-1.5 text-muted-foreground transition-colors ${
                hasReachedSplitLimit
                  ? "cursor-not-allowed opacity-64 hover:bg-transparent"
                  : "hover:bg-accent/70 hover:text-foreground"
              }`}
              onClick={onSplitTerminalVerticalAction}
              label={splitTerminalVerticalActionLabel}
            >
              <SquareSplitVertical className="size-3.5" />
            </TerminalActionButton>
            <div className="h-4 w-px bg-border/60" />
            <TerminalActionButton
              disabled={!canOperateTerminal}
              className="p-1.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
              onClick={onNewTerminalAction}
              label={newTerminalActionLabel}
            >
              <Plus className="size-3.5" />
            </TerminalActionButton>
            <div className="h-4 w-px bg-border/60" />
            <TerminalActionButton
              disabled={!canOperateTerminal}
              className="p-1.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
              onClick={() => confirmCloseTerminal(resolvedActiveTerminalId)}
              label={closeTerminalActionLabel}
            >
              <Trash2 className="size-3.5" />
            </TerminalActionButton>
          </div>
        </div>
      )}

      <div className="min-h-0 w-full flex-1">
        <div className="flex h-full min-h-0 bg-(--terminal-background)">
          <div className="min-w-0 flex-1">
            <div
              className="grid h-full w-full min-w-0 gap-0 overflow-hidden"
              style={
                splitDirection === "vertical"
                  ? {
                      gridTemplateRows: `repeat(${visibleTerminalIds.length}, minmax(0, 1fr))`,
                    }
                  : {
                      gridTemplateColumns: `repeat(${visibleTerminalIds.length}, minmax(0, 1fr))`,
                    }
              }
            >
              {visibleTerminalIds.map((terminalId) => {
                const terminalLaunchLocation = resolveTerminalLaunchLocation(terminalId);
                return (
                  <div
                    key={terminalId}
                    className={`min-h-0 min-w-0 ${
                      splitDirection === "vertical"
                        ? "border-t first:border-t-0"
                        : "border-l first:border-l-0"
                    } ${
                      terminalId === resolvedActiveTerminalId ? "border-border" : "border-border/70"
                    }`}
                    onPointerDown={() => {
                      if (terminalId !== resolvedActiveTerminalId) {
                        onActiveTerminalChange(terminalId);
                      }
                    }}
                  >
                    <TerminalViewport
                      advancedTypography={advancedTypography}
                      threadRef={threadRef}
                      threadId={threadId}
                      terminalId={terminalId}
                      terminalLabel={terminalLabelById.get(terminalId) ?? "Terminal"}
                      cwd={terminalLaunchLocation.cwd}
                      workspaceRoot={workspaceRoot}
                      {...(terminalLaunchLocation.worktreePath !== undefined
                        ? { worktreePath: terminalLaunchLocation.worktreePath }
                        : {})}
                      {...(terminalLaunchLocation.runtimeEnv
                        ? { runtimeEnv: terminalLaunchLocation.runtimeEnv }
                        : {})}
                      onSessionExited={(end) => onCloseTerminal(terminalId, end)}
                      onAddTerminalContext={onAddTerminalContext}
                      focusRequestId={focusRequestId}
                      autoFocus={autoFocus && terminalId === resolvedActiveTerminalId}
                      visible={visible}
                      resizeEpoch={resizeEpoch}
                      drawerHeight={drawerHeight}
                      keybindings={keybindings}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {hasTerminalSidebar && (
            <aside className="flex w-40 min-w-40 flex-col border-l border-border/60 bg-card/45">
              <div className="flex h-7 items-stretch justify-end border-b border-border/60">
                <div className="inline-flex h-full items-stretch">
                  <TerminalActionButton
                    disabled={!canOperateTerminal}
                    className={`inline-flex h-full items-center px-1.5 text-muted-foreground transition-colors ${
                      hasReachedSplitLimit
                        ? "cursor-not-allowed opacity-64 hover:bg-transparent"
                        : "hover:bg-accent/70 hover:text-foreground"
                    }`}
                    onClick={onSplitTerminalAction}
                    label={splitTerminalActionLabel}
                  >
                    <SquareSplitHorizontal className="size-3.5" />
                  </TerminalActionButton>
                  <TerminalActionButton
                    disabled={!canOperateTerminal}
                    className={`inline-flex h-full items-center border-l border-border/60 px-1.5 text-muted-foreground transition-colors ${
                      hasReachedSplitLimit
                        ? "cursor-not-allowed opacity-64 hover:bg-transparent"
                        : "hover:bg-accent/70 hover:text-foreground"
                    }`}
                    onClick={onSplitTerminalVerticalAction}
                    label={splitTerminalVerticalActionLabel}
                  >
                    <SquareSplitVertical className="size-3.5" />
                  </TerminalActionButton>
                  <TerminalActionButton
                    disabled={!canOperateTerminal}
                    className="inline-flex h-full items-center border-l border-border/60 px-1.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
                    onClick={onNewTerminalAction}
                    label={newTerminalActionLabel}
                  >
                    <Plus className="size-3.5" />
                  </TerminalActionButton>
                  <TerminalActionButton
                    disabled={!canOperateTerminal}
                    className="inline-flex h-full items-center border-l border-border/60 px-1.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
                    onClick={() => confirmCloseTerminal(resolvedActiveTerminalId)}
                    label={closeTerminalActionLabel}
                  >
                    <Trash2 className="size-3.5" />
                  </TerminalActionButton>
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
                {resolvedTerminalGroups.map((terminalGroup) => {
                  const isGroupActive =
                    terminalGroup.terminalIds.includes(resolvedActiveTerminalId);
                  const groupActiveTerminalId = isGroupActive
                    ? resolvedActiveTerminalId
                    : (terminalGroup.terminalIds[0] ?? resolvedActiveTerminalId);
                  const terminalCount = terminalGroup.terminalIds.length;
                  const isSplitGroup = terminalCount > 1;
                  const groupLabel = !isSplitGroup
                    ? "Single"
                    : terminalGroup.splitDirection === "vertical"
                      ? "Stacked"
                      : "Side by side";
                  const GroupIcon = !isSplitGroup
                    ? Square
                    : terminalGroup.splitDirection === "vertical"
                      ? SquareSplitVertical
                      : SquareSplitHorizontal;

                  return (
                    <div key={terminalGroup.id} className="pb-1">
                      {showGroupHeaders && (
                        <button
                          type="button"
                          className={`flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-2xs transition-colors ${
                            isGroupActive
                              ? "bg-accent/50 text-foreground"
                              : "text-muted-foreground hover:bg-accent/40 hover:text-foreground"
                          }`}
                          onClick={() => onActiveTerminalChange(groupActiveTerminalId)}
                        >
                          <GroupIcon className="size-3 shrink-0" />
                          <span className="min-w-0 flex-1 truncate text-left">{groupLabel}</span>
                          <span className="text-muted-foreground text-3xs tabular-nums">
                            {terminalCount}
                          </span>
                        </button>
                      )}

                      <div className="flex flex-col gap-0.5">
                        {terminalGroup.terminalIds.map((terminalId) => {
                          const isActive = terminalId === resolvedActiveTerminalId;
                          const terminalLabel = terminalLabelById.get(terminalId) ?? "Terminal";
                          const closeTerminalLabel = `Close ${terminalLabel}${
                            isActive && closeShortcutLabel ? ` (${closeShortcutLabel})` : ""
                          }`;
                          return (
                            <div
                              key={terminalId}
                              className={cn(
                                "group/tab flex h-7 w-full items-center gap-1 rounded-md pr-2 pl-1.5 text-xs transition-colors",
                                isActive
                                  ? "bg-accent text-foreground"
                                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                              )}
                            >
                              {canOperateTerminal ? (
                                <PanelTabCloseButton
                                  label={closeTerminalLabel}
                                  onClick={() => confirmCloseTerminal(terminalId)}
                                  tooltip={closeTerminalLabel}
                                >
                                  <TerminalSquare className="size-3 shrink-0" />
                                </PanelTabCloseButton>
                              ) : (
                                <TerminalSquare className="size-3 shrink-0" />
                              )}
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left"
                                onClick={() => onActiveTerminalChange(terminalId)}
                              >
                                <span className="truncate">{terminalLabel}</span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </aside>
          )}
        </div>
      </div>
    </aside>
  );
}
