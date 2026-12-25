import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";
import {
  readBootSnapshotSync,
  type BootSnapshotHomeFirstScreen,
} from "../../persistence/boot-snapshot";
import type { ThreadListV2ListItem } from "../threads/threadListV2";

const MAX_CAPTURED_SHELLS = 20;

export interface HydratedHomeBootFirstScreen {
  readonly filterKey: string;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
}

/**
 * When the first computer hydrates, retire its saved rows only. An up-to-date
 * row always wins, including an archive or a deletion from a complete list.
 */
export function restorePendingHomeRows<
  T extends { readonly id: string; readonly environmentId: EnvironmentId },
>(
  current: readonly T[],
  saved: readonly T[] | undefined,
  pending: ReadonlySet<EnvironmentId> | undefined,
): readonly T[] {
  if (!saved?.length || pending?.size === 0) return current;
  const seen = new Set(current.map((row) => `${row.environmentId}:${row.id}`));
  const extras = saved.filter((row) => {
    if (pending && !pending.has(row.environmentId)) return false;
    const key = `${row.environmentId}:${row.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return extras.length ? [...current, ...extras] : current;
}

export function restorePendingHomeCapabilities(
  current: ReadonlySet<EnvironmentId>,
  saved: ReadonlySet<EnvironmentId> | undefined,
  pending: ReadonlySet<EnvironmentId> | undefined,
): ReadonlySet<EnvironmentId> {
  if (!saved?.size) return current;
  return new Set([...current, ...[...saved].filter((id) => !pending || pending.has(id))]);
}

/** Canonical filter key matching the active machine and chat tab filter on Home. */
export function homeFirstScreenFilterKey(machineId: string | null, chatTab: string): string {
  return `${machineId ?? "all"}:${chatTab || "all"}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * What a Home row draws straight from its source: without them the first frame lacks each
 * row's reply line, name and picture, and the list grows once the stored chats load. Plain
 * JSON values only; a date would come back as text.
 */
const ROW_SOURCE_FIELDS = [
  "replyPreview",
  "replyAttention",
  "latestRequest",
  "boxName",
  "boxFace",
  "comparison",
] as const satisfies ReadonlyArray<keyof EnvironmentThreadShell["source"]>;

function compactThreadShell(thread: EnvironmentThreadShell): EnvironmentThreadShell {
  // Strip heavy source payload so Frame-1 boot snapshot stays compact.
  const { source, ...rest } = thread;
  return {
    ...rest,
    source: Object.fromEntries(
      ROW_SOURCE_FIELDS.flatMap((field) => (source[field] == null ? [] : [[field, source[field]]])),
    ) as unknown as EnvironmentThreadShell["source"],
  };
}

function compactProject(project: EnvironmentProject): EnvironmentProject {
  return {
    ...project,
    scripts: [],
  };
}

function parseThreadShell(value: unknown): EnvironmentThreadShell | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.environmentId !== "string" ||
    typeof value.id !== "string" ||
    typeof value.projectId !== "string" ||
    typeof value.title !== "string" ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    !isRecord(value.modelSelection)
  ) {
    return null;
  }
  return {
    ...(value as unknown as EnvironmentThreadShell),
    pendingBackgroundTasks: Array.isArray(value.pendingBackgroundTasks)
      ? (value.pendingBackgroundTasks as EnvironmentThreadShell["pendingBackgroundTasks"])
      : [],
    providerInstanceHistory: Array.isArray(value.providerInstanceHistory)
      ? (value.providerInstanceHistory as EnvironmentThreadShell["providerInstanceHistory"])
      : [],
    pullRequests: Array.isArray(value.pullRequests)
      ? (value.pullRequests as EnvironmentThreadShell["pullRequests"])
      : [],
    source: (isRecord(value.source) ? value.source : {}) as EnvironmentThreadShell["source"],
  };
}

function parseProject(value: unknown): EnvironmentProject | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.environmentId !== "string" ||
    typeof value.id !== "string" ||
    typeof value.title !== "string" ||
    typeof value.workspaceRoot !== "string"
  ) {
    return null;
  }
  return {
    ...(value as unknown as EnvironmentProject),
    scripts: Array.isArray(value.scripts) ? (value.scripts as EnvironmentProject["scripts"]) : [],
  };
}

function parseEnvIdSet(values: ReadonlyArray<string> | undefined): ReadonlySet<EnvironmentId> {
  const set = new Set<EnvironmentId>();
  if (Array.isArray(values)) {
    for (const id of values) {
      if (typeof id === "string" && id.length > 0) set.add(id as EnvironmentId);
    }
  }
  return set;
}

/**
 * Captures the compact top-20 visible Home thread shells and referenced projects
 * for persistence into `bootSnapshot.homeFirstScreen`.
 */
