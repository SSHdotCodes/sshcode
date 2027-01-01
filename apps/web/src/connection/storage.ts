import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  orchestrationShellCacheSchemaVersion,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
  decodeOrDiscardOrchestrationCache,
  putRelayRefusalInCatalog,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  removeRelayRefusalFromCatalog,
  setConnectionEnabledInCatalog,
  setRoutesInCatalog,
  replaceCatalogValue,
  decodeWholeConnectionCatalog,
  salvageConnectionCatalog,
  UNREADABLE_CONNECTION_CATALOG_NOTICE,
  Persistence,
  makeStoredServerConfigEncoder,
  makeStoredShellSnapshotEncoder,
  makeThreadCacheWriteOrder,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionTransientError,
  ConnectionBlockedError,
  CredentialStore,
  ProfileStore,
  GitHubRoutingPermissions,
  StoredGitHubRoutingPermission,
  gitHubRoutingConnectionKey,
  gitHubRoutingPermissionFor,
} from "@t3tools/client-runtime/connection";
import { makeFastEffectDecoder } from "@t3tools/client-runtime/rpc/fast-codec";
import { typedMessageText } from "@t3tools/client-runtime/user-message";
import { EnvironmentId, ServerConfig, ThreadId, VcsListRefsResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { projectFaviconCache } from "../assets/projectFaviconCache";
import { isChatWindow } from "../chatWindow/chatWindowRole";
import { onWindowMessage, postToOtherWindows } from "../chatWindow/windowMessages";
import { whenIdle } from "../lib/idleWork";
import {
  decodeStoredThreadSnapshot,
  makeStoredThreadSnapshotEncoder,
} from "./thread-cache-encoding";
import { makeThreadCacheRetention, type ThreadCacheBackend } from "./thread-cache-retention";

const DATABASE_NAME = "t3code:connection-runtime";
const DATABASE_VERSION = 4;
const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
const CATALOG_KEY = "document";
const StoredShellSnapshot = StoredOrchestrationShellSnapshot;
const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});
const StoredServerConfigJson = Schema.fromJsonString(StoredServerConfig);
const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  cwd: Schema.String,
  refs: VcsListRefsResult,
});
const StoredVcsRefsJson = Schema.fromJsonString(StoredVcsRefs);
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);
const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
// The sidebar's first row waits for this list of every chat, so it takes the compiled decoder.
const decodeShellRecord = makeFastEffectDecoder(StoredShellSnapshot);
const decodeStoredShellSnapshot = (raw: string) =>
  parseJson(raw).pipe(Effect.flatMap((record) => decodeShellRecord(record)));
const decodeStoredServerConfig = Schema.decodeUnknownEffect(StoredServerConfigJson);
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(StoredVcsRefsJson);
const encodeStoredVcsRefs = Schema.encodeEffect(StoredVcsRefsJson);

// A posted message resumes in a fresh task, so input and rendering get a turn between
// encoding chunks. A zero-delay timer would not do: browsers clamp nested timers to
// 4 ms and throttle them to once a second or less in a background tab.
const yieldToBrowserTask = Effect.callback<void>((resume) => {
  const { port1, port2 } = new MessageChannel();
  port1.addEventListener(
    "message",
    () => {
      port1.close();
      resume(Effect.void);
    },
    { once: true },
  );
  port1.start();
  port2.postMessage(null);
  // A closed port delivers nothing, so interruption needs no listener bookkeeping.
  return Effect.sync(() => port1.close());
});

const untilIdle = Effect.callback<void>((resume) => whenIdle(() => resume(Effect.void)));

const encodeStoredServerConfig = makeStoredServerConfigEncoder(StoredServerConfig, {
  yieldToHost: yieldToBrowserTask,
});

function catalogError(operation: string, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `The list of your computers could not be read or saved in this app. Reload the window, then try again. (${operation}: ${String(cause)})`,
  });
}

function persistenceError(
  operation:
    | "list-targets"
    | "list-disabled-targets"
    | "register-connection"
    | "set-connection-routes"
    | "remove-connection"
    | "set-connection-enabled"
    | "load-shell"
    | "save-shell"
    | "load-thread"
    | "save-thread"
    | "remove-thread"
    | "load-thread-preview"
    | "load-server-config"
    | "save-server-config"
    | "load-vcs-refs"
    | "save-vcs-refs"
    | "remove-vcs-refs"
    | "clear-vcs-refs"
    | "clear-environment",
  cause: unknown,
) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });
}

