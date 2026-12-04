import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { isLocalEnvironmentDisabled } from "./localEnvironment";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isLocalEnvironmentDisabled", () => {
  it("caches the sync IPC result per bridge reader across repeated calls", () => {
    const getLocalEnvironmentEnabled = vi.fn(() => true);
    vi.stubGlobal("window", {
      desktopBridge: { getLocalEnvironmentEnabled },
    });

    for (let i = 0; i < 20; i += 1) {
      expect(isLocalEnvironmentDisabled()).toBe(false);
    }
    expect(getLocalEnvironmentEnabled).toHaveBeenCalledTimes(1);

    const disabledReader = vi.fn(() => false);
    vi.stubGlobal("window", {
      desktopBridge: { getLocalEnvironmentEnabled: disabledReader },
    });

    expect(isLocalEnvironmentDisabled()).toBe(true);
    expect(isLocalEnvironmentDisabled()).toBe(true);
    expect(disabledReader).toHaveBeenCalledTimes(1);
  });

  it("returns false when desktopBridge or getLocalEnvironmentEnabled is absent", () => {
    vi.stubGlobal("window", {});
    expect(isLocalEnvironmentDisabled()).toBe(false);

    vi.stubGlobal("window", { desktopBridge: {} });
    expect(isLocalEnvironmentDisabled()).toBe(false);
  });
});
