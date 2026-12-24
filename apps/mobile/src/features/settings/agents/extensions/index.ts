/**
 * Discovery seam for optional mobile Settings > Agents extensions.
 *
 * Uses Metro's `require.context` against this directory (which always exists)
 * matching `./private/*.tsx`, so deleting `./private/` leaves zero rows,
 * zero sheet routes, and zero Metro resolution errors in public builds.
 */
import type { EnvironmentId } from "@t3tools/contracts";
import type { ComponentType, ReactNode } from "react";

interface OnEnvironment {
  readonly environmentId: EnvironmentId;
}

/** A Settings sheet route; open it with `navigate("SettingsSheet", { screen: "SettingsContent", ... })`. */
export interface MobileAgentsSettingsExtensionScreen {
  readonly routeName: string;
  readonly linkingPath: string;
  readonly title: string;
  readonly Screen: ComponentType;
}

export interface MobileAgentsSettingsExtension {
  readonly id: string;
  readonly screens: ReadonlyArray<MobileAgentsSettingsExtensionScreen>;
  readonly SettingsRow: ComponentType<OnEnvironment>;
  readonly OverviewRow?: ComponentType<OnEnvironment>;
  /** Wraps an app-owned subagent's card in a chat, for touch-and-hold actions. */
  readonly SubagentCardMenu?: ComponentType<
    OnEnvironment & { readonly taskId: string; readonly children: ReactNode }
  >;
}

interface MobileAgentsSettingsExtensionModule {
  readonly extension?: MobileAgentsSettingsExtension;
}

interface MetroRequireContext {
  (id: string): MobileAgentsSettingsExtensionModule;
  keys(): ReadonlyArray<string>;
}

declare const require: {
  context?: (directory: string, useSubdirectories: boolean, regExp: RegExp) => MetroRequireContext;
};

function loadExtensions(): ReadonlyArray<MobileAgentsSettingsExtension> {
  if (typeof require?.context !== "function") {
    return [];
  }
  const ctx = require.context(".", true, /^\.\/private\/[^/]+\.tsx$/);
  const loaded: MobileAgentsSettingsExtension[] = [];
  for (const key of ctx.keys()) {
    const mod = ctx(key);
    if (mod?.extension) {
      loaded.push(mod.extension);
    }
  }
  return loaded.sort((a, b) => a.id.localeCompare(b.id));
}

export const MOBILE_AGENTS_SETTINGS_EXTENSIONS: ReadonlyArray<MobileAgentsSettingsExtension> =
  loadExtensions();

/**
 * The computer extension rows read and write: the first available candidate environment.
 */
export function useExtensionEnvironmentId(
  candidates: ReadonlyArray<EnvironmentId>,
): EnvironmentId | undefined {
  return candidates[0];
}

/** The first extension's subagent card wrapper, or null in public builds. */
export const MOBILE_SUBAGENT_CARD_MENU =
  MOBILE_AGENTS_SETTINGS_EXTENSIONS.find((ext) => ext.SubagentCardMenu !== undefined)
    ?.SubagentCardMenu ?? null;
