// @effect-diagnostics nodeBuiltinImport:off -- Three one-shot macOS tools behind an injectable runner the tests replace.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MacAppError, type MacAppId, type MacAppStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/**
 * Opens a listed Mac app on the computer this server runs on, the way
 * Spotlight or the Dock does: macOS is asked for the app by its bundle id.
 * Nothing about the app is automated and none of its data is read; the icon
 * comes from the installed copy's own icon file, so no artwork ships with us.
 */

interface MacAppEntry {
  readonly bundleId: string;
  readonly name: string;
  /** The main executable's name, to tell whether the app is open. */
  readonly executable: string;
}

export const MAC_APPS: Readonly<Record<MacAppId, MacAppEntry>> = {
  skydive: { bundleId: "com.openai.sky.dive", name: "Skydive", executable: "Skydive" },
};

const LOCATION_TTL_MS = 60_000;
const ICON_PIXELS = 96;
// Asks Launch Services for the app's folder; never opens the app.
const LOCATE_SCRIPT =
  'ObjC.import("AppKit"); function run(argv) { const url = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(argv[0]); return url.isNil() ? "" : url.path.js; }';

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
}

export type RunCommand = (
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
) => Promise<CommandResult>;

const runCommand: RunCommand = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: typeof stdout === "string" ? stdout : "" });
      },
    );
  });

export interface MacAppsOptions {
  readonly run?: RunCommand;
  readonly now?: () => number;
  readonly uid?: number;
}

export function makeMacApps(options: MacAppsOptions = {}) {
  const run = options.run ?? runCommand;
  const now = options.now ?? Date.now;
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const locations = new Map<MacAppId, { readonly at: number; readonly path: string | null }>();
  const icons = new Map<string, string | null>();

  const locate = async (app: MacAppId): Promise<string | null> => {
    const cached = locations.get(app);
    if (cached && now() - cached.at < LOCATION_TTL_MS) return cached.path;
    const result = await run(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", LOCATE_SCRIPT, MAC_APPS[app].bundleId],
      5_000,
    );
    const path =
      result.code === 0 && result.stdout.trim().endsWith(".app") ? result.stdout.trim() : null;
    locations.set(app, { at: now(), path });
    return path;
  };

  const iconFor = async (appPath: string): Promise<string | null> => {
    const plist = NodePath.join(appPath, "Contents", "Info.plist");
    const stamp = await NodeFSP.stat(plist).then(
      (stats) => `${appPath}:${stats.mtimeMs}`,
      () => null,
    );
    if (stamp === null) return null;
    if (icons.has(stamp)) return icons.get(stamp) ?? null;
    const named = await run(
      "/usr/bin/plutil",
      ["-extract", "CFBundleIconFile", "raw", "-o", "-", plist],
      5_000,
    );
    const iconName = named.code === 0 ? named.stdout.trim() : "";
    let dataUrl: string | null = null;
    if (/^[\w .-]+$/.test(iconName)) {
      const file = iconName.endsWith(".icns") ? iconName : `${iconName}.icns`;
      const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sshcode-app-icon-"));
      const out = NodePath.join(folder, "icon.png");
      try {
        const converted = await run(
          "/usr/bin/sips",
          [
            "-s",
            "format",
            "png",
            "-Z",
            String(ICON_PIXELS),
            NodePath.join(appPath, "Contents", "Resources", file),
            "--out",
            out,
          ],
          10_000,
        );
        if (converted.code === 0) {
          dataUrl = `data:image/png;base64,${(await NodeFSP.readFile(out)).toString("base64")}`;
        }
      } finally {
        await NodeFSP.rm(folder, { recursive: true, force: true });
      }
    }
    icons.set(stamp, dataUrl);
    return dataUrl;
  };

  const isRunning = async (app: MacAppId): Promise<boolean> =>
    (await run("/usr/bin/pgrep", ["-x", "-U", String(uid), MAC_APPS[app].executable], 5_000))
      .code === 0;

  const status = (app: MacAppId): Effect.Effect<MacAppStatus, MacAppError> =>
    Effect.flatMap(Effect.service(HostProcess.Platform), (platform) =>
      Effect.tryPromise({
        try: async (): Promise<MacAppStatus> => {
          const name = MAC_APPS[app].name;
          if (platform !== "darwin") return { app, name, installed: false, running: false };
          const path = await locate(app);
          if (path === null) return { app, name, installed: false, running: false };
          const [running, iconDataUrl] = await Promise.all([isRunning(app), iconFor(path)]);
          return { app, name, installed: true, running, ...(iconDataUrl ? { iconDataUrl } : {}) };
        },
        catch: () => new MacAppError({ message: `Could not check ${MAC_APPS[app].name}.` }),
      }),
    );

  const open = (app: MacAppId): Effect.Effect<Record<string, never>, MacAppError> =>
    Effect.flatMap(Effect.service(HostProcess.Platform), (platform) =>
      Effect.tryPromise({
        try: async () => {
          const name = MAC_APPS[app].name;
          if (platform !== "darwin") throw new Error(`${name} opens only on a Mac.`);
          // Opens it, or brings it to the front when it is already open.
          const result = await run("/usr/bin/open", ["-b", MAC_APPS[app].bundleId], 15_000);
          if (result.code !== 0) {
            locations.delete(app);
            throw new Error(`${name} isn't installed on this Mac.`);
          }
          return {};
        },
        catch: (cause) =>
          new MacAppError({
            message:
              cause instanceof Error && cause.message.length > 0
                ? cause.message
                : `Could not open ${MAC_APPS[app].name}.`,
          }),
      }),
    );

  return { status, open };
}
