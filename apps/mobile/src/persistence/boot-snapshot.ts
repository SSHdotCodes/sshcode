import type { Persistence } from "@t3tools/client-runtime/platform";
import type { SQLiteDatabase } from "expo-sqlite";

import type { MobileThemeId, MobileThemeMode } from "../lib/mobileTheme";

export const BOOT_SNAPSHOT_SCHEMA_VERSION = 1;

const WRITE_DEBOUNCE_MS = 1_500;
const MAX_HOME_PREVIEW_ROWS = 20;
const MAX_FAVICON_DATA_URI_CHARS = 4_096;

export interface BootSnapshotShelfPreferences {
  readonly workingShelfEnabled?: boolean;
  readonly threadListSettledShelfExpanded?: boolean;
  readonly threadListSnoozedShelfExpanded?: boolean;
  readonly threadListWorkingShelfExpanded?: boolean;
  readonly projectGroupingEnabled?: boolean;
  readonly projectGroupingMode?: string;
  readonly collapsedProjectGroups?: ReadonlyArray<string>;
  readonly threadListBoxes?: boolean;
  readonly threadListChatTab?: string;
}

export interface BootSnapshotPreferences {
  readonly themeMode?: MobileThemeMode;
  readonly themeId?: MobileThemeId;
  readonly lightThemeId?: MobileThemeId;
  readonly darkThemeId?: MobileThemeId;
  readonly uiMode?: string;
  readonly baseFontSize?: number;
  readonly terminalFontSize?: number | null;
  readonly codeFontSize?: number | null;
  readonly codeWordBreak?: boolean;
  readonly shelfPreferences?: BootSnapshotShelfPreferences;
}

export type BootSnapshotSyncCursor = Persistence.BootSyncCursor;

export interface BootSnapshotHomeFirstScreen {
  readonly filterKey?: string;
  /** Compact top-20 EnvironmentThreadShells for Frame-1 Home rendering before shell caches load. */
  readonly shells?: ReadonlyArray<unknown>;
  /** Referenced EnvironmentProjects for `shells` so favicons and project names render on Frame 1. */
  readonly projects?: ReadonlyArray<unknown>;
  /** Environments with settlement/snooze enabled when captured, for consistent Frame-1 shelves. */
  readonly settlementEnvironmentIds?: ReadonlyArray<string>;
  readonly snoozeEnvironmentIds?: ReadonlyArray<string>;
  readonly pinningEnvironmentIds?: ReadonlyArray<string>;
  readonly shelfCounts?: Readonly<Record<string, number>>;
  readonly favicons?: Readonly<Record<string, string>>;
}

export interface BootSnapshot {
  readonly preferences?: BootSnapshotPreferences;
  readonly syncCursors?: Readonly<Record<string, BootSnapshotSyncCursor>>;
  readonly lastConnectedRoutes?: Readonly<Record<string, string>>;
  readonly homeFirstScreen?: BootSnapshotHomeFirstScreen;
  readonly hasRelayEnvironments?: boolean;
}

type BootSnapshotDatabaseProvider = () => SQLiteDatabase | null;

let databaseProvider: BootSnapshotDatabaseProvider | null = null;
let cacheLoaded = false;
let cachedSnapshot: BootSnapshot | null = null;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let appStateSubscription: { readonly remove: () => void } | null = null;

/** Registers the shared SQLite handle provider (called automatically by mobile-database.ts). */
export function setBootSnapshotDatabaseProvider(
  provider: BootSnapshotDatabaseProvider | null,
): void {
  databaseProvider = provider;
}

function getDatabaseSync(): SQLiteDatabase | null {
  if (databaseProvider !== null) return databaseProvider();
  const isVitest = typeof process !== "undefined" && Boolean(process.env?.VITEST);
  if (!isVitest) {
    try {
      const db = require("./mobile-database") as typeof import("./mobile-database");
      databaseProvider = db.getSharedMobileDatabaseSync;
      return databaseProvider();
    } catch {
      return null;
    }
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSnapshotPayload(raw: string): BootSnapshot | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? (parsed as BootSnapshot) : null;
  } catch {
    return null;
  }
}

function boundHomeFirstScreen(screen: BootSnapshotHomeFirstScreen): BootSnapshotHomeFirstScreen {
  let favicons = screen.favicons;
  if (favicons) {
    const bounded: Record<string, string> = {};
    for (const [key, uri] of Object.entries(favicons)) {
      if (typeof uri === "string" && uri.length <= MAX_FAVICON_DATA_URI_CHARS) {
        bounded[key] = uri;
      }
    }
    favicons = bounded;
  }
  return {
    ...screen,
    ...(screen.shells !== undefined
      ? { shells: screen.shells.slice(0, MAX_HOME_PREVIEW_ROWS) }
      : {}),
    ...(screen.projects !== undefined
      ? { projects: screen.projects.slice(0, MAX_HOME_PREVIEW_ROWS) }
      : {}),
    ...(favicons !== undefined ? { favicons } : {}),
  };
}

