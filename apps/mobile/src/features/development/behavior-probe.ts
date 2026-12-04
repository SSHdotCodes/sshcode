// Passive timeline and sync probe read by scripts/metrics/mobile through Metro's Hermes inspector.
// Product modules load lazily or passively so cold-boot import order is unchanged.

interface Fiber {
  readonly tag: number;
  readonly type: unknown;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  readonly memoizedProps: Record<string, unknown> | null;
}

interface DevToolsHook {
  onCommitFiberRoot?: (
    id: unknown,
    root: { current: Fiber & { readonly actualDuration?: number } },
    ...rest: unknown[]
  ) => unknown;
  __t3BehaviorProbe?: true;
}

interface ObservedRegistry {
  readonly getNodes: () => ReadonlyMap<unknown, unknown>;
}

const roots = new Set<{ current: Fiber }>();
let timelineMark: ((name: string) => void) | null = null;
let observedRegistry: ObservedRegistry | null = null;

function isAtomRegistry(value: unknown): value is ObservedRegistry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getNodes?: unknown }).getNodes === "function" &&
    typeof (value as { get?: unknown }).get === "function" &&
    typeof (value as { mount?: unknown }).mount === "function"
  );
}

function discoverRegistry(fiber: Fiber | null): ObservedRegistry | null {
  let node = fiber;
  while (node) {
    const value = node.memoizedProps?.value;
    if (isAtomRegistry(value)) return value;
    if (node.child) {
      const found = discoverRegistry(node.child);
      if (found) return found;
    }
    node = node.sibling;
  }
  return null;
}

function installCommitHook() {
  const hook = (globalThis as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: DevToolsHook })
    .__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook || typeof hook.onCommitFiberRoot !== "function") {
    setTimeout(installCommitHook, 50);
    return;
  }
  if (hook.__t3BehaviorProbe) return;
  hook.__t3BehaviorProbe = true;
  const original = hook.onCommitFiberRoot.bind(hook);
  hook.onCommitFiberRoot = (id, next, ...rest) => {
    roots.add(next);
    if (observedRegistry === null) observedRegistry = discoverRegistry(next.current);
    timelineMark?.("commit");
    return original(id, next, ...rest);
  };
}

const bootId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const timeline: Array<{ readonly at: number; readonly mark: string }> = [];
const TIMELINE_LIMIT = 4_000;
const TIMELINE_TRIM = 500;
const GC_MARKS = new Set(["splash-hidden", "home-rows-committed", "home-rows-loaded"]);

const pushMark = (name: string) => {
  if (timeline.length >= TIMELINE_LIMIT) {
    timeline.splice(1, TIMELINE_TRIM);
  }
  timeline.push({ at: performance.now(), mark: name });
};

const mark = (name: string) => {
  pushMark(name);
  if (!GC_MARKS.has(name)) return;
  const hermes = (
    globalThis as {
      HermesInternal?: {
        getInstrumentedStats?: () => Record<string, number>;
        ttiReached?: unknown;
      };
    }
  ).HermesInternal;
  const stats = hermes?.getInstrumentedStats?.();
  if (!stats) return;
  pushMark(
    `gc:${stats.js_numGCs ?? 0}:${Math.round((stats.js_gcTime ?? 0) * 1000)}ms:heap${Math.round((stats.js_heapSize ?? 0) / 1048576)}mb:alloc${Math.round((stats.js_totalAllocatedBytes ?? 0) / 1048576)}mb:tti-${typeof hermes?.ttiReached}`,
  );
};

mark("js-start");
timelineMark = mark;

const lastSync = new Map<string, string>();
const lastSampledSync = new Map<string, string>();
const directSyncSeen = new Set<string>();

function markChange(key: string, value: string) {
  if (lastSync.get(key) === value) return;
  lastSync.set(key, value);
  mark(`${key}:${value}`);
}

function recordSampledSync(key: string, value: string, isCompletion: boolean) {
  if (lastSampledSync.get(key) === value) return;
  lastSampledSync.set(key, value);
  if (isCompletion && directSyncSeen.has(key) && lastSync.get(key) === value) return;
  lastSync.set(key, value);
  mark(`${key}:${value}`);
}

function recordDirectSyncCompletion(key: string, value: string) {
  directSyncSeen.add(key);
  lastSync.set(key, value);
  mark(`${key}:${value}`);
}

function atomLabel(key: unknown): string {
  if (typeof key !== "object" || key === null) return "";
  const label = (key as { readonly label?: readonly [string, ...unknown[]] | string }).label;
  if (Array.isArray(label)) return String(label[0]);
  return typeof label === "string" ? label : "";
}