const openDatabase = Effect.fn("web.connectionStorage.openDatabase")(function* () {
  return yield* Effect.callback<IDBDatabase, ConnectionTransientError>((resume) => {
    if (typeof indexedDB === "undefined") {
      resume(
        Effect.fail(catalogError("open", "IndexedDB is unavailable in this browser context.")),
      );
      return;
    }
    try {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.addEventListener("upgradeneeded", () => {
        if (!request.result.objectStoreNames.contains(CATALOG_STORE_NAME)) {
          request.result.createObjectStore(CATALOG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SHELL_STORE_NAME)) {
          request.result.createObjectStore(SHELL_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(THREAD_STORE_NAME)) {
          request.result.createObjectStore(THREAD_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SERVER_CONFIG_STORE_NAME)) {
          request.result.createObjectStore(SERVER_CONFIG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(VCS_REFS_STORE_NAME)) {
          request.result.createObjectStore(VCS_REFS_STORE_NAME);
        }
      });
      request.addEventListener("error", () => {
        resume(Effect.fail(catalogError("open", request.error ?? "Unknown IndexedDB error")));
      });
      request.addEventListener("success", () => {
        resume(Effect.succeed(request.result));
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("open", cause)));
    }
  });
});

interface DatabaseHandle {
  readonly get: Effect.Effect<IDBDatabase, ConnectionTransientError>;
  /** Forget `database` if it is still the shared connection, so the next access reopens. */
  readonly invalidate: (database: IDBDatabase) => Effect.Effect<void>;
}

/** Share a connection until the browser closes it; the next access reopens it. */
const makeDatabaseHandle = Effect.fn("web.connectionStorage.makeDatabaseHandle")(function* () {
  const lock = yield* Semaphore.make(1);
  let current: IDBDatabase | null = null;
  const forget = (database: IDBDatabase) => {
    if (current === database) current = null;
  };
  const get = Effect.suspend(() =>
    current !== null
      ? Effect.succeed(current)
      : lock.withPermits(1)(
          Effect.gen(function* () {
            if (current !== null) return current;
            const opened = yield* openDatabase();
            current = opened;
            opened.addEventListener("close", () => forget(opened));
            // Another tab upgrading the schema waits on this connection.
            opened.addEventListener("versionchange", () => {
              forget(opened);
              opened.close();
            });
            return opened;
          }),
        ),
  );
  const close = lock.withPermits(1)(
    Effect.sync(() => {
      current?.close();
      current = null;
    }),
  );
  const handle: DatabaseHandle = {
    get,
    invalidate: (database) => Effect.sync(() => forget(database)),
  };
  return { handle, close };
});

/**
 * Runs `use` on the shared connection. A connection the browser already closed
 * throws InvalidStateError even when no close event reached this tab, so drop
 * it and retry once on a fresh one instead of failing every later operation.
 */
function withDatabase<A>(
  database: DatabaseHandle,
  use: (opened: IDBDatabase) => Effect.Effect<A, ConnectionTransientError>,
) {
  // Only a connection that opened and then failed is stale; a failing open is
  // storage being unavailable, which a retry would not fix.
  const closedConnection = Symbol("closedConnection");
  const attempt = Effect.flatMap(database.get, (opened) =>
    use(opened).pipe(
      Effect.catchIf(
        (error) => error.detail.includes("InvalidStateError"),
        (error) =>
          database
            .invalidate(opened)
            .pipe(Effect.andThen(Effect.fail({ [closedConnection]: error } as const))),
      ),
    ),
  );
  return attempt.pipe(
    Effect.catchIf(
      (error): error is { readonly [closedConnection]: ConnectionTransientError } =>
        closedConnection in error,
      () => Effect.flatMap(database.get, use),
    ),
  );
}

function readDatabaseValueOnConnection(database: IDBDatabase, storeName: string, key: IDBValidKey) {
  return Effect.callback<unknown, ConnectionTransientError>((resume) => {
    try {
      const request = database.transaction(storeName, "readonly").objectStore(storeName).get(key);
      request.addEventListener("error", () => {
        resume(Effect.fail(catalogError("read", request.error ?? "Unknown IndexedDB read error")));
      });
      request.addEventListener("success", () => {
        resume(Effect.succeed(request.result));
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("read", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.readDatabaseValue"));
}

function writeDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
  expected?: string | null,
  backupKey?: string,
) {
  return Effect.callback<void | "changed", ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      let changed = false;
      // Every failed write fires "abort". A failed commit, such as
      // QuotaExceededError, fires only "abort" and no "error".
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(catalogError("write", transaction.error ?? "Unknown IndexedDB write error")),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(changed ? Effect.succeed("changed" as const) : Effect.void);
      });
      const store = transaction.objectStore(storeName);
      if (expected === undefined) {
        store.put(value, key);
        return;
      }
      // IndexedDB serializes readwrite transactions across tabs. Check the version
      // inside this transaction so a newer list cannot slip in before the put.
      const request = store.get(key);
      request.addEventListener("success", () => {
        changed = (typeof request.result === "string" ? request.result : null) !== expected;
        if (changed) return;
        try {
          // A stale tab or a failed commit must leave neither a replacement nor
          // an extra copy using up the space needed for the next attempt.
          if (backupKey !== undefined && expected !== null) store.add(expected, backupKey);
          store.put(value, key);
        } catch (cause) {
          transaction.abort();
          resume(Effect.fail(catalogError("write", cause)));
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.writeDatabaseValue"));
}

function removeDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("remove", transaction.error ?? "Unknown IndexedDB remove error"),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      transaction.objectStore(storeName).delete(key);
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValue"));
}

function removeDatabaseValuesInRangeOnConnection(
  database: IDBDatabase,
  storeName: string,
  range: IDBKeyRange,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("remove", transaction.error ?? "Unknown IndexedDB cursor error"),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const request = transaction.objectStore(storeName).openCursor(range);
      request.addEventListener("error", () => {
        resume(
          Effect.fail(catalogError("remove", request.error ?? "Unknown IndexedDB cursor error")),
        );
      });
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) {
          return;
        }
        try {
          cursor.delete();
          cursor.continue();
        } catch (cause) {
          resume(Effect.fail(catalogError("remove", cause)));
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValuesInRange"));
}

function readDatabaseValue(database: DatabaseHandle, storeName: string, key: IDBValidKey) {
  return withDatabase(database, (opened) => readDatabaseValueOnConnection(opened, storeName, key));
}

function writeDatabaseValue(
  database: DatabaseHandle,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
) {
  return withDatabase(database, (opened) =>
    Effect.asVoid(writeDatabaseValueOnConnection(opened, storeName, key, value)),
  );
}

function removeDatabaseValue(database: DatabaseHandle, storeName: string, key: IDBValidKey) {
  return withDatabase(database, (opened) =>
    removeDatabaseValueOnConnection(opened, storeName, key),
  );
}

function removeDatabaseValuesInRange(
  database: DatabaseHandle,
  storeName: string,
  range: IDBKeyRange,
) {
  return withDatabase(database, (opened) =>
    removeDatabaseValuesInRangeOnConnection(opened, storeName, range),
  );
}

function threadCacheKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${environmentId}:${threadId}`;
}

/** Beside each cached thread, under the same prefix, so clearing removes both. */
function threadPreviewKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${threadCacheKey(environmentId, threadId)}#preview`;
}

const threadCacheIndexKey = (environmentId: EnvironmentId) => `${environmentId}:#cache-index`;
const CacheIndex = Schema.Struct({
  version: Schema.Literal(1),
  clock: Schema.Finite,
  entries: Schema.Record(
    Schema.String,
    Schema.Struct({ bytes: Schema.Finite, usedAt: Schema.Finite }),
  ),
});
const decodeCacheIndex = Schema.decodeUnknownOption(CacheIndex);

function idbResult<A>(request: IDBRequest<A>): Promise<A> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
}

/** Metadata lives in the existing snapshot store, without an IndexedDB upgrade. */
export function makeThreadCacheBackend(
  database: DatabaseHandle,
  signal?: AbortSignal,
): ThreadCacheBackend {
  const run = <A>(use: (opened: IDBDatabase) => Promise<A>) => {
    if (signal?.aborted)
      return Promise.reject(
        catalogError("update thread cache", "The connection runtime is closed"),
      );
    return Effect.runPromise(
      withDatabase(database, (opened) =>
        Effect.tryPromise({
          try: () => use(opened),
          catch: (cause) => catalogError("update thread cache", cause),
        }),
      ),
      { signal },
    );
  };
  return {
    readIndex: (environmentId) =>
      run(async (opened) => {
        const store = opened
          .transaction(THREAD_STORE_NAME, "readonly")
          .objectStore(THREAD_STORE_NAME);
        const stored = decodeCacheIndex(
          await idbResult(store.get(threadCacheIndexKey(environmentId))),
        );
        const prefix = `${environmentId}:`;
        if (
          Option.isSome(stored) &&
          Object.entries(stored.value.entries).every(
            ([key, entry]) => key.startsWith(prefix) && entry.bytes >= 0,
          )
        )
          return stored.value;
        // Once per environment for pre-budget caches. Subsequent saves and reads
        // consult only this small index, rather than scanning every snapshot body.
        const entries: Record<string, { bytes: number; usedAt: number }> = {};
        await new Promise<void>((resolve, reject) => {
          const cursor = store.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
          cursor.addEventListener("error", () => reject(cursor.error));
          cursor.addEventListener("success", () => {
            const row = cursor.result;
            if (!row) return resolve();
            if (typeof row.key === "string" && typeof row.value === "string") {
              entries[row.key] = {
                bytes:
                  new TextEncoder().encode(row.value).byteLength +
                  new TextEncoder().encode(row.key).byteLength +
                  PREVIEW_TEXT_LIMIT * 4 +
                  64,
                usedAt: 0,
              };
            }
            row.continue();
          });
        });
        return { version: 1, clock: 0, entries };
      }),
    commit: (environmentId, index, removed, write) =>
      run(
        (opened) =>
          new Promise<void>((resolve, reject) => {
            if (write?.isCurrent?.() === false) return resolve();
            const transaction = opened.transaction(THREAD_STORE_NAME, "readwrite");
            transaction.addEventListener("complete", () => resolve());
            transaction.addEventListener("abort", () =>
              reject(transaction.error ?? new Error("Thread cache commit aborted")),
            );
            const store = transaction.objectStore(THREAD_STORE_NAME);
            for (const key of removed) {
              store.delete(key);
              store.delete(`${key}#preview`);
            }
            if (write) {
              store.put(write.snapshot, write.key);
              store.put(write.preview, `${write.key}#preview`);
            }
            store.put(index, threadCacheIndexKey(environmentId));
          }),
      ),
  };
}

const PersistedDraftProtection = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Struct({ draftsByThreadKey: Schema.Record(Schema.String, Schema.Unknown) }),
  }),
);
const decodePersistedDraftProtection = Schema.decodeOption(PersistedDraftProtection);

/** A failed draft read cannot authorize eviction of the corresponding offline context. */
export function readPersistedThreadCacheProtection(): ReadonlySet<string> | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return new Set();
    const raw = window.localStorage.getItem("t3code:composer-drafts:v1");
    if (raw === null) return new Set();
    const decoded = decodePersistedDraftProtection(raw);
    if (Option.isNone(decoded)) return null;
    return new Set(
      Object.entries(decoded.value.state.draftsByThreadKey).flatMap(([key, draft]) => {
        if (draft === null || typeof draft !== "object") return [];
        return Object.entries(draft).some(([field, value]) =>
          field === "prompt"
            ? typeof value === "string" && value.trim() !== ""
            : [
                "attachments",
                "files",
                "terminalContexts",
                "previewAnnotations",
                "reviewComments",
                "threadContexts",
              ].includes(field) &&
              Array.isArray(value) &&
              value.length > 0,
        )
          ? [key]
          : [];
      }),
    );
  } catch {
    return null;
  }
}

