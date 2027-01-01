// The palette's shortcuts and dialog state, mounted for the life of the app. The dialog's
// contents (CommandPalette.tsx) are their own chunk, fetched while the app is idle.
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useReducer, useRef, useState } from "react";

import { isChatWindow } from "../chatWindow/chatWindowRole";
import { onOpenCommandPalette, useCommandPalettePopupMount } from "../commandPaletteBus";
import { ComposerHandleContext } from "../composerHandleContext";
import { readConfirmDialogState } from "../confirmDialog";
import { useTheme } from "../hooks/useTheme";
import { isKeyboardShortcutsHelpEvent, resolveShortcutCommand } from "../keybindings";
import { whenIdle } from "../lib/idleWork";
import { lazyWithPreload } from "../lib/lazyWithPreload";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { reduceCommandPaletteUiState, type SearchOverlayMode } from "./CommandPalette.logic";
import { toggleThemeEditorForTheme } from "./settings/themeEditorStore";
import { CommandDialog } from "./ui/command";
import { stackedThreadToast, toastManager } from "./ui/toast";

const LazyCommandPaletteDialog = lazyWithPreload(() =>
  import("./CommandPalette").then((module) => module.CommandPaletteDialog),
);

const OVERLAY_MODE_BY_COMMAND = {
  "commandPalette.toggle": "command",
  "filePicker.toggle": "files",
  "projectSearch.toggle": "content",
} as const satisfies Partial<Record<string, SearchOverlayMode>>;

function overlayModeForCommand(command: string | null): SearchOverlayMode | null {
  if (command === null) return null;
  return command in OVERLAY_MODE_BY_COMMAND
    ? OVERLAY_MODE_BY_COMMAND[command as keyof typeof OVERLAY_MODE_BY_COMMAND]
    : null;
}

export const APPEARANCE_OPTIONS = [
  { mode: "system", label: "System", icon: MonitorIcon },
  { mode: "light", label: "Light", icon: SunIcon },
  { mode: "dark", label: "Dark", icon: MoonIcon },
] as const;

export function notifyThemeSaveFailure(): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "Couldn't save theme selection",
      description: "Try again.",
    }),
  );
}