let cachedCatalogKey: unknown = null;
let cachedCatalogVal: unknown = null;
let cachedCatalogReady = false;
const enabledEnvIds = new Set<string>();
let cachedNodeMapSize = -1;
const cachedSyncNodes: Array<{
  readonly kind: "presentation" | "shell-state" | "thread";
  readonly id: string;
  readonly node: { readonly _value?: unknown };
}> = [];

function updateCatalogCache(val: unknown) {
  if (val === cachedCatalogVal) return;
  cachedCatalogVal = val;
  cachedCatalogReady = false;
  enabledEnvIds.clear();
  const catalog = val as
    | {
        readonly isReady?: boolean;
        readonly entries?: ReadonlyMap<
          string,
          { readonly enabled?: boolean; readonly unsupportedReason?: unknown }
        >;
      }
    | null
    | undefined;
  if (!catalog?.isReady || !(catalog.entries instanceof Map)) return;
  cachedCatalogReady = true;
  for (const [envId, entry] of catalog.entries) {
    if (entry?.enabled && entry.unsupportedReason === undefined) enabledEnvIds.add(envId);
  }
}

function rebuildSyncNodeIndex(nodes: ReadonlyMap<unknown, unknown>) {
  cachedSyncNodes.length = 0;
  cachedCatalogKey = null;
  for (const [key, rawNode] of nodes) {
    const label = atomLabel(key);
    if (!label || !rawNode || typeof rawNode !== "object") continue;
    const node = rawNode as { readonly _value?: unknown };
    if (label === "environment-catalog-value") {
      cachedCatalogKey = key;
      updateCatalogCache(node._value);
      continue;
    }
    if (label.startsWith("environment-presentation:")) {
      cachedSyncNodes.push({
        kind: "presentation",
        id: label.slice("environment-presentation:".length),
        node,
      });
      continue;
    }
    if (label.startsWith("environment-shell-state-value:")) {
      cachedSyncNodes.push({
        kind: "shell-state",
        id: label.slice("environment-shell-state-value:".length),
        node,
      });
      continue;
    }
    if (label.startsWith("environment-thread-state:")) {
      const rest = label.slice("environment-thread-state:".length);
      const sep = rest.indexOf("\u0000");
      const threadId = sep >= 0 ? rest.slice(sep + 1) : rest;
      if (threadId) cachedSyncNodes.push({ kind: "thread", id: threadId, node });
    }
  }
  cachedNodeMapSize = nodes.size;
}

function isEnabledEnvironment(environmentId: string): boolean {
  if (observedRegistry !== null) {
    const nodes = observedRegistry.getNodes();
    if (cachedCatalogKey !== null) {
      const cachedNode = nodes.get(cachedCatalogKey) as { readonly _value?: unknown } | undefined;
      if (cachedNode !== undefined) updateCatalogCache(cachedNode._value);
      else rebuildSyncNodeIndex(nodes);
    } else if (nodes.size !== cachedNodeMapSize) {
      rebuildSyncNodeIndex(nodes);
    }
  }
  return !cachedCatalogReady || enabledEnvIds.has(environmentId);
}

function sampleSync() {
  requestAnimationFrame(sampleSync);
  if (observedRegistry === null) return;
  const nodes = observedRegistry.getNodes();
  if (nodes.size !== cachedNodeMapSize) {
    rebuildSyncNodeIndex(nodes);
  } else if (cachedCatalogKey !== null) {
    const cachedNode = nodes.get(cachedCatalogKey) as { readonly _value?: unknown } | undefined;
    if (cachedNode !== undefined) updateCatalogCache(cachedNode._value);
    else rebuildSyncNodeIndex(nodes);
  }
  for (let i = 0; i < cachedSyncNodes.length; i++) {
    const entry = cachedSyncNodes[i]!;
    const val = entry.node._value;
    if (entry.kind === "presentation") {
      if (cachedCatalogReady && !enabledEnvIds.has(entry.id)) continue;
      const phase =
        (val as { readonly connection?: { readonly phase?: string } } | null | undefined)
          ?.connection?.phase ?? "none";
      recordSampledSync(`connection:${entry.id}`, phase, phase === "connected");
      continue;
    }
    if (entry.kind === "shell-state") {
      if (cachedCatalogReady && !enabledEnvIds.has(entry.id)) continue;
      const status = (val as { readonly status?: unknown } | null | undefined)?.status;
      if (typeof status === "string") {
        recordSampledSync(`shell:${entry.id}`, status, status === "live");
      }
      continue;
    }
    const thread = (
      val as
        | {
            readonly value?: {
              readonly status?: string;
              readonly data?: {
                readonly value?: { readonly messages?: ReadonlyArray<unknown> };
              };
            };
          }
        | null
        | undefined
    )?.value;
    if (!thread) continue;
    const status = thread.status ?? "none";
    recordSampledSync(
      `thread:${entry.id}`,
      `${status}:${thread.data?.value?.messages?.length ?? 0}`,
      status === "live",
    );
  }
}

