import * as NodeEvents from "node:events";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import type { BrowserProfilePort } from "@t3tools/shared/browserPeer";
import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SaveSnapshotResult,
  SealedOwnerProfileStore,
  SealedProfileCookie,
  SealedProfileState,
} from "./SealedOwnerProfileStore.ts";
import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = vi.hoisted(() => ({
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
}));
vi.spyOn(chromium, "launch").mockImplementation(launches.launch);
vi.spyOn(chromium, "launchPersistentContext").mockImplementation(launches.persistent);
vi.mock("node:fs/promises", () => ({
  mkdir: launches.mkdir,
  rm: launches.rm,
  lstat: vi.fn(async () => ({ isDirectory: () => true, mode: 0o700, uid: process.getuid?.() })),
}));

const makePage = (onClose: () => void) => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    once: vi.fn((event: string, listener: () => void) => events.once(event, listener)),
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        onClose();
        events.emit("close");
      }
    }),
  };
};

const makeContext = (
  initialState: SealedProfileState = { cookies: [], origins: [] },
  isConnected = () => true,
) => {
  const events = new NodeEvents.EventEmitter();
  const openPages = new Set<ReturnType<typeof makePage>>();
  let closed = false;
  let state: SealedProfileState = initialState;
  return {
    setState: (next: SealedProfileState) => {
      state = next;
    },
    emitResponse: (resourceType: string, headers: Record<string, string> = {}) => {
      events.emit("response", {
        request: () => ({ resourceType: () => resourceType }),
        headers: () => headers,
      });
    },
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) =>
      events.on(event, listener),
    ),
    browser: () => ({ isConnected }),
    pages: vi.fn(() => [...openPages]),
    cookies: vi.fn(async () => [...state.cookies]),
    addCookies: vi.fn(async () => undefined),
    storageState: vi.fn(async () => state),
    newPage: vi.fn(async () => {
      const page = makePage(() => {
        openPages.delete(page);
      });
      openPages.add(page);
      events.emit("page", page);
      return page;
    }),
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        for (const page of Array.from(openPages)) await page.close();
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  let connected = true;
  return {
    contexts,
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async (opts?: { storageState?: SealedProfileState }) => {
      const context = makeContext(opts?.storageState, () => connected);
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      connected = false;
      events.emit("disconnected");
    }),
  };
};

