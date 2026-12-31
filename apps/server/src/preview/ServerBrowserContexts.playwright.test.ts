import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import {
  BrowserPeer,
  MacBrowserImports,
  browserPeerKey,
  browserOutbox,
  deliverBrowserPacket,
  type BrowserProfilePort,
  type ProfileCookie,
} from "@t3tools/shared/browserPeer";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { chromium, type Page } from "playwright-core";
import { expect, vi } from "vite-plus/test";

import {
  createSealedOwnerProfileStore,
  legacyProfileDirectoryPath,
  quarantinedLegacyDirectoryPath,
  sealedProfileFilePath,
  type OwnerProfileKeyring,
} from "./SealedOwnerProfileStore.ts";
import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

interface BrowserIdbRequest<T> {
  readonly result: T;
  readonly error: Error | null;
  readonly addEventListener: (
    type: "success" | "error" | "upgradeneeded",
    listener: () => void,
  ) => void;
}

interface BrowserIdbObjectStore {
  readonly put: (value: unknown) => BrowserIdbRequest<unknown>;
  readonly get: (key: string) => BrowserIdbRequest<unknown>;
}

interface BrowserIdbTransaction {
  readonly objectStore: (name: string) => BrowserIdbObjectStore;
  readonly addEventListener: (type: "complete" | "error", listener: () => void) => void;
  readonly error: Error | null;
}

interface BrowserIdbDatabase {
  readonly objectStoreNames: { readonly contains: (name: string) => boolean };
  readonly createObjectStore: (name: string, options: { keyPath: string }) => BrowserIdbObjectStore;
  readonly transaction: (
    storeName: string,
    mode: "readonly" | "readwrite",
  ) => BrowserIdbTransaction;
  readonly close: () => void;
}

interface BrowserIdbFactory {
  readonly open: (name: string, version?: number) => BrowserIdbRequest<BrowserIdbDatabase>;
  readonly databases: () => Promise<
    ReadonlyArray<{ readonly name?: string; readonly version?: number }>
  >;
}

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

const resolveLocalChromiumExecutables = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates: Array<string> = [];
  try {
    const resolved = chromium.executablePath();
    if (resolved) candidates.push(resolved);
  } catch {
    // Ignore unavailable default executable.
  }
  const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsersRoot && (yield* fs.exists(browsersRoot))) {
    for (const entry of yield* fs.readDirectory(browsersRoot)) {
      if (!entry.startsWith("chromium_headless_shell-")) continue;
      for (const subdir of [
        "chrome-headless-shell-linux64",
        "chrome-headless-shell-mac-arm64",
        "chrome-headless-shell-mac-x64",
      ]) {
        candidates.push(path.join(browsersRoot, entry, subdir, "chrome-headless-shell"));
      }
    }
  }
  const available: string[] = [];
  for (const candidate of candidates) {
    if (yield* fs.exists(candidate)) {
      available.push(candidate);
      if (candidate.endsWith("chrome-headless-shell")) break;
    }
  }
  return available;
});

const requireChromiumExecutables = (ctx: { readonly skip: () => void }) =>
  Effect.gen(function* () {
    const available = yield* resolveLocalChromiumExecutables;
    if (available.length === 0) {
      const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
      if (browsersRoot) {
        return yield* Effect.die(
          new Error(
            `PLAYWRIGHT_BROWSERS_PATH is set (${browsersRoot}) but no Chromium binary was found.`,
          ),
        );
      }
      ctx.skip();
    }
    return available;
  });

const requireChromiumExecutable = (ctx: { readonly skip: () => void }) =>
  Effect.map(requireChromiumExecutables(ctx), (paths) => paths[0] ?? "");

const makeMemoryKeyring = (): OwnerProfileKeyring & { readonly map: Map<string, string> } => {
  const map = new Map<string, string>();
  return {
    map,
    get: async (account) => map.get(account),
    set: async (account, value) => {
      map.set(account, value);
    },
    delete: async (account) => {
      map.delete(account);
    },
  };
};

const collectAllFileContents = (rootDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const chunks: Array<string> = [];
    const walk = (dir: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectory(dir).pipe(Effect.catch(() => Effect.succeed([])));
        for (const name of entries) {
          const fullPath = path.join(dir, name);
          const info = yield* fs.stat(fullPath).pipe(Effect.catch(() => Effect.succeed(null)));
          if (!info) continue;
          if (info.type === "Directory") {
            yield* walk(fullPath);
          } else if (info.type === "File") {
            const bytes = yield* fs
              .readFile(fullPath)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (bytes) {
              chunks.push(Buffer.from(bytes).toString("latin1"));
            }
          }
        }
      });
    yield* walk(rootDir);
    return chunks.join("\n");
  });

