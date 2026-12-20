/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import { verifyDpopProof } from "@t3tools/shared/dpop";

import { createDpopProof, generateDpopProofKeyPair, loadOrCreateDpopProofKeyPair } from "./dpop";
import * as Dpop from "./dpop";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: {
    SHA1: "SHA-1",
    SHA256: "SHA-256",
    SHA384: "SHA-384",
    SHA512: "SHA-512",
  },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: (algorithm: string, data: unknown) => {
    if (!(data instanceof Uint8Array)) {
      return Promise.reject(new TypeError("expo-crypto digest data must be a typed array."));
    }
    return Promise.resolve(
      new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer,
    );
  },
}));

const secureStore = new Map<string, string>();
const secureStoreOptions: Array<unknown> = [];
let secureStoreLocked = false;
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: (key: string, options?: unknown) => {
    secureStoreOptions.push({ op: "get", key, options });
    if (secureStoreLocked) {
      return Promise.reject(new Error("Protected data unavailable"));
    }
    return Promise.resolve(secureStore.get(key) ?? null);
  },
  setItemAsync: (key: string, value: string, options?: unknown) => {
    secureStoreOptions.push({ op: "set", key, options });
    if (secureStoreLocked) {
      return Promise.reject(new Error("Protected data unavailable"));
    }
    secureStore.set(key, value);
    return Promise.resolve();
  },
}));

function proofIat(proof: string): number {
  const payload = proof.split(".")[1];
  if (!payload) {
    throw new Error("Missing DPoP payload.");
  }
  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    readonly iat: number;
  };
  return decoded.iat;
}

function proofHtu(proof: string): string {
  const payload = proof.split(".")[1];
  if (!payload) {
    throw new Error("Missing DPoP payload.");
  }
  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    readonly htu: string;
  };
  return decoded.htu;
}

