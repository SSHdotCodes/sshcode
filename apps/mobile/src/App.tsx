import { AutoModelSwitchSeed } from "./features/autoModel/AutoModelToggle";
import { ChatTabSelectionSync } from "./features/chatTabs/ChatTabSelectionSync";
import { IntroductionConflictAlert } from "./features/connection/IntroductionConflictAlert";
import { PermissionUpdateNotice } from "./components/PermissionUpdateNotice";
import { requireOptionalNativeModule } from "expo";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useState } from "react";
import { StatusBar } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardController, KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  createNavigationContainerRef,
  createStaticNavigation,
  type NavigationState,
} from "@react-navigation/native";

import { RegistryContext } from "@effect/atom-react";
import { ThreadArrangementHost } from "./features/threads/ThreadArrangementSheet";
import { RemoteLinkInviteSheetHost } from "./features/threads/RemoteLinkInviteSheet";
import { ComposerAutocorrectHost } from "./features/autocorrect/ComposerAutocorrectHost";
import { ConfirmDialogHost } from "./components/ConfirmDialogHost";
import { CloudAuthProvider } from "./features/cloud/CloudAuthProvider";
import { prepareNativeShowcaseCapture } from "./features/showcase/nativeShowcaseScene";
import { IncomingShareProvider } from "./features/sharing/IncomingShareProvider";
import {
  AppearancePreferencesProvider,
  useAppearancePreferences,
} from "./features/settings/appearance/AppearancePreferencesProvider";
import {
  markLaunchNonHomeRoutePainted,
  onPostLaunchIdleReady,
  settleLaunchSplashHomeRows,
  usePostLaunchIdleReady,
  usePostSplashReady,
} from "./features/home/home-launch-splash";
import { RootStack } from "./Stack";
import { appAtomRegistry } from "./state/atom-registry";
import { perfProbe } from "./lib/perf-probe-hooks";

perfProbe?.registerRegistry(appAtomRegistry);
import { OverlayPortalHost } from "./components/OverlayPortal";
import { pendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";
import { shouldHandleAppLink, takeAppLink } from "./lib/appLinking";
import { useMobileNavigationTheme } from "./lib/useMobileNavigationTheme";
import { useUiRuntimeMemoryWarningGc } from "./lib/useUiRuntimeMemoryWarningGc";
import { SubscriptionUsageCoordinator } from "./widgets/SubscriptionUsageCoordinator";
import { VoiceInputProvider } from "./features/voice-input/VoiceInputProvider";
import { GlobalVoiceInputControl } from "./features/voice-input/GlobalVoiceInputControl";
import { NativeLayoutMetricsProvider } from "./native/native-layout-metrics";
import { NavigationStartup } from "./native/NavigationStartup";
import { OutsideAgentPromptHost } from "./features/outsideAgents/OutsideAgentPromptHost";

import "../global.css";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void SplashScreen.preventAutoHideAsync().catch(() => {
  // The native module can be unavailable in non-native test environments.
});

const nativeLaunchControls = requireOptionalNativeModule<{
  readonly launchURLNow?: () => string | null;
}>("T3NativeControls");

// Link invites go to the in-memory invite store, never to navigation.
const takeURL = (url: string | null) => takeAppLink(url, pendingRemoteLinkInviteStore);

// A synchronous string/null lets React Navigation render Home on the first pass instead of
// rendering null while awaiting async Linking.getInitialURL().
function getInitialAppURL(): string | null | Promise<string | null> {
  if (typeof nativeLaunchControls?.launchURLNow === "function") {
    return takeURL(nativeLaunchControls.launchURLNow());
  }
  return Linking.getInitialURL().then(takeURL);
}

const appLinking = {
  prefixes: [Linking.createURL("/"), "sshcode://", "sshcode-dev://", "sshcode-preview://"],
  // Keep the compact thread list available beneath a directly opened thread.
  config: { initialRouteName: "Home" },
  filter: shouldHandleAppLink,
  getInitialURL: getInitialAppURL,
};

const Navigation = createStaticNavigation(RootStack);
const navigation = createNavigationContainerRef<ReactNavigation.RootParamList>();

function openChat(thread: import("@t3tools/contracts").ScopedThreadRef) {
  if (navigation.isReady()) navigation.navigate("Thread", thread);
}

function handleNavigationStateChange(state: NavigationState | undefined) {
  const activeRoute = state?.routes[state.index];
  if (activeRoute && activeRoute.name !== "Home") {
    settleLaunchSplashHomeRows();
    markLaunchNonHomeRoutePainted();
  }
}

// Deferred until after splash hides and first live frame settles so Metro inlineRequires
// skips evaluating background coordinators before Home paints.
function DeferredAppCoordinators() {
  const ready = usePostLaunchIdleReady();
  if (!ready) return null;
  return (
    <>
      <SubscriptionUsageCoordinator />
      <ChatTabSelectionSync />
      <AutoModelSwitchSeed />
      <IntroductionConflictAlert />
      <PermissionUpdateNotice />
    </>
  );
}

function DeferredAppOverlays() {
  const ready = usePostSplashReady();
  if (!ready) return null;
  return (
    <>
      <ConfirmDialogHost />
      <OutsideAgentPromptHost />
      <ThreadArrangementHost />
      <RemoteLinkInviteSheetHost onOpen={openChat} />
      <ComposerAutocorrectHost />
    </>
  );
}

export default function App() {
  useUiRuntimeMemoryWarningGc();

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <CloudAuthProvider>
        <AppearancePreferencesProvider>
          <AppContent />
        </AppearancePreferencesProvider>
      </CloudAuthProvider>
    </RegistryContext.Provider>
  );
}

function AppContent() {
  const { themeAppearance, isReady } = useAppearancePreferences();
  const navigationTheme = useMobileNavigationTheme();
  const [navigationReady, setNavigationReady] = useState(false);
  useEffect(() => {
    // React Navigation skips invite links (shouldHandleAppLink); later ones arrive here.
    const subscription = Linking.addEventListener("url", ({ url }) => {
      takeURL(url);
    });
    return () => subscription.remove();
  }, []);
  // Preloading holds the main thread while UIKit loads the keyboard, and launch work waits on
  // the main thread, so it runs once Home is on screen instead of at mount.
  useEffect(() => onPostLaunchIdleReady(() => KeyboardController.preload()), []);

  return (
    <>
      <DeferredAppCoordinators />
      <GestureHandlerRootView className="flex-1">
        <KeyboardProvider statusBarTranslucent preload={false}>
          <SafeAreaProvider>
            <VoiceInputProvider>
              <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
              {/* The navigation theme drives the NATIVE header appearance: native-stack
                forwards `dark` as the nav bar's overrideUserInterfaceStyle. Without
                this, React Navigation defaults to its light theme and every native
                header (glass buttons, title, materials) is forced light even when
                the system is in dark mode. */}
              <GlobalVoiceInputControl>
                <NativeLayoutMetricsProvider>
                  <IncomingShareProvider>
                    <NavigationStartup appearanceReady={isReady} navigationReady={navigationReady}>
                      <Navigation
                        ref={navigation}
                        linking={appLinking}
                        theme={navigationTheme}
                        onReady={() => setNavigationReady(true)}
                        onStateChange={handleNavigationStateChange}
                      />
                    </NavigationStartup>
                  </IncomingShareProvider>
                  <DeferredAppOverlays />
                </NativeLayoutMetricsProvider>
              </GlobalVoiceInputControl>
              {/* Anchored-menu overlays render here — in-window, so the
                keyboard stays up while a dropdown is open. */}
              <OverlayPortalHost />
            </VoiceInputProvider>
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </>
  );
}
