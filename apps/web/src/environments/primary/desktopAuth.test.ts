import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import { __resetDesktopPrimaryAuthForTests, readDesktopPrimaryBearerToken } from "./desktopAuth";

describe("desktop primary auth", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    });
  });

  afterEach(() => {
    __resetDesktopPrimaryAuthForTests();
    Reflect.deleteProperty(globalThis, "window");
  });

  it("shares one main-process request between concurrent renderer requests", async () => {
    const getLocalEnvironmentBearerToken = vi.fn().mockResolvedValue("desktop-bearer-token");
    window.desktopBridge = {
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;

    await expect(
      Promise.all([readDesktopPrimaryBearerToken(), readDesktopPrimaryBearerToken()]),
    ).resolves.toEqual(["desktop-bearer-token", "desktop-bearer-token"]);
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(1);
  });

  // Review 1 finding 3: after a backend-only restart the main process exchanges a new token
  // (the owner session lives in the backend's memory); the renderer must not keep the old one.
  it("picks up the token the main process holds now", async () => {
    const getLocalEnvironmentBearerToken = vi
      .fn()
      .mockResolvedValueOnce("before-restart")
      .mockResolvedValueOnce("after-restart");
    window.desktopBridge = {
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("before-restart");
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("after-restart");
  });

  it("does not require desktop auth in a browser", async () => {
    await expect(readDesktopPrimaryBearerToken()).resolves.toBeNull();
  });
});