const installOfflineFixtureRoute = async (page: Page) => {
  await page.route("**/*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><html><body>offline-fixture</body></html>",
    });
  });
};

const writeIndexedDbRecord = async (page: Page, dbName: string, id: string, secret: string) => {
  await page.evaluate(
    async ({ name, recordId, recordSecret }) => {
      const { indexedDB: browserIdb } = globalThis as typeof globalThis & {
        readonly indexedDB: BrowserIdbFactory;
      };
      await new Promise<void>((resolve, reject) => {
        const openReq = browserIdb.open(name, 1);
        openReq.addEventListener("upgradeneeded", () => {
          const db = openReq.result;
          if (!db.objectStoreNames.contains("sessions")) {
            db.createObjectStore("sessions", { keyPath: "id" });
          }
        });
        openReq.addEventListener("error", () =>
          reject(openReq.error ?? new Error("idb open failed")),
        );
        openReq.addEventListener("success", () => {
          const db = openReq.result;
          const tx = db.transaction("sessions", "readwrite");
          tx.objectStore("sessions").put({ id: recordId, secret: recordSecret });
          tx.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          tx.addEventListener("error", () => reject(tx.error ?? new Error("idb tx failed")));
        });
      });
    },
    { name: dbName, recordId: id, recordSecret: secret },
  );
};

const readIndexedDbRecord = async (page: Page, dbName: string, id: string) =>
  page.evaluate(
    async ({ name, recordId }) => {
      const { indexedDB: browserIdb } = globalThis as typeof globalThis & {
        readonly indexedDB: BrowserIdbFactory;
      };
      return new Promise<{ id: string; secret: string } | null>((resolve, reject) => {
        const openReq = browserIdb.open(name, 1);
        openReq.addEventListener("upgradeneeded", () => {
          const db = openReq.result;
          if (!db.objectStoreNames.contains("sessions")) {
            db.createObjectStore("sessions", { keyPath: "id" });
          }
        });
        openReq.addEventListener("error", () =>
          reject(openReq.error ?? new Error("idb open failed")),
        );
        openReq.addEventListener("success", () => {
          const db = openReq.result;
          const tx = db.transaction("sessions", "readonly");
          const getReq = tx.objectStore("sessions").get(recordId);
          getReq.addEventListener("error", () =>
            reject(getReq.error ?? new Error("idb get failed")),
          );
          getReq.addEventListener("success", () => {
            const value = (getReq.result as { id: string; secret: string } | undefined) ?? null;
            db.close();
            resolve(value);
          });
        });
      });
    },
    { name: dbName, recordId: id },
  );

// Playwright's default launch omits the userns sandbox inside unprivileged containers;
// pass the explicit test-only opt-out so production sandboxing stays strictly on.
const testEnv = { ...process.env, T3CODE_SERVER_BROWSER_SANDBOX: "0" };