/** In-memory drafts can be newer than their deferred localStorage write. */
export class ThreadCacheProtectedKeys extends Context.Reference<() => ReadonlySet<string>>(
  "web/connection/ThreadCacheProtectedKeys",
  { defaultValue: () => () => new Set() },
) {}

const PREVIEW_TEXT_LIMIT = 2_000;

/**
 * The last user or assistant message among projected turn items. Reads only
 * `item.type` and `item.text`, so it works on decoded items and on the plain
 * JSON of a stored snapshot alike.
 */
export function lastMessagePreviewFromItems(
  items: unknown,
): Persistence.CachedThreadPreview | null {
  if (!Array.isArray(items)) return null;
  for (let index = items.length - 1; index >= 0; index--) {
    const entry: unknown = items[index];
    const item =
      entry !== null && typeof entry === "object" && "item" in entry
        ? (entry.item as {
            readonly type?: unknown;
            readonly text?: unknown;
            readonly attachments?: unknown;
            readonly linkedPeer?: { readonly title?: unknown };
          } | null)
        : null;
    if (item?.type !== "assistant_message" && item?.type !== "user_message") continue;
    if (typeof item.text !== "string" || item.text.trim() === "") continue;
    const peerTitle = item.type === "user_message" ? item.linkedPeer?.title : undefined;
    const files = Array.isArray(item.attachments) ? item.attachments.length : 0;
    // Files sent without a word carry a text for the agent, which is not the user's.
    const text =
      item.type === "user_message" && typedMessageText(item.text, Array(files)) === ""
        ? files === 1
          ? "1 attachment"
          : `${files} attachments`
        : item.text;
    return {
      role: item.type === "user_message" ? "user" : "assistant",
      text: text.slice(0, PREVIEW_TEXT_LIMIT),
      ...(typeof peerTitle === "string" ? { linkedPeerTitle: peerTitle } : {}),
    };
  }
  return null;
}

interface StoredThreadPreview {
  readonly version: 1;
  readonly preview: Persistence.CachedThreadPreview | null;
}

