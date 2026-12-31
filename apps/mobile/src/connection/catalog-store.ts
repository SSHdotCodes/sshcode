import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  decodeWholeConnectionCatalog,
  salvageConnectionCatalog,
  UNREADABLE_CONNECTION_CATALOG_NOTICE,
} from "@t3tools/client-runtime/platform";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { migrateLegacyConnectionCatalog } from "./migration";

export const CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1";
export const DAMAGED_CONNECTION_CATALOG_KEY = `${CONNECTION_CATALOG_KEY}.damaged`;
export const LEGACY_CONNECTIONS_KEY = "t3code.connections";

function catalogError(operation: string, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `Could not ${operation} the local connection catalog: ${String(cause)}`,
  });
}

const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);

const encodeCatalog = Effect.fn("mobile.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
    requireSaved?: EnvironmentId,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export interface MakeMobileCatalogStoreOptions {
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

export const make = Effect.fn("mobile.connectionStorage.makeCatalogStore")(function* (
  options?: MakeMobileCatalogStoreOptions,
) {
  const storage = yield* MobileSecureStorage.MobileSecureStorage;
  const getItem = (key: string) =>
    storage.getItem(key).pipe(Effect.mapError((cause) => catalogError("load", cause)));
  const setItem = (key: string, value: string) =>
    storage.setItem(key, value).pipe(Effect.mapError((cause) => catalogError("save", cause)));
  const deleteItem = (key: string) =>
    storage.removeItem(key).pipe(Effect.mapError((cause) => catalogError("delete", cause)));
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);
  let damagedRaw: string | null = null;
  let toldUnreadable = false;
  const notifyUnreadable = () => {
    if (toldUnreadable) return;
    toldUnreadable = true;
    (options?.onUnreadable ?? reportUnreadableConnectionCatalog)(
      UNREADABLE_CONNECTION_CATALOG_NOTICE,
    );
  };

  const loadLegacyCatalog = Effect.fn("mobile.connectionStorage.loadLegacyCatalog")(function* () {
    const legacyRaw = yield* getItem(LEGACY_CONNECTIONS_KEY);
    const catalog =
      legacyRaw === null || legacyRaw.trim() === ""
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* migrateLegacyConnectionCatalog(legacyRaw).pipe(
            Effect.mapError((cause) => catalogError("migrate", cause)),
            Effect.catch((error) =>
              Effect.logWarning("Discarding corrupt legacy mobile connections", error).pipe(
                Effect.as(EMPTY_CONNECTION_CATALOG_DOCUMENT),
              ),
            ),
          );
    if (legacyRaw !== null && legacyRaw.trim() !== "") {
      const encoded = yield* encodeCatalog(catalog);
      yield* setItem(CONNECTION_CATALOG_KEY, encoded);
      yield* deleteItem(LEGACY_CONNECTIONS_KEY);
    }
    return catalog;
  });

  const loadUnlocked = Effect.fn("mobile.connectionStorage.loadCatalog")(function* () {
    const cached = yield* Ref.get(state);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* getItem(CONNECTION_CATALOG_KEY);
    let catalog: ConnectionCatalogDocumentType;
    // Even a truncated value means migration already ran. The old list can be stale.
    if (raw !== null) {
      const whole = decodeWholeConnectionCatalog(raw);
      if (Option.isSome(whole)) {
        catalog = whole.value;
      } else {
        damagedRaw = raw;
        const salvaged = salvageConnectionCatalog(raw);
        if (salvaged === null) notifyUnreadable();
        yield* Effect.logWarning("Could not read the whole mobile connection catalog.", {
          computers: salvaged?.targets.length ?? 0,
        });
        catalog = salvaged ?? EMPTY_CONNECTION_CATALOG_DOCUMENT;
      }
    } else {
      catalog = yield* loadLegacyCatalog();
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const keepDamaged = Effect.fnUntraced(function* (raw: string) {
    // A previous repair can be the only copy of a different list. Reuse our own
    // copy if the app stopped or the main write failed after the backup finished.
    for (let index = 0; ; index++) {
      const key =
        index === 0 ? DAMAGED_CONNECTION_CATALOG_KEY : `${DAMAGED_CONNECTION_CATALOG_KEY}.${index}`;
      const saved = yield* getItem(key);
      if (saved === raw) return;
      if (saved === null) return yield* setItem(key, raw);
    }
  });
  const update: CatalogStore["update"] = Effect.fn("mobile.connectionStorage.updateCatalog")(
    function* (transform, requireSaved) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* loadUnlocked();
          // A live connection can still report addresses after the user removes the computer.
          if (
            requireSaved !== undefined &&
            !current.targets.some((target) => target.environmentId === requireSaved)
          ) {
            return yield* new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: "This computer is no longer in the saved list.",
            });
          }
          const next = transform(current);
          const encoded = yield* encodeCatalog(next);
          if (damagedRaw !== null) yield* keepDamaged(damagedRaw);
          // Once started, the native write cannot be cancelled. Keep the lock until
          // the next edit can see what actually reached storage.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* setItem(CONNECTION_CATALOG_KEY, encoded);
              damagedRaw = null;
              yield* Ref.set(state, Option.some(next));
            }),
          );
        }),
      );
    },
  );

  return { read, update } satisfies CatalogStore;
});
