import {
  createClientTrustStore,
  PIN_ITEM_PREFIX,
  PLAIN_CHOICE_ITEM_PREFIX,
  SERVER_KEY_ITEM_PREFIX,
  SERVER_VERSION_ITEM_PREFIX,
  type ClientTrustStorage,
} from "@t3tools/shared/e2e/client/trustStore";
import type * as SecureStore from "expo-secure-store";

type SecureStoreApi = Pick<
  typeof SecureStore,
  "AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY" | "getItemAsync" | "setItemAsync" | "deleteItemAsync"
>;

let pending = Promise.resolve();

function secureStoreKey(key: string): string {
  // Every item named after an environment id: the id may hold characters SecureStore refuses.
  const prefix = [
    PIN_ITEM_PREFIX,
    PLAIN_CHOICE_ITEM_PREFIX,
    SERVER_KEY_ITEM_PREFIX,
    SERVER_VERSION_ITEM_PREFIX,
  ].find((each) => key.startsWith(each));
  if (!prefix) return key;
  const id = key.slice(prefix.length);
  // Escape the delimiter and each unsupported UTF-16 code unit, including lone surrogates.
  return (
    prefix +
    id.replace(/[^a-zA-Z0-9_-]/g, (unit) => "." + unit.charCodeAt(0).toString(16).padStart(4, "0"))
  );
}

/** SecureStore has no multi-item transaction. Serialize access across stores in this runtime. */
export function createPhoneTrustStore(secureStore: SecureStoreApi) {
  const options = { keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
  const operation: ClientTrustStorage["transact"] = (keys, _mode, decide) => {
    const next = pending.then(async () => {
      const entries = await Promise.all(
        keys.map(
          async (key) =>
            [
              key,
              (await secureStore.getItemAsync(secureStoreKey(key), options)) ?? undefined,
            ] as const,
        ),
      );
      const reads = new Map<string, string | undefined>(entries);
      const writes = new Map<string, string | undefined>();
      const result = decide({
        get: (key) => reads.get(key),
        set(key, value) {
          if (typeof value !== "string") throw new Error("SecureStore accepts only strings");
          writes.set(key, value);
        },
        delete: (key) => writes.set(key, undefined),
      });
      for (const [key, value] of writes) {
        const item = secureStoreKey(key);
        if (value === undefined) await secureStore.deleteItemAsync(item, options);
        else await secureStore.setItemAsync(item, value, options);
      }
      return result;
    });
    pending = next.then(
      () => {},
      () => {},
    );
    return next;
  };
  return createClientTrustStore({
    keyFormat: "base64url",
    transact: operation,
    announcePinChange: () => {},
    watchPin: () => () => {},
  });
}
