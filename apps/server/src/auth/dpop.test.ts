// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { computeDpopJwkThumbprint, type DpopPublicJwk } from "@t3tools/shared/dpop";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as Base64Url from "effect/encoding/Base64Url";

import { SecretStorePersistError } from "./ServerSecretStore.ts";
import {
  mapDpopFailureReason,
  mapDpopReplayStoreError,
  prepareRequestDpopProof,
  recordDpopReplayMarker,
  DPOP_REPLAY_MARKER_CAPACITY,
} from "./dpop.ts";

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new SecretStorePersistError({
    resource: "DPoP proof",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "dpop-proof.bin",
    }),
  });

describe("mapDpopReplayStoreError", () => {
  it("reports replay conflicts as invalid credentials", () => {
    const cause = storeFailure("AlreadyExists");
    const error = mapDpopReplayStoreError(cause);

    expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    if (error._tag === "ServerAuthInvalidCredentialError") {
      expect(error.cause).toBe(cause);
      expect(error.dpopFailureReason).toBe("replay");
    }
  });

  it("reports replay-store availability failures as internal errors", () => {
    const error = mapDpopReplayStoreError(storeFailure("PermissionDenied"));

    expect(error._tag).toBe("ServerAuthDpopReplayStateRecordError");
    if (error._tag === "ServerAuthDpopReplayStateRecordError") {
      expect(error.message).toBe("Failed to record DPoP proof replay state.");
    }
  });
});

describe("mapDpopFailureReason", () => {
  it("maps verifier failures to safe client-facing categories", () => {
    const mappings = [
      ["time_window", "time_window"],
      ["key_mismatch", "key_mismatch"],
      ["method_mismatch", "request_mismatch"],
      ["url_mismatch", "request_mismatch"],
      ["access_token_hash_mismatch", "token_mismatch"],
      ["missing_proof", "invalid_proof"],
      ["malformed_proof", "invalid_proof"],
      ["invalid_signature", "invalid_proof"],
      ["invalid_proof", "invalid_proof"],
    ] as const;

    for (const [code, expected] of mappings) {
      expect(mapDpopFailureReason(code)).toBe(expected);
    }
  });
});

