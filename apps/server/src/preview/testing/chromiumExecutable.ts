// @effect-diagnostics nodeBuiltinImport:off - Playwright test helper runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { chromium } from "playwright-core";

const SYSTEM_CHROME_CANDIDATES: Readonly<Partial<Record<NodeJS.Platform, ReadonlyArray<string>>>> =
  {
    linux: [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ],
    darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  };

/**
 * Finds a locally installed Chromium/Chrome binary for Playwright preview tests:
 * Playwright's own browser first, then an installed system Chrome/Chromium.
 */
export function resolveTestChromiumExecutable(): string | null {
  const candidates: Array<string> = [];
  try {
    const resolved = chromium.executablePath();
    if (resolved) candidates.push(resolved);
  } catch {
    // Playwright has no bundled executable for this host.
  }

  const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsersRoot && NodeFS.existsSync(browsersRoot)) {
    for (const entry of NodeFS.readdirSync(browsersRoot)) {
      if (!entry.startsWith("chromium_headless_shell-")) continue;
      for (const subdir of [
        "chrome-headless-shell-linux64",
        "chrome-headless-shell-mac-arm64",
        "chrome-headless-shell-mac-x64",
      ]) {
        candidates.push(NodePath.join(browsersRoot, entry, subdir, "chrome-headless-shell"));
      }
    }
  }

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Playwright test helper runs outside the Effect runtime.
  for (const candidate of SYSTEM_CHROME_CANDIDATES[process.platform] ?? []) {
    candidates.push(candidate);
  }

  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return null;
}

export const MISSING_TEST_CHROMIUM_REASON =
  " (skipped: no Playwright Chromium or system Chrome executable found)";
