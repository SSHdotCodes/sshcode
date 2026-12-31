import { DraftSyncCoordinator } from "../state/DraftSyncCoordinator";
import { IntroductionConflictNotice } from "../components/cloud/IntroductionConflictNotice";
import { PermissionUpdateNotice } from "../components/PermissionUpdateNotice";
import { type ServerLifecycleWelcomePayload } from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  Outlet,
  Link,
  redirect,
  createRootRoute,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { APP_DISPLAY_NAME } from "../branding";
import { DocumentTitleSync } from "../components/DocumentTitleSync";
import { AppDialogHosts } from "../components/AppDialogHosts";
import { AppearanceSync } from "../components/AppearanceSync";
import { WorkspaceShortcuts } from "../components/WorkspaceShortcuts";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import {
  BotDialogsHost,
  ConnectOnboardingDialog,
  CustomSnoozeDialogHost,
  RelayClientInstallDialog,
  RemoteLinkInviteDialogHost,
  UseInAnotherAppDialogHost,
  UnsavedFileSaves,
} from "../components/LazyRootDialogs";
import { ChatSurfaceHost } from "../components/chat/ChatSurfaceHost";
import { CommandPalette } from "../components/CommandPaletteHost";
import { KeybindingsConfigWarning } from "../components/KeybindingsConfigWarning";
import { FirstRunGate } from "../components/onboarding/FirstRunGate";
import { RootRouteErrorView } from "../components/RootRouteErrorView";
import { SshPasswordPromptDialog } from "../components/desktop/SshPasswordPromptDialog";
import { SnapShotCoordinator } from "../components/desktop/SnapShotCoordinator";
import { SettingsRepairNotice } from "../components/desktop/SettingsRepairNotice";
import { ServerTroubleNotice } from "../components/desktop/ServerTroubleNotice";
import { DesktopAppActivationCoordinator } from "../components/desktop/DesktopAppActivationCoordinator";
import { DesktopWebLinkCoordinator } from "../components/desktop/DesktopWebLinkCoordinator";
import { RunningThreadKeepAlive } from "../components/desktop/RunningThreadKeepAlive";
import { markServerReached } from "../lib/serverRetry";
import { DesktopEarlyLaunchReconnect } from "../components/desktop/DesktopEarlyLaunchReconnect";
import { OutsideAgentPrompt } from "../components/OutsideAgentPrompt";
import { ProviderUpdateLaunchNotification } from "../components/ProviderUpdateLaunchNotification";
import { ExpiringAllowanceNotice } from "../components/ExpiringAllowanceNotice";
import { LimitPaceWarning } from "../components/LimitPaceWarning";
import { ModelManagerNotice } from "../components/ModelManagerNotice";
import { DesktopUpdateLaunchNotice } from "../components/sidebar/updateEverythingRun";
import { LegacyThreadMigrationToast } from "../components/LegacyThreadMigrationToast";
import { KeepAwakeCoordinator } from "../components/KeepAwakeCoordinator";
import { MenuBarStatusCoordinator } from "../components/MenuBarStatusCoordinator";
import { AutoModelSwitchSeed } from "../autoModel/AutoModelSwitchSeed";
import { ScreenReaderAnnouncer } from "../components/ScreenReaderAnnouncer";
import { SharedChoicesSync } from "../components/SharedChoicesSync";
import { ThreadNotificationCoordinator } from "../components/ThreadNotificationCoordinator";
import { EndedSignInCoordinator } from "../components/EndedSignInCoordinator";
import { ReopenClosedViewShortcut } from "../components/ReopenClosedViewShortcut";
import { ProjectCloneToastCoordinator } from "../components/ProjectCloneToastCoordinator";
import { PullRequestGuideRunCoordinator } from "../components/pullRequest/guide/PullRequestGuideRunCoordinator";
import { SlowRpcRequestToastCoordinator } from "../components/SlowRpcRequestToastCoordinator";
import { ChatGptWelcomeCoordinator } from "../components/settings/ChatGptWelcomeCoordinator";
import { ProviderAuthCallbackCoordinator } from "../components/settings/ProviderAuthCallbackCoordinator";
import { ThemeEditorHost } from "../components/settings/ThemeEditorHost";
import { startHostEnvironmentLookup } from "../state/primaryEnvironment";
import { useDefaultThemeAdoption } from "../hooks/useDefaultTheme";
import { useEnvironmentThemeSync } from "../hooks/useEnvironmentTheme";
import { Button } from "../components/ui/button";
import {
  AnchoredToastProvider,
  stackedThreadToast,
  ToastProvider,
  toastManager,
} from "../components/ui/toast";
import { toastPositionForPath } from "../components/ui/toast.logic";
import { isElectron } from "../env";
import { ChatWindowsCoordinator } from "../chatWindow/ChatWindowsCoordinator";
import { usePrivacyMode } from "../hooks/usePrivacyMode";
import { useClientSettings } from "../hooks/useSettings";
import { migrateFollowUpBehaviorToSteer } from "../forkMigrations";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "../logicalProject";
import { useUiStateStore } from "../uiStateStore";
import { syncBrowserChromeTheme } from "../hooks/useTheme";
import { configureClientTracing } from "../observability/clientTracing";
import { resolveInitialServerAuthGateState } from "../environments/primary";
import {
  clearOpenedHostedPairingRequest,
  openedHostedPairingRequest,
  isHostedStaticApp,
} from "../hostedPairing";
import { useHostedPromptLinkLanding } from "../components/promptLinks/HostedPromptLinkLanding";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { useAtomValue } from "@effect/atom-react";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import {
  primaryServerConfigAtom,
  primaryServerConfigEventAtom,
  primaryServerWelcomeAtom,
} from "../state/server";
import { readProject, setActiveEnvironmentId, useActiveEnvironmentId } from "../state/entities";
import {
  createKeybindingsUpdateToastController,
  type KeybindingsUpdateToastController,
} from "../components/KeybindingsUpdateToast.logic";

