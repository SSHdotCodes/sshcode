import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useParams, useRouteContext, useRouter } from "@tanstack/react-router";
import { type CSSProperties, useEffect } from "react";

import { AppearanceSync } from "../components/AppearanceSync";
import { CommandPalette } from "../components/CommandPaletteHost";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import {
  BotDialogsHost,
  CustomSnoozeDialogHost,
  UseInAnotherAppDialogHost,
} from "../components/LazyRootDialogs";
import { NavigationHistoryShortcuts } from "../components/NavigationHistoryShortcuts";
import { ReopenClosedViewShortcut } from "../components/ReopenClosedViewShortcut";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { Button } from "../components/ui/button";
import { SidebarProvider } from "../components/ui/sidebar";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { AnchoredToastProvider, ToastProvider } from "../components/ui/toast";
import { APP_DISPLAY_NAME } from "../branding";
import { environmentCatalog } from "../connection/catalog";
import { isElectron } from "../env";
import { useEnvironmentThemeSync } from "../hooks/useEnvironmentTheme";
import { usePrivacyLabel } from "../hooks/usePrivacyMode";
import { undoLatestThreadAction } from "../hooks/showThreadUndoNotice";
import { useWindowControlsInset } from "../hooks/useWindowControlsInset";
import { resolveWindowShortcutCommand } from "../keybindings";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { installDesktopPasteAsText } from "../lib/desktopPasteAsText";
import { isEditableFocused } from "../lib/editableFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { markServerReached } from "../lib/serverRetry";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { usePanelAnimationSettings } from "../panelAnimations";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { setActiveEnvironmentId, useThreadShell } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { startHostEnvironmentLookup } from "../state/primaryEnvironment";
import { primaryServerConfigAtom, primaryServerKeybindingsAtom } from "../state/server";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { openInMainWindow, savePopupBounds } from "./chatWindows";
import { KeepOnTopToggle } from "./KeepOnTopToggle";
import { onWindowMessage, postToOtherWindows } from "./windowMessages";

/**
 * The whole page of a window that shows one chat. What the app does once, however many windows
 * are open (alerts, badges, updates, background syncing), belongs to the main window and is
 * deliberately not here.
 */
export function ChatWindowShell() {
  const { signedIn } = useRouteContext({ strict: false }) as { readonly signedIn: boolean };
  const target = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const nothingToShow = target === null;
  useEffect(() => {
    if (nothingToShow) window.close();
  }, [nothingToShow]);
  if (!signedIn)
    return (
      <>
        <AppearanceSync />
        <SignedOut />
      </>
    );
  if (target?.kind !== "server") return null;
  return <ChatWindow threadRef={target.threadRef} />;
}