it.layer(NodeServices.layer)("ServerBrowserContexts sealed owner profiles (Playwright)", (it) => {
  it.effect(
    "applies existing and fresh desktop imports to both owner browsers before navigation, without changing incognito or guest tabs",
    (ctx) =>
      Effect.gen(function* () {
        const executablePath = yield* requireChromiumExecutable(ctx);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pw-profile-import-" });
        // Chromium caps a distant expiry at 400 days from its own clock. The next
        // peer scan would see that change as a local edit and save the import twice.
        const now = yield* TestClock.withLive(Clock.currentTimeMillis);
        const mac = path.join(root, "desktop"),
          remote = path.join(root, "remote");
        for (const state of [mac, remote]) {
          yield* fs.makeDirectory(path.join(state, "secrets"), { recursive: true, mode: 0o700 });
        }
        yield* Effect.promise(async () => {
          const getKey = async () => browserPeerKey(Buffer.alloc(32, 5));
          const sender = new BrowserPeer(mac, "Mac", getKey);
          const send = async (items: ProfileCookie[]) => {
            await sender.update("default", {
              read: async () => items,
              apply: async () => {
                throw new Error("fixture sender is read only");
              },
            });
            await deliverBrowserPacket(remote, (await browserOutbox(mac))!);
          };
          const signedIn: ProfileCookie = {
            name: "__Host-session",
            domain: "login.example.com",
            path: "/",
            secure: true,
            httpOnly: true,
            expires: Math.floor(now / 1_000) + 86_400,
            sameSite: "Lax",
            value: "fixture",
          };
          const privateSite = { ...signedIn, domain: "private.example.org", expires: -1 };
          const warnings: string[] = [];
          const options = {
            executable: async () => executablePath,
            env: testEnv,
            idleTimeoutMs: 0,
            onStorageWarning: (_message: string, details: { code: string }) => {
              warnings.push(details.code);
            },
          };
          const macKeyring = makeMemoryKeyring();
          const macProfiles = path.join(mac, "profiles");
          const openMac = () =>
            new ServerBrowserContexts({
              ...options,
              profilesDir: macProfiles,
              sealedProfiles: createSealedOwnerProfileStore({
                profilesDir: macProfiles,
                keyring: macKeyring,
              }),
              browserImports: new MacBrowserImports(mac, getKey),
            });
          const remoteProfiles = path.join(remote, "profiles");
          const store = createSealedOwnerProfileStore({
            profilesDir: remoteProfiles,
            keyring: makeMemoryKeyring(),
          });
          const save = vi.spyOn(store, "saveCookies");
          const previous = new ServerBrowserContexts({ ...options, profilesDir: macProfiles });
          try {
            const oldContext = await previous.contextFor("default");
            await oldContext.addCookies([{ ...signedIn, domain: "old.example.io" }]);
          } finally {
            await previous.close();
          }
          const macPool = openMac();
          const openRemote = () =>
            new ServerBrowserContexts({
              ...options,
              profilesDir: remoteProfiles,
              peer: new BrowserPeer(remote, "Remote", getKey),
              sealedProfiles: store,
            });
          const remotePool = openRemote();
          const accounts = "https://accounts.google.com";
          const direct = {
            ...signedIn,
            domain: ".google.com",
            name: "__Secure-1PSID",
            value: "local-fixture",
          };
          try {
            await send([signedIn, privateSite, { ...signedIn, domain: "login.example.org" }]);
            for (const pool of [macPool, remotePool]) {
              const owner = await pool.contextFor("default");
              const page = await owner.newPage();
              let sent = false;
              await page.route("**/*", async (route) => {
                sent =
                  (await route.request().headerValue("cookie"))?.includes(
                    "__Host-session=fixture",
                  ) ?? false;
                await route.fulfill({
                  status: 200,
                  contentType: "text/html",
                  body: "<title>Fixture</title>",
                });
              });
              await page.goto("https://login.example.com/");
              expect(sent).toBe(true);
              expect((await owner.cookies("https://login.example.com/"))[0]?.expires).toBe(
                signedIn.expires,
              );
              // Check Chromium's own send policy, since Playwright's URL filter
              // includes host-only cookies from a parent domain.
              const cdp = await owner.newCDPSession(page);
              const excluded = await cdp.send("Network.getCookies", {
                urls: ["https://sub.login.example.com/", "https://private.example.org/"],
              });
              expect(excluded.cookies.length).toBe(0);
              await cdp.detach();
              for (const isolated of [
                await pool.contextFor("default", "shared-chat"),
                await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID),
                await pool.contextFor("other"),
              ])
                expect((await isolated.cookies()).length).toBe(0);
            }
            const upgradedMac = await macPool.contextFor("default");
            expect((await upgradedMac.cookies("https://old.example.io")).length).toBe(1);
            expect(save).toHaveBeenCalledTimes(1);
            // Simulate local browser sign-ins without making a network request.
            const remoteChat = await remotePool.contextFor("default");
            await remoteChat.addCookies([
              direct,
              { ...direct, name: "LSID", domain: "accounts.google.com" },
            ]);
            await send([
              { ...signedIn, domain: "login.example.net" },
              { ...direct, value: "other-fixture" },
            ]);
            expect((await (await macPool.contextFor("default")).cookies(accounts)).length).toBe(0);
            expect(
              (await (await remotePool.contextFor("default")).cookies(accounts)).every(
                (c) => c.value === direct.value,
              ),
            ).toBe(true);
            expect((await remoteChat.cookies(accounts)).length).toBe(2);
            expect((await (await remotePool.contextFor("other")).cookies(accounts)).length).toBe(0);
            for (const pool of [macPool, remotePool]) {
              const owner = await pool.contextFor("default");
              expect((await owner.cookies("https://login.example.com")).length).toBe(0);
              expect((await owner.cookies("https://login.example.net")).length).toBe(1);
            }
            const local = await macPool.contextFor("default");
            await local.clearCookies();
            await macPool.clearedCookies(local);
          } finally {
            await macPool.close();
            await remotePool.close();
          }
          const remoteAgain = openRemote();
          try {
            await send([]);
            const own = await remoteAgain.contextFor("default");
            const cookies = await own.cookies(accounts);
            expect(cookies.length).toBe(2);
            expect(cookies.every((c) => c.value === direct.value)).toBe(true);
            expect((await own.cookies("https://login.example.net")).length).toBe(0);
          } finally {
            await remoteAgain.close();
          }
          const reopened = openMac();
          try {
            const owner = await reopened.contextFor("default");
            expect((await owner.cookies()).length).toBe(0);
            expect(warnings).toEqual([]);
          } finally {
            await reopened.close();
          }
        });
        expect(
          yield* fs.exists(quarantinedLegacyDirectoryPath(path.join(mac, "profiles"), "default")),
        ).toBe(true);
      }).pipe(Effect.scoped),
    30_000,
  );

  it.effect(
    "restores persistent host-only/domain cookies, localStorage, and clean IndexedDB while excluding session cookies and lossy Blob/CryptoKey DBs",
    (ctx) =>
      Effect.gen(function* () {
        const executablePath = yield* requireChromiumExecutable(ctx);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "pw-sealed-rt-" });
        const profilesDir = path.join(tempDir, "profiles");
        const executable = async () => executablePath;
        const keyring = makeMemoryKeyring();
        const warnings: Array<{ message: string; profileId: string; code: string }> = [];
        const hostCookieMarker = "synthetic-host-only-marker-1001";
        const domainCookieMarker = "synthetic-domain-marker-1002";
        const sessionCookieMarker = "synthetic-session-only-marker-1009";
        const localStorageMarker = "synthetic-localstorage-marker-1003";
        const idbMarker = "synthetic-idb-marker-1004";

        yield* Effect.promise(async () => {
          const store1 = createSealedOwnerProfileStore({ profilesDir, keyring });
          const pool1 = new ServerBrowserContexts({
            profilesDir,
            executable,
            env: testEnv,
            sealedProfiles: store1,
            idleTimeoutMs: 0,
            onStorageWarning: (message, details) => {
              warnings.push({ message, ...details });
            },
          });
          try {
            const browserCtx = await pool1.contextFor("default");
            await browserCtx.addCookies([
              {
                name: "host_sid",
                value: hostCookieMarker,
                domain: "login.example.test",
                path: "/session",
                expires: 2_500_000_000,
                httpOnly: true,
                secure: true,
                sameSite: "Strict",
              },
              {
                name: "wild_pref",
                value: domainCookieMarker,
                domain: ".example.test",
                path: "/",
                expires: 2_500_000_000,
                httpOnly: false,
                secure: true,
                sameSite: "Lax",
              },
              {
                // Session cookie stays in memory only and must not survive restart.
                name: "tab_session",
                value: sessionCookieMarker,
                domain: "login.example.test",
                path: "/session",
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: "Strict",
              },
            ]);
            const page = await browserCtx.newPage();
            await installOfflineFixtureRoute(page);
            await page.goto("https://login.example.test/session");
            await page.evaluate(
              (marker) => localStorage.setItem("synthetic_ls_key", marker),
              localStorageMarker,
            );
            await writeIndexedDbRecord(page, "synthetic_clean_idb", "primary", idbMarker);
            // Write a second database containing a real Blob and a non-extractable WebCrypto CryptoKey.
            await page.evaluate(async () => {
              const { indexedDB: browserIdb } = globalThis as typeof globalThis & {
                readonly indexedDB: BrowserIdbFactory;
              };
              const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
                "encrypt",
                "decrypt",
              ]);
              const blob = new Blob(["synthetic-blob-bytes"], { type: "text/plain" });
              await new Promise<void>((resolve, reject) => {
                const openReq = browserIdb.open("synthetic_lossy_idb", 1);
                openReq.addEventListener("upgradeneeded", () => {
                  openReq.result.createObjectStore("secrets", { keyPath: "id" });
                });
                openReq.addEventListener("error", () =>
                  reject(openReq.error ?? new Error("lossy idb open failed")),
                );
                openReq.addEventListener("success", () => {
                  const db = openReq.result;
                  const tx = db.transaction("secrets", "readwrite");
                  tx.objectStore("secrets").put({ id: "webcrypto", key, blob });
                  tx.addEventListener("complete", () => {
                    db.close();
                    resolve();
                  });
                  tx.addEventListener("error", () =>
                    reject(tx.error ?? new Error("lossy tx failed")),
                  );
                });
              });
            });
            await page.close();
          } finally {
            await pool1.close();
          }
        });

        // Lossy Blob/CryptoKey IndexedDB was detected and warned visibly instead of silently restoring `{}`.
        expect(
          warnings.some((w) => w.profileId === "default" && w.code === "lossy_indexeddb_omitted"),
        ).toBe(true);

        // Verify encrypted sealed artifact exists, legacy directory does not, and no plaintext markers exist on disk.
        const sealedPath = sealedProfileFilePath(profilesDir, "default");
        expect(yield* fs.exists(sealedPath)).toBe(true);
        expect(yield* fs.exists(legacyProfileDirectoryPath(profilesDir, "default"))).toBe(false);
        const stat = yield* fs.stat(sealedPath);
        expect(stat.mode & 0o777).toBe(0o600);
        const diskText = yield* collectAllFileContents(profilesDir);
        for (const marker of [
          hostCookieMarker,
          domainCookieMarker,
          sessionCookieMarker,
          localStorageMarker,
          idbMarker,
          "login.example.test",
          "synthetic_clean_idb",
        ]) {
          expect(diskText).not.toContain(marker);
        }

        // Reopen through a completely fresh store & pool (simulating full server restart).
        yield* Effect.promise(async () => {
          const store2 = createSealedOwnerProfileStore({ profilesDir, keyring });
          const pool2 = new ServerBrowserContexts({
            profilesDir,
            executable,
            env: testEnv,
            sealedProfiles: store2,
            idleTimeoutMs: 0,
          });
          try {
            const restored = await pool2.contextFor("default");
            const page = await restored.newPage();
            await installOfflineFixtureRoute(page);
            const cdp = await restored.newCDPSession(page);

            // Verify exact host-only vs domain cookie scoping and session cookie non-persistence.
            const sentToExact = (
              await cdp.send("Network.getCookies", { urls: ["https://login.example.test/session"] })
            ).cookies;
            const sentToSubdomain = (
              await cdp.send("Network.getCookies", {
                urls: ["https://sub.login.example.test/session"],
              })
            ).cookies;
            const sentToOtherPath = (
              await cdp.send("Network.getCookies", { urls: ["https://login.example.test/other"] })
            ).cookies;

            expect(sentToExact.map((c) => `${c.name}=${c.value}`).sort()).toEqual([
              `host_sid=${hostCookieMarker}`,
              `wild_pref=${domainCookieMarker}`,
            ]);
            expect(sentToSubdomain.map((c) => `${c.name}=${c.value}`)).toEqual([
              `wild_pref=${domainCookieMarker}`,
            ]);
            expect(sentToOtherPath.map((c) => `${c.name}=${c.value}`)).toEqual([
              `wild_pref=${domainCookieMarker}`,
            ]);

            // Verify localStorage and clean IndexedDB restored intact, and lossy DB was NOT restored with `{}`.
            await page.goto("https://login.example.test/session");
            expect(await page.evaluate(() => localStorage.getItem("synthetic_ls_key"))).toBe(
              localStorageMarker,
            );
            expect(await readIndexedDbRecord(page, "synthetic_clean_idb", "primary")).toEqual({
              id: "primary",
              secret: idbMarker,
            });
            const dbNames = await page.evaluate(async () => {
              const { indexedDB: browserIdb } = globalThis as typeof globalThis & {
                readonly indexedDB: BrowserIdbFactory;
              };
              return (await browserIdb.databases()).map((db) => db.name);
            });
            expect(dbNames).toContain("synthetic_clean_idb");
            expect(dbNames).not.toContain("synthetic_lossy_idb");

            // Verify reserved profile ID `.sealed` can be opened and cleared without harming `default`.
            const reserved = await pool2.contextFor(".sealed");
            expect(reserved).not.toBe(restored);
            await pool2.clearProfile(".sealed");

            // Verify incognito and isolated guest/linked contexts cannot see owner state or write sealed files.
            const incognito = await pool2.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
            const guest = await pool2.contextFor("default", "guest-thread");
            expect(await incognito.cookies()).toEqual([]);
            expect(await guest.cookies()).toEqual([]);
          } finally {
            await pool2.close();
          }
        });

        expect(yield* fs.exists(sealedPath)).toBe(true);
        const sealedFiles = yield* fs.readDirectory(path.join(profilesDir, ".sealed"));
        expect(sealedFiles).toEqual([path.basename(sealedPath)]);
      }).pipe(Effect.scoped),
    30_000,
  );

  it.effect(
    "propagates peer sign-in, peer sign-out, clearedCookies, and clearProfile durably across restarts",
    (ctx) =>
      Effect.gen(function* () {
        const executablePath = yield* requireChromiumExecutable(ctx);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "pw-sealed-clear-" });
        const profilesDir = path.join(tempDir, "profiles");
        const executable = async () => executablePath;
        const keyring = makeMemoryKeyring();
        let activePort: BrowserProfilePort | undefined;
        const peer = {
          attach: vi.fn((_profile: string, port: BrowserProfilePort) => {
            activePort = port;
            return { ready: Promise.resolve(), changed: vi.fn(), close: vi.fn() };
          }),
          update: vi.fn(async () => undefined),
        };

        const macCookie: ProfileCookie = {
          name: "mac_sid",
          value: "synthetic-mac-sync-marker-2001",
          domain: "login.example.test",
          path: "/session",
          expires: 2_500_000_000,
          httpOnly: true,
          secure: true,
          sameSite: "Strict",
        };

        const openPool = () =>
          new ServerBrowserContexts({
            profilesDir,
            executable,
            env: testEnv,
            peer,
            sealedProfiles: createSealedOwnerProfileStore({ profilesDir, keyring }),
            idleTimeoutMs: 0,
          });

        // 1. Incoming Mac sign-in via peer.apply persists immediately across restart with exact host-only scope.
        yield* Effect.promise(async () => {
          const pool1 = openPool();
          try {
            await pool1.contextFor("default");
            await activePort!.apply([], [macCookie]);
            await activePort!.flush!();
          } finally {
            await pool1.close();
          }
        });

        yield* Effect.promise(async () => {
          const pool2 = openPool();
          try {
            const browserCtx = await pool2.contextFor("default");
            const page = await browserCtx.newPage();
            const cdp = await browserCtx.newCDPSession(page);
            expect(
              (
                await cdp.send("Network.getCookies", {
                  urls: ["https://login.example.test/session"],
                })
              ).cookies.map((c) => c.name),
            ).toEqual(["mac_sid"]);
            expect(
              (
                await cdp.send("Network.getCookies", {
                  urls: ["https://sub.login.example.test/session"],
                })
              ).cookies,
            ).toHaveLength(0);

            // 2. Incoming Mac sign-out via peer.apply removes cookie from sealed storage immediately.
            await activePort!.apply([macCookie], []);
            await activePort!.flush!();
          } finally {
            await pool2.close();
          }
        });

        yield* Effect.promise(async () => {
          const pool3 = openPool();
          try {
            const browserCtx = await pool3.contextFor("default");
            expect(await browserCtx.cookies()).toEqual([]);

            // 3. Local clearedCookies flushes cleared state to sealed store and notifies peer.
            await browserCtx.addCookies([macCookie]);
            const page = await browserCtx.newPage();
            await installOfflineFixtureRoute(page);
            await page.goto("https://login.example.test/session");
            await page.evaluate(() => localStorage.setItem("persist_until_profile_clear", "yes"));
            const cdp = await browserCtx.newCDPSession(page);
            await cdp.send("Network.clearBrowserCookies");
            await pool3.clearedCookies(browserCtx);
            expect(peer.update).toHaveBeenCalledWith("default", null);
          } finally {
            await pool3.close();
          }
        });

        // After restart, cookies stay cleared while localStorage still exists until clearProfile.
        const pool4 = openPool();
        yield* Effect.addFinalizer(() => Effect.promise(() => pool4.close()));
        yield* Effect.promise(async () => {
          const browserCtx = await pool4.contextFor("default");
          expect(await browserCtx.cookies()).toEqual([]);
          const page = await browserCtx.newPage();
          await installOfflineFixtureRoute(page);
          await page.goto("https://login.example.test/session");
          expect(
            await page.evaluate(() => localStorage.getItem("persist_until_profile_clear")),
          ).toBe("yes");

          // 4. clearProfile wipes everything (cookies, localStorage, sealed file) and notifies peer.
          peer.update.mockClear();
          await pool4.clearProfile("default");
          expect(peer.update).toHaveBeenCalledExactlyOnceWith("default", null);
        });

        expect(yield* fs.exists(sealedProfileFilePath(profilesDir, "default"))).toBe(false);

        yield* Effect.promise(async () => {
          const fresh = await pool4.contextFor("default");
          const freshPage = await fresh.newPage();
          await installOfflineFixtureRoute(freshPage);
          await freshPage.goto("https://login.example.test/session");
          expect(await fresh.cookies()).toEqual([]);
          expect(
            await freshPage.evaluate(() => localStorage.getItem("persist_until_profile_clear")),
          ).toBeNull();
        });
      }).pipe(Effect.scoped),
    30_000,
  );

  it.effect(
    "migrates a legacy launchPersistentContext profile cleanly and quarantines at 0700 when compacted .ldb files exist",
    (ctx) =>
      Effect.gen(function* () {
        const executablePath = yield* requireChromiumExecutable(ctx);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "pw-sealed-legacy-" });
        const profilesDir = path.join(tempDir, "profiles");
        const executable = async () => executablePath;
        const keyring = makeMemoryKeyring();
        const legacyDir = legacyProfileDirectoryPath(profilesDir, "legacy-owner");
        const legacyCookieMarker = "synthetic-legacy-cookie-3001";
        const legacyLsMarker = "synthetic-legacy-ls-3002";
        const legacyIdbMarker = "synthetic-legacy-idb-3003";

        // Create a genuine legacy Chromium persistent context on disk.
        yield* fs.makeDirectory(legacyDir, { recursive: true });
        yield* Effect.promise(async () => {
          const legacyCtx = await chromium.launchPersistentContext(legacyDir, {
            executablePath,
            headless: true,
            args: ["--disable-gpu"],
          });
          try {
            await legacyCtx.addCookies([
              {
                name: "legacy_sid",
                value: legacyCookieMarker,
                domain: "legacy.example.test",
                path: "/account",
                expires: 2_500_000_000,
                httpOnly: true,
                secure: true,
                sameSite: "Strict",
              },
            ]);
            const page = await legacyCtx.newPage();
            await installOfflineFixtureRoute(page);
            await page.goto("https://legacy.example.test/account");
            await page.evaluate(
              (marker) => localStorage.setItem("legacy_ls", marker),
              legacyLsMarker,
            );
            await writeIndexedDbRecord(page, "legacy_idb", "legacy_rec", legacyIdbMarker);
            await page.close();
          } finally {
            await legacyCtx.close();
          }
        });
        expect(yield* fs.exists(legacyDir)).toBe(true);

        // Plant a synthetic compacted .ldb table in Local Storage/leveldb to exercise safe quarantine.
        const lsDir = path.join(legacyDir, "Default", "Local Storage", "leveldb");
        yield* fs.makeDirectory(lsDir, { recursive: true });
        yield* fs.writeFile(path.join(lsDir, "999999.ldb"), Buffer.from("synthetic-ldb"));

        const warnings: Array<{ message: string; profileId: string; code: string }> = [];
        yield* Effect.promise(async () => {
          const pool1 = new ServerBrowserContexts({
            profilesDir,
            executable,
            env: testEnv,
            sealedProfiles: createSealedOwnerProfileStore({ profilesDir, keyring }),
            idleTimeoutMs: 0,
            onStorageWarning: (message, details) => {
              warnings.push({ message, ...details });
            },
          });
          try {
            const migrated = await pool1.contextFor("legacy-owner");
            const page = await migrated.newPage();
            await installOfflineFixtureRoute(page);
            const cdp = await migrated.newCDPSession(page);

            // Host-only scope preserved during migration.
            expect(
              (
                await cdp.send("Network.getCookies", {
                  urls: ["https://legacy.example.test/account"],
                })
              ).cookies.map((c) => `${c.name}=${c.value}`),
            ).toEqual([`legacy_sid=${legacyCookieMarker}`]);
            expect(
              (
                await cdp.send("Network.getCookies", {
                  urls: ["https://sub.legacy.example.test/account"],
                })
              ).cookies,
            ).toHaveLength(0);

            await page.goto("https://legacy.example.test/account");
            expect(await page.evaluate(() => localStorage.getItem("legacy_ls"))).toBe(
              legacyLsMarker,
            );
            expect(await readIndexedDbRecord(page, "legacy_idb", "legacy_rec")).toEqual({
              id: "legacy_rec",
              secret: legacyIdbMarker,
            });
          } finally {
            await pool1.close();
          }
        });

        // Because .ldb was present, legacyDir was quarantined at 0700 rather than deleted.
        expect(yield* fs.exists(legacyDir)).toBe(false);
        const quarantinedPath = quarantinedLegacyDirectoryPath(profilesDir, "legacy-owner");
        expect(yield* fs.exists(quarantinedPath)).toBe(true);
        expect((yield* fs.stat(quarantinedPath)).mode & 0o777).toBe(0o700);
        expect(
          warnings.some(
            (w) => w.profileId === "legacy-owner" && w.code === "legacy_migration_quarantined",
          ),
        ).toBe(true);

        const sealedPath = sealedProfileFilePath(profilesDir, "legacy-owner");
        expect(yield* fs.exists(sealedPath)).toBe(true);

        // Verify fail-closed on tamper and missing key without deleting the sealed file or quarantine.
        const originalSealed = yield* fs.readFileString(sealedPath, "utf8");
        yield* fs.writeFileString(sealedPath, tamperCiphertext(originalSealed), { mode: 0o600 });
        yield* Effect.promise(async () => {
          const tamperedPool = new ServerBrowserContexts({
            profilesDir,
            executable,
            env: testEnv,
            sealedProfiles: createSealedOwnerProfileStore({ profilesDir, keyring }),
            idleTimeoutMs: 0,
          });
          try {
            await expect(tamperedPool.contextFor("legacy-owner")).rejects.toThrow(
              /authenticate|Invalid sealed/,
            );
          } finally {
            await tamperedPool.close();
          }
        });
        expect(yield* fs.exists(sealedPath)).toBe(true);
        expect(yield* fs.exists(quarantinedPath)).toBe(true);

        // Restore valid ciphertext, clear keyring -> fail closed with actionable guidance; clearProfile cleans up quarantine.
        yield* fs.writeFileString(sealedPath, originalSealed, { mode: 0o600 });
        keyring.map.clear();
        const missingKeyPool = new ServerBrowserContexts({
          profilesDir,
          executable,
          env: testEnv,
          sealedProfiles: createSealedOwnerProfileStore({ profilesDir, keyring }),
          idleTimeoutMs: 0,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => missingKeyPool.close()));
        yield* Effect.promise(() =>
          expect(missingKeyPool.contextFor("legacy-owner")).rejects.toThrow(
            /Settings > Browser & devices/,
          ),
        );
        expect(yield* fs.exists(sealedPath)).toBe(true);
        yield* Effect.promise(() => missingKeyPool.clearProfile("legacy-owner"));
        expect(yield* fs.exists(sealedPath)).toBe(false);
        expect(yield* fs.exists(quarantinedPath)).toBe(false);
      }).pipe(Effect.scoped),
    30_000,
  );
});

