// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Owns Playwright resources outside the Effect runtime.
import type {
  BrowserPeer,
  BrowserProfilePort,
  BrowserProfileBinding,
  MacBrowserImports,
} from "@t3tools/shared/browserPeer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { constVoid } from "effect/Function";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import type { Browser, BrowserContext, BrowserType, CDPSession } from "playwright-core";

import { sandboxDisabled } from "./PreviewBrowserHost.ts";
import {
  discoverLegacyProfileOrigins,
  isPersistentOwnerProfileId,
  legacyProfileDirectoryPath,
  OwnerProfileStorageError,
  sanitizeSealedProfileStateWithReport,
  type SealedOwnerProfileStore,
  type SealedProfileCookie,
  type SealedProfileOrigin,
  type SealedProfileState,
} from "./SealedOwnerProfileStore.ts";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

type Launcher = Pick<BrowserType, "launch" | "launchPersistentContext">;

/** Playwright's in-process object behind a client one. A Playwright update may move what it holds. */
const implOf = <Impl>(client: Launcher) => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: { readonly toImpl?: (client: unknown) => Impl | undefined };
  };
  return connection?.toImpl?.(client);
};

// On Linux the headless shell dies on any WebAssembly trap unless V8 checks bounds itself.
// Chromium keeps only the last --disable-features, so this replaces Playwright's list with a longer one.
const wasmTrapArgs = async (chromium: Launcher) => {
  const defaults = await implOf<{
    defaultArgs?(options: object, isPersistent: boolean, userDataDir: string): Promise<string[]>;
  }>(chromium)?.defaultArgs?.({}, false, "");
  const disabled = defaults?.find((arg) => arg.startsWith("--disable-features="));
  return disabled ? { disabled, args: [`${disabled},WebAssemblyTrapHandler`] } : undefined;
};

// Full Chrome blocks unsolicited popups itself. Its headless shell only has
// --block-new-web-contents, which also breaks windows opened by real clicks.
// Keep named targets available for navigation and reusing existing windows.
const withPopupBlocking = async (context: BrowserContext, executablePath: string) => {
  if (!/(?:^|[/\\])chrome-headless-shell(?:\.exe)?$/i.test(executablePath)) return context;
  try {
    await context.addInitScript(`(() => {
      const open = window.open.bind(window);
      window.open = function (...args) {
        const target = args[1];
        if ((!target || String(target).toLowerCase() === "_blank") && !navigator.userActivation.isActive) return null;
        return open(...args);
      };
    })();`);
    return context;
  } catch (cause) {
    await context.close().catch(constVoid);
    throw cause;
  }
};

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_COOKIE_DEBOUNCE_MS = 1_000;
const MAX_LEGACY_TOTAL_ORIGINS = 64;

// Chromium treats an expired replacement as an exact deletion. Never use a
// broad clear here; two accounts can have the same name at different paths.
export const persistentProfilePort = (context: BrowserContext): BrowserProfilePort => ({
  batch: true,
  read: () => context.cookies(),
  apply: (remove, put) =>
    context.addCookies([...remove.map((cookie) => ({ ...cookie, value: "", expires: 1 })), ...put]),
});

interface SealedContextSession {
  readonly profileId: string;
  readonly flushCookies: (force?: boolean) => Promise<void>;
  readonly flushSnapshot: (force?: boolean) => Promise<void>;
  readonly scheduleCookiePersist: () => void;
  readonly markDiscarding: () => Promise<void>;
  readonly cancelTimer: () => void;
}

export interface StorageWarningDetails {
  readonly profileId: string;
  readonly code: string;
}

const captureContextCookies = async (
  context: BrowserContext,
): Promise<ReadonlyArray<SealedProfileCookie> | null> => {
  if (typeof context.cookies !== "function") return [];
  try {
    return (await context.cookies()) as ReadonlyArray<SealedProfileCookie>;
  } catch {
    return null;
  }
};

