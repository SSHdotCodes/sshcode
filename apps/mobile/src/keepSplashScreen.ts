import * as SplashScreen from "expo-splash-screen";

// App hides the splash screen once Home rows commit. index.ts imports this early so the
// native call lands before the root's first commit, after which the splash hides on its own.
void SplashScreen.preventAutoHideAsync().catch(() => {
  // The native module can be unavailable in non-native test environments.
});