const checkPopupBlocking = (executablePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pw-popups-" });
    const contexts = new ServerBrowserContexts({
      profilesDir: path.join(temp, "profiles"),
      executable: async () => executablePath,
      env: testEnv,
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => contexts.close()));
    yield* Effect.promise(async () => {
      const context = await contexts.contextFor(INCOGNITO_BROWSER_PROFILE_ID, "tab");
      const page = await context.newPage();
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<script>console.log([1, 2, 3].filter(() => open("about:blank")).length)</script>`,
        }),
      );
      const opened = page.waitForEvent("console");
      await page.goto("https://popups.example.test/");
      expect((await opened).text()).toBe("0");
      expect(context.pages()).toHaveLength(1);
      await page.setContent(
        `<button onclick="window.open('about:blank'); console.log(window.open('about:blank', '_blank') === null)">Open</button>`,
      );
      const popup = page.waitForEvent("popup");
      const secondBlocked = page.waitForEvent("console");
      await page.click("button");
      const child = await popup;
      expect(await child.opener()).toBe(page);
      expect((await secondBlocked).text()).toBe("true");
      expect(context.pages()).toHaveLength(2);
    });
  }).pipe(Effect.scoped);

// Full Chrome and chrome-headless-shell have different native popup behavior.
it.effect("a page opens a window for a click, not by itself", (ctx) =>
  requireChromiumExecutables(ctx).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, checkPopupBlocking, { discard: true })),
    Effect.provide(NodeServices.layer),
  ),
);
