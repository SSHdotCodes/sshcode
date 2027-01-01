// @effect-diagnostics nodeBuiltinImport:off - pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as Electron from "electron";
import { desktopLinkScheme } from "@t3tools/shared/desktopLinkScheme";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEarlyElectronStartup from "./DesktopEarlyElectronStartup.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import { installDesktopEntry, renderUrlHandlerDesktopEntry } from "./DesktopLinuxUrlHandler.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";

export interface DesktopPreReadyCommandLineReader {
  readonly hasSwitch: (switchName: string) => boolean;
  readonly getSwitchValue: (switchName: string) => string;
}

function readCommandLineSwitchValue(
  commandLine: DesktopPreReadyCommandLineReader,
  switchName: string,
): string | null {
  if (!commandLine.hasSwitch(switchName)) {
    return null;
  }

  const value = commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

// Chromium aborts this process, and the server with it, once the GPU process keeps crashing in the last
// fallback mode. The switch also stops the fallback to software rendering, so it must wait for that mode.
function keepAliveAfterLastGpuFallback(_event: Electron.Event, details: Electron.Details): void {
  if (details.type !== "GPU") return;
  // Rejects only in the last mode, where Chromium blocks GPU access. Feature statuses can't tell: they
  // read as disabled in software GL too until its GPU process has started.
  Electron.app.getGPUInfo("basic").catch(() => {
    Electron.app.off("child-process-gone", keepAliveAfterLastGpuFallback);
    Electron.app.commandLine.appendSwitch("disable-gpu-process-crash-limit");
  });
}

export const resolveEarlyLinuxElectronOptionsFromProcess = (
  homeDirectory: string,
): DesktopEarlyElectronStartup.EarlyLinuxElectronOptions =>
  DesktopEarlyElectronStartup.resolveEarlyLinuxElectronOptions({
    env: process.env,
    homeDirectory,
    joinPath: NodePath.posix.join,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
  });

export class DesktopPreReadyElectronOptions extends Context.Service<
  DesktopPreReadyElectronOptions,
  {
    readonly linux: DesktopEarlyElectronStartup.EarlyLinuxElectronOptions | null;
    readonly linuxPasswordStoreCommandLine: string | null;
  }
>()("@t3tools/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  return yield* Effect.gen(function* () {
    Electron.app.on("child-process-gone", keepAliveAfterLastGpuFallback);
    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    if (linux !== null) {
      // An AppImage tells the app its own name in ARGV0. zsh gives an inherited ARGV0 to every command it
      // starts, so programs that look at their name (python, mise, reboot) fail for agents and at sign-in.
      if (process.env.APPIMAGE !== undefined) delete process.env.ARGV0;

      // The portal also requires a valid desktop entry. An AppImage update may
      // have removed the executable referenced by the previous launch's entry.
      try {
        // The XDG spec ignores relative base directories.
        const rawXdgDataHome = process.env.XDG_DATA_HOME?.trim();
        const xdgDataHome =
          rawXdgDataHome && rawXdgDataHome.startsWith("/")
            ? rawXdgDataHome
            : NodePath.posix.join(homeDirectory, ".local", "share");
        const applicationsDir = NodePath.posix.join(xdgDataHome, "applications");
        const iconPath = Electron.app.isPackaged
          ? NodePath.posix.join(
              applicationsDir,
              "..",
              "icons",
              `${linux.linuxDesktopEntryName}.png`,
            )
          : undefined;
        if (iconPath !== undefined) {
          try {
            NodeFS.mkdirSync(NodePath.posix.dirname(iconPath), { recursive: true });
            NodeFS.copyFileSync(
              NodePath.posix.join(
                Electron.app.getAppPath(),
                "apps/desktop/prod-resources/icon.png",
              ),
              iconPath,
            );
          } catch {
            // Icon installation is optional; registration retries after readiness.
          }
        }
        yield* installDesktopEntry(
          NodePath.posix.join(applicationsDir, linux.linuxDesktopEntryName),
          renderUrlHandlerDesktopEntry({
            displayName: resolveDesktopAppBranding({
              isDevelopment: linux.isDevelopment,
              appVersion: Electron.app.getVersion(),
            }).displayName,
            execTarget: process.env.APPIMAGE?.trim() || process.execPath,
            scheme: desktopLinkScheme(linux.isDevelopment),
            ...(iconPath === undefined ? {} : { iconPath }),
          }),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, DesktopPreReadyFileSystem.make),
          Effect.provide(Path.layer),
          Effect.ignore,
        );
      } catch {
        // The URL handler retries with the full environment and logs failures.
      }
      // Chromium caches its portal registration during startup. Set the identity
      // before any asynchronous work can initialize it with Electron's default.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
      Electron.app.commandLine.appendSwitch("class", linux.linuxWmClass);
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
    }

    // Chromium keeps only the last --disable-features value, so pass the merged list.
    const disableFeatures = DesktopEarlyElectronStartup.resolveDisableFeaturesSwitch({
      platform,
      env: process.env,
      ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
      enableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
      disableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "disable-features"),
      // Runs only on Hyprland Wayland sessions without an explicit feature override.
      readHyprctlVersionJson: () =>
        NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1000,
          maxBuffer: 64 * 1024,
        }),
    });
    if (disableFeatures !== null) {
      Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
    }

    return { linux, linuxPasswordStoreCommandLine };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Keep Electron's strict pre-ready setup isolated so later runtime layers cannot
// observe app readiness before scheme privileges and command-line switches exist.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);