const makeFakeSealedStore = () => {
  const saved = new Map<string, { state: SealedProfileState; seq: number }>();
  const cookieDeltas = new Map<
    string,
    { cookies: ReadonlyArray<SealedProfileCookie>; seq: number }
  >();
  const emptyReport: SaveSnapshotResult = {
    droppedIndexedDbCount: 0,
    droppedLocalStorageOriginCount: 0,
    omittedLossyIndexedDbCount: 0,
  };
  const store: SealedOwnerProfileStore & {
    readonly saved: Map<string, { state: SealedProfileState; seq: number }>;
    readonly cookieDeltas: Map<
      string,
      { cookies: ReadonlyArray<SealedProfileCookie>; seq: number }
    >;
    readonly load: ReturnType<typeof vi.fn>;
    readonly save: ReturnType<typeof vi.fn>;
    readonly saveCookies: ReturnType<typeof vi.fn>;
    readonly clear: ReturnType<typeof vi.fn>;
    readonly removeLegacyDirectory: ReturnType<typeof vi.fn>;
    readonly quarantineLegacyDirectory: ReturnType<typeof vi.fn>;
    readonly dispose: ReturnType<typeof vi.fn<() => void>>;
  } = {
    saved,
    cookieDeltas,
    load: vi.fn(async (profileId: string) => {
      const snap = saved.get(profileId);
      const delta = cookieDeltas.get(profileId);
      if (snap && delta && delta.seq > snap.seq) {
        return {
          state: { cookies: delta.cookies, origins: snap.state.origins },
          seq: delta.seq,
          sealedExists: true,
          legacyExists: false,
          legacyDirectory: `/test/profiles/${encodeURIComponent(profileId)}`,
        };
      }
      if (snap) {
        return {
          state: snap.state,
          seq: snap.seq,
          sealedExists: true,
          legacyExists: false,
          legacyDirectory: `/test/profiles/${encodeURIComponent(profileId)}`,
        };
      }
      if (delta) {
        return {
          state: { cookies: delta.cookies, origins: [] },
          seq: delta.seq,
          sealedExists: true,
          legacyExists: false,
          legacyDirectory: `/test/profiles/${encodeURIComponent(profileId)}`,
        };
      }
      return {
        state: { cookies: [], origins: [] },
        seq: 0,
        sealedExists: false,
        legacyExists: false,
        legacyDirectory: `/test/profiles/${encodeURIComponent(profileId)}`,
      };
    }),
    save: vi.fn(async (profileId: string, state: SealedProfileState, seq = 0) => {
      saved.set(profileId, { state, seq });
      cookieDeltas.delete(profileId);
      return emptyReport;
    }),
    saveCookies: vi.fn(
      async (profileId: string, cookies: ReadonlyArray<SealedProfileCookie>, seq: number) => {
        cookieDeltas.set(profileId, { cookies, seq });
      },
    ),
    clear: vi.fn(async (profileId: string) => {
      saved.delete(profileId);
      cookieDeltas.delete(profileId);
    }),
    removeLegacyDirectory: vi.fn(async () => undefined),
    quarantineLegacyDirectory: vi.fn(
      async (profileId: string) => `/test/profiles/.sealed/quarantine/${profileId}`,
    ),
    stateDigest: (state: SealedProfileState) => JSON.stringify(state),
    cookieDigest: (cookies: ReadonlyArray<SealedProfileCookie>) => JSON.stringify(cookies),
    dispose: vi.fn<() => void>(),
  };
  return store;
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
});

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
  launches.rm.mockClear();
});

