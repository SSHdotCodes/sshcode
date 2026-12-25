import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { beforeEach, expect, vi } from "vite-plus/test";

const keyringMock = vi.hoisted(() => ({
  services: [] as string[],
  accounts: [] as string[],
  rawSecretLeak: "synthetic-keyring-secret-marker-999",
  throwNative: false,
  stored: new Map<string, string>(),
}));

const cipherCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createCipheriv: (...args: Parameters<typeof actual.createCipheriv>) => {
      cipherCalls.count += 1;
      return actual.createCipheriv(...args);
    },
  };
});

vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    private readonly service: string;
    private readonly account: string;
    constructor(service: string, account: string) {
      this.service = service;
      this.account = account;
      keyringMock.services.push(service);
      keyringMock.accounts.push(account);
    }
    async getPassword() {
      if (keyringMock.throwNative) throw new Error(`native failed: ${keyringMock.rawSecretLeak}`);
      return keyringMock.stored.get(`${this.service}\0${this.account}`) ?? null;
    }
    async setPassword(value: string) {
      if (keyringMock.throwNative) throw new Error(`native failed: ${keyringMock.rawSecretLeak}`);
      keyringMock.stored.set(`${this.service}\0${this.account}`, value);
    }
    async deleteCredential() {
      if (keyringMock.throwNative) throw new Error(`native failed: ${keyringMock.rawSecretLeak}`);
      keyringMock.stored.delete(`${this.service}\0${this.account}`);
    }
  },
}));

import {
  OWNER_PROFILE_ROOT_KEY_ACCOUNT,
  OwnerProfileStorageError,
  createOsOwnerProfileKeyring,
  createSealedOwnerProfileStore,
  discoverLegacyProfileOrigins,
  isPersistentOwnerProfileId,
  legacyProfileDirectoryPath,
  quarantinedLegacyDirectoryPath,
  sanitizeSealedProfileStateWithReport,
  sealedCookieDeltaFilePath,
  sealedProfileFilePath,
  type OwnerProfileKeyring,
  type SealedProfileIndexedDBStore,
  type SealedProfileState,
} from "./SealedOwnerProfileStore.ts";

const SealedEnvelopeJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeEnvelope = Schema.decodeUnknownSync(SealedEnvelopeJson);
const encodeEnvelope = Schema.encodeSync(SealedEnvelopeJson);

const tamperCiphertext = (rawEnvelope: string): string => {
  const parsed = decodeEnvelope(rawEnvelope);
  const ct = typeof parsed.ct === "string" ? parsed.ct : "";
  return encodeEnvelope({
    ...parsed,
    ct: (ct[0] === "A" ? "B" : "A") + ct.slice(1),
  });
};

const makeMemoryKeyring = () => {
  const map = new Map<string, string>();
  const keyring: OwnerProfileKeyring & { readonly map: Map<string, string> } = {
    map,
    get: vi.fn(async (account: string) => map.get(account)),
    set: vi.fn(async (account: string, value: string) => {
      map.set(account, value);
    }),
    delete: vi.fn(async (account: string) => {
      map.delete(account);
    }),
  };
  return keyring;
};