function mergeSyncCursors(
  base: Readonly<Record<string, BootSnapshotSyncCursor>> | undefined,
  patch: Readonly<Record<string, BootSnapshotSyncCursor>>,
): Readonly<Record<string, BootSnapshotSyncCursor>> {
  const merged: Record<string, BootSnapshotSyncCursor> = { ...base };
  for (const [envId, cursor] of Object.entries(patch)) {
    const previous = merged[envId];
    merged[envId] = {
      ...previous,
      ...cursor,
      ...(cursor.threads !== undefined || previous?.threads !== undefined
        ? { threads: { ...previous?.threads, ...cursor.threads } }
        : {}),
    };
  }
  return merged;
}

function mergeSnapshots(current: BootSnapshot | null, patch: Partial<BootSnapshot>): BootSnapshot {
  const base = current ?? {};
  const nextPreferences =
    patch.preferences !== undefined
      ? {
          ...base.preferences,
          ...patch.preferences,
          ...(patch.preferences.shelfPreferences !== undefined
            ? {
                shelfPreferences: {
                  ...base.preferences?.shelfPreferences,
                  ...patch.preferences.shelfPreferences,
                },
              }
            : {}),
        }
      : base.preferences;
  const nextSyncCursors =
    patch.syncCursors !== undefined
      ? mergeSyncCursors(base.syncCursors, patch.syncCursors)
      : base.syncCursors;
  const nextLastConnectedRoutes =
    patch.lastConnectedRoutes !== undefined
      ? { ...base.lastConnectedRoutes, ...patch.lastConnectedRoutes }
      : base.lastConnectedRoutes;
  const nextHomeFirstScreen =
    patch.homeFirstScreen !== undefined
      ? boundHomeFirstScreen(patch.homeFirstScreen)
      : base.homeFirstScreen;

  return {
    ...base,
    ...patch,
    ...(nextPreferences !== undefined ? { preferences: nextPreferences } : {}),
    ...(nextSyncCursors !== undefined ? { syncCursors: nextSyncCursors } : {}),
    ...(nextLastConnectedRoutes !== undefined
      ? { lastConnectedRoutes: nextLastConnectedRoutes }
      : {}),
    ...(nextHomeFirstScreen !== undefined ? { homeFirstScreen: nextHomeFirstScreen } : {}),
  };
}

export interface BootSnapshotAppStateLike {
  readonly addEventListener: (
    type: "change",
    listener: (state: string) => void,
  ) => { readonly remove: () => void };
}

/** Attaches a synchronous background flush listener to an AppState-like event emitter. */
export function installBootSnapshotAppStateFlush(
  appState: BootSnapshotAppStateLike,
  onBackground?: () => void,
): () => void {
  appStateSubscription?.remove();
  const subscription = appState.addEventListener("change", (state) => {
    if (state === "background" || state === "inactive") {
      flushBootSnapshotSync();
      onBackground?.();
    }
  });
  appStateSubscription = subscription;
  return () => {
    subscription.remove();
    if (appStateSubscription === subscription) {
      appStateSubscription = null;
    }
  };
}