/** `undefined` when nothing usable is stored. */
function readStoredThreadPreview(
  value: unknown,
): Option.Option<Persistence.CachedThreadPreview> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const stored = value as Partial<StoredThreadPreview>;
  if (stored.version !== 1) return undefined;
  const preview = stored.preview;
  if (preview === null) return Option.none();
  return preview !== undefined &&
    (preview.role === "user" || preview.role === "assistant") &&
    typeof preview.text === "string"
    ? Option.some({
        role: preview.role,
        text: preview.text,
        ...(typeof preview.linkedPeerTitle === "string"
          ? { linkedPeerTitle: preview.linkedPeerTitle }
          : {}),
      })
    : undefined;
}

/** A stored thread's preview from its JSON text, without the full schema decode. */
function previewFromStoredThreadJson(
  raw: string,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Persistence.CachedThreadPreview | null | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const stored = parsed as {
    readonly environmentId?: unknown;
    readonly threadId?: unknown;
    readonly snapshot?: { readonly projection?: { readonly visibleTurnItems?: unknown } };
  };
  if (stored.environmentId !== environmentId || stored.threadId !== threadId) return undefined;
  return lastMessagePreviewFromItems(stored.snapshot?.projection?.visibleTurnItems);
}

function vcsRefsCacheKey(environmentId: EnvironmentId, cwd: string) {
  return `${environmentId}:${cwd}`;
}

/** Stored in SERVER_CONFIG_STORE_NAME beside the cached config to avoid an IndexedDB upgrade. */
function lastRouteCacheKey(environmentId: EnvironmentId) {
  return `${environmentId}:#last-route`;
}

const encodeCatalog = Effect.fn("web.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  /** A browser tab that lost a race returns "changed" without writing. */
  readonly write: (
    raw: string,
    expected?: string | null,
    keepOriginal?: boolean,
  ) => Effect.Effect<void | "changed", ConnectionTransientError>;
  /** Changes last as long as this window: `write` does nothing, so `read` never shows them. */
  readonly keepsChangesInWindow?: true;
  /** Called once when the saved list is damaged and could not be read. */
  readonly onUnreadable?: (notice: string) => void;
}

const pendingCatalogNotices = new Set<string>();
const catalogNoticeListeners = new Set<(notice: string) => void>();

function reportUnreadableConnectionCatalog(notice: string): void {
  if (catalogNoticeListeners.size === 0) {
    pendingCatalogNotices.add(notice);
    return;
  }
  for (const listener of catalogNoticeListeners) {
    listener(notice);
  }
}

export function subscribeConnectionCatalogNotices(listener: (notice: string) => void): () => void {
  catalogNoticeListeners.add(listener);
  if (pendingCatalogNotices.size > 0) {
    const queued = [...pendingCatalogNotices];
    pendingCatalogNotices.clear();
    for (const notice of queued) {
      listener(notice);
    }
  }
  return () => {
    catalogNoticeListeners.delete(listener);
  };
}

export function makeCatalogBackend(database: DatabaseHandle): CatalogBackend {
  const saved = makeSavedCatalogBackend(database);
  // The list of computers is the main window's. A chat window reads it and keeps what it learns,
  // such as a renewed token, to itself: saving the whole list could undo a change made there.
  if (isChatWindow()) {
    return { read: saved.read, write: () => Effect.void, keepsChangesInWindow: true };
  }
  return {
    ...saved,
    write: (...args) =>
      Effect.tap(saved.write(...args), (result) =>
        result === "changed"
          ? Effect.void
          : Effect.sync(() => postToOtherWindows({ type: "connections-changed" })),
      ),
  };
}

function makeSavedCatalogBackend(database: DatabaseHandle): CatalogBackend {
  const bridge = window.desktopBridge;
  if (bridge?.getConnectionCatalog !== undefined && bridge.setConnectionCatalog !== undefined) {
    return {
      read: Effect.tryPromise({
        try: () => bridge.getConnectionCatalog!(),
        catch: (cause) => catalogError("load", cause),
      }),
      write: (raw) =>
        Effect.tryPromise({
          try: () => bridge.setConnectionCatalog!(raw),
          catch: (cause) => catalogError("save", cause),
        }).pipe(
          Effect.flatMap((stored) =>
            stored
              ? Effect.void
              : Effect.fail(
                  catalogError(
                    "save",
                    "Desktop secure storage is unavailable in this system context.",
                  ),
                ),
          ),
        ),
    };
  }

  return {
    read: readDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY).pipe(
      Effect.map((value) => (typeof value === "string" ? value : null)),
    ),
    write: (raw, expected, keepOriginal) =>
      withDatabase(database, (opened) =>
        writeDatabaseValueOnConnection(
          opened,
          CATALOG_STORE_NAME,
          CATALOG_KEY,
          raw,
          expected,
          keepOriginal
            ? `${CATALOG_KEY}:corrupt:${Date.now()}:${crypto.getRandomValues(new Uint32Array(1))[0]}`
            : undefined,
        ),
      ),
  };
}

/** Another window says only once that the list changed, so one failed read must not lose it. */
const CHANGED_LIST_RETRY = { times: 4, schedule: Schedule.exponential("250 millis") };

const byConnection = (item: { readonly connectionId: string }) => item.connectionId;
const byComputer = (item: { readonly environmentId: EnvironmentId }) => item.environmentId;

/** What `next` has that `previous` had not, or had otherwise. */
function changedItems<A>(
  previous: ReadonlyArray<A>,
  next: ReadonlyArray<A>,
  key: (item: A) => string,
): ReadonlyArray<A> {
  const before = new Map(previous.map((item) => [key(item), item]));
  return next.filter((item) => !Equal.equals(before.get(key(item)), item));
}

/**
 * The saved list for a window that keeps its own changes: what was saved since the last look wins,
 * and for everything else this window's own version stays, also when that is "none".
 */
function withOwnChanges<A>(
  lastSaved: ReadonlyArray<A>,
  saved: ReadonlyArray<A>,
  own: ReadonlyArray<A>,
  key: (item: A) => string,
): ReadonlyArray<A> {
  const changed = changedItems(lastSaved, saved, key);
  const savedKeys = new Set(saved.map(key));
  const settled = new Set([
    ...changed.map(key),
    ...lastSaved.map(key).filter((id) => !savedKeys.has(id)),
  ]);
  return [...changed, ...own.filter((item) => !settled.has(key(item)))];
}