let lastJsFrame = 0;
function watchJsGaps(time: number) {
  if (lastJsFrame !== 0 && time - lastJsFrame > 50)
    mark(`js-gap:${Math.round(time - lastJsFrame)}`);
  lastJsFrame = time;
  requestAnimationFrame(watchJsGaps);
}
requestAnimationFrame(watchJsGaps);

function startTimeline() {
  const { AppState } = require("react-native") as typeof import("react-native");
  AppState.addEventListener("change", (state) => mark(`app:${state}`));
  requestAnimationFrame(sampleSync);
}
setTimeout(startTimeline, 0);

Object.assign(globalThis, {
  __t3PerfProbe: {
    mark,
    markChange,
    onEnvironmentConnected: (environmentId: string) => {
      if (!isEnabledEnvironment(environmentId)) return;
      recordDirectSyncCompletion(`connection:${environmentId}`, "connected");
    },
    onShellSynchronized: (environmentId: string) => {
      if (!isEnabledEnvironment(environmentId)) return;
      recordDirectSyncCompletion(`shell:${environmentId}`, "live");
    },
    onThreadSynchronized: (environmentId: string, threadId: string, messageCount: number) => {
      if (!isEnabledEnvironment(environmentId)) return;
      recordDirectSyncCompletion(`thread:${threadId}`, `live:${messageCount}`);
    },
    registerRegistry: (registry: ObservedRegistry) => {
      observedRegistry = registry;
    },
    contentShown: (thread: string) => {
      requestAnimationFrame(() => mark(`content:${thread}`));
    },
  },
});

installCommitHook();

Object.assign(globalThis, {
  __t3Behavior: {
    timeline() {
      const startup = (
        performance as {
          rnStartupTiming?: {
            startTime?: number | null;
            executeJavaScriptBundleEntryPointStart?: number | null;
          };
        }
      ).rnStartupTiming;
      return JSON.stringify({
        bootId,
        nativeStart: startup?.startTime ?? null,
        bundleStart: startup?.executeJavaScriptBundleEntryPointStart ?? null,
        now: performance.now(),
        sync: Object.fromEntries(lastSync),
        marks: timeline,
      });
    },
    heap() {
      const internal = globalThis as {
        gc?: () => void;
        HermesInternal?: { getInstrumentedStats?: () => Record<string, number> };
      };
      internal.gc?.();
      return JSON.stringify({
        bytes: internal.HermesInternal?.getInstrumentedStats?.().js_heapSize ?? null,
        collected: typeof internal.gc === "function",
      });
    },
    earlySocket() {
      const nativeWebSocket = require("../../native/nativeWebSocket") as {
        readonly earlyConnectionStatus?: () => unknown;
      };
      return JSON.stringify(nativeWebSocket.earlyConnectionStatus?.() ?? null);
    },
    async pair(pairingUrl: string) {
      const { runAtomCommand } = require("@t3tools/client-runtime/state/runtime") as {
        runAtomCommand: (
          registry: unknown,
          command: unknown,
          value: unknown,
          options: object,
        ) => Promise<unknown>;
      };
      const { appAtomRegistry } = require("../../state/atom-registry") as {
        appAtomRegistry: unknown;
      };
      const { connectPairingUrl } = require("../../connection/onboarding") as {
        connectPairingUrl: unknown;
      };
      const result = await runAtomCommand(
        appAtomRegistry,
        connectPairingUrl,
        { pairingUrl },
        { timeoutMs: 30_000 },
      );
      return JSON.stringify(result ?? { ok: true });
    },
    async forgetAllEnvironments() {
      const { runAtomCommand } = require("@t3tools/client-runtime/state/runtime") as {
        runAtomCommand: (
          registry: unknown,
          command: unknown,
          value: unknown,
          options: object,
        ) => Promise<unknown>;
      };
      const { appAtomRegistry } = require("../../state/atom-registry") as {
        appAtomRegistry: { get: (atom: unknown) => unknown };
      };
      const { environmentCatalog } = require("../../connection/catalog") as {
        environmentCatalog: {
          readonly catalogValueAtom: unknown;
          readonly remove: unknown;
        };
      };
      const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom) as {
        readonly entries?: ReadonlyMap<string, unknown>;
      };
      const ids = catalog?.entries ? [...catalog.entries.keys()] : [];
      for (const id of ids) {
        await runAtomCommand(appAtomRegistry, environmentCatalog.remove, id, {}).catch(
          () => undefined,
        );
      }
      return JSON.stringify({ removed: ids });
    },
  },
});
