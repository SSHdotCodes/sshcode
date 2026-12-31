import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useParams, useRouteContext, useRouter } from "@tanstack/react-router";
import { type CSSProperties, useEffect } from "react";

import { AppDialogHosts } from "../components/AppDialogHosts";
import { AppearanceSync } from "../components/AppearanceSync";
import { CommandPalette } from "../components/CommandPaletteHost";
import { NavigationHistoryShortcuts } from "../components/NavigationHistoryShortcuts";
import { ReopenClosedViewShortcut } from "../components/ReopenClosedViewShortcut";
import { ScreenReaderAnnouncer } from "../components/ScreenReaderAnnouncer";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { Button } from "../components/ui/button";
import { SidebarProvider } from "../components/ui/sidebar";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { AnchoredToastProvider, ToastProvider } from "../components/ui/toast";
import { APP_DISPLAY_NAME } from "../branding";
import { environmentCatalog } from "../connection/catalog";
import { isElectron } from "../env";
import { useEnvironmentThemeSync } from "../hooks/useEnvironmentTheme";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { usePrivacyLabel, usePrivacyMode } from "../hooks/usePrivacyMode";
import { undoLatestThreadAction } from "../hooks/showThreadUndoNotice";
import { useWindowControlsInset } from "../hooks/useWindowControlsInset";
import { listenForWindowShortcuts } from "../lib/windowShortcuts";
import { ShowStage } from "../components/fun/shows";
import { installDesktopEditHistory } from "../lib/desktopEditHistory";
import { installDesktopPasteAsText } from "../lib/desktopPasteAsText";
import { isEditableFocused } from "../lib/editableFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { markServerReached } from "../lib/serverRetry";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { usePanelAnimationSettings } from "../panelAnimations";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell, setActiveEnvironmentId, useThreadShell } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { startHostEnvironmentLookup } from "../state/primaryEnvironment";
import { primaryServerConfigAtom, primaryServerKeybindingsAtom } from "../state/server";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { openInMainWindow } from "./chatWindows";
import { KeepOnTopToggle } from "./KeepOnTopToggle";
import { tellPopupPresence } from "./popupPresence";
import { onWindowMessage } from "./windowMessages";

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
  const hideNames = usePrivacyMode();
  const panelAnimations = usePanelAnimationSettings();
  const style = {
    "--panel-animation-duration": `${panelAnimations.durationMs}ms`,
    "--panel-exit-duration": `${panelAnimations.exitDurationMs}ms`,
    // Nothing stands before the title of a popup; the desktop window has its pin there.
    ...(isElectron ? {} : { "--workspace-titlebar-content-left": "var(--workspace-gutter-start)" }),
    ...useWindowControlsInset(),
  } as CSSProperties;

  useEffect(() => installDesktopPasteAsText(window.desktopBridge, window), []);
  useEffect(() => installDesktopEditHistory(window.desktopBridge), []);
  useEffect(() => markServerReached(), []);

  return (
    <ToastProvider hideNames={hideNames}>
      <AnchoredToastProvider hideNames={hideNames}>
        <AppearanceSync />
        <ThemeSync />
        <TitleSync threadRef={threadRef} />
        <ActiveEnvironmentSync threadRef={threadRef} />
        <ConnectionChanges threadRef={threadRef} />
        {isElectron ? null : <PopupPresence threadRef={threadRef} />}
        <ScreenReaderAnnouncer />
        <AppDialogHosts />
        <ShowStage />
        <ReopenClosedViewShortcut />
        <ChatWindowShortcuts threadRef={threadRef} />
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
  useEffect(() => tellPopupPresence({ environmentId, threadId }), [environmentId, threadId]);
  return null;
}

/** The app-wide shortcuts that mean something here. A new chat starts in the main window. */
function ChatWindowShortcuts({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const handleNewThread = useNewThreadHandler();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  useEffect(() => {
    return listenForWindowShortcuts(
      keybindings,
      (event) => ({
        terminalFocus: isTerminalFocused(),
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        editableFocus: isEditableFocused(event.target),
        modelPickerOpen: isModelPickerOpen(),
      }),
      (event, command) => {
        if (command === "thread.undo") {
          if (event.repeat || isModelPickerOpen() || !undoLatestThreadAction()) return;
        } else if (
          command === "chat.new" ||
          command === "chat.newLocal" ||
          command === "chat.newWithoutProject"
        ) {
          if (!event.repeat) {
            const thread = command === "chat.newLocal" ? readThreadShell(threadRef) : null;
            if (thread)
              void handleNewThread(scopeProjectRef(threadRef.environmentId, thread.projectId));
            else void openInMainWindow("/");
          }
        } else return;
        event.preventDefault();
        event.stopPropagation();
      },
    );
  }, [handleNewThread, keybindings, threadRef]);
  return null;
}