function writeSnapshotSync(snapshot: BootSnapshot): void {
  const database = getDatabaseSync();
  if (!database || typeof database.runSync !== "function") return;
  try {
    database.runSync(
      `INSERT INTO client_boot_snapshot (singleton, schema_version, payload, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT (singleton) DO UPDATE SET
         schema_version = excluded.schema_version,
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      BOOT_SNAPSHOT_SCHEMA_VERSION,
      JSON.stringify(snapshot),
      Date.now(),
    );
  } catch {
    // Boot snapshot persistence is best-effort; never fail the caller.
  }
}

/**
 * Reads the persisted boot snapshot synchronously on first call, parses JSON without Effect
 * Schema overhead, and caches it in memory for the lifetime of the process. Fails safe to null
 * on schema mismatch, corrupt JSON, or unavailable SQLite.
 */
export function readBootSnapshotSync(): BootSnapshot | null {
  if (cacheLoaded) return cachedSnapshot;
  const database = getDatabaseSync();
  if (!database || typeof database.getFirstSync !== "function") {
    return null;
  }
  cacheLoaded = true;
  try {
    const row = database.getFirstSync<{
      readonly schema_version: number;
      readonly payload: string;
    }>(
      `SELECT schema_version, payload
       FROM client_boot_snapshot
       WHERE singleton = 1`,
    );
    if (!row || row.schema_version !== BOOT_SNAPSHOT_SCHEMA_VERSION) {
      cachedSnapshot = null;
      return null;
    }
    cachedSnapshot = parseSnapshotPayload(row.payload);
    return cachedSnapshot;
  } catch {
    cachedSnapshot = null;
    return null;
  }
}

/**
 * Flushes any pending boot-snapshot writes synchronously to SQLite. Called automatically when
 * AppState transitions to background/inactive.
 */
export function flushBootSnapshotSync(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!dirty) return;
  dirty = false;
  if (cachedSnapshot === null) return;
  writeSnapshotSync(cachedSnapshot);
}

/**
 * Merges a partial patch into the in-memory boot snapshot, schedules a debounced write, and
 * ensures a synchronous flush runs if the app backgrounds before the debounce fires.
 */
export function updateBootSnapshot(patch: Partial<BootSnapshot>): void {
  const current = cacheLoaded ? cachedSnapshot : readBootSnapshotSync();
  cacheLoaded = true;
  cachedSnapshot = mergeSnapshots(current, patch);
  dirty = true;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushBootSnapshotSync();
  }, WRITE_DEBOUNCE_MS);
}

function stripEnvironmentFromHomeFirstScreen(
  screen: BootSnapshotHomeFirstScreen | undefined,
  environmentId: string,
): { readonly next: BootSnapshotHomeFirstScreen | undefined; readonly changed: boolean } {
  if (!screen) return { next: screen, changed: false };
  let changed = false;
  const removedProjectKeys = new Set<string>();
  const shells = screen.shells?.filter((entry) => {
    const matches = isPlainRecord(entry) && entry.environmentId === environmentId;
    if (matches) changed = true;
    return !matches;
  });
  const projects = screen.projects?.filter((entry) => {
    const matches = isPlainRecord(entry) && entry.environmentId === environmentId;
    if (matches) {
      changed = true;
      if (typeof entry.id === "string") {
        removedProjectKeys.add(entry.id);
        removedProjectKeys.add(`${environmentId}:${entry.id}`);
      }
    }
    return !matches;
  });
  const filterIds = (ids: ReadonlyArray<string> | undefined) =>
    ids?.filter((id) => {
      const matches = id === environmentId;
      if (matches) changed = true;
      return !matches;
    });
  const settlementEnvironmentIds = filterIds(screen.settlementEnvironmentIds);
  const snoozeEnvironmentIds = filterIds(screen.snoozeEnvironmentIds);
  const pinningEnvironmentIds = filterIds(screen.pinningEnvironmentIds);
  let favicons = screen.favicons;
  if (favicons) {
    const nextFavicons: Record<string, string> = {};
    for (const [key, uri] of Object.entries(favicons)) {
      if (
        removedProjectKeys.has(key) ||
        key === environmentId ||
        key.startsWith(`${environmentId}:`)
      ) {
        changed = true;
        continue;
      }
      nextFavicons[key] = uri;
    }
    favicons = nextFavicons;
  }
  if (!changed) return { next: screen, changed: false };
  return {
    changed: true,
    next: {
      ...screen,
      ...(shells !== undefined ? { shells } : {}),
      ...(projects !== undefined ? { projects } : {}),
      ...(settlementEnvironmentIds !== undefined ? { settlementEnvironmentIds } : {}),
      ...(snoozeEnvironmentIds !== undefined ? { snoozeEnvironmentIds } : {}),
      ...(pinningEnvironmentIds !== undefined ? { pinningEnvironmentIds } : {}),
      ...(favicons !== undefined ? { favicons } : {}),
    },
  };
}

/** Removes persisted sync cursor, route memory, and Frame-1 preview data for one environment. */
export function clearBootSnapshotEnvironment(environmentId: string): void {
  const current = cacheLoaded ? cachedSnapshot : readBootSnapshotSync();
  if (current === null) return;
  const hasCursor = current.syncCursors !== undefined && environmentId in current.syncCursors;
  const hasRoute =
    current.lastConnectedRoutes !== undefined && environmentId in current.lastConnectedRoutes;
  const strippedHome = stripEnvironmentFromHomeFirstScreen(current.homeFirstScreen, environmentId);
  if (!hasCursor && !hasRoute && !strippedHome.changed) return;
  const nextSyncCursors = hasCursor ? { ...current.syncCursors } : undefined;
  if (nextSyncCursors) delete nextSyncCursors[environmentId];
  const nextRoutes = hasRoute ? { ...current.lastConnectedRoutes } : undefined;
  if (nextRoutes) delete nextRoutes[environmentId];
  cacheLoaded = true;
  cachedSnapshot = {
    ...current,
    ...(nextSyncCursors !== undefined ? { syncCursors: nextSyncCursors } : {}),
    ...(nextRoutes !== undefined ? { lastConnectedRoutes: nextRoutes } : {}),
    ...(strippedHome.next !== undefined ? { homeFirstScreen: strippedHome.next } : {}),
  };
  dirty = true;
  flushBootSnapshotSync();
}

/** Clears the boot snapshot both in memory and in SQLite. */
export function clearBootSnapshot(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  cacheLoaded = true;
  cachedSnapshot = null;
  dirty = false;
  const database = getDatabaseSync();
  if (!database) return;
  try {
    if (typeof database.runSync === "function") {
      database.runSync("DELETE FROM client_boot_snapshot WHERE singleton = 1");
    } else if (typeof database.runAsync === "function") {
      void database
        .runAsync("DELETE FROM client_boot_snapshot WHERE singleton = 1")
        .catch(() => {});
    }
  } catch {
    // Best-effort clear.
  }
}

/** Resets in-memory boot snapshot cache and timers for isolated unit tests. */
export function resetBootSnapshotMemoryCacheForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  appStateSubscription?.remove();
  appStateSubscription = null;
  cacheLoaded = false;
  cachedSnapshot = null;
  dirty = false;
}