describe("ServerBrowserContexts", () => {
  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    launches.launch.mockReturnValue(launch.promise);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledTimes(1);
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.contexts) expect(context.close).toHaveBeenCalled();
  });

  it("adds WebAssemblyTrapHandler to the features Playwright disables on Linux instead of replacing them", async () => {
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    const pool = new ServerBrowserContexts({ ...options(), platform: "linux" });
    await pool.contextFor("default", "agent");
    const { args, ignoreDefaultArgs } = launches.launch.mock.calls[0]![0]!;
    const isFeatures = (arg: string) => arg.startsWith("--disable-features=");
    const replaced = (ignoreDefaultArgs as string[]).filter(isFeatures);
    expect(replaced).toEqual([expect.stringContaining("Translate")]);
    expect(args!.filter(isFeatures)).toEqual([`${replaced[0]},WebAssemblyTrapHandler`]);
    await pool.close();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium" }),
    );
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("pairs and seals only persistent owner profiles, never incognito or a restricted agent", async () => {
    const sharedBrowser = makeBrowser();
    const ownerBrowser = makeBrowser();
    launches.launch
      .mockResolvedValueOnce(sharedBrowser as unknown as Browser)
      .mockResolvedValueOnce(ownerBrowser as unknown as Browser);
    const close = vi.fn();
    const peer = {
      attach: vi.fn().mockReturnValue({ ready: Promise.resolve(), changed: vi.fn(), close }),
      update: vi.fn().mockResolvedValue(undefined),
    };
    const sealedProfiles = makeFakeSealedStore();
    const pool = new ServerBrowserContexts({ ...options(), peer, sealedProfiles });
    try {
      await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
      await pool.contextFor("Incognito");
      const restricted = await pool.contextFor("private", "restricted");
      await pool.clearedCookies(restricted);
      expect(peer.update).not.toHaveBeenCalled();
      expect(peer.attach).not.toHaveBeenCalled();
      expect(sealedProfiles.load).not.toHaveBeenCalled();
      expect(launches.launch).toHaveBeenCalledTimes(1);

      const owner = await pool.contextFor("owner");
      expect(launches.persistent).not.toHaveBeenCalled();
      // Owner profiles run in a dedicated browser isolated from shared guest/incognito contexts.
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(sealedProfiles.load).toHaveBeenCalledExactlyOnceWith("owner");
      await pool.clearedCookies(owner);
      expect(sealedProfiles.saveCookies).toHaveBeenCalledWith("owner", [], 1);
      expect(sealedProfiles.save).not.toHaveBeenCalled();
      expect(peer.update).toHaveBeenCalledExactlyOnceWith("owner", null);
      peer.update.mockClear();
      sealedProfiles.saveCookies.mockClear();
      expect(peer.attach).toHaveBeenCalledExactlyOnceWith("owner", expect.any(Object));

      await pool.clearProfile("owner");
      expect(close).toHaveBeenCalledTimes(1);
      expect(sealedProfiles.save).not.toHaveBeenCalled();
      expect(sealedProfiles.saveCookies).not.toHaveBeenCalled();
      expect(sealedProfiles.clear).toHaveBeenCalledExactlyOnceWith("owner");
      expect(peer.update).toHaveBeenCalledExactlyOnceWith("owner", null);
    } finally {
      await pool.close();
    }
    expect(sealedProfiles.dispose).toHaveBeenCalledTimes(1);
  });

  it("refuses to silently downgrade a paired owner profile to launchPersistentContext without sealed storage", async () => {
    const sharedBrowser = makeBrowser();
    launches.launch.mockResolvedValue(sharedBrowser as unknown as Browser);
    const peer = {
      attach: vi
        .fn()
        .mockReturnValue({ ready: Promise.resolve(), changed: vi.fn(), close: vi.fn() }),
      update: vi.fn().mockResolvedValue(undefined),
    };
    const pool = new ServerBrowserContexts({ ...options(), peer });
    try {
      // Ephemeral incognito and restricted contexts still work.
      await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
      await pool.contextFor("owner", "guest-tab");
      // Persistent owner profile must fail closed instead of writing unsealed Chromium cookies.
      await expect(pool.contextFor("owner")).rejects.toThrow("sealed profile storage");
      expect(launches.persistent).not.toHaveBeenCalled();
      expect(peer.attach).not.toHaveBeenCalled();
    } finally {
      await pool.close();
    }
  });

  it("flushes sealed owner state before idle close, on dispose, and after peer cookie updates without re-saving on clear", async () => {
    vi.useFakeTimers();
    try {
      const ownerBrowser = makeBrowser();
      launches.launch.mockResolvedValue(ownerBrowser as unknown as Browser);
      const sealedProfiles = makeFakeSealedStore();
      let attachedPort: BrowserProfilePort | undefined;
      const peer = {
        attach: vi.fn((_profile: string, port: BrowserProfilePort) => {
          attachedPort = port;
          return { ready: Promise.resolve(), changed: vi.fn(), close: vi.fn() };
        }),
        update: vi.fn().mockResolvedValue(undefined),
      };
      const pool = new ServerBrowserContexts({
        ...options(),
        peer,
        sealedProfiles,
        idleTimeoutMs: 60_000,
      });

      const owner = await pool.contextFor("owner");
      const mockOwner = ownerBrowser.contexts[0]!;
      const syncedCookie = {
        name: "sid",
        value: "synthetic-peer-cookie",
        domain: "login.example.test",
        path: "/",
        expires: 2_500_000_000,
        httpOnly: true,
        secure: true,
        sameSite: "Strict" as const,
      };
      mockOwner.setState({ cookies: [syncedCookie], origins: [] });
      await attachedPort!.apply([], [syncedCookie]);
      await attachedPort!.flush!();
      expect(sealedProfiles.saveCookies).toHaveBeenCalledWith("owner", [syncedCookie], 1);
      expect(mockOwner.storageState).not.toHaveBeenCalled();

      // Local website sign-out (without calling port.apply) must also flush to disk when peer.flush() runs.
      sealedProfiles.saveCookies.mockClear();
      mockOwner.setState({ cookies: [], origins: [] });
      await attachedPort!.flush!();
      expect(sealedProfiles.saveCookies).toHaveBeenCalledWith("owner", [], 2);

      // Modify state further and verify idle close flushes full snapshot BEFORE closing context.
      const eventsOrder: string[] = [];
      sealedProfiles.save.mockImplementationOnce(
        async (id: string, state: SealedProfileState, seq = 0) => {
          eventsOrder.push("save");
          sealedProfiles.saved.set(id, { state, seq });
          sealedProfiles.cookieDeltas.delete(id);
          return {
            droppedIndexedDbCount: 0,
            droppedLocalStorageOriginCount: 0,
            omittedLossyIndexedDbCount: 0,
          };
        },
      );
      const updatedState: SealedProfileState = {
        cookies: [syncedCookie],
        origins: [
          { origin: "https://login.example.test", localStorage: [{ name: "k", value: "v" }] },
        ],
      };
      mockOwner.setState(updatedState);
      const origClose = mockOwner.close;
      let ownerClosed = false;
      mockOwner.close = vi.fn(async () => {
        if (!ownerClosed) {
          ownerClosed = true;
          eventsOrder.push("close");
        }
        await origClose();
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(eventsOrder).toEqual(["save", "close"]);
      expect(ownerBrowser.close).toHaveBeenCalledTimes(1);

      // Reopen restores the saved state and propagates peer sign-out even if local clear fails.
      const secondBrowser = makeBrowser();
      launches.launch.mockResolvedValueOnce(secondBrowser as unknown as Browser);
      await pool.contextFor("owner");
      expect(secondBrowser.newContext).toHaveBeenCalledWith(
        expect.objectContaining({ storageState: updatedState }),
      );
      sealedProfiles.clear.mockRejectedValueOnce(new Error("unlink failed"));
      await expect(pool.clearProfile("owner")).rejects.toThrow("unlink failed");
      expect(peer.update).toHaveBeenCalledWith("owner", null);
      expect(owner).toBeDefined();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never captures full storageState on fetch/xhr polling and only writes cookie deltas when cookies change", async () => {
    vi.useFakeTimers();
    try {
      const ownerBrowser = makeBrowser();
      launches.launch.mockResolvedValue(ownerBrowser as unknown as Browser);
      const sealedProfiles = makeFakeSealedStore();
      const pool = new ServerBrowserContexts({
        ...options(),
        sealedProfiles,
        persistDebounceMs: 1_000,
        idleTimeoutMs: 0,
      });

      await pool.contextFor("owner");
      const mockOwner = ownerBrowser.contexts[0]!;
      // Simulate heavy polling: 20 fetch responses with unchanged cookies.
      for (let i = 0; i < 20; i += 1) mockOwner.emitResponse("fetch");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(mockOwner.storageState).not.toHaveBeenCalled();
      expect(mockOwner.cookies).toHaveBeenCalledTimes(1);
      expect(sealedProfiles.save).not.toHaveBeenCalled();
      expect(sealedProfiles.saveCookies).not.toHaveBeenCalled();

      // Cookie change on fetch triggers only a cheap cookie delta write, still zero storageState calls.
      const newCookie: SealedProfileCookie = {
        name: "sid",
        value: "synthetic-fetch-login",
        domain: "login.example.test",
        path: "/",
        expires: 2_500_000_000,
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
      };
      mockOwner.setState({ cookies: [newCookie], origins: [] });
      mockOwner.emitResponse("fetch", { "set-cookie": "sid=..." });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockOwner.storageState).not.toHaveBeenCalled();
      expect(sealedProfiles.saveCookies).toHaveBeenCalledExactlyOnceWith("owner", [newCookie], 1);

      // Orderly shutdown captures full storageState once and consolidates the snapshot.
      await pool.close();
      expect(mockOwner.storageState).toHaveBeenCalledTimes(1);
      expect(sealedProfiles.save).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates each sealed owner profile in its own Chromium browser and surfaces save failures safely", async () => {
    const browserA = makeBrowser();
    const browserB = makeBrowser();
    launches.launch
      .mockResolvedValueOnce(browserA as unknown as Browser)
      .mockResolvedValueOnce(browserB as unknown as Browser);
    const sealedProfiles = makeFakeSealedStore();
    const warnings: Array<{ message: string; profileId: string; code: string }> = [];
    const pool = new ServerBrowserContexts({
      ...options(),
      sealedProfiles,
      idleTimeoutMs: 0,
      onStorageWarning: (message, details) => {
        warnings.push({ message, ...details });
      },
    });

    const ctxA = await pool.contextFor("owner-a");
    const ctxB = await pool.contextFor("owner-b");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(ctxA).not.toBe(ctxB);

    // Closing owner-a closes only browserA; browserB stays running.
    await ctxA.close();
    expect(browserA.close).toHaveBeenCalledTimes(1);
    expect(browserB.close).not.toHaveBeenCalled();

    // Failing full snapshot save surfaces a safe warning AND falls back to saving cookies.
    const cookieB: SealedProfileCookie = {
      name: "sid_b",
      value: "synthetic-secret-must-not-appear-in-warning",
      domain: "login.example.test",
      path: "/",
      expires: 2_500_000_000,
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    };
    browserB.contexts[0]!.setState({ cookies: [cookieB], origins: [] });
    sealedProfiles.save.mockRejectedValueOnce(new Error("disk full"));
    await pool.close();

    expect(
      warnings.some((w) => w.profileId === "owner-b" && w.code === "snapshot_save_failed"),
    ).toBe(true);
    expect(warnings.every((w) => !w.message.includes(cookieB.value))).toBe(true);
    expect(sealedProfiles.saveCookies).toHaveBeenCalledWith("owner-b", [cookieB], 2);
  });

  it("keeps the last saved IndexedDB when a snapshot can only capture cookies and localStorage", async () => {
    const ownerBrowser = makeBrowser();
    launches.launch.mockResolvedValue(ownerBrowser as unknown as Browser);
    const sealedProfiles = makeFakeSealedStore();
    const indexedDB = [
      {
        name: "auth",
        version: 1,
        stores: [
          {
            name: "tokens",
            autoIncrement: false,
            records: [{ key: "user", value: "synthetic-token" }],
            indexes: [],
          },
        ],
      },
    ];
    sealedProfiles.saved.set("owner", {
      seq: 1,
      state: {
        cookies: [],
        origins: [
          { origin: "https://app.example.test", localStorage: [], indexedDB },
          { origin: "https://docs.example.test", localStorage: [{ name: "k", value: "old" }] },
        ],
      },
    });
    const warnings: string[] = [];
    const pool = new ServerBrowserContexts({
      ...options(),
      sealedProfiles,
      idleTimeoutMs: 0,
      onStorageWarning: (_message, details) => {
        warnings.push(details.code);
      },
    });

    await pool.contextFor("owner");
    const mockOwner = ownerBrowser.contexts[0]!;
    const localOnly: SealedProfileState = {
      cookies: [],
      origins: [
        { origin: "https://docs.example.test", localStorage: [{ name: "k", value: "new" }] },
      ],
    };
    mockOwner.storageState.mockImplementation(async (opts?: { indexedDB?: boolean }) => {
      if (opts?.indexedDB) throw new Error("storageState: failed to read IndexedDB");
      return localOnly;
    });
    await pool.close();

    expect(warnings).toContain("indexeddb_collection_failed");
    expect(sealedProfiles.saved.get("owner")?.state.origins).toEqual([
      { origin: "https://docs.example.test", localStorage: [{ name: "k", value: "new" }] },
      { origin: "https://app.example.test", localStorage: [], indexedDB },
    ]);
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.contexts[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("opens a profile requested during its clear only after the storage is deleted", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work/team");
    const removing = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    let deleted = false;
    launches.rm.mockImplementationOnce(async () => {
      removing.resolve();
      await removed.promise;
      deleted = true;
    });
    // Launching starts by resolving the executable; record whether storage was gone by then.
    const launchedAfterDelete: Array<boolean> = [];
    configuration.executable.mockImplementation(async () => {
      launchedAfterDelete.push(deleted);
      return "/test/chromium";
    });
    const clearing = pool.clearProfile("work/team");
    const reopening = pool.contextFor("work/team");
    await removing.promise;
    removed.resolve();
    await Promise.all([clearing, reopening]);
    expect(launchedAfterDelete).toEqual([true]);
    await pool.close();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("allows only an explicit sandbox opt-out", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts({
      ...options(),
      env: { T3CODE_SERVER_BROWSER_SANDBOX: "0" },
    });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    expect(launches.launch).toHaveBeenCalledWith(
      expect.objectContaining({ chromiumSandbox: false }),
    );
    await pool.close();
  });

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });

  it("tells a Chrome that died from one that was closed", async () => {
    const browsers = [makeBrowser(), makeBrowser()];
    for (const browser of browsers)
      launches.launch.mockResolvedValueOnce(browser as unknown as Browser);
    const contexts = new ServerBrowserContexts(options());
    const [first, other] = await Promise.all([
      contexts.contextFor(INCOGNITO_BROWSER_PROFILE_ID, "one"),
      contexts.contextFor(INCOGNITO_BROWSER_PROFILE_ID, "two"),
    ]);
    await first.close();
    expect(contexts.browserDied(first)).toBe(false);
    // Nobody here asked this one to go.
    await browsers[0]!.close();
    expect(contexts.browserDied(other)).toBe(true);
    // The next tab gets a new one.
    const next = await contexts.contextFor(INCOGNITO_BROWSER_PROFILE_ID, "two");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(contexts.browserDied(next)).toBe(false);
    // Clearing a profile that has its own folder closes its Chrome as well.
    let running = true;
    const human = makeContext(undefined, () => running);
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    const profile = await contexts.contextFor("work/team");
    await contexts.clearProfile("work/team");
    running = false;
    expect(contexts.browserDied(profile)).toBe(false);
    await contexts.close();
    expect(contexts.browserDied(next)).toBe(false);
  });

  it("evicts a closed context without closing other agents or relaunching chromium", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const a = await pool.contextFor("default", "agent-a");
    const b = await pool.contextFor("default", "agent-b");
    await a.close();
    expect(onContextClose).toHaveBeenCalledWith(a);
    expect(await pool.contextFor("default", "agent-a")).not.toBe(a);
    expect(await pool.contextFor("default", "agent-b")).toBe(b);
    expect(browser.close).not.toHaveBeenCalled();
    expect(launches.launch).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  it("cleans up a browser whose launch finishes during shutdown and rejects future work", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    launches.launch.mockReturnValue(launch.promise);
    const pool = new ServerBrowserContexts(options());
    const opening = expect(pool.contextFor("default", "agent")).rejects.toThrow("closed");
    const closing = pool.close();
    launch.resolve(browser as unknown as Browser);
    await Promise.all([opening, closing]);
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("closed");
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browser.contexts[0]?.close).toHaveBeenCalled();
  });

  it("closes an idle persistent profile context after its last page closes and relaunches on next use", async () => {
    vi.useFakeTimers();
    try {
      const first = makeContext();
      const second = makeContext();
      launches.persistent
        .mockResolvedValueOnce(first as unknown as BrowserContext)
        .mockResolvedValueOnce(second as unknown as BrowserContext);
      const onContextClose = vi.fn();
      const pool = new ServerBrowserContexts({
        ...options(),
        idleTimeoutMs: 60_000,
        onContextClose,
      });
      const context = await pool.contextFor("default");
      const page = await context.newPage();

      // Open page keeps the persistent context alive past the idle timeout.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(first.close).not.toHaveBeenCalled();

      // Closing the last page starts the idle countdown.
      await page.close();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(first.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(onContextClose).toHaveBeenCalledExactlyOnceWith(first);

      // Reopening transparently launches a fresh persistent context against the same profile dir.
      expect(await pool.contextFor("default")).toBe(second);
      expect(launches.persistent).toHaveBeenCalledTimes(2);
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the shared headless browser once all isolated and scratch contexts have been idle", async () => {
    vi.useFakeTimers();
    try {
      const firstBrowser = makeBrowser();
      const secondBrowser = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(firstBrowser as unknown as Browser)
        .mockResolvedValueOnce(secondBrowser as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleTimeoutMs: 60_000 });
      const agent = await pool.contextFor("default", "agent-a");
      const scratch = await pool.scratchPage();

      // Closing the agent context alone leaves the scratch context keeping the browser open.
      await agent.close();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(firstBrowser.close).not.toHaveBeenCalled();

      // Closing the scratch page closes its context and starts the browser idle timer.
      await scratch.close();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(firstBrowser.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(firstBrowser.close).toHaveBeenCalledTimes(1);

      // Next isolated request relaunches a fresh shared browser.
      await pool.contextFor("default", "agent-b");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for an in-flight idle persistent close to finish before relaunching the same profile", async () => {
    vi.useFakeTimers();
    try {
      const closeGate = Promise.withResolvers<void>();
      let closeFinished = false;
      const first = makeContext();
      first.close.mockImplementation(async () => {
        await closeGate.promise;
        closeFinished = true;
      });
      const second = makeContext();
      let relaunchSawClosed = false;
      launches.persistent
        .mockResolvedValueOnce(first as unknown as BrowserContext)
        .mockImplementationOnce(async () => {
          relaunchSawClosed = closeFinished;
          return second as unknown as BrowserContext;
        });
      const pool = new ServerBrowserContexts({ ...options(), idleTimeoutMs: 60_000 });
      await pool.contextFor("default");

      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.close).toHaveBeenCalledTimes(1);

      const reopening = pool.contextFor("default");
      closeGate.resolve();
      expect(await reopening).toBe(second);
      expect(relaunchSawClosed).toBe(true);
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["closing on its own", "being cleared already"])(
    "clears a profile that is %s while a tab opens in it",
    async (situation) => {
      vi.useFakeTimers();
      try {
        const closeGate = Promise.withResolvers<void>();
        const first = makeContext();
        const closeFirst = first.close.getMockImplementation()!;
        first.close.mockImplementation(async () => {
          await closeGate.promise;
          await closeFirst();
        });
        const second = makeContext();
        launches.persistent
          .mockResolvedValueOnce(first as unknown as BrowserContext)
          .mockResolvedValueOnce(second as unknown as BrowserContext);
        const pool = new ServerBrowserContexts({ ...options(), idleTimeoutMs: 60_000 });
        await pool.contextFor("default");
        const clears: Array<Promise<void>> = [];
        if (situation === "closing on its own") await vi.advanceTimersByTimeAsync(60_000);
        else clears.push(pool.clearProfile("default"));

        clears.push(pool.clearProfile("default"));
        const opening = pool.contextFor("default");
        closeGate.resolve();
        const done = vi.fn();
        void Promise.all([...clears, opening]).then(done);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(done).toHaveBeenCalled();
        expect(await opening).toBe(second);
        expect(second.close).not.toHaveBeenCalled();
        await pool.close();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