const captureContextStorageState = async (
  context: BrowserContext,
): Promise<{ readonly state: SealedProfileState; readonly degradedIndexedDb: boolean } | null> => {
  if (typeof context.storageState !== "function") {
    const cookies = await captureContextCookies(context);
    return cookies ? { state: { cookies, origins: [] }, degradedIndexedDb: false } : null;
  }
  try {
    return {
      state: (await context.storageState({ indexedDB: true })) as SealedProfileState,
      degradedIndexedDb: false,
    };
  } catch (error) {
    // If Chromium throws during IndexedDB collection, still preserve cookies and localStorage.
    if (/IndexedDB/i.test(String(error))) {
      try {
        return {
          state: (await context.storageState({ indexedDB: false })) as SealedProfileState,
          degradedIndexedDb: true,
        };
      } catch {
        return null;
      }
    }
    return null;
  }
};

/**
 * Gives a capture that could not read IndexedDB each origin's IndexedDB from
 * the last saved snapshot, so saving it does not erase that data.
 */
const withSavedIndexedDb = (
  state: SealedProfileState,
  saved: ReadonlyArray<SealedProfileOrigin>,
): SealedProfileState => {
  const kept = new Map(
    saved.flatMap((origin) =>
      origin.indexedDB?.length ? [[origin.origin, origin.indexedDB] as const] : [],
    ),
  );
  const origins = state.origins.map((origin) => {
    const indexedDB = kept.get(origin.origin);
    kept.delete(origin.origin);
    return indexedDB ? { ...origin, indexedDB } : origin;
  });
  for (const [origin, indexedDB] of kept) origins.push({ origin, localStorage: [], indexedDB });
  return { cookies: state.cookies, origins };
};

interface Options {
  readonly profilesDir: string;
  readonly peer?: Pick<BrowserPeer, "attach" | "update">;
  readonly browserImports?: Pick<MacBrowserImports, "attach" | "clear">;
  /** Authenticated encrypted-at-rest storage for persistent owner profiles. */
  readonly sealedProfiles?: SealedOwnerProfileStore;
  /** Debounce interval for persisting cookie/sign-out deltas during active browsing. */
  readonly persistDebounceMs?: number;
  /** Safe, sanitized storage warning hook (never receives cookie values or secrets). */
  readonly onStorageWarning?: (message: string, details: StorageWarningDetails) => void;
  /** The shared headless browser's executable, installing it on first use. */
  readonly executable: () => Promise<string>;
  /** Replaces a failed launch's error with the host setup it is missing, if any. */
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly onContextClose?: (context: BrowserContext) => void;
  /**
   * How long a headless persistent profile or the shared headless browser stays
   * open with zero pages/contexts before closing to reclaim memory. Defaults to
   * 5 minutes.
   */
  readonly idleTimeoutMs?: number;
}

const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

/**
 * The headless shell's identity as the Chrome it is built from: its user agent
 * without `HeadlessChrome`, and client hints whose brands agree with it. Sites
 * block a user agent that disagrees with `Sec-CH-UA`, so both change together.
 */