const sampleState = (): SealedProfileState => ({
  cookies: [
    {
      name: "host_sid",
      value: "synthetic-host-cookie-marker-alpha",
      domain: "login.example.test",
      path: "/session",
      expires: 2_500_000_000,
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    },
    {
      name: "wild_pref",
      value: "synthetic-domain-cookie-marker-beta",
      domain: ".example.test",
      path: "/",
      expires: 2_500_000_000,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
      partitionKey: "https://example.test",
      _crHasCrossSiteAncestor: false,
    },
    {
      // Session cookies must never be persisted to disk.
      name: "ephemeral_session",
      value: "synthetic-session-cookie-marker-gamma",
      domain: "login.example.test",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ],
  origins: [
    {
      origin: "https://login.example.test",
      localStorage: [{ name: "auth_hint", value: "synthetic-localstorage-marker-delta" }],
      indexedDB: [
        {
          name: "auth_db",
          version: 1,
          stores: [
            {
              name: "tokens",
              autoIncrement: false,
              keyPath: "id",
              records: [
                {
                  key: "primary",
                  value: { id: "primary", token: "synthetic-idb-marker-epsilon", emptyMeta: {} },
                },
              ],
              indexes: [
                {
                  name: "by_id",
                  keyPath: "id",
                  multiEntry: false,
                  unique: true,
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});

/** Site data whose JSON needs escapes and multi-byte UTF-8, in databases of distinct sizes. */
const storageHeavyState = (databases: number): SealedProfileState => {
  const awkward = 'é中😀"\\\n\u0001\u2028\ud800';
  return {
    cookies: [sampleState().cookies[0]!],
    origins: Array.from({ length: 3 }, (_, o) => ({
      origin: `https://site${o}.example.test`,
      localStorage: [{ name: `ls${o}`, value: awkward.repeat(20 + o * 7) }],
      indexedDB: Array.from({ length: databases }, (_, d) => ({
        name: `db${d}`,
        version: 1,
        stores: [
          {
            name: "records",
            autoIncrement: false,
            records: [{ key: d, value: { text: awkward.repeat(10 + o * 3 + d * 11) } }],
            indexes: [],
          },
        ],
      })),
    })),
  };
};

/** The state left after dropping the `count` largest databases, as the store prunes it. */
const withoutLargestDatabases = (state: SealedProfileState, count: number): SealedProfileState => {
  const ranked = state.origins
    .flatMap((origin) => (origin.indexedDB ?? []).map((db) => ({ origin: origin.origin, db })))
    .sort(
      (a, b) => Buffer.byteLength(JSON.stringify(b.db)) - Buffer.byteLength(JSON.stringify(a.db)),
    )
    .slice(0, count);
  return {
    cookies: state.cookies,
    origins: state.origins.flatMap((origin) => {
      const indexedDB = (origin.indexedDB ?? []).filter(
        (db) => !ranked.some((entry) => entry.origin === origin.origin && entry.db === db),
      );
      if (origin.localStorage.length === 0 && indexedDB.length === 0) return [];
      return [
        {
          origin: origin.origin,
          localStorage: origin.localStorage,
          ...(indexedDB.length > 0 ? { indexedDB } : {}),
        },
      ];
    }),
  };
};

beforeEach(() => {
  keyringMock.services.length = 0;
  keyringMock.accounts.length = 0;
  keyringMock.throwNative = false;
  keyringMock.stored.clear();
});

it.layer(NodeServices.layer)("SealedOwnerProfileStore", (it) => {
  it.effect(
    "encrypts persistent cookies, localStorage, and IndexedDB at rest with 0600/0700 modes while excluding session cookies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-profile-" });
        const profilesDir = path.join(tempDir, "profiles");
        const keyring = makeMemoryKeyring();
        const store = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });

        const initial = yield* Effect.promise(() => store.load("default"));
        expect(initial.sealedExists).toBe(false);
        expect(initial.seq).toBe(0);
        expect(initial.state).toEqual({ cookies: [], origins: [] });
        expect(keyring.set).toHaveBeenCalledTimes(1);
        expect(keyring.map.get(OWNER_PROFILE_ROOT_KEY_ACCOUNT)).toMatch(/^[A-Za-z0-9_-]{43}$/);

        const state = sampleState();
        const report = yield* Effect.promise(() => store.save("default", state, 1));
        expect(report).toEqual({
          droppedIndexedDbCount: 0,
          droppedLocalStorageOriginCount: 0,
          omittedLossyIndexedDbCount: 0,
        });

        const sealedPath = sealedProfileFilePath(profilesDir, "default");
        const sealedDir = path.dirname(sealedPath);
        const dirStat = yield* fs.stat(sealedDir);
        const fileStat = yield* fs.stat(sealedPath);
        expect(dirStat.mode & 0o777).toBe(0o700);
        expect(fileStat.mode & 0o777).toBe(0o600);
        expect(yield* fs.readDirectory(sealedDir)).toEqual([path.basename(sealedPath)]);

        const rawOnDisk = yield* fs.readFileString(sealedPath, "utf8");
        for (const marker of [
          "synthetic-host-cookie-marker-alpha",
          "synthetic-domain-cookie-marker-beta",
          "synthetic-session-cookie-marker-gamma",
          "synthetic-localstorage-marker-delta",
          "synthetic-idb-marker-epsilon",
          "login.example.test",
          "auth_db",
        ]) {
          expect(rawOnDisk).not.toContain(marker);
        }

        // Reopen through a fresh store instance (simulating server restart).
        store.dispose();
        const reopened = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });
        const loaded = yield* Effect.promise(() => reopened.load("default"));
        expect(loaded.sealedExists).toBe(true);
        expect(loaded.seq).toBe(1);
        // Persistent cookies keep exact host-only / domain / partition scope; session cookie is never persisted.
        expect(loaded.state.cookies.map((c) => c.name)).toEqual(["wild_pref", "host_sid"]);
        expect(loaded.state.cookies).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: "host_sid",
              domain: "login.example.test",
              path: "/session",
              value: "synthetic-host-cookie-marker-alpha",
            }),
            expect.objectContaining({
              name: "wild_pref",
              domain: ".example.test",
              path: "/",
              value: "synthetic-domain-cookie-marker-beta",
              partitionKey: "https://example.test",
              _crHasCrossSiteAncestor: false,
            }),
          ]),
        );
        expect(loaded.state.origins).toEqual(state.origins);
        reopened.dispose();
      }).pipe(Effect.scoped),
  );

  it.effect("saves more cookies than a delta holds, next to the saved site storage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-large-jar-" });
      const profilesDir = path.join(tempDir, "profiles");
      const store = createSealedOwnerProfileStore({
        profilesDir,
        keyring: makeMemoryKeyring(),
        now: () => 1_800_000_000_000,
      });
      yield* Effect.promise(() => store.save("default", sampleState(), 1));
      yield* Effect.promise(() => store.saveCookies("default", [], 2));
      // Chrome keeps up to 3,300 cookies of up to 4 KB each.
      const jar = Array.from({ length: 1_000 }, (_, index) => ({
        ...sampleState().cookies[0]!,
        name: `sid_${index}`,
        value: "v".repeat(2_000),
      }));
      yield* Effect.promise(() => store.saveCookies("default", jar, 3));

      const loaded = yield* Effect.promise(() => store.load("default"));
      expect(loaded.seq).toBe(3);
      expect(loaded.state.cookies).toHaveLength(1_000);
      expect(loaded.state.origins).toEqual(sampleState().origins);
      store.dispose();
    }).pipe(Effect.scoped),
  );

  it.effect("a stale large cookie jar does not overwrite a newer snapshot or sign-out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-stale-large-jar-" });
      const profilesDir = path.join(tempDir, "profiles");
      const store = createSealedOwnerProfileStore({
        profilesDir,
        keyring: makeMemoryKeyring(),
        now: () => 1_800_000_000_000,
      });
      yield* Effect.promise(() => store.save("default", sampleState(), 1));
      yield* Effect.promise(() => store.saveCookies("default", [], 5));
      const jar = Array.from({ length: 1_000 }, (_, index) => ({
        ...sampleState().cookies[0]!,
        name: `sid_${index}`,
        value: "v".repeat(2_000),
      }));
      yield* Effect.promise(() => store.saveCookies("default", jar, 4));
      yield* Effect.promise(() => store.saveCookies("default", jar, 5));

      const loaded = yield* Effect.promise(() => store.load("default"));
      expect(loaded.seq).toBe(5);
      expect(loaded.state.cookies).toEqual([]);
      expect(loaded.state.origins).toEqual(sampleState().origins);
      store.dispose();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "overlays encrypted cookie/sign-out deltas by monotonic seq and fails closed if delta is tampered",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-delta-" });
        const profilesDir = path.join(tempDir, "profiles");
        const keyring = makeMemoryKeyring();
        const store = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });

        yield* Effect.promise(() => store.save("default", sampleState(), 1));
        // Write a newer sign-out delta (seq=2, cookies=[]).
        yield* Effect.promise(() => store.saveCookies("default", [], 2));
        const deltaPath = sealedCookieDeltaFilePath(profilesDir, "default");
        expect(yield* fs.exists(deltaPath)).toBe(true);

        const afterSignOut = yield* Effect.promise(() => store.load("default"));
        expect(afterSignOut.seq).toBe(2);
        expect(afterSignOut.state.cookies).toEqual([]);
        // Snapshot's origins remain intact while cookie delta cleared cookies.
        expect(afterSignOut.state.origins).toHaveLength(1);

        // Tampering with the sign-out delta must fail closed rather than resurrect snapshot cookies.
        const originalDelta = yield* fs.readFileString(deltaPath, "utf8");
        yield* fs.writeFileString(deltaPath, tamperCiphertext(originalDelta), { mode: 0o600 });
        yield* Effect.promise(() =>
          expect(store.load("default")).rejects.toMatchObject({ code: "corrupt_profile" }),
        );

        // Writing a consolidated snapshot at seq=3 supersedes and removes the cookie delta.
        yield* fs.writeFileString(deltaPath, originalDelta, { mode: 0o600 });
        yield* Effect.promise(() =>
          store.save("default", { cookies: [], origins: sampleState().origins }, 3),
        );
        expect(yield* fs.exists(deltaPath)).toBe(false);
        const consolidated = yield* Effect.promise(() => store.load("default"));
        expect(consolidated.seq).toBe(3);
        expect(consolidated.state.cookies).toEqual([]);
        store.dispose();
      }).pipe(Effect.scoped),
  );

  it.effect("degrades snapshots in tiers under size cap so persistent cookies always survive", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-cap-" });
      const profilesDir = path.join(tempDir, "profiles");
      const keyring = makeMemoryKeyring();
      const store = createSealedOwnerProfileStore({
        profilesDir,
        keyring,
        now: () => 1_800_000_000_000,
        maxSealedBytes: 4_000,
      });

      const largeState: SealedProfileState = {
        cookies: [sampleState().cookies[0]!],
        origins: [
          {
            origin: "https://login.example.test",
            localStorage: [{ name: "small_key", value: "keep-me" }],
            indexedDB: [
              {
                name: "huge_cache_db",
                version: 1,
                stores: [
                  {
                    name: "blobs",
                    autoIncrement: false,
                    records: [{ key: "big", value: "x".repeat(8_000) }],
                    indexes: [],
                  },
                ],
              },
              {
                name: "tiny_db",
                version: 1,
                stores: [
                  {
                    name: "meta",
                    autoIncrement: false,
                    records: [{ key: "k", value: "small" }],
                    indexes: [],
                  },
                ],
              },
            ],
          },
        ],
      };

      const report = yield* Effect.promise(() => store.save("default", largeState, 1));
      expect(report.droppedIndexedDbCount).toBe(1);
      expect(report.droppedLocalStorageOriginCount).toBe(0);

      const loaded = yield* Effect.promise(() => store.load("default"));
      expect(loaded.state.cookies).toHaveLength(1);
      expect(loaded.state.origins[0]?.localStorage).toEqual([
        { name: "small_key", value: "keep-me" },
      ]);
      expect(loaded.state.origins[0]?.indexedDB?.map((db) => db.name)).toEqual(["tiny_db"]);

      // Tier 2: oversized localStorage is dropped while persistent cookies still survive.
      const hugeLocalStorage: SealedProfileState = {
        cookies: [sampleState().cookies[0]!],
        origins: [
          {
            origin: "https://login.example.test",
            localStorage: [{ name: "huge_ls", value: "y".repeat(8_000) }],
          },
        ],
      };
      const lsReport = yield* Effect.promise(() => store.save("default", hugeLocalStorage, 2));
      expect(lsReport.droppedLocalStorageOriginCount).toBe(1);
      const loadedAfterLs = yield* Effect.promise(() => store.load("default"));
      expect(loadedAfterLs.state.cookies).toHaveLength(1);
      expect(loadedAfterLs.state.origins).toEqual([]);
      store.dispose();
    }).pipe(Effect.scoped),
  );

  it.effect("seals an oversized profile with one encryption however much it drops", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-once-" });
      const store = createSealedOwnerProfileStore({
        profilesDir: path.join(tempDir, "profiles"),
        keyring: makeMemoryKeyring(),
        now: () => 1_800_000_000_000,
        maxSealedBytes: 6_000,
      });

      const before = cipherCalls.count;
      const report = yield* Effect.promise(() => store.save("default", storageHeavyState(12), 1));
      expect(report.droppedIndexedDbCount).toBeGreaterThan(20);
      expect(cipherCalls.count - before).toBe(1);
      store.dispose();
    }).pipe(Effect.scoped),
  );

  it.effect("drops exactly as much site data as the size cap requires, to the byte", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-exact-" });
      const storeWithCap = (dir: string, maxSealedBytes?: number) =>
        createSealedOwnerProfileStore({
          profilesDir: path.join(tempDir, dir),
          keyring: makeMemoryKeyring(),
          now: () => 1_800_000_000_000,
          ...(maxSealedBytes === undefined ? {} : { maxSealedBytes }),
        });
      const sealedSize = (dir: string) =>
        fs
          .stat(sealedProfileFilePath(path.join(tempDir, dir), "default"))
          .pipe(Effect.map((stat) => Number(stat.size)));

      const state = storageHeavyState(4);
      const databases = 12;
      for (let dropped = 1; dropped <= databases; dropped += 1) {
        // The size of the snapshot that keeps everything but the `dropped` largest databases.
        const reference = storeWithCap(`reference-${dropped}`);
        yield* Effect.promise(() =>
          reference.save("default", withoutLargestDatabases(state, dropped), 7),
        );
        const exactBytes = yield* sealedSize(`reference-${dropped}`);
        reference.dispose();

        const atCap = storeWithCap(`at-cap-${dropped}`, exactBytes);
        const fitted = yield* Effect.promise(() => atCap.save("default", state, 7));
        expect(fitted.droppedIndexedDbCount).toBe(dropped);
        expect(yield* sealedSize(`at-cap-${dropped}`)).toBe(exactBytes);
        atCap.dispose();

        const underCap = storeWithCap(`under-cap-${dropped}`, exactBytes - 1);
        const tighter = yield* Effect.promise(() => underCap.save("default", state, 7));
        expect(tighter.droppedIndexedDbCount + tighter.droppedLocalStorageOriginCount).toBe(
          dropped + 1,
        );
        underCap.dispose();
      }
    }).pipe(Effect.scoped),
  );

  it("omits lossy IndexedDB databases containing non-serializable encoded objects without dropping clean databases", () => {
    const state: SealedProfileState = {
      cookies: [],
      origins: [
        {
          origin: "https://login.example.test",
          localStorage: [{ name: "ok", value: "1" }],
          indexedDB: [
            {
              name: "crypto_key_db",
              version: 1,
              stores: [
                {
                  name: "keys",
                  autoIncrement: false,
                  records: [
                    {
                      key: "k1",
                      // Playwright innerSerialize output for { id: "k1", key: CryptoKey }
                      valueEncoded: {
                        o: [
                          { k: "id", v: "k1" },
                          { k: "key", v: { o: [], id: 2 } },
                        ],
                        id: 1,
                      },
                    },
                  ],
                  indexes: [],
                },
              ],
            },
            {
              name: "plain_clean_db",
              version: 1,
              stores: [
                {
                  name: "sessions",
                  autoIncrement: false,
                  records: [
                    // Plain empty object {} stays trivial in `value`, not `valueEncoded`.
                    { key: "s1", value: { id: "s1", nestedEmpty: {} } },
                  ],
                  indexes: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const sanitized = sanitizeSealedProfileStateWithReport(state, 1_800_000_000_000);
    expect(sanitized.omittedLossyIndexedDbCount).toBe(1);
    expect(sanitized.state.origins[0]?.indexedDB?.map((db) => db.name)).toEqual(["plain_clean_db"]);
  });

  it("omits databases with a record whose key Playwright dropped, which no browser can restore", () => {
    const database = (
      name: string,
      store: Partial<SealedProfileIndexedDBStore> & Pick<SealedProfileIndexedDBStore, "records">,
    ) => ({
      name,
      version: 1,
      stores: [{ name: "s", autoIncrement: false, indexes: [], ...store }],
    });
    const sanitized = sanitizeSealedProfileStateWithReport(
      {
        cookies: [],
        origins: [
          {
            origin: "https://app.example.test",
            localStorage: [],
            // As storageState() of Chrome returns them.
            indexedDB: [
              database("key 0", { records: [{ value: { a: 1 } }] }),
              database("value 0 as its own key", { keyPath: "", records: [{}] }),
              database("keys", {
                records: [{ key: "x", value: { a: 1 } }, { key: "false or null" }],
              }),
              database("keys inside", { keyPath: "id", records: [{ value: { id: 0 } }] }),
            ],
          },
        ],
      },
      1_800_000_000_000,
    );
    expect(sanitized.omittedLossyIndexedDbCount).toBe(2);
    expect(sanitized.state.origins[0]?.indexedDB?.map((db) => db.name)).toEqual([
      "keys",
      "keys inside",
    ]);
  });

  it.effect(
    "prevents reserved profile ID collisions such as '.sealed' from touching internal sealed storage",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-reserved-" });
        const profilesDir = path.join(tempDir, "profiles");
        const keyring = makeMemoryKeyring();
        const store = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });

        expect(legacyProfileDirectoryPath(profilesDir, ".sealed")).toBe(
          path.join(profilesDir, "%2Esealed"),
        );
        expect(legacyProfileDirectoryPath(profilesDir, "..")).toBe(
          path.join(profilesDir, "%2E%2E"),
        );

        yield* Effect.promise(() => store.save("default", sampleState(), 1));
        const defaultPath = sealedProfileFilePath(profilesDir, "default");

        const loadedDotSealed = yield* Effect.promise(() => store.load(".sealed"));
        expect(loadedDotSealed.legacyExists).toBe(false);
        yield* Effect.promise(() => store.save(".sealed", { cookies: [], origins: [] }, 1));
        yield* Effect.promise(() => store.clear(".sealed"));

        // Default profile's sealed file must remain completely intact.
        expect(yield* fs.exists(defaultPath)).toBe(true);
        const defaultReloaded = yield* Effect.promise(() => store.load("default"));
        expect(defaultReloaded.sealedExists).toBe(true);
        expect(defaultReloaded.state.cookies).toHaveLength(2);
        store.dispose();
      }).pipe(Effect.scoped),
  );

  it.effect("derives profile-specific keys and rejects cross-profile ciphertext swaps", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-swap-" });
      const profilesDir = path.join(tempDir, "profiles");
      const keyring = makeMemoryKeyring();
      const store = createSealedOwnerProfileStore({
        profilesDir,
        keyring,
        now: () => 1_800_000_000_000,
      });

      yield* Effect.promise(() => store.save("work", sampleState(), 1));
      const workPath = sealedProfileFilePath(profilesDir, "work");
      const defaultPath = sealedProfileFilePath(profilesDir, "default");
      yield* fs.copyFile(workPath, defaultPath);
      yield* fs.chmod(defaultPath, 0o600);

      yield* Effect.promise(() =>
        expect(store.load("default")).rejects.toMatchObject({
          name: "OwnerProfileStorageError",
          code: "corrupt_profile",
        }),
      );
      expect(yield* fs.exists(defaultPath)).toBe(true);
      store.dispose();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails closed on tampered ciphertext, symlinks, loose permissions, and hardlinks without data loss",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-tamper-" });
        const profilesDir = path.join(tempDir, "profiles");
        const keyring = makeMemoryKeyring();
        const store = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });
        yield* Effect.promise(() => store.save("default", sampleState(), 1));
        const sealedPath = sealedProfileFilePath(profilesDir, "default");
        const original = yield* fs.readFileString(sealedPath, "utf8");

        yield* fs.writeFileString(sealedPath, tamperCiphertext(original), { mode: 0o600 });
        yield* Effect.promise(() =>
          expect(store.load("default")).rejects.toMatchObject({ code: "corrupt_profile" }),
        );

        yield* fs.writeFileString(sealedPath, original, { mode: 0o600 });
        yield* fs.chmod(sealedPath, 0o644);
        yield* Effect.promise(() =>
          expect(store.load("default")).rejects.toMatchObject({ code: "corrupt_profile" }),
        );

        yield* fs.chmod(sealedPath, 0o600);
        const hardlinkPath = `${sealedPath}.hardlink`;
        yield* fs.link(sealedPath, hardlinkPath);
        yield* Effect.promise(() =>
          expect(store.load("default")).rejects.toMatchObject({ code: "corrupt_profile" }),
        );
        yield* fs.remove(hardlinkPath);

        const realTarget = `${sealedPath}.target`;
        yield* fs.rename(sealedPath, realTarget);
        yield* fs.symlink(realTarget, sealedPath);
        yield* Effect.promise(() =>
          expect(store.load("default")).rejects.toMatchObject({ code: "corrupt_profile" }),
        );

        yield* fs.remove(sealedPath);
        yield* fs.rename(realTarget, sealedPath);
        const recovered = yield* Effect.promise(() => store.load("default"));
        expect(recovered.sealedExists).toBe(true);
        expect(recovered.state.cookies).toHaveLength(2);
        store.dispose();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "fails closed with guidance when a profile's key is missing without bricking brand-new profiles",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-missing-key-" });
        const profilesDir = path.join(tempDir, "profiles");
        const keyring = makeMemoryKeyring();
        const store = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });
        yield* Effect.promise(() => store.save("default", sampleState(), 1));
        store.dispose();

        // Simulate OS keyring wiped while an existing sealed profile remains on disk.
        keyring.map.clear();
        const freshStore = createSealedOwnerProfileStore({
          profilesDir,
          keyring,
          now: () => 1_800_000_000_000,
        });
        yield* Effect.promise(() =>
          expect(freshStore.load("default")).rejects.toMatchObject({
            code: "missing_key",
            message: expect.stringContaining("Settings > Browser & devices"),
          }),
        );
        expect(yield* fs.exists(sealedProfileFilePath(profilesDir, "default"))).toBe(true);

        // A brand-new profile with no sealed file is not permanently bricked by orphaned files.
        const brandNew = yield* Effect.promise(() => freshStore.load("second"));
        expect(brandNew.sealedExists).toBe(false);
        // Reopening old "default" under the new key still fails closed with missing_key (kid mismatch) without deleting it.
        yield* Effect.promise(() =>
          expect(freshStore.load("default")).rejects.toMatchObject({ code: "missing_key" }),
        );
        expect(yield* fs.exists(sealedProfileFilePath(profilesDir, "default"))).toBe(true);
        freshStore.dispose();
      }).pipe(Effect.scoped),
  );

  it.effect("rejects incognito, case-variant incognito, and empty profile IDs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(isPersistentOwnerProfileId(INCOGNITO_BROWSER_PROFILE_ID)).toBe(false);
      expect(isPersistentOwnerProfileId("Incognito")).toBe(false);
      expect(isPersistentOwnerProfileId("  INCOGNITO  ")).toBe(false);
      expect(isPersistentOwnerProfileId("")).toBe(false);
      expect(isPersistentOwnerProfileId("   ")).toBe(false);
      expect(isPersistentOwnerProfileId("default")).toBe(true);
      expect(isPersistentOwnerProfileId("work/team")).toBe(true);

      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-incognito-" });
      const profilesDir = path.join(tempDir, "profiles");
      const keyring = makeMemoryKeyring();
      const store = createSealedOwnerProfileStore({ profilesDir, keyring });
      yield* Effect.promise(() =>
        expect(store.load(INCOGNITO_BROWSER_PROFILE_ID)).rejects.toBeInstanceOf(
          OwnerProfileStorageError,
        ),
      );
      yield* Effect.promise(() =>
        expect(store.save("Incognito", sampleState(), 1)).rejects.toBeInstanceOf(
          OwnerProfileStorageError,
        ),
      );
      expect(keyring.get).not.toHaveBeenCalled();
      store.dispose();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "connects to the existing vaultServiceName OS secret service and sanitizes native errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-keyring-" });
        const keyring = createOsOwnerProfileKeyring(stateDir);
        yield* Effect.promise(() =>
          keyring.set(
            OWNER_PROFILE_ROOT_KEY_ACCOUNT,
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          ),
        );
        expect(yield* Effect.promise(() => keyring.get(OWNER_PROFILE_ROOT_KEY_ACCOUNT))).toBe(
          "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        expect(keyringMock.services[0]).toMatch(/^codes\.ssh\.api-keys\.[0-9a-f]{64}$/);
        expect(keyringMock.accounts[0]).toBe(OWNER_PROFILE_ROOT_KEY_ACCOUNT);

        keyringMock.throwNative = true;
        const errors = yield* Effect.promise(() =>
          Promise.all([
            keyring.get(OWNER_PROFILE_ROOT_KEY_ACCOUNT).catch((error) => error),
            keyring.set(OWNER_PROFILE_ROOT_KEY_ACCOUNT, "x").catch((error) => error),
            keyring.delete?.(OWNER_PROFILE_ROOT_KEY_ACCOUNT).catch((error) => error),
          ]),
        );
        for (const error of errors) {
          expect(error).toBeInstanceOf(OwnerProfileStorageError);
          expect((error as OwnerProfileStorageError).code).toBe("keyring_unavailable");
          expect(String(error)).not.toContain(keyringMock.rawSecretLeak);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "flags incomplete legacy discovery for compacted .ldb files or caps and quarantines safely at 0700",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "legacy-origins-" });
        const profilesDir = path.join(tempDir, "profiles");
        const legacyDir = legacyProfileDirectoryPath(profilesDir, "legacy-large");
        yield* fs.makeDirectory(
          path.join(
            legacyDir,
            "Default",
            "IndexedDB",
            "https_app.example.test_0.indexeddb.leveldb",
          ),
          { recursive: true },
        );
        const lsDir = path.join(legacyDir, "Default", "Local Storage", "leveldb");
        yield* fs.makeDirectory(lsDir, { recursive: true });
        yield* fs.writeFile(
          path.join(lsDir, "000003.log"),
          Buffer.from(
            "META:https://login.example.test\x00_https://portal.example.test:8443\x00\x01k",
            "latin1",
          ),
        );

        // Without .ldb files and within caps -> complete.
        const complete = yield* Effect.promise(() => discoverLegacyProfileOrigins(legacyDir));
        expect(complete.incomplete).toBe(false);
        expect(complete.origins).toEqual([
          "https://app.example.test",
          "https://login.example.test",
          "https://portal.example.test:8443",
        ]);

        // Exceeding origin cap or byte scan cap flags incomplete.
        const cappedOrigins = yield* Effect.promise(() =>
          discoverLegacyProfileOrigins(legacyDir, { maxOrigins: 2 }),
        );
        expect(cappedOrigins.incomplete).toBe(true);
        expect(cappedOrigins.reasons).toContain("origin_cap");

        const cappedBytes = yield* Effect.promise(() =>
          discoverLegacyProfileOrigins(legacyDir, { maxScanBytes: 10 }),
        );
        expect(cappedBytes.incomplete).toBe(true);
        expect(cappedBytes.reasons).toContain("scan_byte_cap");

        // Compacted .ldb file flags incomplete.
        yield* fs.writeFile(path.join(lsDir, "000005.ldb"), Buffer.from("snappy-table", "latin1"));
        const withLdb = yield* Effect.promise(() => discoverLegacyProfileOrigins(legacyDir));
        expect(withLdb.incomplete).toBe(true);
        expect(withLdb.reasons).toContain("compacted_leveldb");

        // Quarantine preserves the legacy directory at 0700 and clear() removes it cleanly.
        const keyring = makeMemoryKeyring();
        const store = createSealedOwnerProfileStore({ profilesDir, keyring });
        const quarantinedPath = yield* Effect.promise(() =>
          store.quarantineLegacyDirectory("legacy-large"),
        );
        expect(quarantinedPath).toBe(quarantinedLegacyDirectoryPath(profilesDir, "legacy-large"));
        expect(yield* fs.exists(legacyDir)).toBe(false);
        expect(yield* fs.exists(quarantinedPath!)).toBe(true);
        expect((yield* fs.stat(quarantinedPath!)).mode & 0o777).toBe(0o700);

        yield* Effect.promise(() => store.clear("legacy-large"));
        expect(yield* fs.exists(quarantinedPath!)).toBe(false);
        store.dispose();
      }).pipe(Effect.scoped),
  );
});
