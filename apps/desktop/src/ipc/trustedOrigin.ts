export const DESKTOP_APPLICATION_ORIGIN_URLS = ["t3code://app/", "t3code-dev://app/"] as const;

const DESKTOP_APPLICATION_SCHEMES = new Set(["t3code:", "t3code-dev:"]);

/**
 * Checks whether `candidateUrl` matches the exact scheme, hostname, and port of
 * `expectedOriginUrl`, with a non-empty hostname and no embedded userinfo.
 *
 * WHATWG `URL.origin` returns `"null"` for non-special custom schemes such as
 * `t3code:`, `t3code-dev:`, `file:`, `data:`, and `javascript:`, so comparing
 * `.origin` directly falsely treats custom-scheme URLs as same-origin with each
 * other and with opaque URLs.
 */
export function isTrustedDesktopOriginUrl(input: {
  readonly expectedOriginUrl: string;
  readonly candidateUrl: unknown;
}): boolean {
  if (typeof input.candidateUrl !== "string" || input.candidateUrl.length === 0) {
    return false;
  }

  try {
    const expected = new URL(input.expectedOriginUrl);
    const candidate = new URL(input.candidateUrl);
    if (
      expected.hostname.length === 0 ||
      candidate.hostname.length === 0 ||
      expected.username.length > 0 ||
      expected.password.length > 0 ||
      candidate.username.length > 0 ||
      candidate.password.length > 0
    ) {
      return false;
    }

    return (
      expected.protocol === candidate.protocol &&
      expected.hostname.toLowerCase() === candidate.hostname.toLowerCase() &&
      expected.port === candidate.port
    );
  } catch {
    return false;
  }
}

/** True only for the production (`t3code://app/`) or development (`t3code-dev://app/`) origins. */
export function isDesktopApplicationUrl(candidateUrl: unknown): boolean {
  return DESKTOP_APPLICATION_ORIGIN_URLS.some((expectedOriginUrl) =>
    isTrustedDesktopOriginUrl({ expectedOriginUrl, candidateUrl }),
  );
}

/** True when a URL targets one of the internal desktop application schemes. */
export function isDesktopApplicationSchemeUrl(candidateUrl: unknown): boolean {
  if (typeof candidateUrl !== "string" || candidateUrl.length === 0) {
    return false;
  }
  try {
    return DESKTOP_APPLICATION_SCHEMES.has(new URL(candidateUrl).protocol);
  } catch {
    return false;
  }
}

export interface TrustedMainFrameSenderFrame {
  readonly url?: unknown;
  readonly isDestroyed?: () => boolean;
}

export interface TrustedMainFrameEvent {
  readonly sender: { readonly id: number };
  readonly senderFrame?: unknown;
}

export interface TrustedMainFrameWindow {
  readonly isDestroyed?: () => boolean;
  readonly webContents: {
    readonly id: number;
    readonly mainFrame?: unknown;
    readonly isDestroyed?: () => boolean;
    readonly getURL?: () => string;
    readonly isLoadingMainFrame?: () => boolean;
  };
}

function readSenderFrameUrl(frame: unknown): string | null {
  if (typeof frame !== "object" || frame === null) {
    return null;
  }
  const candidate = frame as TrustedMainFrameSenderFrame;
  if (typeof candidate.isDestroyed === "function" && candidate.isDestroyed()) {
    return null;
  }
  return typeof candidate.url === "string" ? candidate.url : null;
}

/**
 * Verifies that an IPC event came from the live main frame of `window` at a
 * trusted desktop application origin.
 *
 * When `allowedOriginUrl` is supplied, the frame URL must match that exact
 * origin (separating production `t3code://app/` from development
 * `t3code-dev://app/`). Otherwise it must match one of the desktop application
 * origins.
 */
export function isTrustedMainFrameSender(input: {
  readonly event: TrustedMainFrameEvent | undefined;
  readonly window: TrustedMainFrameWindow | null | undefined;
  readonly allowedOriginUrl?: string | undefined;
}): boolean {
  const { event, window, allowedOriginUrl } = input;
  if (event === undefined || window === null || window === undefined) {
    return false;
  }
  if (typeof window.isDestroyed === "function" && window.isDestroyed()) {
    return false;
  }
  if (typeof window.webContents.isDestroyed === "function" && window.webContents.isDestroyed()) {
    return false;
  }
  if (
    event.sender !== window.webContents ||
    event.senderFrame == null ||
    window.webContents.mainFrame == null ||
    event.senderFrame !== window.webContents.mainFrame
  ) {
    return false;
  }

  const matchesAllowedOrigin = (candidateUrl: unknown): boolean =>
    allowedOriginUrl !== undefined
      ? isTrustedDesktopOriginUrl({ expectedOriginUrl: allowedOriginUrl, candidateUrl })
      : isDesktopApplicationUrl(candidateUrl);

  const frameUrl = readSenderFrameUrl(event.senderFrame);
  if (frameUrl === null) {
    return false;
  }

  if (frameUrl.length > 0) {
    return matchesAllowedOrigin(frameUrl);
  }

  // During a brand-new window's initial load, preload scripts execute
  // synchronously (e.g. TAKE_LEGACY_LOCAL_STORAGE_CHANNEL) before Chromium
  // delivers DidCommitNavigation to main, leaving `senderFrame.url === ""`
  // while `webContents.isLoadingMainFrame()` is true and `webContents.getURL()`
  // already reflects the pending application URL. Once any URL commits,
  // `frameUrl` is non-empty and this path is never entered.
  try {
    return (
      typeof window.webContents.isLoadingMainFrame === "function" &&
      window.webContents.isLoadingMainFrame() === true &&
      typeof window.webContents.getURL === "function" &&
      matchesAllowedOrigin(window.webContents.getURL())
    );
  } catch {
    return false;
  }
}

/**
 * Decides whether `preload.ts` may expose privileged desktop and auth bridges.
 *
 * In a real Chromium renderer (`hasWindow === true`), exposure is restricted to
 * an isolated top-level main frame loaded from a desktop application origin.
 * The offline bundle verifier executes the bundle in a bare Node VM without a
 * `window` global, where `contextIsolated === true` and `isMainFrame !== false`
 * still hold.
 */
export function shouldExposeDesktopPreloadApi(input: {
  readonly contextIsolated: boolean | undefined;
  readonly isMainFrame: boolean | undefined;
  readonly hasWindow: boolean;
  readonly isTopWindow?: boolean | undefined;
  readonly locationHref?: string | undefined;
}): boolean {
  if (input.contextIsolated !== true || input.isMainFrame === false) {
    return false;
  }
  if (!input.hasWindow) {
    return true;
  }
  return input.isTopWindow === true && isDesktopApplicationUrl(input.locationHref);
}

/**
 * Decides whether `mac-permission-preload.ts` may bind its panel actions.
 */
export function shouldBindMacPermissionPreload(input: {
  readonly contextIsolated: boolean | undefined;
  readonly isMainFrame: boolean | undefined;
  readonly isTopWindow: boolean;
  readonly locationHref: string | undefined;
}): boolean {
  return (
    input.contextIsolated === true &&
    input.isMainFrame !== false &&
    input.isTopWindow &&
    typeof input.locationHref === "string" &&
    input.locationHref.startsWith("data:text/html")
  );
}