const chromeIdentity = (
  headlessUserAgent: string,
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release: string },
) => {
  const version = /HeadlessChrome\/((\d+)[\d.]*)/.exec(headlessUserAgent);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  // Chrome's GREASE brand and order for this major version, as the shell reports them.
  const brands = (names: (version: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ];
  return {
    // Chrome reduces its user agent to the major version.
    userAgent: headlessUserAgent.replace(version[0], `Chrome/${major}.0.0.0`),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? "Unknown",
      platformVersion: host.platform === "linux" ? host.release : "",
      architecture: host.arch.startsWith("arm") ? "arm" : "x86",
      bitness: host.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
};

/**
 * Presents a headless page as plain Chrome. Applies to the page, its frames,
 * and its workers; a popup gets its own call once it becomes a tab.
 */
export const presentAsChrome = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
) => {
  const { userAgent } = await cdp.send("Browser.getVersion");
  const identity = chromeIdentity(userAgent, { ...host, release: NodeOS.release() });
  if (identity) await cdp.send("Emulation.setUserAgentOverride", identity);
};

/** Persistent human profiles keep their storage; isolated agents share a browser, never a context. */
export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly idleTimeoutMs: number;
  private readonly persistDebounceMs: number;
  private readonly bindings = new WeakMap<BrowserContext, BrowserProfileBinding>();
  private readonly pairedProfiles = new WeakMap<BrowserContext, string>();
  private readonly sealedSessions = new WeakMap<BrowserContext, SealedContextSession>();
  /** Each sealed owner profile runs in its own isolated Browser process for crash isolation. */
  private readonly ownerBrowsers = new WeakMap<BrowserContext, Browser>();
  private readonly liveOwnerBrowsers = new Set<Browser>();
  /** Contexts closed on purpose; one with its own profile folder takes its Chrome along. */
  private readonly endedContexts = new WeakSet<BrowserContext>();
  private readonly emittedWarnings = new Set<string>();
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  /** Profile clears or idle closes in progress; a context for that key opens after close finishes. */
  private readonly clearing = new Map<string, Promise<void>>();
  private readonly contextIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sharedContexts = new Set<BrowserContext>();
  private pendingSharedContexts = 0;
  private browser: Promise<{ browser: Browser; executablePath: string }> | undefined;
  private browserIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private closing: Promise<void> | undefined;

  constructor(options: Options) {
    this.options = options;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.persistDebounceMs = options.persistDebounceMs ?? DEFAULT_COOKIE_DEBOUNCE_MS;
  }

  private warnOnce(profileId: string, code: string, message: string) {
    const key = `${profileId}\0${code}`;
    if (this.emittedWarnings.has(key)) return;
    this.emittedWarnings.add(key);
    this.options.onStorageWarning?.(message, { profileId, code });
  }

  private cancelContextIdle(key: string) {
    const timer = this.contextIdleTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.contextIdleTimers.delete(key);
    }
  }

  private cancelBrowserIdle() {
    if (this.browserIdleTimer !== undefined) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = undefined;
    }
  }

  private async closeOwnedContext(context: BrowserContext, flushBeforeClose: boolean) {
    this.endedContexts.add(context);
    const sealed = this.sealedSessions.get(context);
    if (sealed && flushBeforeClose) {
      await sealed.flushSnapshot(false).catch(constVoid);
    }
    await context.close().catch(constVoid);
    const dedicated = this.ownerBrowsers.get(context);
    if (dedicated) {
      this.ownerBrowsers.delete(context);
      this.liveOwnerBrowsers.delete(dedicated);
      await dedicated.close().catch(constVoid);
    }
  }

  private scheduleContextIdle(
    key: string,
    pending: Promise<BrowserContext>,
    context: BrowserContext,
  ) {
    this.cancelContextIdle(key);
    if (this.closing || this.idleTimeoutMs <= 0) return;
    if (this.contexts.get(key) !== pending) return;
    if (context.pages().length > 0) return;
    const timer = setTimeout(() => {
      this.contextIdleTimers.delete(key);
      if (this.closing || this.contexts.get(key) !== pending) return;
      if (context.pages().length > 0) return;
      this.contexts.delete(key);
      const closingContext = this.closeOwnedContext(context, true);
      const previous = this.clearing.get(key);
      const chained = previous
        ? previous.catch(constVoid).then(() => closingContext)
        : closingContext;
      this.clearing.set(key, chained);
      void chained.finally(() => {
        if (this.clearing.get(key) === chained) this.clearing.delete(key);
      });
    }, this.idleTimeoutMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
    this.contextIdleTimers.set(key, timer);
  }

  private scheduleBrowserIdle() {
    this.cancelBrowserIdle();
    if (this.closing || this.idleTimeoutMs <= 0) return;
    if (!this.browser || this.sharedContexts.size > 0 || this.pendingSharedContexts > 0) return;
    const launched = this.browser;
    const timer = setTimeout(() => {
      this.browserIdleTimer = undefined;
      if (
        this.closing ||
        this.browser !== launched ||
        this.sharedContexts.size > 0 ||
        this.pendingSharedContexts > 0
      )
        return;
      this.browser = undefined;
      void launched.then(({ browser }) => browser.close()).catch(constVoid);
    }, this.idleTimeoutMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
    this.browserIdleTimer = timer;
  }

  private trackSharedContext(context: BrowserContext) {
    this.cancelBrowserIdle();
    this.sharedContexts.add(context);
    context.on("close", () => {
      this.sharedContexts.delete(context);
      this.scheduleBrowserIdle();
    });
  }

  private async launchOptions() {
    const executablePath = await this.options.executable();
    const env = this.options.env ?? process.env;
    const platform = this.options.platform ?? HostProcess.Platform.defaultValue();
    const wasm = platform === "linux" ? await wasmTrapArgs(loadPlaywright().chromium) : undefined;
    return {
      executablePath,
      env,
      // People drive these tabs, so they must not announce automation (navigator.webdriver).
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
        ...(wasm?.args ?? []),
      ],
      // Without Chrome's own popup blocker, one page could fill every tab the server allows.
      ignoreDefaultArgs: [
        "--enable-automation",
        "--disable-popup-blocking",
        ...(wasm ? [wasm.disabled] : []),
      ],
      headless: true,
      // The server closes these contexts in its finalizer. Playwright's own signal
      // handlers would close pages first, indistinguishable from a user closing tabs.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled(env),
    };
  }

  private async launch<A>(options: { readonly executablePath: string }, start: () => Promise<A>) {
    try {
      return await start();
    } catch (cause) {
      throw (await this.options.diagnose?.(options.executablePath, cause)) ?? cause;
    }
  }

  private sharedBrowser() {
    this.cancelBrowserIdle();
    if (!this.browser) {
      const launched = this.launchOptions().then(async (options) => {
        const { chromium } = loadPlaywright();
        const browser = await this.launch(options, () => chromium.launch(options));
        browser.on("disconnected", () => {
          if (this.browser === launched) {
            this.cancelBrowserIdle();
            this.browser = undefined;
          }
        });
        return { browser, executablePath: options.executablePath };
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private attachSealedSession(
    profileId: string,
    context: BrowserContext,
    sealedProfiles: SealedOwnerProfileStore,
    initialState: SealedProfileState,
    initialSeq: number,
  ): SealedContextSession {
    let seq = initialSeq;
    let lastCookieDigest = sealedProfiles.cookieDigest(initialState.cookies);
    let lastFullDigest = sealedProfiles.stateDigest(initialState);
    let lastSavedOrigins = initialState.origins;
    let cookieDeltaPending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let discarding = false;
    let closed = false;
    let queue = Promise.resolve();

    const cancelTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const reportSaveError = (code: string, cause: unknown) => {
      const reason = cause instanceof OwnerProfileStorageError ? cause.code : code;
      this.warnOnce(
        profileId,
        reason,
        `Could not persist sealed owner browser profile state (${reason}).`,
      );
    };

    const runCookieSave = async (force: boolean) => {
      if (discarding || closed) return;
      const cookies = await captureContextCookies(context);
      if (!cookies || discarding || closed) {
        if (force) throw new Error("Cannot save browser profile changes.");
        return;
      }
      const nextCookieDigest = sealedProfiles.cookieDigest(cookies);
      if (!force && nextCookieDigest === lastCookieDigest) return;
      seq += 1;
      try {
        await sealedProfiles.saveCookies(profileId, cookies, seq);
        lastCookieDigest = nextCookieDigest;
        cookieDeltaPending = true;
      } catch (cause) {
        reportSaveError("cookie_save_failed", cause);
        throw cause;
      }
    };

    const runSnapshotSave = async (force: boolean) => {
      if (discarding || closed) return;
      const captured = await captureContextStorageState(context);
      if (!captured || discarding || closed) return;
      if (captured.degradedIndexedDb) {
        this.warnOnce(
          profileId,
          "indexeddb_collection_failed",
          "Could not read IndexedDB for an owner browser profile; saved cookies and localStorage and kept its last saved IndexedDB.",
        );
      }
      const state = captured.degradedIndexedDb
        ? withSavedIndexedDb(captured.state, lastSavedOrigins)
        : captured.state;
      const nextFullDigest = sealedProfiles.stateDigest(state);
      if (!force && !cookieDeltaPending && nextFullDigest === lastFullDigest) return;
      seq += 1;
      try {
        const result = await sealedProfiles.save(profileId, state, seq);
        lastFullDigest = nextFullDigest;
        lastSavedOrigins = state.origins;
        lastCookieDigest = sealedProfiles.cookieDigest(captured.state.cookies);
        cookieDeltaPending = false;
        if (result.omittedLossyIndexedDbCount > 0) {
          this.warnOnce(
            profileId,
            "lossy_indexeddb_omitted",
            "Omitted one or more IndexedDB databases containing non-serializable values (such as CryptoKey, Blob, Map, or Set) to avoid restoring corrupted data.",
          );
        }
        if (result.droppedIndexedDbCount > 0 || result.droppedLocalStorageOriginCount > 0) {
          this.warnOnce(
            profileId,
            "size_cap_degraded",
            "Owner browser profile exceeded storage limit; omitted largest site data so persistent cookies and sign-outs remain durable.",
          );
        }
      } catch (cause) {
        reportSaveError("snapshot_save_failed", cause);
        // Best-effort safety net: still persist persistent cookies/sign-outs even if full snapshot failed.
        try {
          seq += 1;
          await sealedProfiles.saveCookies(profileId, captured.state.cookies, seq);
          lastCookieDigest = sealedProfiles.cookieDigest(captured.state.cookies);
          cookieDeltaPending = true;
        } catch (cookieCause) {
          reportSaveError("cookie_save_failed", cookieCause);
        }
        throw cause;
      }
    };

    const flushCookies = (force = false) => {
      cancelTimer();
      if (discarding || closed) return queue;
      const next = queue.catch(constVoid).then(() => runCookieSave(force));
      queue = next;
      return next;
    };

    const flushSnapshot = (force = false) => {
      cancelTimer();
      if (discarding || closed) return queue;
      const next = queue.catch(constVoid).then(() => runSnapshotSave(force));
      queue = next;
      return next;
    };

    const scheduleCookiePersist = () => {
      if (discarding || closed || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void flushCookies(false).catch(constVoid);
      }, this.persistDebounceMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
    };

    const markDiscarding = async () => {
      discarding = true;
      cancelTimer();
      await queue.catch(constVoid);
    };

    // Hot path: only check cheap cookie deltas on debounced responses; never run full storageState on fetch.
    context.on("response", (response) => {
      const type = response.request().resourceType();
      if (
        type === "document" ||
        type === "fetch" ||
        type === "xhr" ||
        "set-cookie" in response.headers()
      ) {
        scheduleCookiePersist();
      }
    });
    context.on("page", (page) => {
      page.once("close", () => {
        if (discarding || closed) return;
        // Full snapshot on orderly last-page close; cheap cookie check while other tabs remain open.
        if (context.pages().length === 0) void flushSnapshot(false).catch(constVoid);
        else scheduleCookiePersist();
      });
    });
    context.on("close", () => {
      closed = true;
      cancelTimer();
    });

    const session: SealedContextSession = {
      profileId,
      flushCookies,
      flushSnapshot,
      scheduleCookiePersist,
      markDiscarding,
      cancelTimer,
    };
    this.sealedSessions.set(context, session);
    return session;
  }

  private async migrateLegacyProfile(
    profileId: string,
    legacyDir: string,
    sealedProfiles: SealedOwnerProfileStore,
    contextOptions: {
      readonly viewport: { readonly width: number; readonly height: number };
      readonly deviceScaleFactor: number;
    },
  ): Promise<{ readonly state: SealedProfileState; readonly seq: number }> {
    const entries = await NodeFSP.readdir(legacyDir);
    if (entries.length === 0) {
      const empty: SealedProfileState = { cookies: [], origins: [] };
      await sealedProfiles.save(profileId, empty, 1);
      await sealedProfiles.removeLegacyDirectory(profileId);
      return { state: empty, seq: 1 };
    }
    const discovery = await discoverLegacyProfileOrigins(legacyDir);
    const options = await this.launchOptions();
    const { chromium } = loadPlaywright();
    const legacyContext = await this.launch(options, () =>
      chromium.launchPersistentContext(legacyDir, { ...options, ...contextOptions }),
    );
    let exported: SealedProfileState;
    let omittedLossyCount = 0;
    let degradedIndexedDb = false;
    let cookieOriginCapHit = false;
    try {
      const candidateOrigins = new Set<string>(discovery.origins);
      const legacyCookies = await legacyContext.cookies().catch(() => []);
      for (const cookie of legacyCookies) {
        const host = cookie.domain.replace(/^\./, "");
        if (!host) continue;
        try {
          const origin = new URL(`${cookie.secure ? "https" : "http"}://${host}`).origin;
          if (!candidateOrigins.has(origin)) {
            if (candidateOrigins.size >= MAX_LEGACY_TOTAL_ORIGINS) {
              cookieOriginCapHit = true;
              break;
            }
            candidateOrigins.add(origin);
          }
        } catch {
          // Ignore malformed cookie domains.
        }
      }
      if (candidateOrigins.size > 0) {
        const page = await legacyContext.newPage();
        try {
          await page.route("**/*", (route) =>
            route
              .fulfill({ status: 200, contentType: "text/html", body: "<html></html>" })
              .catch(constVoid),
          );
          for (const origin of candidateOrigins) {
            await page
              .goto(origin, { waitUntil: "domcontentloaded", timeout: 3_000 })
              .catch(constVoid);
          }
        } finally {
          await page.close().catch(constVoid);
        }
      }
      const captured = await captureContextStorageState(legacyContext);
      if (!captured) {
        throw new Error("Could not export legacy browser profile state.");
      }
      degradedIndexedDb = captured.degradedIndexedDb;
      const sanitized = sanitizeSealedProfileStateWithReport(captured.state);
      exported = sanitized.state;
      omittedLossyCount = sanitized.omittedLossyIndexedDbCount;
    } finally {
      await legacyContext.close().catch(constVoid);
    }
    const saveReport = await sealedProfiles.save(profileId, exported, 1);
    const incomplete =
      discovery.incomplete ||
      cookieOriginCapHit ||
      degradedIndexedDb ||
      omittedLossyCount > 0 ||
      saveReport.omittedLossyIndexedDbCount > 0 ||
      saveReport.droppedIndexedDbCount > 0 ||
      saveReport.droppedLocalStorageOriginCount > 0;
    if (this.options.browserImports) {
      // Retain the pre-upgrade Mac agent profile. It may hold state Chromium
      // cannot export, and receives none of the newly imported sign-ins.
      await sealedProfiles.quarantineLegacyDirectory(profileId);
    } else if (incomplete) {
      // Never delete a legacy profile whose migration may have skipped compacted or oversized data.
      await sealedProfiles.quarantineLegacyDirectory(profileId);
      this.warnOnce(
        profileId,
        "legacy_migration_quarantined",
        "Legacy owner browser profile had compacted, non-serializable, or oversized site data; preserved a private 0700 backup until Clear Profile is run.",
      );
    } else {
      await sealedProfiles.removeLegacyDirectory(profileId);
    }
    return { state: exported, seq: 1 };
  }

  async refreshProfile(context: BrowserContext) {
    await this.bindings.get(context)?.refresh?.();
  }

  /** Whether the Chrome of a context is gone without anyone here having closed it. */
  browserDied(context: BrowserContext) {
    return (
      !this.closing &&
      !this.endedContexts.has(context) &&
      context.browser()?.isConnected() === false
    );
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    this.cancelContextIdle(key);
    const cached = this.contexts.get(key);
    if (cached) {
      return cached.then(async (context) => {
        await this.refreshProfile(context);
        this.scheduleContextIdle(key, cached, context);
        return context;
      });
    }
    const cleared = this.clearing.get(key)?.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => this.createContext(profileId, isolationKey))
      .then(async (context) => {
        context.on("close", () => {
          this.cancelContextIdle(key);
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          const dedicated = this.ownerBrowsers.get(context);
          if (dedicated) {
            this.ownerBrowsers.delete(context);
            this.liveOwnerBrowsers.delete(dedicated);
            void dedicated.close().catch(constVoid);
          }
          this.options.onContextClose?.(context);
        });
        context.on("page", (page) => {
          this.cancelContextIdle(key);
          page.once("close", () => {
            this.scheduleContextIdle(key, pending, context);
          });
        });
        for (const page of context.pages()) await page.close().catch(constVoid);
        if (this.closing) {
          await this.sealedSessions.get(context)?.markDiscarding();
          await this.closeOwnedContext(context, false);
          throw new Error("The preview browser is closed.");
        }
        this.scheduleContextIdle(key, pending, context);
        return context;
      });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      this.cancelContextIdle(key);
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || !isPersistentOwnerProfileId(profileId)) {
      this.cancelBrowserIdle();
      this.pendingSharedContexts += 1;
      try {
        const { browser, executablePath } = await this.sharedBrowser();
        const context = await withPopupBlocking(
          await browser.newContext(contextOptions),
          executablePath,
        );
        this.trackSharedContext(context);
        return context;
      } finally {
        this.pendingSharedContexts = Math.max(0, this.pendingSharedContexts - 1);
        this.scheduleBrowserIdle();
      }
    }

    const sealedProfiles = this.options.sealedProfiles;
    if (sealedProfiles) {
      const loaded = await sealedProfiles.load(profileId);
      let restoredState = loaded.state;
      let restoredSeq = loaded.seq;
      if (!loaded.sealedExists && loaded.legacyExists) {
        const migrated = await this.migrateLegacyProfile(
          profileId,
          loaded.legacyDirectory,
          sealedProfiles,
          contextOptions,
        );
        restoredState = migrated.state;
        restoredSeq = migrated.seq;
      } else if (loaded.sealedExists && loaded.legacyExists) {
        // Sealed profile authenticated cleanly; quarantine or clean up leftover legacy directory.
        const discovery = await discoverLegacyProfileOrigins(loaded.legacyDirectory);
        if (this.options.browserImports || discovery.incomplete) {
          await sealedProfiles.quarantineLegacyDirectory(profileId);
          this.warnOnce(
            profileId,
            "legacy_migration_quarantined",
            "Preserved the original browser profile in a private backup until Clear Profile is run.",
          );
        } else {
          await sealedProfiles.removeLegacyDirectory(profileId);
        }
      }

      const hasState = restoredState.cookies.length > 0 || restoredState.origins.length > 0;
      const options = await this.launchOptions();
      const { chromium } = loadPlaywright();
      const dedicatedBrowser = await this.launch(options, () => chromium.launch(options));
      this.liveOwnerBrowsers.add(dedicatedBrowser);
      dedicatedBrowser.on("disconnected", () => {
        this.liveOwnerBrowsers.delete(dedicatedBrowser);
      });
      let context: BrowserContext;
      try {
        const newContextOptions: NonNullable<Parameters<Browser["newContext"]>[0]> = hasState
          ? {
              ...contextOptions,
              storageState: {
                cookies: restoredState.cookies.map((cookie) => ({ ...cookie })),
                origins: restoredState.origins.map((origin) => ({
                  ...origin,
                  localStorage: origin.localStorage.map((entry) => ({ ...entry })),
                })),
              },
            }
          : contextOptions;
        context = await withPopupBlocking(
          await dedicatedBrowser.newContext(newContextOptions),
          options.executablePath,
        );
      } catch (cause) {
        this.liveOwnerBrowsers.delete(dedicatedBrowser);
        await dedicatedBrowser.close().catch(constVoid);
        throw cause;
      }
      this.ownerBrowsers.set(context, dedicatedBrowser);

      const sealedSession = this.attachSealedSession(
        profileId,
        context,
        sealedProfiles,
        restoredState,
        restoredSeq,
      );
      const { peer, browserImports } = this.options;
      if (peer || browserImports) {
        try {
          const basePort = persistentProfilePort(context);
          let dirty = false;
          const flush = async () => {
            await sealedSession.flushCookies(true);
            dirty = false;
          };
          const port: BrowserProfilePort = {
            ...basePort,
            flush,
            read: async () => {
              if (dirty) await flush();
              return basePort.read();
            },
            apply: async (remove, put) => {
              await basePort.apply(remove, put);
              dirty = true;
            },
          };
          const binding = peer
            ? peer.attach(profileId, port)
            : browserImports!.attach(profileId, port, () =>
                this.warnOnce(
                  profileId,
                  "browser_import_failed",
                  "Some imported sign-ins could not be applied to the agent browser. SSHCode will try again on the next navigation.",
                ),
              );
          this.trackBinding(context, profileId, binding);
          if (peer) {
            context.on("response", (response) => {
              const type = response.request().resourceType();
              if (
                type === "document" ||
                type === "fetch" ||
                type === "xhr" ||
                "set-cookie" in response.headers()
              )
                binding.changed();
            });
            context.on("page", (page) => page.once("close", binding.changed));
          }
          await binding.ready;
        } catch (cause) {
          await sealedSession.markDiscarding();
          await this.closeOwnedContext(context, false);
          throw cause;
        }
      }
      return context;
    }

    // Never silently downgrade a paired owner profile to Chromium's unsealed persistent profile storage.
    if (this.options.peer || this.options.browserImports) {
      throw new Error("Paired owner browser profiles require sealed profile storage.");
    }

    const directory = this.profileDirectory(profileId);
    const options = await this.launchOptions();
    const { chromium } = loadPlaywright();
    await NodeFSP.mkdir(directory, { recursive: true });
    const context = await this.launch(options, () =>
      chromium.launchPersistentContext(directory, { ...options, ...contextOptions }),
    );
    return withPopupBlocking(context, options.executablePath);
  }

  private trackBinding(context: BrowserContext, profileId: string, binding: BrowserProfileBinding) {
    this.pairedProfiles.set(context, profileId);
    this.bindings.set(context, binding);
    context.on("close", () => {
      this.pairedProfiles.delete(context);
      this.bindings.delete(context);
      binding.close();
    });
  }

  private profileDirectory(profileId: string) {
    return legacyProfileDirectoryPath(this.options.profilesDir, profileId);
  }

  /** A throwaway page in the shared browser, for work that must not touch a tab's own storage. */
  async scratchPage() {
    if (this.closing) throw new Error("The preview browser is closed.");
    this.cancelBrowserIdle();
    this.pendingSharedContexts += 1;
    try {
      const { browser, executablePath } = await this.sharedBrowser();
      const context = await withPopupBlocking(await browser.newContext(), executablePath);
      this.trackSharedContext(context);
      try {
        const page = await context.newPage();
        page.once("close", () => void context.close().catch(constVoid));
        return page;
      } catch (cause) {
        await context.close().catch(constVoid);
        throw cause;
      }
    } finally {
      this.pendingSharedContexts = Math.max(0, this.pendingSharedContexts - 1);
      this.scheduleBrowserIdle();
    }
  }

  /**
   * Drives a page the desktop app renders, through the CDP endpoint its relay
   * serves. The page keeps the desktop's storage, size, and window.
   */
  async connectDesktopPage(endpoint: string) {
    const { chromium } = loadPlaywright();
    // The desktop app and the server it launched share a disk, so a page takes a file by path.
    // Without this Playwright sends its bytes, and refuses 50 MB and more.
    const browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (!page) {
      await browser.close().catch(constVoid);
      throw new Error("The desktop tab has no page.");
    }
    return { browser, page };
  }

  /** The tab menu can clear an open profile independently of Settings. */
  async clearedCookies(context: BrowserContext) {
    const sealed = this.sealedSessions.get(context);
    const profile = this.pairedProfiles.get(context);
    let flushError: unknown;
    if (sealed) {
      try {
        await sealed.flushCookies(true);
      } catch (cause) {
        flushError = cause;
      }
    }
    if (profile) {
      await this.options.peer?.update(profile, null);
      await this.options.browserImports?.clear(profile);
    }
    if (flushError !== undefined) throw flushError;
  }

  /** Closes a human profile's persistent context, ending its tabs, then deletes its storage. */
  async clearProfile(profileId: string) {
    if (!isPersistentOwnerProfileId(profileId)) return;
    const key = JSON.stringify([profileId, null]);
    this.cancelContextIdle(key);
    const previous = this.clearing.get(key);
    // Taken now: a context asked for from here on waits for this clear, which must not wait for it.
    const pending = this.contexts.get(key);
    this.contexts.delete(key);
    const clearing = (async () => {
      if (previous) await previous.catch(constVoid);
      if (pending) {
        const context = await pending.catch(() => undefined);
        if (context) {
          await this.sealedSessions.get(context)?.markDiscarding();
          await this.closeOwnedContext(context, false);
        }
      }
      let clearError: unknown;
      try {
        if (this.options.sealedProfiles) {
          await this.options.sealedProfiles.clear(profileId);
        } else {
          await NodeFSP.rm(this.profileDirectory(profileId), { recursive: true, force: true });
        }
      } catch (cause) {
        clearError = cause;
      }
      await this.options.peer?.update(profileId, null);
      await this.options.browserImports?.clear(profileId);
      if (clearError !== undefined) throw clearError;
    })();
    this.clearing.set(key, clearing);
    try {
      await clearing;
    } finally {
      if (this.clearing.get(key) === clearing) this.clearing.delete(key);
    }
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    this.cancelBrowserIdle();
    for (const timer of this.contextIdleTimers.values()) clearTimeout(timer);
    this.contextIdleTimers.clear();
    await Promise.allSettled(
      [...this.contexts.values()].map(async (pending) => {
        const context = await pending;
        await this.closeOwnedContext(context, true);
      }),
    );
    await Promise.allSettled(this.clearing.values());
    const shared = await this.browser?.catch(() => undefined);
    await shared?.browser.close().catch(constVoid);
    await Promise.allSettled([...this.liveOwnerBrowsers].map((owner) => owner.close()));
    this.liveOwnerBrowsers.clear();
    this.options.sealedProfiles?.dispose();
    this.contexts.clear();
    this.sharedContexts.clear();
  }
}