interface CatalogStore {
  readonly removedElsewhere: Stream.Stream<EnvironmentId>;
  readonly changedElsewhere: Stream.Stream<ReadonlySet<EnvironmentId>>;
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
    requireSaved?: EnvironmentId,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const makeCatalogStore = Effect.fn("web.connectionStorage.makeCatalogStore")(function* (
  backend: CatalogBackend,
) {
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);
  // Chat windows can renew a token without saving the list. Compare the next
  // saved value to the last one seen, so a rename doesn't undo a renewal.
  let lastSaved = EMPTY_CONNECTION_CATALOG_DOCUMENT;
  // Sign-ins another window saved. A save here can see one before its message arrives.
  let signedInElsewhere = new Set<EnvironmentId>();
  const noteSignIns = (saved: ConnectionCatalogDocumentType) => {
    for (const item of changedItems(lastSaved.credentials, saved.credentials, byConnection)) {
      const target = saved.targets.find(
        (t) => "connectionId" in t && t.connectionId === item.connectionId,
      );
      if (target) signedInElsewhere.add(target.environmentId);
    }
    for (const token of changedItems(
      lastSaved.remoteDpopTokens,
      saved.remoteDpopTokens,
      byComputer,
    ))
      signedInElsewhere.add(token.environmentId);
  };
  let toldUnreadable = false;
  const notifyUnreadable = () => {
    if (toldUnreadable) return;
    toldUnreadable = true;
    (backend.onUnreadable ?? reportUnreadableConnectionCatalog)(
      UNREADABLE_CONNECTION_CATALOG_NOTICE,
    );
  };

  /**
   * The catalog as it is saved now, or none when nothing is saved. A damaged catalog is never
   * overwritten on read. A later save keeps the original alongside the replacement.
   */
  const readSaved = Effect.fn("web.connectionStorage.readSavedCatalog")(function* (
    raw: string | null,
  ): Effect.fn.Return<
    {
      readonly document: Option.Option<ConnectionCatalogDocumentType>;
      readonly keepOriginal: boolean;
    },
    never
  > {
    if (raw === null) {
      return { document: Option.none<ConnectionCatalogDocumentType>(), keepOriginal: false };
    }
    const whole = decodeWholeConnectionCatalog(raw);
    if (Option.isSome(whole)) return { document: whole, keepOriginal: false };
    const salvaged = salvageConnectionCatalog(raw);
    if (salvaged === null) notifyUnreadable();
    yield* Effect.logWarning("Could not read the whole web connection catalog.", {
      computers: salvaged?.targets.length ?? 0,
    });
    return {
      document: Option.some(salvaged ?? EMPTY_CONNECTION_CATALOG_DOCUMENT),
      keepOriginal: true,
    };
  });

  const loadUnlocked = Effect.fn("web.connectionStorage.loadCatalog")(function* () {
    const cached = yield* Ref.get(state);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const { document } = yield* readSaved(yield* backend.read);
    const catalog = Option.getOrElse(document, () => EMPTY_CONNECTION_CATALOG_DOCUMENT);
    lastSaved = catalog;
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const update: CatalogStore["update"] = Effect.fn("web.connectionStorage.updateCatalog")(
    function* (transform, requireSaved) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          // A failed refresh must stop the write. The cached list may still include a
          // computer another tab removed, or be missing one it just paired.
          const loaded = yield* loadUnlocked();
          while (true) {
            const raw = backend.keepsChangesInWindow ? null : yield* backend.read;
            const { document: saved, keepOriginal } = yield* readSaved(raw);
            const current = Option.getOrElse(saved, () => loaded);
            // A live connection can still report addresses before a removal in
            // another window reaches us. Check again on every write retry.
            if (
              requireSaved !== undefined &&
              ((!backend.keepsChangesInWindow && raw === null) ||
                !current.targets.some((target) => target.environmentId === requireSaved))
            ) {
              return yield* new ConnectionTransientError({
                reason: "remote-unavailable",
                detail: "This computer is no longer in the saved list.",
              });
            }
            const next = transform(current);
            if (raw !== null) noteSignIns(current);
            const result = yield* backend.write(yield* encodeCatalog(next), raw, keepOriginal);
            if (result === "changed") continue;
            if (!backend.keepsChangesInWindow) lastSaved = next;
            yield* Ref.set(state, Option.some(next));
            return;
          }
        }),
      );
    },
  );

  // Listen before the first read. A single notification covers all pending saves.
  const changes = yield* Queue.sliding<void>(1);
  const removals = yield* Queue.unbounded<EnvironmentId>();
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      onWindowMessage((message) => {
        if (message.type === "connections-changed") Queue.offerUnsafe(changes, undefined);
        if (message.type === "connection-removed")
          Queue.offerUnsafe(removals, message.environmentId);
      }),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  const removedElsewhere = Stream.fromQueue(removals).pipe(
    Stream.filterEffect((environmentId) =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            // The message is just a hint. A later registration or a failed read wins.
            const raw = yield* backend.read;
            if (raw === null) return false;
            const saved = yield* decodeConnectionCatalogDocument(raw);
            if (saved.targets.some((target) => target.environmentId === environmentId))
              return false;
            yield* Ref.update(
              state,
              Option.map((document) => removeConnectionFromCatalog(document, environmentId)),
            );
            // Added again with the same sign-in, it must count as new.
            lastSaved = removeConnectionFromCatalog(lastSaved, environmentId);
            return true;
          }),
        )
        .pipe(
          Effect.retry(CHANGED_LIST_RETRY),
          Effect.orElseSucceed(() => false),
        ),
    ),
  );
  const changedElsewhere = Stream.fromQueue(changes).pipe(
    Stream.mapEffect(() =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            const raw = yield* backend.read;
            if (raw === null) return Option.none<ReadonlySet<EnvironmentId>>();
            const saved = yield* decodeConnectionCatalogDocument(raw);
            const local = Option.getOrElse(yield* Ref.get(state), () => lastSaved);
            noteSignIns(saved);
            let next = saved;
            if (backend.keepsChangesInWindow) {
              const overRelay = new Set(
                saved.targets
                  .filter((target) => target._tag === "RelayConnectionTarget")
                  .map((target) => target.environmentId),
              );
              const stillRelay = (item: { readonly environmentId: EnvironmentId }) =>
                overRelay.has(item.environmentId);
              next = {
                ...saved,
                // Also holds the sign-in of this app's own computers, which the list never names.
                credentials: withOwnChanges(
                  lastSaved.credentials,
                  saved.credentials,
                  local.credentials,
                  byConnection,
                ),
                remoteDpopTokens: withOwnChanges(
                  lastSaved.remoteDpopTokens,
                  saved.remoteDpopTokens,
                  local.remoteDpopTokens.filter(stillRelay),
                  byComputer,
                ),
                relayDirectSignInRefusals: withOwnChanges(
                  lastSaved.relayDirectSignInRefusals ?? [],
                  saved.relayDirectSignInRefusals ?? [],
                  (local.relayDirectSignInRefusals ?? []).filter(stillRelay),
                  byComputer,
                ),
              };
            }
            lastSaved = saved;
            yield* Ref.set(state, Option.some(next));
            const signedIn = signedInElsewhere;
            signedInElsewhere = new Set();
            return Option.some<ReadonlySet<EnvironmentId>>(signedIn);
          }),
        )
        .pipe(
          Effect.retry(CHANGED_LIST_RETRY),
          Effect.orElseSucceed(() => Option.none<ReadonlySet<EnvironmentId>>()),
        ),
    ),
    Stream.filter(Option.isSome),
    Stream.map((value) => value.value),
  );
  return { read, update, removedElsewhere, changedElsewhere } satisfies CatalogStore;
});

