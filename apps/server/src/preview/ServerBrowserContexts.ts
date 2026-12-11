// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Owns Playwright resources outside the Effect runtime.
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, CDPSession } from "playwright-core";

import { sandboxDisabled } from "./PreviewBrowserHost.ts";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

interface Options {
  readonly profilesDir: string;
  /** The shared headless browser's executable, installing it on first use. */
  readonly executable: () => Promise<string>;
  /** Replaces a failed launch's error with the host setup it is missing, if any. */
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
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
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  /** Profile clears or idle closes in progress; a context for that key opens after close finishes. */
  private readonly clearing = new Map<string, Promise<void>>();
  private readonly contextIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sharedContexts = new Set<BrowserContext>();
  private pendingSharedContexts = 0;
  private browser: Promise<Browser> | undefined;
  private browserIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private closing: Promise<void> | undefined;

  constructor(options: Options) {
    this.options = options;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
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
      const closingContext = context.close().catch(constVoid);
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
      void launched.then((browser) => browser.close()).catch(constVoid);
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
    return {
      executablePath,
      env,
      // People drive these tabs, so they must not announce automation (navigator.webdriver).
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
      headless: true,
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
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    this.cancelContextIdle(key);
    const cached = this.contexts.get(key);
    if (cached) {
      void cached
        .then((context) => this.scheduleContextIdle(key, cached, context))
        .catch(constVoid);
      return cached;
    }
    const cleared = this.clearing.get(key)?.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => this.createContext(profileId, isolationKey))
      .then(async (context) => {
        context.on("close", () => {
          this.cancelContextIdle(key);
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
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
          await context.close().catch(constVoid);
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
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      this.cancelBrowserIdle();
      this.pendingSharedContexts += 1;
      try {
        const browser = await this.sharedBrowser();
        const context = await browser.newContext(contextOptions);
        this.trackSharedContext(context);
        return context;
      } finally {
        this.pendingSharedContexts = Math.max(0, this.pendingSharedContexts - 1);
        this.scheduleBrowserIdle();
      }
    }
    const directory = this.profileDirectory(profileId);
    const options = await this.launchOptions();
    const { chromium } = loadPlaywright();
    await NodeFSP.mkdir(directory, { recursive: true });
    return this.launch(options, () =>
      chromium.launchPersistentContext(directory, { ...options, ...contextOptions }),
    );
  }

  private profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  /** A throwaway page in the shared browser, for work that must not touch a tab's own storage. */
  async scratchPage() {
    if (this.closing) throw new Error("The preview browser is closed.");
    this.cancelBrowserIdle();
    this.pendingSharedContexts += 1;
    try {
      const context = await (await this.sharedBrowser()).newContext();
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
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (!page) {
      await browser.close().catch(constVoid);
      throw new Error("The desktop tab has no page.");
    }
    return { browser, page };
  }

  /** Closes a human profile's persistent context, ending its tabs, then deletes its storage. */
  async clearProfile(profileId: string) {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = JSON.stringify([profileId, null]);
    this.cancelContextIdle(key);
    const previous = this.clearing.get(key);
    const clearing = (async () => {
      if (previous) await previous.catch(constVoid);
      const pending = this.contexts.get(key);
      if (pending) {
        this.contexts.delete(key);
        const context = await pending.catch(() => undefined);
        await context?.close();
      }
      await NodeFSP.rm(this.profileDirectory(profileId), { recursive: true, force: true });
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
      [...this.contexts.values()].map(async (pending) => (await pending).close()),
    );
    await Promise.allSettled(this.clearing.values());
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(constVoid);
    this.contexts.clear();
    this.sharedContexts.clear();
  }
}