export function CommandPalette({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [state, change] = useReducer(reduceCommandPaletteUiState, {
    open: false,
    mode: "command",
    openIntent: null,
  });
  useCommandPalettePopupMount(state.open);
  const setOpen = useCallback((open: boolean) => change({ _tag: "SetOpen", open }), []);
  /** Opens something. A question that waits for its answer lies above it, so that comes first. */
  const dispatch = useCallback((action: Parameters<typeof change>[0]) => {
    if (readConfirmDialogState().status !== "confirming") change(action);
  }, []);
  const toggleMode = useCallback(
    (mode: SearchOverlayMode) => dispatch({ _tag: "ToggleMode", mode }),
    [dispatch],
  );
  const openAddProject = useCallback(() => dispatch({ _tag: "OpenAddProject" }), [dispatch]);
  const openNewThreadIn = useCallback(() => dispatch({ _tag: "OpenNewThreadIn" }), [dispatch]);
  const clearOpenIntent = useCallback(() => change({ _tag: "ClearOpenIntent" }), []);
  // The app goes inert while the palette is open, which drops its focus. Note
  // what had focus as the palette opens, ahead of the inert commit.
  const [returnFocusTarget, setReturnFocusTarget] = useState<Element | null>(null);
  const [wasOpen, setWasOpen] = useState(state.open);
  // Opened again while it still fades out, it must start over, not go on with the old search.
  const [opening, setOpening] = useState(0);
  if (state.open !== wasOpen) {
    setWasOpen(state.open);
    if (state.open) {
      // Reopening mid-fade replaces the old search input. Keep its original opener.
      const target = document.activeElement;
      if (!target?.closest("[data-command-palette]")) setReturnFocusTarget(target);
      setOpening(opening + 1);
    }
  }
  // Mounted from the first open on, so its chunk is not asked for during startup and it
  // stays around to animate closed.
  const [hasOpened, setHasOpened] = useState(false);
  if (state.open && !hasOpened) setHasOpened(true);
  // Going inert restyles every element in the app (~17 ms), so it waits until the palette has
  // faded in and the page is idle. It lifts in the commit that closes the palette.
  const appRef = useRef<HTMLDivElement>(null);
  const [appInert, setAppInert] = useState(false);
  if (appInert && !state.open) setAppInert(false);
  useEffect(() => {
    if (!state.open) return;
    const palette = () => document.querySelector<HTMLElement>("[data-command-palette]");
    const input = () => palette()?.querySelector("input");
    // Until then, a background call that takes the focus gives it right back.
    const keepFocus = ({ target }: FocusEvent) => {
      if (target instanceof Node && appRef.current?.contains(target)) input()?.focus();
    };
    let open = true;
    const goInert = () => {
      if (open) setAppInert(true);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const field = input();
        // Its code is still loading: keys must not reach the app meanwhile.
        if (!field) return goInert();
        if (!palette()?.contains(document.activeElement)) field.focus();
        timer = setTimeout(() => whenIdle(goInert), 300);
      });
    });
    document.addEventListener("focusin", keepFocus);
    return () => {
      open = false;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener("focusin", keepFocus);
    };
  }, [state.open]);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { theme, themeHalves, resolvedTheme, appearanceMode, setAppearanceMode } = useTheme();
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const terminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );
  const previewOpen = useRightPanelStore((state) =>
    routeThreadRef
      ? selectActiveRightPanel(state.byThreadKey, routeThreadRef) === "preview"
      : false,
  );

  useEffect(() => {
    if (!state.open) return;
    const onEscapeKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        readConfirmDialogState().status === "confirming"
      )
        return;
      if (event.isComposing || event.keyCode === 229) {
        event.stopPropagation();
        return;
      }
      // Holding Escape after leaving file search must not dismiss the palette too.
      if (!event.repeat && state.mode === "command") return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggleMode("command");
    };
    window.addEventListener("keydown", onEscapeKeyDown, true);
    return () => window.removeEventListener("keydown", onEscapeKeyDown, true);
  }, [state.mode, state.open, toggleMode]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent, beforeEditor = false) => {
      if (event.defaultPrevented) return;
      // Resolve with the complete shortcut context so customized bindings
      // using any documented `when` condition (e.g. previewFocus) work.
      const command = resolveShortcutCommand(event, keybindings, {
        readContext: () => ({
          terminalFocus: isTerminalFocused(),
          terminalOpen,
          previewFocus: isPreviewFocused(),
          previewOpen,
          modelPickerOpen: composerHandleRef.current?.isModelPickerOpen() ?? false,
        }),
      });
      if (beforeEditor && command !== "notes.open") return;
      if (
        command === null &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        isKeyboardShortcutsHelpEvent(event, navigator.platform) &&
        !isTerminalFocused()
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) toggleMode("shortcuts");
        return;
      }
      if (command === "appearance.cycle") {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        const nextMode =
          appearanceMode === "system" ? "light" : appearanceMode === "light" ? "dark" : "system";
        if (!setAppearanceMode(nextMode)) {
          notifyThemeSaveFailure();
        } else {
          toastManager.add({
            id: "appearance-cycle",
            title: `Appearance: ${APPEARANCE_OPTIONS.find((option) => option.mode === nextMode)?.label}`,
            timeout: 1500,
          });
        }
        return;
      }
      if (command === "theme.select") {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        dispatch({ _tag: "OpenChangeTheme" });
        return;
      }
      if (command === "themeEditor.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        toggleThemeEditorForTheme({
          theme,
          themeHalves,
          initialAppearance: resolvedTheme,
        });
        return;
      }
      if (command === "notes.open") {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        setOpen(false);
        void navigate({ to: "/notes" });
        return;
      }
      if (command === "usage.open") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        void navigate({ to: "/usage" });
        return;
      }
      const mode = overlayModeForCommand(command);
      if (mode === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggleMode(mode);
    };
    // Tiptap also takes Mod+Shift+I for italics. Let the configured Notes shortcut
    // run first, leaving plain Mod+I and other editing keys to the composer.
    const beforeComposer = (event: globalThis.KeyboardEvent) => {
      if (
        event.shiftKey &&
        (event.metaKey || event.ctrlKey) &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        event.target instanceof HTMLElement &&
        event.target.closest('[data-composer-rich-text="true"]') !== null
      ) {
        onKeyDown(event, true);
      }
    };
    window.addEventListener("keydown", beforeComposer, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", beforeComposer, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    appearanceMode,
    dispatch,
    keybindings,
    navigate,
    previewOpen,
    resolvedTheme,
    setAppearanceMode,
    setOpen,
    terminalOpen,
    theme,
    themeHalves,
    toggleMode,
  ]);

  // A chat's own window is about its chat; there it loads when first asked for.
  useEffect(() => (isChatWindow() ? undefined : whenIdle(LazyCommandPaletteDialog.preload)), []);

  useEffect(
    () =>
      onOpenCommandPalette(
        (detail) => {
          if (detail.open === "new-thread-in") {
            openNewThreadIn();
          } else if (detail.open === "add-project") {
            openAddProject();
          } else if (detail.open === "pinned-messages") {
            dispatch({ _tag: "OpenPinnedMessages" });
          } else if (detail.query !== undefined) {
            dispatch({
              _tag: "OpenSearch",
              query: detail.query,
              ...(detail.linkedThreads ? { linkedThreads: detail.linkedThreads } : {}),
            });
          } else {
            dispatch({ _tag: "SetOpen", open: true });
          }
        },
        () => setOpen(false),
      ),
    [dispatch, openAddProject, openNewThreadIn, setOpen],
  );

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <CommandDialog
        open={state.open}
        onOpenChange={(open, eventDetails) => {
          if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
            eventDetails.cancel();
            toggleMode("command");
            return;
          }
          setOpen(open);
        }}
      >
        {/* Block background focus calls while the palette is open. */}
        <div ref={appRef} className="contents" inert={appInert}>
          {children}
        </div>
        {hasOpened ? (
          <LazyCommandPaletteDialog
            opening={opening}
            returnFocusTarget={returnFocusTarget}
            mode={state.mode}
            openIntent={state.openIntent}
            setOpen={setOpen}
            openOverlayMode={toggleMode}
            clearOpenIntent={clearOpenIntent}
          />
        ) : null}
      </CommandDialog>
    </ComposerHandleContext>
  );
}