describe("mobile DPoP", () => {
  it.effect("passes typed-array digest input through the Expo Crypto adapter", () =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const digest = yield* crypto.digest("SHA-256", new TextEncoder().encode("typed-array"));

      expect(Buffer.from(digest).toString("hex")).toBe(
        NodeCrypto.createHash("sha256").update("typed-array").digest("hex"),
      );
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect(
    "persists and reuses the installation proof key with unlocked device-only Keychain access",
    () =>
      Effect.gen(function* () {
        secureStoreLocked = false;
        secureStore.clear();
        secureStoreOptions.length = 0;
        const first = yield* loadOrCreateDpopProofKeyPair();
        const second = yield* loadOrCreateDpopProofKeyPair();

        expect(second.thumbprint).toBe(first.thumbprint);
        expect(second.privateJwk).toEqual(first.privateJwk);
        const persisted = JSON.parse(secureStore.get("t3code.cloud.dpop-proof-key")!) as {
          readonly verified?: boolean;
          readonly thumbprint?: string;
          readonly deviceOnly?: boolean;
          readonly accessibility?: string;
        };
        expect(persisted.verified).toBe(true);
        expect(persisted.thumbprint).toBe(first.thumbprint);
        expect(persisted.deviceOnly).toBe(true);
        expect(persisted.accessibility).toBe("when-unlocked-this-device-only");
        expect(secureStoreOptions).toContainEqual({
          op: "set",
          key: "t3code.cloud.dpop-proof-key",
          options: { keychainAccessible: 5 },
        });
      }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect(
    "migrates legacy and AFU stored DPoP keys to WHEN_UNLOCKED_THIS_DEVICE_ONLY without rotating",
    () =>
      Effect.gen(function* () {
        secureStoreLocked = false;
        secureStore.clear();
        secureStoreOptions.length = 0;
        const generated = yield* generateDpopProofKeyPair();
        secureStore.set(
          "t3code.cloud.dpop-proof-key",
          JSON.stringify({
            ...generated.privateJwk,
            verified: true,
            thumbprint: generated.thumbprint,
            deviceOnly: true,
          }),
        );

        const loaded = yield* loadOrCreateDpopProofKeyPair();
        yield* Effect.promise(() => Promise.resolve());

        expect(loaded.thumbprint).toBe(generated.thumbprint);
        expect(loaded.privateJwk).toEqual(generated.privateJwk);
        expect(secureStoreOptions).toContainEqual({
          op: "set",
          key: "t3code.cloud.dpop-proof-key",
          options: { keychainAccessible: 5 },
        });
        const upgraded = JSON.parse(secureStore.get("t3code.cloud.dpop-proof-key")!) as {
          readonly deviceOnly?: boolean;
          readonly accessibility?: string;
        };
        expect(upgraded.deviceOnly).toBe(true);
        expect(upgraded.accessibility).toBe("when-unlocked-this-device-only");
      }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect(
    "fails locked DPoP key reads recoverably without rotating or overwriting the stored key",
    () =>
      Effect.gen(function* () {
        secureStoreLocked = false;
        secureStore.clear();
        secureStoreOptions.length = 0;
        const original = yield* loadOrCreateDpopProofKeyPair();
        const writesBeforeLock = secureStoreOptions.filter(
          (entry) => (entry as { readonly op: string }).op === "set",
        ).length;

        secureStoreLocked = true;
        const lockedError = yield* loadOrCreateDpopProofKeyPair().pipe(Effect.flip);
        expect(lockedError.message).toBe("Could not read the DPoP proof key.");
        expect(
          secureStoreOptions.filter((entry) => (entry as { readonly op: string }).op === "set")
            .length,
        ).toBe(writesBeforeLock);

        secureStoreLocked = false;
        const recovered = yield* loadOrCreateDpopProofKeyPair();
        expect(recovered.thumbprint).toBe(original.thumbprint);
        expect(recovered.privateJwk).toEqual(original.privateJwk);
      }).pipe(Effect.provide(Dpop.layer)),
  );

  it("matches Node SHA-256 across empty, multi-block, and boundary inputs", () => {
    for (const input of [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "x".repeat(200),
    ]) {
      expect(Buffer.from(Dpop.sha256Sync(new TextEncoder().encode(input))).toString("hex")).toBe(
        NodeCrypto.createHash("sha256").update(input).digest("hex"),
      );
    }
  });

  it.effect("rejects malformed persisted proof keys", () =>
    Effect.gen(function* () {
      secureStore.set("t3code.cloud.dpop-proof-key", `{"kty":"EC","crv":"P-256","d":42}`);

      const error = yield* loadOrCreateDpopProofKeyPair().pipe(Effect.flip);

      expect(error.message).toBe("Stored DPoP proof key is invalid.");
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("signs connect and bootstrap proofs with the same ephemeral proof key", () =>
    Effect.gen(function* () {
      const proofKey = yield* generateDpopProofKeyPair();
      const connect = yield* createDpopProof({
        method: "POST",
        url: "https://relay.example.test/v1/environments/env-1/connect",
        accessToken: "clerk-token",
        proofKey,
      });
      const bootstrap = yield* createDpopProof({
        method: "POST",
        url: "https://desktop.example.test/oauth/token",
        proofKey,
      });

      expect(connect.thumbprint).toBe(proofKey.thumbprint);
      expect(bootstrap.thumbprint).toBe(proofKey.thumbprint);
      expect(
        verifyDpopProof({
          proof: connect.proof,
          method: "POST",
          url: "https://relay.example.test/v1/environments/env-1/connect",
          expectedThumbprint: proofKey.thumbprint,
          expectedAccessToken: "clerk-token",
          nowEpochSeconds: proofIat(connect.proof),
        }),
      ).toMatchObject({ ok: true, thumbprint: proofKey.thumbprint });
      expect(
        verifyDpopProof({
          proof: bootstrap.proof,
          method: "POST",
          url: "https://desktop.example.test/oauth/token",
          expectedThumbprint: proofKey.thumbprint,
          nowEpochSeconds: proofIat(bootstrap.proof),
        }),
      ).toMatchObject({ ok: true, thumbprint: proofKey.thumbprint });
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("names the end-to-end handshake a login's proof is made for", () =>
    Effect.gen(function* () {
      // Bug covered: a signer that drops the handshake, which leaves the phone unable to carry
      // its login inside an encrypted socket (the server refuses a proof that names none).
      const proofKey = yield* generateDpopProofKeyPair();
      const url = "https://tunnel.example.test/api/e2e/ws";
      const proof = yield* createDpopProof({
        method: "GET",
        url,
        accessToken: "access-token",
        handshake: "transcript-a",
        proofKey,
      });
      const check = (expectedHandshake?: string) =>
        verifyDpopProof({
          proof: proof.proof,
          method: "GET",
          url,
          expectedThumbprint: proofKey.thumbprint,
          expectedAccessToken: "access-token",
          nowEpochSeconds: proofIat(proof.proof),
          ...(expectedHandshake === undefined ? {} : { expectedHandshake }),
        }).ok;
      expect(check("transcript-a")).toBe(true);
      expect(check("transcript-b")).toBe(false);
      expect(check()).toBe(false);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("signs the user's choice to connect without encryption into a socket's proof", () =>
    Effect.gen(function* () {
      // Bug covered: a signer that drops the choice. The server then refuses the unencrypted
      // socket the user asked for, and the environment cannot be reached at all.
      const proofKey = yield* generateDpopProofKeyPair();
      const url = "https://tunnel.example.test/ws";
      const chosen = (plaintextChosen?: true) =>
        createDpopProof({
          method: "GET",
          url,
          accessToken: "access-token",
          ...(plaintextChosen ? { plaintextChosen } : {}),
          proofKey,
        }).pipe(
          Effect.map((proof) => {
            const result = verifyDpopProof({
              proof: proof.proof,
              method: "GET",
              url,
              expectedThumbprint: proofKey.thumbprint,
              expectedAccessToken: "access-token",
              nowEpochSeconds: proofIat(proof.proof),
            });
            return result.ok && result.plaintextChosen;
          }),
        );
      expect(yield* chosen(true)).toBe(true);
      expect(yield* chosen()).toBe(false);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("signs DPoP proofs with RFC 9449 htu normalization", () =>
    Effect.gen(function* () {
      const proofKey = yield* generateDpopProofKeyPair();
      const proof = yield* createDpopProof({
        method: "POST",
        url: "https://relay.example.test/v1/environments/env-1/connect?debug=1#ignored",
        accessToken: "clerk-token",
        proofKey,
      });

      expect(proofHtu(proof.proof)).toBe(
        "https://relay.example.test/v1/environments/env-1/connect",
      );
      expect(
        verifyDpopProof({
          proof: proof.proof,
          method: "POST",
          url: "https://relay.example.test/v1/environments/env-1/connect?debug=1#ignored",
          expectedThumbprint: proofKey.thumbprint,
          expectedAccessToken: "clerk-token",
          nowEpochSeconds: proofIat(proof.proof),
        }),
      ).toMatchObject({ ok: true });
    }).pipe(Effect.provide(Dpop.layer)),
  );
});