it.effect("rejects a replay in a later candidate after an earlier slot is pruned", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const older = new Uint8Array(32).fill(1);
    const proof = new Uint8Array(32).fill(2);
    proof[0] = 1;
    proof[1] = 1;
    yield* recordDpopReplayMarker(store, older);
    yield* recordDpopReplayMarker(store, proof);
    yield* store.remove("dpop-proof-slot-257");

    const replay = yield* recordDpopReplayMarker(store, proof).pipe(Effect.exit);
    expect(Exit.isFailure(replay)).toBe(true);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dpop-pruned-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect.each([false, true])(
  "reclaims expired slots after proof validity and skew without daily pruning (legacy=%s)",
  (legacy) =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const digest = new Uint8Array(32).fill(1);
      const collision = new Uint8Array(32).fill(1);
      for (let i = 0; i < collision.length; i += 2) collision[i] = 65;
      if (legacy) {
        yield* store.create(
          "dpop-proof-slot-257",
          new TextEncoder().encode(Base64Url.encode(digest)),
        );
        expect(Exit.isFailure(yield* recordDpopReplayMarker(store, digest).pipe(Effect.exit))).toBe(
          true,
        );
      } else {
        yield* recordDpopReplayMarker(store, digest);
      }
      yield* TestClock.adjust("305 seconds");
      expect(
        Exit.isFailure(yield* recordDpopReplayMarker(store, collision).pipe(Effect.exit)),
      ).toBe(true);
      expect(Exit.isFailure(yield* recordDpopReplayMarker(store, digest).pipe(Effect.exit))).toBe(
        true,
      );
      yield* TestClock.adjust("1 second");
      const outcomes = yield* Effect.all(
        [
          recordDpopReplayMarker(store, collision).pipe(Effect.exit),
          recordDpopReplayMarker(store, collision).pipe(Effect.exit),
        ],
        { concurrency: 2 },
      );
      expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
      expect(outcomes.filter(Exit.isFailure)).toHaveLength(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dpop-expiry-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "bounds replay slots and atomically rejects concurrent proofs without evicting live markers",
  () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const digest = new Uint8Array(32).fill(1);
      const outcomes = yield* Effect.all(
        [
          recordDpopReplayMarker(store, digest).pipe(Effect.exit),
          recordDpopReplayMarker(store, digest).pipe(Effect.exit),
        ],
        { concurrency: 2 },
      );
      expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
      expect(outcomes.filter(Exit.isFailure)).toHaveLength(1);
      // Every candidate collides with the first proof's slot, despite having a different full hash.
      const collision = new Uint8Array(32).fill(1);
      for (let i = 0; i < collision.length; i += 2) collision[i] = 65;
      const full = yield* recordDpopReplayMarker(store, collision).pipe(Effect.flip);
      expect(full._tag).toBe("ServerAuthInvalidCredentialError");
      const names = yield* fs.readDirectory(config.secretsDir);
      expect(names).toEqual([`dpop-proof-slot-${257 % DPOP_REPLAY_MARKER_CAPACITY}.bin`]);
      expect((yield* recordDpopReplayMarker(store, digest).pipe(Effect.flip))._tag).toBe(
        "ServerAuthInvalidCredentialError",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dpop-bounded-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "rejects request targets whose authority or scheme overrides the Host header and protocol",
  () =>
    Effect.gen(function* () {
      const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
        namedCurve: "P-256",
      });
      const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
      const thumbprint = computeDpopJwkThumbprint(publicJwk);
      const now = yield* DateTime.now;
      const iat = Math.floor(now.epochMilliseconds / 1_000);
      let proofCount = 0;
      const sign = (htu: string) => {
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
        const payload = encode({
          htm: "POST",
          htu,
          jti: `proof-${++proofCount}`,
          iat,
        });
        const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
          key: privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        return `${header}.${payload}.${signature}`;
      };
      const makeRequest = (
        url: string,
        headers: Record<string, string>,
      ): HttpServerRequest.HttpServerRequest =>
        HttpServerRequest.fromWeb(
          new Request("http://victim.local:3774/oauth/token", {
            method: "POST",
            headers,
          }),
        ).modify({ url });

      const smuggledCases = [
        {
          url: "https://other-host.example/oauth/token",
          htu: "https://other-host.example/oauth/token",
          headers: { host: "victim.local:3774" },
        },
        {
          url: "//other-host.example/oauth/token",
          htu: "http://other-host.example/oauth/token",
          headers: { host: "victim.local:3774" },
        },
        {
          url: "/\\other-host.example/oauth/token",
          htu: "http://other-host.example/oauth/token",
          headers: { host: "victim.local:3774" },
        },
        {
          url: "http://victim.local:3774/oauth/token",
          htu: "http://victim.local:3774/oauth/token",
          headers: { host: "victim.local:3774", "x-forwarded-proto": "https" },
        },
      ] as const;

      for (const testCase of smuggledCases) {
        const error = yield* prepareRequestDpopProof({
          request: makeRequest(testCase.url, {
            ...testCase.headers,
            dpop: sign(testCase.htu),
          }),
          expectedThumbprint: thumbprint,
        }).pipe(Effect.flip);
        expect(error._tag).toBe("ServerAuthInvalidCredentialError");
      }

      const valid = yield* prepareRequestDpopProof({
        request: makeRequest("/oauth/token", {
          host: "victim.local:3774",
          "x-forwarded-proto": "https",
          dpop: sign("https://victim.local:3774/oauth/token"),
        }),
        expectedThumbprint: thumbprint,
      });
      expect(valid.thumbprint).toBe(thumbprint);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dpop-origin-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "refuses a replayed proof and keeps the slot usable after a power cut on a reused or new slot",
  () =>
    Effect.gen(function* () {
      const syncedFiles = new Set<string>();
      const unsyncedData = new Set<string>();
      const unsyncedDir = new Map<string, Uint8Array | undefined>();
      const snapshotBefore = (fs: FileSystem.FileSystem, target: string) =>
        fs.readFile(target).pipe(
          Effect.map((bytes) => Uint8Array.from(bytes)),
          Effect.orElseSucceed(() => undefined),
        );
      const layerPowerCutFs = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fs) => ({
          ...fs,
          open: (path: string, options?: Parameters<typeof fs.open>[1]) =>
            Effect.map(
              fs.open(path, options),
              (file) =>
                new Proxy(file, {
                  get: (target, prop) =>
                    prop === "sync"
                      ? Effect.tap(target.sync, () =>
                          Effect.sync(() => {
                            syncedFiles.add(path);
                            for (const filePath of unsyncedDir.keys()) {
                              if (filePath.startsWith(`${path}/`)) unsyncedDir.delete(filePath);
                            }
                          }),
                        )
                      : Reflect.get(target, prop, target),
                }),
            ),
          rename: (from: string, to: string) =>
            snapshotBefore(fs, to).pipe(
              Effect.flatMap((previous) =>
                Effect.tap(fs.rename(from, to), () =>
                  Effect.sync(() => {
                    if (syncedFiles.has(from)) unsyncedData.delete(to);
                    else unsyncedData.add(to);
                    if (!unsyncedDir.has(to)) unsyncedDir.set(to, previous);
                  }),
                ),
              ),
            ),
          link: (from: string, to: string) =>
            snapshotBefore(fs, to).pipe(
              Effect.flatMap((previous) =>
                Effect.tap(fs.link(from, to), () =>
                  Effect.sync(() => {
                    if (!syncedFiles.has(from)) unsyncedData.add(to);
                    if (!unsyncedDir.has(to)) unsyncedDir.set(to, previous);
                  }),
                ),
              ),
            ),
        })),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const store = yield* ServerSecretStore.ServerSecretStore;
        const fs = yield* FileSystem.FileSystem;
        const first = new Uint8Array(32).fill(1);
        const second = new Uint8Array(32).fill(2);
        second[0] = 1;
        second[1] = 1;
        const unrelated = new Uint8Array(32).fill(3);
        unrelated[0] = 1;
        unrelated[1] = 1;

        // Case 1: brand-new slot creation must survive a power cut (no replay after reboot).
        yield* recordDpopReplayMarker(store, first);
        for (const [filePath, previous] of unsyncedDir) {
          if (previous === undefined) yield* fs.remove(filePath, { force: true });
          else yield* fs.writeFile(filePath, previous);
        }
        expect(Exit.isFailure(yield* recordDpopReplayMarker(store, first).pipe(Effect.exit))).toBe(
          true,
        );

        // Expire the slot so the next proof reuses it via store.set().
        yield* TestClock.adjust("306 seconds");
        unsyncedData.clear();
        unsyncedDir.clear();

        // Case 2: reusing an expired slot must survive a power cut without truncating to 0 bytes
        // or reverting to the expired marker.
        yield* recordDpopReplayMarker(store, second);
        for (const filePath of unsyncedData) yield* fs.writeFile(filePath, new Uint8Array(0));
        expect(
          Exit.isSuccess(yield* recordDpopReplayMarker(store, unrelated).pipe(Effect.exit)),
        ).toBe(true);

        for (const [filePath, previous] of unsyncedDir) {
          if (previous === undefined) yield* fs.remove(filePath, { force: true });
          else yield* fs.writeFile(filePath, previous);
        }
        expect(Exit.isFailure(yield* recordDpopReplayMarker(store, second).pipe(Effect.exit))).toBe(
          true,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dpop-powercut-" })),
            Layer.provideMerge(layerPowerCutFs),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    }),
);
