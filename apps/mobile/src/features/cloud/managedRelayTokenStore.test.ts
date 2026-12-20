import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as SecureStore from "expo-secure-store";
import { vi } from "vite-plus/test";

const secureStore = vi.hoisted(() => new Map<string, string>());

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: vi.fn((key: string, _options?: unknown) =>
    Promise.resolve(secureStore.get(key) ?? null),
  ),
  setItemAsync: vi.fn((key: string, value: string, _options?: unknown) => {
    secureStore.set(key, value);
    return Promise.resolve();
  }),
  deleteItemAsync: vi.fn((key: string, _options?: unknown) => {
    secureStore.delete(key);
    return Promise.resolve();
  }),
}));

import {
  ManagedRelayTokenStoreError,
  managedRelayAccessTokenStore,
} from "./managedRelayTokenStore";

it.effect("round-trips and clears persisted managed relay access tokens", () =>
  Effect.gen(function* () {
    secureStore.clear();
    const entries = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "thumbprint",
        scopes: ["environment:connect"],
        accessToken: "access-token",
        expiresAtMillis: 1_800_000,
      },
    ] as const;

    yield* managedRelayAccessTokenStore.save(entries);
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenLastCalledWith(
      "t3code.cloud.relay-access-tokens",
      expect.any(String),
      { keychainAccessible: 5 },
    );
    expect(yield* managedRelayAccessTokenStore.load).toEqual(entries);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenLastCalledWith(
      "t3code.cloud.relay-access-tokens",
      { keychainAccessible: 5 },
    );

    yield* managedRelayAccessTokenStore.clear;
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenLastCalledWith(
      "t3code.cloud.relay-access-tokens",
      { keychainAccessible: 5 },
    );
    expect(yield* managedRelayAccessTokenStore.load).toEqual([]);
  }),
);

it.effect(
  "recovers persisted relay tokens after a transient locked-device read without deleting them",
  () =>
    Effect.gen(function* () {
      secureStore.clear();
      const entries = [
        {
          accountId: "user-1",
          clientId: "t3-mobile",
          relayUrl: "https://relay.example.test",
          thumbprint: "thumbprint",
          scopes: ["environment:connect"],
          accessToken: "access-token",
          expiresAtMillis: 1_800_000,
        },
      ] as const;

      yield* managedRelayAccessTokenStore.save(entries);
      vi.mocked(SecureStore.deleteItemAsync).mockClear();
      vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(
        new Error("Protected data unavailable"),
      );

      expect(yield* managedRelayAccessTokenStore.load).toEqual([]);
      expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
      expect(yield* managedRelayAccessTokenStore.load).toEqual(entries);
    }).pipe(Effect.provide(Logger.layer([]))),
);

it.effect("falls back to an empty cache when persisted data is invalid", () =>
  Effect.gen(function* () {
    secureStore.clear();
    secureStore.set("t3code.cloud.relay-access-tokens", "not-json");

    expect(yield* managedRelayAccessTokenStore.load).toEqual([]);
  }),
);

it.effect("logs structured storage failures before falling back to an empty cache", () => {
  const messages: Array<unknown> = [];
  const logger = Logger.make(({ message }) => {
    messages.push(message);
  });
  const cause = new Error("secure store unavailable");
  vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(cause);

  return Effect.gen(function* () {
    expect(yield* managedRelayAccessTokenStore.load).toEqual([]);

    const message = messages.find(
      (candidate) =>
        Array.isArray(candidate) && candidate[0] === "Managed relay token store operation failed.",
    );
    expect(message).toBeDefined();
    const context = (message as ReadonlyArray<unknown>)[1] as {
      readonly cause: ManagedRelayTokenStoreError;
    };
    expect(context.cause).toBeInstanceOf(ManagedRelayTokenStoreError);
    expect(context.cause).toMatchObject({
      operation: "read",
      storageKey: "t3code.cloud.relay-access-tokens",
      cause,
    });
    expect(context.cause.message).not.toContain(cause.message);
  }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
});
