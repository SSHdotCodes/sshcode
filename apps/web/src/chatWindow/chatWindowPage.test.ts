// @effect-diagnostics nodeBuiltinImport:off - reads the app's own source files from disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const src = NodePath.resolve(import.meta.dirname, "..");
const IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'"();]*?\sfrom\s+)?["']([^"']+)["']/g;

function fileOf(from: string, specifier: string): string | null {
  const path = specifier.startsWith("~/")
    ? NodePath.join(src, specifier.slice(2))
    : specifier.startsWith(".")
      ? NodePath.resolve(NodePath.dirname(from), specifier)
      : null;
  if (path === null) return null;
  return (
    [path, `${path}.ts`, `${path}.tsx`, NodePath.join(path, "index.ts")].find(
      (candidate) => /\.tsx?$/.test(candidate) && NodeFS.existsSync(candidate),
    ) ?? null
  );
}

/** Every module a page loads before it does anything: static imports only. */
function loadedBy(entry: string): ReadonlySet<string> {
  const files = new Set([NodePath.join(src, entry)]);
  for (const file of files)
    for (const [, specifier] of NodeFS.readFileSync(file, "utf8").matchAll(IMPORT)) {
      const imported = fileOf(file, specifier!);
      if (imported !== null) files.add(imported);
    }
  return new Set([...files].map((file) => NodePath.relative(src, file)));
}

/** What must run once however many windows are open, or belongs to the main window's frame. */
const MAIN_WINDOW_ONLY = [
  "autoModel/AutoModelSwitchSeed.tsx",
  "browser/ElectronBrowserHost.tsx",
  "chatWindow/ChatWindowsCoordinator.tsx",
  "components/KeepAwakeCoordinator.tsx",
  "components/LimitPaceWarning.tsx",
  "components/MenuBarStatusCoordinator.tsx",
  "components/ProviderUpdateLaunchNotification.tsx",
  "components/SharedChoicesSync.tsx",
  "components/Sidebar.tsx",
  "components/ThreadNotificationCoordinator.tsx",
  "components/desktop/RunningThreadKeepAlive.tsx",
  "components/sidebar/updateEverythingRun.tsx",
  "routes/__root.tsx",
  "state/DraftSyncCoordinator.tsx",
];

it("loads a chat window without the app's once-only work", () => {
  const main = new Set([...loadedBy("main.tsx"), ...loadedBy("routes/__root.tsx")]);
  const own = loadedBy("chatWindow/main.tsx");
  // The list is worth something only while the main window really loads all of it.
  expect(MAIN_WINDOW_ONLY.filter((file) => !main.has(file))).toEqual([]);
  expect(MAIN_WINDOW_ONLY.filter((file) => own.has(file))).toEqual([]);
  expect(own.has("components/ChatView.tsx")).toBe(true);
  // Both show the same dialogs, so what a chat's menu asks for opens in either window.
  expect(main.has("components/AppDialogHosts.tsx")).toBe(true);
  expect(own.has("components/AppDialogHosts.tsx")).toBe(true);
  // Nor does the main window carry the chat window's page.
  expect(main.has("chatWindow/ChatWindowShell.tsx")).toBe(false);
});

it("shows the chat's limit banner without loading the Usage page's account list", () => {
  const chat = loadedBy("components/ChatView.tsx");
  expect(chat.has("components/chat/ComposerUsageLimits.tsx")).toBe(true);
  expect(chat.has("components/usage/UsageLimitsPooled.tsx")).toBe(false);
});
