let desktopBearerTokenPromise: Promise<string> | null = null;

/**
 * The desktop primary backend's bearer token, from Electron's main process.
 * Only a request in flight is shared: the main process keeps the token and
 * replaces it when the backend restarts (the owner session lives in that
 * backend process), so the renderer never pins an old one.
 */
export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return Promise.resolve(null);
  }

  desktopBearerTokenPromise ??= bridge.getLocalEnvironmentBearerToken().finally(() => {
    desktopBearerTokenPromise = null;
  });
  return desktopBearerTokenPromise;
}

export function __resetDesktopPrimaryAuthForTests(): void {
  desktopBearerTokenPromise = null;
}