function SignedOut() {
  const router = useRouter();
  useEffect(() => {
    const check = () => void router.invalidate();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [router]);
  return (
    <StandalonePage tone="brand">
      <StandalonePageHeader
        eyebrow={APP_DISPLAY_NAME}
        title="Sign in to open this chat"
        description="Sign in in the main window, then come back here."
      />
      <div className="mt-6">
        <Button onClick={() => void openInMainWindow("/")}>Open main window</Button>
      </div>
    </StandalonePage>
  );
}

function ChatWindow({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const panelAnimations = usePanelAnimationSettings();
  const style = {
    "--panel-animation-duration": `${panelAnimations.durationMs}ms`,
    "--panel-exit-duration": `${panelAnimations.exitDurationMs}ms`,
    // Nothing stands before the title of a popup; the desktop window has its pin there.
    ...(isElectron ? {} : { "--workspace-titlebar-content-left": "var(--workspace-gutter-start)" }),
    ...useWindowControlsInset(),
  } as CSSProperties;

  useEffect(() => installDesktopPasteAsText(window.desktopBridge, window), []);
  useEffect(() => markServerReached(), []);

  return (
    <ToastProvider>
      <AnchoredToastProvider>
        <AppearanceSync />
        <ThemeSync />
        <TitleSync threadRef={threadRef} />
        <ActiveEnvironmentSync threadRef={threadRef} />
        <ConnectionChanges threadRef={threadRef} />
        {isElectron ? null : <PopupPresence threadRef={threadRef} />}
        <ConfirmDialogHost />
        <CustomSnoozeDialogHost />
        <BotDialogsHost />
        <UseInAnotherAppDialogHost />
        <ReopenClosedViewShortcut />
        <ChatWindowShortcuts />
        <CommandPalette>
          <SidebarProvider
            className="h-dvh! min-h-0!"
            data-panel-animations={panelAnimations.active ? "true" : "false"}
            defaultOpen={false}
            style={style}
          >
            <ThreadRouteView target={{ kind: "server", threadRef }} />
            <KeepOnTopToggle />
            <NavigationHistoryShortcuts />
          </SidebarProvider>
        </CommandPalette>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

function ThemeSync() {
  useEffect(startHostEnvironmentLookup, []);
  useEnvironmentThemeSync();
  return null;
}

function TitleSync({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const title = useThreadShell(threadRef)?.title;
  const privateLabel = usePrivacyLabel();
  useEffect(() => {
    document.title = title ? privateLabel("Chat", threadRef.threadId, title) : APP_DISPLAY_NAME;
  }, [privateLabel, threadRef.threadId, title]);
  return null;
}

/** The computer that new chats and shared settings refer to, as in the main window. */
function ActiveEnvironmentSync({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const primary = useAtomValue(primaryServerConfigAtom)?.environment.environmentId;
  useEffect(() => {
    setActiveEnvironmentId(primary ?? threadRef.environmentId);
  }, [primary, threadRef.environmentId]);
  return null;
}

/** Only the main window adds computers and signs in to them, so start over with its new list. */
function ConnectionChanges({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId } = threadRef;
  useEffect(
    () =>
      onWindowMessage((message) => {
        if (message.type !== "connections-changed") return;
        const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
        const connection = appAtomRegistry.get(
          environmentPresentations.presentationAtom(environmentId),
        )?.connection;
        if (catalog.isReady && connection?.phase !== "connected") window.location.reload();
      }),
    [environmentId],
  );
  return null;
}

/** Tells the main tab which chat this popup shows, as the desktop app knows by itself. */
function PopupPresence({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  useEffect(() => {
    const { name } = window;
    const say = () =>
      postToOtherWindows({
        type: "chat-popup",
        name,
        environmentId,
        threadId,
        focused: document.hasFocus(),
      });
    const leave = () => {
      savePopupBounds();
      postToOtherWindows({ type: "chat-popup-gone", name });
    };
    // Kept from the moment it opens, and as it was left: the next popup goes beside this one.
    const settle = () => {
      savePopupBounds();
      say();
    };
    settle();
    window.addEventListener("focus", say);
    window.addEventListener("blur", settle);
    window.addEventListener("pageshow", say);
    window.addEventListener("pagehide", leave);
    const unsubscribe = onWindowMessage((message) => {
      if (message.type === "chat-popup-who") say();
    });
    return () => {
      window.removeEventListener("focus", say);
      window.removeEventListener("blur", settle);
      window.removeEventListener("pageshow", say);
      window.removeEventListener("pagehide", leave);
      unsubscribe();
    };
  }, [environmentId, threadId]);
  return null;
}

/** The app-wide shortcuts that mean something here. A new chat starts in the main window. */
function ChatWindowShortcuts() {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isCommandPaletteOpen()) return;
      const command = resolveWindowShortcutCommand(event, keybindings, {
        readContext: () => ({
          terminalFocus: isTerminalFocused(),
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          editableFocus: isEditableFocused(event.target),
          modelPickerOpen: isModelPickerOpen(),
        }),
      });
      if (command === "thread.undo") {
        if (event.repeat || isModelPickerOpen() || !undoLatestThreadAction()) return;
      } else if (
        command === "chat.new" ||
        command === "chat.newLocal" ||
        command === "chat.newWithoutProject"
      ) {
        void openInMainWindow("/");
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keybindings]);
  return null;
}
