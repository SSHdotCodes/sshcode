import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

const MobileSecureStorageOperation = Schema.Literals(["read", "write", "delete"]);

export class MobileSecureStorageError extends Schema.TaggedError<MobileSecureStorageError>()(
  "MobileSecureStorageError",
  {
    operation: MobileSecureStorageOperation,
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile secure storage operation ${this.operation} failed for key ${this.key}.`;
  }
}

export class MobileSecureStorage extends Context.Service<
  MobileSecureStorage,
  {
    readonly getItem: (key: string) => Effect.Effect<string | null, MobileSecureStorageError>;
    readonly setItem: (key: string, value: string) => Effect.Effect<void, MobileSecureStorageError>;
    readonly removeItem: (key: string) => Effect.Effect<void, MobileSecureStorageError>;
  }
>()("@t3tools/mobile/persistence/MobileSecureStorage") {}

/**
 * Non-migratable unlocked-only Keychain accessibility for interactive-only secrets (connection
 * catalog tokens, DPoP proof key, cached relay tokens, device id). Keeps credentials off
 * iCloud/device backups and unreadable while locked without introducing unlock prompts.
 * Runtime startup gates reads behind `whenProtectedDataAvailable()` so locked launches recover
 * cleanly once unlocked.
 */
export function deviceOnlySecureStoreOptions(): SecureStore.SecureStoreOptions | undefined {
  try {
    const accessible = SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY;
    return typeof accessible === "number" ? { keychainAccessible: accessible } : undefined;
  } catch {
    return undefined;
  }
}

function getItemSyncFn():
  | ((key: string, options?: SecureStore.SecureStoreOptions) => string | null)
  | null {
  try {
    const fn = SecureStore.getItem;
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

// Reads are synchronous when expo-secure-store provides getItem: launch reads saved connections
// in the task that starts them instead of yielding behind UI evaluation.
export const make = MobileSecureStorage.of({
  getItem: Effect.fn("MobileSecureStorage.getItem")((key) => {
    const options = deviceOnlySecureStoreOptions();
    const getItemSync = getItemSyncFn();
    return getItemSync
      ? Effect.try({
          try: () => (options ? getItemSync(key, options) : getItemSync(key)),
          catch: (cause) => new MobileSecureStorageError({ operation: "read", key, cause }),
        })
      : Effect.tryPromise({
          try: () =>
            options ? SecureStore.getItemAsync(key, options) : SecureStore.getItemAsync(key),
          catch: (cause) => new MobileSecureStorageError({ operation: "read", key, cause }),
        });
  }),
  setItem: Effect.fn("MobileSecureStorage.setItem")((key, value) => {
    const options = deviceOnlySecureStoreOptions();
    return Effect.tryPromise({
      try: () =>
        options
          ? SecureStore.setItemAsync(key, value, options)
          : SecureStore.setItemAsync(key, value),
      catch: (cause) => new MobileSecureStorageError({ operation: "write", key, cause }),
    });
  }),
  removeItem: Effect.fn("MobileSecureStorage.removeItem")((key) => {
    const options = deviceOnlySecureStoreOptions();
    return Effect.tryPromise({
      try: () =>
        options ? SecureStore.deleteItemAsync(key, options) : SecureStore.deleteItemAsync(key),
      catch: (cause) => new MobileSecureStorageError({ operation: "delete", key, cause }),
    });
  }),
});

export const layer = Layer.succeed(MobileSecureStorage, make);