export function captureHomeFirstScreenSnapshot(input: {
  readonly filterKey: string;
  readonly items: ReadonlyArray<ThreadListV2ListItem>;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
}): BootSnapshotHomeFirstScreen {
  const shells: EnvironmentThreadShell[] = [];
  const projects: EnvironmentProject[] = [];
  const seenProjectKeys = new Set<string>();
  const capturedEnvironmentIds = new Set<EnvironmentId>();

  for (const item of input.items) {
    if (item.type !== "v2-thread") continue;
    if (shells.length >= MAX_CAPTURED_SHELLS) break;
    const thread = item.item.thread;
    shells.push(compactThreadShell(thread));
    capturedEnvironmentIds.add(thread.environmentId);

    const projectKey = scopedProjectKey(thread.environmentId, thread.projectId);
    const project = input.projectByKey.get(projectKey);
    if (project && !seenProjectKeys.has(projectKey)) {
      seenProjectKeys.add(projectKey);
      projects.push(compactProject(project));
    }
  }

  const filterIds = (ids: ReadonlySet<EnvironmentId>) =>
    [...capturedEnvironmentIds].filter((id) => ids.has(id));

  return {
    filterKey: input.filterKey,
    shells,
    projects,
    settlementEnvironmentIds: filterIds(input.settlementEnvironmentIds),
    snoozeEnvironmentIds: filterIds(input.snoozeEnvironmentIds),
    pinningEnvironmentIds: filterIds(input.pinningEnvironmentIds),
  };
}

/** Stable lightweight signature used to skip redundant `updateBootSnapshot` writes. */
export function homeFirstScreenSignature(snapshot: BootSnapshotHomeFirstScreen): string {
  const shells = Array.isArray(snapshot.shells) ? snapshot.shells : [];
  const rowKeys = shells.map((raw) => {
    if (!isRecord(raw)) return "";
    const runtime = isRecord(raw.runtime) ? raw.runtime : null;
    const latestRun = isRecord(raw.latestRun) ? raw.latestRun : null;
    return [
      raw.environmentId,
      raw.id,
      raw.title,
      raw.updatedAt,
      raw.pinnedAt ?? "",
      raw.settledAt ?? "",
      raw.snoozedUntil ?? "",
      raw.branch ?? "",
      runtime?.status ?? "",
      latestRun?.status ?? "",
      JSON.stringify(raw.source),
    ].join(":");
  });
  return [
    snapshot.filterKey ?? "all:all",
    (snapshot.settlementEnvironmentIds ?? []).join(","),
    (snapshot.snoozeEnvironmentIds ?? []).join(","),
    rowKeys.join("|"),
  ].join("#");
}

let lastSnapshotRef: BootSnapshotHomeFirstScreen | undefined;
let lastFilterKey: string | null = null;
let lastHydrated: HydratedHomeBootFirstScreen | null = null;

/**
 * Synchronously hydrates the persisted top-20 Home rows from `bootSnapshot.homeFirstScreen`
 * when the saved `filterKey` matches and at least one valid thread shell is present.
 */
export function readHomeBootFirstScreenSync(filterKey: string): HydratedHomeBootFirstScreen | null {
  const snapshot = readBootSnapshotSync()?.homeFirstScreen;
  if (!snapshot) return null;
  if (snapshot === lastSnapshotRef && filterKey === lastFilterKey) {
    return lastHydrated;
  }

  const snapshotFilterKey = snapshot.filterKey ?? "all:all";
  let result: HydratedHomeBootFirstScreen | null = null;
  if (
    snapshotFilterKey === filterKey &&
    Array.isArray(snapshot.shells) &&
    snapshot.shells.length > 0
  ) {
    const threads: EnvironmentThreadShell[] = [];
    for (const raw of snapshot.shells) {
      const parsed = parseThreadShell(raw);
      if (parsed) threads.push(parsed);
    }
    if (threads.length > 0) {
      const projects: EnvironmentProject[] = [];
      if (Array.isArray(snapshot.projects)) {
        for (const raw of snapshot.projects) {
          const parsed = parseProject(raw);
          if (parsed) projects.push(parsed);
        }
      }
      result = {
        filterKey: snapshotFilterKey,
        threads,
        projects,
        settlementEnvironmentIds: parseEnvIdSet(snapshot.settlementEnvironmentIds),
        snoozeEnvironmentIds: parseEnvIdSet(snapshot.snoozeEnvironmentIds),
        pinningEnvironmentIds: parseEnvIdSet(snapshot.pinningEnvironmentIds),
      };
    }
  }

  lastSnapshotRef = snapshot;
  lastFilterKey = filterKey;
  lastHydrated = result;
  return result;
}

export function resetHomeBootFirstScreenCacheForTests(): void {
  lastSnapshotRef = undefined;
  lastFilterKey = null;
  lastHydrated = null;
}