const GITHUB_ROUTING_KEY_PREFIX = "t3code:github-routing:";
const GITHUB_ROUTING_CHANGED = "t3code:github-routing-changed";
const isStoredGitHubRoutingPermission = Schema.is(StoredGitHubRoutingPermission);
const encodeStoredGitHubRoutingPermission = Schema.encodeSync(
  Schema.fromJsonString(StoredGitHubRoutingPermission),
);

/** Each grant has its own key so stale tabs and unrelated catalog saves cannot restore trust. */
export function makeBrowserGitHubRoutingPermissions(
  browser: Pick<Window, "localStorage"> & EventTarget = window,
) {
  const read = (key: string): StoredGitHubRoutingPermission | null => {
    try {
      const raw = browser.localStorage.getItem(key);
      const value: unknown = raw === null ? null : JSON.parse(raw);
      return isStoredGitHubRoutingPermission(value) &&
        key === `${GITHUB_ROUTING_KEY_PREFIX}${value.environmentId}`
        ? value
        : null;
    } catch {
      return null;
    }
  };
  const readAll = (): ReadonlyArray<StoredGitHubRoutingPermission> => {
    try {
      const values: StoredGitHubRoutingPermission[] = [];
      const storage = browser.localStorage;
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(GITHUB_ROUTING_KEY_PREFIX)) {
          const value = read(key);
          if (value !== null) values.push(value);
        }
      }
      return values;
    } catch {
      return [];
    }
  };
  const write = (environmentId: EnvironmentId, value: StoredGitHubRoutingPermission | null) =>
    Effect.try({
      try: () => {
        const key = `${GITHUB_ROUTING_KEY_PREFIX}${environmentId}`;
        if (value === null) browser.localStorage.removeItem(key);
        else browser.localStorage.setItem(key, encodeStoredGitHubRoutingPermission(value));
        browser.dispatchEvent(new Event(GITHUB_ROUTING_CHANGED));
      },
      catch: (cause) => catalogError("save GitHub routing permissions in", cause),
    });
  return GitHubRoutingPermissions.of({
    get: (entry) =>
      Effect.sync(() => {
        const value = read(`${GITHUB_ROUTING_KEY_PREFIX}${entry.target.environmentId}`);
        return gitHubRoutingPermissionFor(entry, value === null ? [] : [value]);
      }),
    changes: Stream.callback<ReadonlyArray<StoredGitHubRoutingPermission>>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: Event) => {
            if (event.type === "storage") {
              const key = (event as StorageEvent).key;
              if (key !== null && !key?.startsWith(GITHUB_ROUTING_KEY_PREFIX)) return;
            }
            Queue.offerUnsafe(queue, readAll());
          };
          browser.addEventListener("storage", listener);
          browser.addEventListener(GITHUB_ROUTING_CHANGED, listener);
          Queue.offerUnsafe(queue, readAll());
          return listener;
        }),
        (listener) =>
          Effect.sync(() => {
            browser.removeEventListener("storage", listener);
            browser.removeEventListener(GITHUB_ROUTING_CHANGED, listener);
          }),
      ).pipe(Effect.asVoid),
    ),
    set: (entry, permission) => {
      const connectionKey = gitHubRoutingConnectionKey(entry);
      if (connectionKey === null)
        return Effect.fail(
          new ConnectionBlockedError({
            reason: "configuration",
            detail:
              "No address is saved for this computer. Add it again in Settings › Connections.",
          }),
        );
      return write(
        entry.target.environmentId,
        permission === "off"
          ? null
          : {
              environmentId: entry.target.environmentId,
              connectionKey,
              permission,
            },
      );
    },
    forget: (environmentId) => write(environmentId, null),
  });
}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const storageScope = yield* Effect.scope;
    const { handle: database } = yield* Effect.acquireRelease(
      makeDatabaseHandle(),
      (owned) => owned.close,
    );
    const catalog = yield* makeCatalogStore(makeCatalogBackend(database));
    const cacheAbort = new AbortController();
    yield* Effect.addFinalizer(() => Effect.sync(() => cacheAbort.abort()));
    const githubRoutingPermissions = makeBrowserGitHubRoutingPermissions();
    const protectedKeys = yield* ThreadCacheProtectedKeys;
    const threadCache = makeThreadCacheRetention({
      backend: makeThreadCacheBackend(database, cacheAbort.signal),
      ...(typeof navigator !== "undefined" && navigator.locks ? { locks: navigator.locks } : {}),
      protectedKeys: () => {
        const persisted = readPersistedThreadCacheProtection();
        return persisted === null ? null : new Set([...persisted, ...protectedKeys()]);
      },
    });
    // Remembers each thread row's encoding, so a save only encodes rows that changed.
    const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
      yieldToHost: yieldToBrowserTask,
    });

    const targetStore = Persistence.ConnectionTargetStore.of({
      removedElsewhere: catalog.removedElsewhere,
      changedElsewhere: catalog.changedElsewhere,
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((cause) => persistenceError("list-disabled-targets", cause)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: (registration, routes) =>
        catalog
          .update((document) => registerConnectionInCatalog(document, registration, routes))
          .pipe(Effect.mapError((cause) => persistenceError("register-connection", cause))),
      setRoutes: (environmentId, routes) =>
        catalog
          .update((document) => setRoutesInCatalog(document, environmentId, routes), environmentId)
          .pipe(Effect.mapError((cause) => persistenceError("set-connection-routes", cause))),
      remove: (environmentId) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, environmentId))
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => postToOtherWindows({ type: "connection-removed", environmentId })),
            ),
            Effect.mapError((cause) => persistenceError("remove-connection", cause)),
          ),
      setEnabled: (environmentId, enabled) =>
        catalog
          .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
          .pipe(Effect.mapError((cause) => persistenceError("set-connection-enabled", cause))),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update(
          (document) => ({
            ...document,
            profiles: replaceCatalogValue(
              document.profiles,
              (value) => value.connectionId,
              profile,
            ),
          }),
          profile._tag === "BearerConnectionProfile" && profile.learned
            ? profile.environmentId
            : undefined,
        ),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
      getRelayRefusal: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.relayDirectSignInRefusals?.find(
                (refusal) => refusal.environmentId === environmentId,
              ),
            ),
          ),
        ),
      putRelayRefusal: (refusal) =>
        catalog.update((document) => putRelayRefusalInCatalog(document, refusal)),
      removeRelayRefusal: (environmentId) =>
        catalog.update((document) => removeRelayRefusalFromCatalog(document, environmentId)),
    });
    const writeOrder = makeThreadCacheWriteOrder();
    const threadEncoders = new Map<string, ReturnType<typeof makeStoredThreadSnapshotEncoder>>();
    // Publish overlapping local reads together. Otherwise a smaller saved list can
    // briefly fill the sidebar and move every row just as the user clicks.
    // Only IndexedDB reads participate, never either computer's connection.
    const listsReady = yield* Latch.make();
    let readingLists = 0;
    const readSavedList = (environmentId: EnvironmentId) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => (++readingLists === 1 ? listsReady.close : Effect.void)),
        () => readDatabaseValue(database, SHELL_STORE_NAME, environmentId),
        () => Effect.suspend(() => (--readingLists === 0 ? listsReady.open : Effect.void)),
      ).pipe(Effect.tap(() => listsReady.await));
    const cacheStore = Persistence.EnvironmentCacheStore.of({
      retainThread: (environmentId, threadId) =>
        Effect.acquireRelease(
          Effect.promise(async () => {
            const release = await threadCache.retain(environmentId, threadId);
            const key = threadCacheKey(environmentId, threadId);
            const encode = makeStoredThreadSnapshotEncoder(yieldToBrowserTask);
            threadEncoders.set(key, encode);
            return () => {
              // A reconnect can retain a new scope before its predecessor closes.
              if (threadEncoders.get(key) === encode) threadEncoders.delete(key);
              release();
            };
          }),
          (release) => Effect.sync(release),
        ).pipe(Effect.asVoid),
      loadShell: (environmentId) =>
        // Warm the icons alongside the saved lists. Only the icons themselves need that read.
        Effect.promise(() => projectFaviconCache.hydrate()).pipe(
          Effect.forkIn(storageScope, { startImmediately: true }),
          Effect.andThen(readSavedList(environmentId)),
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeedNone;
            }
            return decodeOrDiscardOrchestrationCache(
              decodeStoredShellSnapshot(raw).pipe(
                Effect.mapError((cause) => persistenceError("load-shell", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId
                    ? Option.some(stored.snapshot)
                    : Option.none(),
                ),
              ),
              removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            );
          }),
          Effect.mapError((cause) => persistenceError("load-shell", cause)),
        ),
      saveShell: (environmentId, snapshot) =>
        Effect.gen(function* () {
          if (isChatWindow()) return; // The main window saves the same list.
          const isCurrent = writeOrder.beginSave(environmentId, "shell");
          const encoded = yield* encodeStoredShellSnapshot({
            schemaVersion: orchestrationShellCacheSchemaVersion(snapshot),
            environmentId,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
          // The write copies all of it at once, so it waits for a gap between keys and frames.
          yield* untilIdle;
          if (!isCurrent()) return;
          yield* writeDatabaseValue(database, SHELL_STORE_NAME, environmentId, encoded);
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-shell", cause),
          ),
        ),
      loadServerConfig: (environmentId) =>
        readDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeedNone;
            }
            return decodeStoredServerConfig(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-server-config", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-server-config", cause),
          ),
        ),
      saveServerConfig: (environmentId, config) =>
        Effect.gen(function* () {
          if (isChatWindow()) return;
          // Encoding pauses, so the computer can be removed before the write.
          const isCurrent = writeOrder.beginSave(environmentId, "server-config");
          const encoded = yield* encodeStoredServerConfig({
            schemaVersion: 1,
            environmentId,
            config,
          }).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
          if (!isCurrent()) return;
          yield* writeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId, encoded);
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-server-config", cause),
          ),
        ),
      loadThread: (environmentId, threadId) =>
        readDatabaseValue(
          database,
          THREAD_STORE_NAME,
          threadCacheKey(environmentId, threadId),
        ).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeedNone;
            }
            return decodeOrDiscardOrchestrationCache(
              decodeStoredThreadSnapshot(raw).pipe(
                Effect.mapError((cause) => persistenceError("load-thread", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId && stored.threadId === threadId
                    ? Option.some(stored.snapshot)
                    : Option.none(),
                ),
                Effect.tap((snapshot) =>
                  Option.isSome(snapshot)
                    ? Effect.promise(() => threadCache.touch(environmentId, threadId)).pipe(
                        Effect.ignoreCause,
                        // Legacy cache accounting may walk large old snapshots.
                        // The open thread can render while that maintenance runs.
                        Effect.forkIn(storageScope),
                        Effect.asVoid,
                      )
                    : Effect.void,
                ),
              ),
              removeDatabaseValue(
                database,
                THREAD_STORE_NAME,
                threadCacheKey(environmentId, threadId),
              ),
            );
          }),
          Effect.mapError((cause) => persistenceError("load-thread", cause)),
        ),
      loadThreadPreview: (environmentId, threadId) =>
        Effect.gen(function* () {
          const known = readStoredThreadPreview(
            yield* readDatabaseValue(
              database,
              THREAD_STORE_NAME,
              threadPreviewKey(environmentId, threadId),
            ),
          );
          if (known !== undefined) return known;
          // Threads cached before previews were stored: parse the JSON once,
          // skip the schema decode, and keep the preview for next time.
          const raw = yield* readDatabaseValue(
            database,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, threadId),
          );
          if (typeof raw !== "string") return Option.none();
          const preview = previewFromStoredThreadJson(raw, environmentId, threadId);
          if (preview === undefined) return Option.none();
          yield* writeDatabaseValue(
            database,
            THREAD_STORE_NAME,
            threadPreviewKey(environmentId, threadId),
            { version: 1, preview } satisfies StoredThreadPreview,
          ).pipe(Effect.ignore);
          return Option.fromNullishOr(preview);
        }).pipe(Effect.mapError((cause) => persistenceError("load-thread-preview", cause))),
      saveThread: (environmentId, snapshot) =>
        Effect.gen(function* () {
          const key = threadCacheKey(environmentId, snapshot.projection.thread.id);
          const isCurrent = writeOrder.beginSave(environmentId, snapshot.projection.thread.id);
          const encode =
            threadEncoders.get(key) ?? makeStoredThreadSnapshotEncoder(yieldToBrowserTask);
          const encoded = yield* encode({
            schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
            environmentId,
            threadId: snapshot.projection.thread.id,
            snapshot,
          }).pipe(
            Effect.withSpan("web.connectionStorage.encodeThreadSnapshot"),
            Effect.mapError((cause) => persistenceError("save-thread", cause)),
          );
          if (!isCurrent()) return;
          yield* Effect.tryPromise({
            try: () =>
              threadCache.save(environmentId, {
                key,
                isCurrent,
                snapshot: encoded,
                preview: {
                  version: 1,
                  preview: lastMessagePreviewFromItems(snapshot.projection.visibleTurnItems),
                } satisfies StoredThreadPreview,
              }),
            catch: (cause) => persistenceError("save-thread", cause),
          }).pipe(Effect.withSpan("web.connectionStorage.storeThreadSnapshot"));
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-thread", cause),
          ),
        ),
      loadVcsRefs: (environmentId, cwd) =>
        readDatabaseValue(database, VCS_REFS_STORE_NAME, vcsRefsCacheKey(environmentId, cwd)).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeedNone;
            }
            return decodeStoredVcsRefs(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId && stored.cwd === cwd
                  ? Option.some(stored.refs)
                  : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-vcs-refs", cause),
          ),
        ),
      saveVcsRefs: (environmentId, cwd, refs) =>
        Effect.gen(function* () {
          const encoded = yield* encodeStoredVcsRefs({
            schemaVersion: 1,
            environmentId,
            cwd,
            refs,
          }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
          yield* writeDatabaseValue(
            database,
            VCS_REFS_STORE_NAME,
            vcsRefsCacheKey(environmentId, cwd),
            encoded,
          );
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-vcs-refs", cause),
          ),
        ),
      removeVcsRefs: (environmentId, cwd) =>
        removeDatabaseValue(
          database,
          VCS_REFS_STORE_NAME,
          vcsRefsCacheKey(environmentId, cwd),
        ).pipe(Effect.mapError((cause) => persistenceError("remove-vcs-refs", cause))),
      clearVcsRefs: (environmentId) =>
        removeDatabaseValuesInRange(
          database,
          VCS_REFS_STORE_NAME,
          IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
        ).pipe(Effect.mapError((cause) => persistenceError("clear-vcs-refs", cause))),
      removeThread: (environmentId, threadId) =>
        Effect.suspend(() => {
          writeOrder.removeThread(environmentId, threadId);
          return Effect.tryPromise({
            try: () => threadCache.remove(environmentId, threadId),
            catch: (cause) => persistenceError("remove-thread", cause),
          });
        }),
      loadLastRoute: (environmentId) =>
        readDatabaseValue(
          database,
          SERVER_CONFIG_STORE_NAME,
          lastRouteCacheKey(environmentId),
        ).pipe(
          Effect.map((value) =>
            typeof value === "string" && value.length > 0 ? Option.some(value) : Option.none(),
          ),
          Effect.mapError((cause) => persistenceError("load-server-config", cause)),
        ),
      saveLastRoute: (environmentId, routeId) =>
        writeDatabaseValue(
          database,
          SERVER_CONFIG_STORE_NAME,
          lastRouteCacheKey(environmentId),
          routeId,
        ).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause))),
      clear: (environmentId) =>
        Effect.suspend(() => {
          writeOrder.clearEnvironment(environmentId);
          return Effect.all(
            [
              Effect.promise(() => projectFaviconCache.clearEnvironment(environmentId)),
              removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
              removeDatabaseValuesInRange(
                database,
                THREAD_STORE_NAME,
                IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
              ),
              removeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId),
              removeDatabaseValue(
                database,
                SERVER_CONFIG_STORE_NAME,
                lastRouteCacheKey(environmentId),
              ),
              removeDatabaseValuesInRange(
                database,
                VCS_REFS_STORE_NAME,
                IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.mapError((cause) => persistenceError("clear-environment", cause)));
        }),
    });

    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(GitHubRoutingPermissions, githubRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(Persistence.EnvironmentCacheStore, cacheStore),
    );
  }),
);