import { getDesktopSnapShotBridge } from "../lib/desktopSnapShot";
import { installDesktopEditHistory } from "../lib/desktopEditHistory";
import { installDesktopPasteAsText } from "../lib/desktopPasteAsText";
import { installFullscreenVideoFocus } from "../lib/fullscreenVideoFocus";
import { shouldResumeSnapShotSetupOnStartup } from "../lib/snapShotSetupResume";

export const Route = createRootRoute({
  beforeLoad: async ({ location }) => {
    if (
      location.pathname === "/pair" &&
      openedHostedPairingRequest(new URL(window.location.href)) !== null
    ) {
      return {
        authGateState: {
          status: "hosted-pairing",
        } as const,
      };
    }

    if (location.pathname !== "/pair") {
      clearOpenedHostedPairingRequest();
    }

    if (isLocalEnvironmentDisabled() || isHostedStaticApp(new URL(window.location.href))) {
      return {
        authGateState: {
          status: "hosted-static",
        } as const,
      };
    }

    const authGateState = await resolveInitialServerAuthGateState();
    if (
      authGateState.status === "requires-auth" &&
      authGateState.urlPairing !== undefined &&
      location.pathname.replace(/\/+$/, "") !== "/pair"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    if (
      authGateState.status === "authenticated" &&
      getDesktopSnapShotBridge() &&
      shouldResumeSnapShotSetupOnStartup() &&
      location.pathname !== "/settings/snap-shot"
    ) {
      throw redirect({ to: "/settings/snap-shot", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: RootRouteView,
  errorComponent: RootRouteErrorView,
  notFoundComponent: RootRouteNotFoundView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteNotFoundView() {
  return (
    <main className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <h1 className="text-lg font-medium text-foreground">Page not found</h1>
        <p className="text-sm text-muted-foreground">
          This link doesn't point to a page in {APP_DISPLAY_NAME}. Go home to choose a project or
          start a chat.
        </p>
        <Button render={<Link to="/" replace />}>Go home</Button>
      </div>
    </main>
  );
}

function RootRouteView() {
  const hideNames = usePrivacyMode();
  useEffect(() => installDesktopPasteAsText(window.desktopBridge, window), []);
  useEffect(() => installDesktopEditHistory(window.desktopBridge), []);
  useEffect(installFullscreenVideoFocus, []);
  useEffect(() => markServerReached(), []);
  useEffect(() => {
    void migrateFollowUpBehaviorToSteer().catch((error: unknown) => {
      console.warn("[fork-migration] steer default migration failed", error);
    });
  }, []);
  const pathname = useLocation({ select: (location) => location.pathname });
  const { authGateState } = Route.useRouteContext();
  const primaryEnvironmentAuthenticated = authGateState.status === "authenticated";
  const [hasVisitedWelcome, setHasVisitedWelcome] = useState(pathname === "/welcome");
  const hostedPromptLinkLanding = useHostedPromptLinkLanding(
    authGateState.status === "hosted-static",
  );

  // EventRouter remounts after setup. Remember that visit so its startup navigation
  // cannot replace the destination the user just chose.
  if (pathname === "/welcome" && !hasVisitedWelcome) setHasVisitedWelcome(true);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      syncBrowserChromeTheme();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [pathname]);

  if (pathname === "/pair" || pathname === "/connect" || pathname === "/connect-agent") {
    return (
      <>
        <DocumentTitleSync readPrimaryServerConfig={primaryEnvironmentAuthenticated} />
        <Outlet />
      </>
    );
  }

  // Ahead of first-run onboarding, which would otherwise send a new visitor to the welcome
  // wizard and lose the link.
  if (hostedPromptLinkLanding !== null) {
    return (
      <>
        <DocumentTitleSync readPrimaryServerConfig={primaryEnvironmentAuthenticated} />
        {hostedPromptLinkLanding}
      </>
    );
  }

  // Show onboarding over the workspace, keeping automatic thread navigation
  // and other startup dialogs suspended until setup finishes.
  if (pathname === "/welcome") {
    return (
      <ToastProvider hideNames={hideNames}>
        <AnchoredToastProvider hideNames={hideNames}>
          <DocumentTitleSync readPrimaryServerConfig={primaryEnvironmentAuthenticated} />
          <AppearanceSync />
          <EnvironmentThemeSync />
          {isElectron ? <ServerTroubleNotice /> : null}
          <ProviderAuthCallbackCoordinator />
          <CustomSnoozeDialogHost />
          <RemoteLinkInviteDialogHost />
          <BotDialogsHost />
          <UseInAnotherAppDialogHost />
          <IntroductionConflictNotice />
          <CommandPalette>
            <AppSidebarLayout>
              <Outlet />
            </AppSidebarLayout>
          </CommandPalette>
        </AnchoredToastProvider>
      </ToastProvider>
    );
  }

  if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
    return (
      <>
        <DocumentTitleSync readPrimaryServerConfig={primaryEnvironmentAuthenticated} />
        <Outlet />
      </>
    );
  }

  const appShell = (
    <CommandPalette>
      <AppSidebarLayout>
        <WorkspaceShortcuts />
        <ChatSurfaceHost />
        <Outlet />
      </AppSidebarLayout>
    </CommandPalette>
  );

  // FirstRunGate holds back everything below it — including EventRouter,
  // whose welcome payload navigates into a thread — until the first-run
  // decision is known, so a fresh install renders nothing (not the shell,
  // not a flash of threads) before landing on the welcome wizard.
  return (
    <ToastProvider hideNames={hideNames} position={toastPositionForPath(pathname)}>
      <AnchoredToastProvider hideNames={hideNames}>
        <DocumentTitleSync readPrimaryServerConfig={primaryEnvironmentAuthenticated} />
        <AppearanceSync />
        <EnvironmentThemeSync />
        {isElectron ? <ServerTroubleNotice /> : null}
        <ProviderAuthCallbackCoordinator />
        <ChatGptWelcomeCoordinator />
        <FirstRunGate
          enabled={primaryEnvironmentAuthenticated}
          hostedStatic={authGateState.status === "hosted-static"}
        >
          {primaryEnvironmentAuthenticated ? <AuthenticatedTracingBootstrap /> : null}
          {primaryEnvironmentAuthenticated ? <DesktopAppActivationCoordinator /> : null}
          {primaryEnvironmentAuthenticated ? <DesktopWebLinkCoordinator /> : null}
          {isElectron ? <RunningThreadKeepAlive /> : null}
          {isElectron && primaryEnvironmentAuthenticated ? <DesktopEarlyLaunchReconnect /> : null}
          {!isElectron && primaryEnvironmentAuthenticated ? <EndedSignInCoordinator /> : null}
          <OutsideAgentPrompt />
          <RelayClientInstallDialog />
          <ConnectOnboardingDialog />
          <SshPasswordPromptDialog />
          <SnapShotCoordinator />
          <ScreenReaderAnnouncer />
          <ThreadNotificationCoordinator />
          <ChatWindowsCoordinator />
          <AutoModelSwitchSeed />
          <SharedChoicesSync />
          <DraftSyncCoordinator />
          <UnsavedFileSaves />
          <MenuBarStatusCoordinator />
          <KeepAwakeCoordinator />
          <ReopenClosedViewShortcut />
          <AppDialogHosts />
          <RemoteLinkInviteDialogHost />
          <IntroductionConflictNotice />
          <SlowRpcRequestToastCoordinator />
          <PermissionUpdateNotice />
          {primaryEnvironmentAuthenticated ? <LegacyThreadMigrationToast /> : null}
          <ProjectCloneToastCoordinator />
          <PullRequestGuideRunCoordinator />
          <HostedStaticEnvironmentBootstrap />
          {primaryEnvironmentAuthenticated ? (
            <EventRouter skipInitialBootstrapNavigation={hasVisitedWelcome} />
          ) : null}
          {primaryEnvironmentAuthenticated ? <ProviderUpdateLaunchNotification /> : null}
          {primaryEnvironmentAuthenticated ? <LimitPaceWarning /> : null}
          {primaryEnvironmentAuthenticated ? <ExpiringAllowanceNotice /> : null}
          {primaryEnvironmentAuthenticated ? <ModelManagerNotice /> : null}
          {isElectron ? <DesktopUpdateLaunchNotice /> : null}
          <SettingsRepairNotice />
          {appShell}
          {/* Above the router: a theme draft is judged by walking the app, so the
              editor has to survive navigation away from settings. */}
          <ThemeEditorHost />
        </FirstRunGate>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

/** Follows the palette the primary environment's machine publishes, if any. */
function EnvironmentThemeSync() {
  useEffect(startHostEnvironmentLookup, []);
  useEnvironmentThemeSync();
  // Ordered after the palette sync so a first-run client adopting the
  // environment's own theme finds it already in the library.
  useDefaultThemeAdoption();
  return null;
}

function HostedStaticEnvironmentBootstrap() {
  const { environments } = useEnvironments();
  const activeEnvironmentId = useActiveEnvironmentId();

  useEffect(() => {
    if (
      environments.some(
        (environment) => environment.entry.target._tag === "PrimaryConnectionTarget",
      )
    ) {
      return;
    }

    if (activeEnvironmentId) {
      return;
    }

    const firstSavedEnvironment = environments[0];
    if (!firstSavedEnvironment) {
      return;
    }

    setActiveEnvironmentId(firstSavedEnvironment.environmentId);
  }, [activeEnvironmentId, environments]);

  return null;
}

function AuthenticatedTracingBootstrap() {
  useEffect(() => {
    void configureClientTracing();
  }, []);

  return null;
}

function EventRouter({
  skipInitialBootstrapNavigation,
}: {
  readonly skipInitialBootstrapNavigation: boolean;
}) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironment = usePrimaryEnvironment();
  const serverConfig = useAtomValue(primaryServerConfigAtom);
  const serverConfigEvent = useAtomValue(primaryServerConfigEventAtom);
  const serverWelcome = useAtomValue(primaryServerWelcomeAtom);
  const readPathname = useEffectEvent(() => pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);
  const skipInitialBootstrapNavigationRef = useRef(skipInitialBootstrapNavigation);
  const handledConfigEventRef = useRef(serverConfigEvent);
  const [keybindingsToastController] = useState<KeybindingsUpdateToastController>(() =>
    createKeybindingsUpdateToastController({}),
  );

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    setActiveEnvironmentId(payload.environment.environmentId);
    void (async () => {
      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      const bootstrapProject = readProject(
        scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
      );
      const bootstrapProjectKey =
        (bootstrapProject
          ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
          : null) ??
        (serverConfig?.cwd
          ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
          : null) ??
        scopedProjectKey(
          scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
        );
      useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);

      if (readPathname() !== "/") {
        return;
      }
      if (skipInitialBootstrapNavigationRef.current) {
        skipInitialBootstrapNavigationRef.current = false;
        handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: payload.environment.environmentId,
          threadId: payload.bootstrapThreadId,
        },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });

  const handleServerConfigUpdated = useEffectEvent(() => {
    const decision = keybindingsToastController.handle(serverConfigEvent);
    if (!decision) {
      return;
    }

    if (decision._tag === "Success") {
      toastManager.add({
        type: "success",
        title: "Keybindings updated",
        description: "Keybindings configuration reloaded successfully.",
      });
      return;
    }

    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: "Some keybindings could not be read",
        description: (
          <KeybindingsConfigWarning
            message={decision.message}
            environmentId={primaryEnvironment?.environmentId ?? null}
            configPath={serverConfig?.keybindingsConfigPath ?? null}
            availableEditors={serverConfig?.availableEditors ?? []}
          />
        ),
      }),
    );
  });

  useEffect(() => {
    if (!serverConfig) {
      return;
    }

    setActiveEnvironmentId(serverConfig.environment.environmentId);
  }, [serverConfig]);

  useEffect(() => {
    handleWelcome(serverWelcome);
  }, [serverWelcome]);

  useEffect(() => {
    if (serverConfigEvent === null || handledConfigEventRef.current === serverConfigEvent) {
      return;
    }
    handledConfigEventRef.current = serverConfigEvent;
    handleServerConfigUpdated();
  }, [serverConfigEvent]);

  return null;
}
