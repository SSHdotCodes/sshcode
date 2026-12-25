// @vitest-environment jsdom
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { pendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ClerkProvider, useAuth } from "@clerk/expo";

import { clearEncryptedFileCache } from "../../lib/environmentFileCache";
import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  CloudAuthProvider,
  activateCloudRelayAccount,
  createDeviceOnlyClerkTokenCache,
  deactivateCloudRelayAccount,
} from "./CloudAuthProvider";
import { resolveCloudPublicConfig } from "./publicConfig";
import {
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn((props: { readonly children: ReactNode }) => props.children),
  useAuth: vi.fn(() => ({
    getToken: vi.fn(async () => "clerk-token"),
    isLoaded: true,
    isSignedIn: false,
    userId: null,
  })),
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));

vi.mock("../../lib/environmentFileCache", () => ({
  clearEncryptedFileCache: vi.fn(async () => undefined),
}));

vi.mock("../../lib/protectedData", () => ({
  whenProtectedDataAvailable: vi.fn(async () => undefined),
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(async () => ({ _tag: "Success", value: undefined })),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: vi.fn(() => vi.fn(async () => ({ _tag: "Success", value: undefined }))),
}));

vi.mock("./ClerkLoadRetry", () => ({ ClerkLoadRetry: () => null }));
vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: {} }));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));

afterEach(() => {
  pendingRemoteLinkInviteStore.clear();
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });

  it("activates the relay session on launch without waiting for composer draft restoration", async () => {
    vi.mocked(resolveCloudPublicConfig).mockReturnValue({
      clerk: { publishableKey: "pk_test_123" },
      relay: { url: "https://relay.example.test" },
    } as ReturnType<typeof resolveCloudPublicConfig>);
    vi.mocked(useAuth).mockReturnValue({
      getToken: vi.fn(async () => "clerk-token"),
      isLoaded: true,
      isSignedIn: true,
      userId: "account-1",
    } as unknown as ReturnType<typeof useAuth>);
    vi.mocked(getComposerCloudAccountId).mockResolvedValue("account-1");
    const restoreDrafts = Promise.withResolvers<void>();
    vi.mocked(restoreCloudComposerDrafts).mockReturnValue(restoreDrafts.promise);

    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    let root: Root | null = null;
    try {
      await act(async () => {
        root = createRoot(container);
        root.render(createElement(CloudAuthProvider, null, null));
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");
      expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
      expect(vi.mocked(ClerkProvider)).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenCache: expect.objectContaining({
            getToken: expect.any(Function),
            saveToken: expect.any(Function),
            clearToken: expect.any(Function),
          }),
        }),
        undefined,
      );

      restoreDrafts.resolve();
      await act(async () => {
        await restoreDrafts.promise;
      });
    } finally {
      await act(async () => {
        root?.unmount();
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("pins Clerk token cache entries to AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY without deleting on locked reads", async () => {
    const items = new Map<string, string>();
    const deleteItemAsync = vi.fn(async (key: string) => {
      items.delete(key);
    });
    const setItemAsync = vi.fn(async (key: string, value: string) => {
      items.set(key, value);
    });
    const getItemAsync = vi.fn(async (key: string) => items.get(key) ?? null);
    const cache = createDeviceOnlyClerkTokenCache({
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
      getItemAsync,
      setItemAsync,
      deleteItemAsync,
    });

    await cache.saveToken("clerk_jwt", "synthetic-session-token");
    expect(setItemAsync).toHaveBeenCalledWith("clerk_jwt", "synthetic-session-token", {
      keychainAccessible: 4,
    });
    expect(await cache.getToken("clerk_jwt")).toBe("synthetic-session-token");
    expect(getItemAsync).toHaveBeenCalledWith("clerk_jwt", { keychainAccessible: 4 });

    getItemAsync
      .mockRejectedValueOnce(new Error("Protected data unavailable"))
      .mockRejectedValueOnce(new Error("Protected data unavailable"));
    expect(await cache.getToken("clerk_jwt")).toBeNull();
    expect(deleteItemAsync).not.toHaveBeenCalled();

    await cache.clearToken?.("clerk_jwt");
    expect(deleteItemAsync).toHaveBeenCalledWith("clerk_jwt", { keychainAccessible: 4 });
  });

  it("reads the sign-in again after the phone's first unlock instead of signing the user out", async () => {
    const unlocked = Promise.withResolvers<void>();
    vi.mocked(whenProtectedDataAvailable).mockReturnValueOnce(unlocked.promise);
    const getItemAsync = vi
      .fn(async () => "synthetic-session-token" as string | null)
      .mockRejectedValueOnce(new Error("Protected data unavailable"));
    const cache = createDeviceOnlyClerkTokenCache({
      getItemAsync,
      setItemAsync: async () => undefined,
      deleteItemAsync: async () => undefined,
    });

    const token = cache.getToken("clerk_jwt");
    unlocked.resolve();
    expect(await token).toBe("synthetic-session-token");
    expect(getItemAsync).toHaveBeenCalledTimes(2);
  });

  it("preserves cold-start direct/Tailscale link invites when cloud config is absent or user is signed out", async () => {
    pendingRemoteLinkInviteStore.receiveDeepLink(
      "sshcode://link/peer.example.ts.net#v=1&s=SYNTHETICINVITE123",
    );
    expect(pendingRemoteLinkInviteStore.get()).not.toBeNull();

    // Direct/Tailscale mount with no cloud config.
    vi.mocked(resolveCloudPublicConfig).mockReturnValue({
      clerk: { publishableKey: null },
      relay: { url: null },
    } as ReturnType<typeof resolveCloudPublicConfig>);

    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    let root: Root | null = null;
    try {
      await act(async () => {
        root = createRoot(container);
        root.render(createElement(CloudAuthProvider, null, null));
      });
      expect(pendingRemoteLinkInviteStore.get()).not.toBeNull();

      // Cold start with cloud config present, Clerk resolves signed out.
      vi.mocked(resolveCloudPublicConfig).mockReturnValue({
        clerk: { publishableKey: "pk_test_123" },
        relay: { url: "https://relay.example.test" },
      } as ReturnType<typeof resolveCloudPublicConfig>);
      vi.mocked(useAuth).mockReturnValue({
        getToken: vi.fn(async () => null),
        isLoaded: true,
        isSignedIn: false,
        userId: null,
      } as unknown as ReturnType<typeof useAuth>);

      await act(async () => {
        root!.render(createElement(CloudAuthProvider, null, null));
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(pendingRemoteLinkInviteStore.get()).not.toBeNull();
    } finally {
      await act(async () => {
        root?.unmount();
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("clears pending remote link invites only on an actual cloud sign-out or account switch", async () => {
    vi.mocked(resolveCloudPublicConfig).mockReturnValue({
      clerk: { publishableKey: "pk_test_123" },
      relay: { url: "https://relay.example.test" },
    } as ReturnType<typeof resolveCloudPublicConfig>);
    vi.mocked(getComposerCloudAccountId).mockResolvedValue("account-1");

    let currentUserId: string | null = "account-1";
    vi.mocked(useAuth).mockImplementation(
      () =>
        ({
          getToken: vi.fn(async () => (currentUserId ? "clerk-token" : null)),
          isLoaded: true,
          isSignedIn: currentUserId !== null,
          userId: currentUserId,
        }) as unknown as ReturnType<typeof useAuth>,
    );

    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    let root: Root | null = null;
    try {
      pendingRemoteLinkInviteStore.receiveDeepLink(
        "sshcode://link/peer.example.ts.net#v=1&s=SYNTHETICINVITE123",
      );
      await act(async () => {
        root = createRoot(container);
        root.render(createElement(CloudAuthProvider, null, null));
      });
      await act(async () => {
        await Promise.resolve();
      });
      // Cold launch into a signed-in account must not drop the launch invite.
      expect(pendingRemoteLinkInviteStore.get()).not.toBeNull();

      // Switching from account-1 to account-2 clears the pending invite.
      currentUserId = "account-2";
      await act(async () => {
        root!.render(createElement(CloudAuthProvider, null, null));
      });
      expect(pendingRemoteLinkInviteStore.get()).toBeNull();

      // Signing out from account-2 clears a new pending invite.
      pendingRemoteLinkInviteStore.receiveDeepLink(
        "sshcode://link/peer.example.ts.net#v=1&s=SYNTHETICINVITE456",
      );
      expect(pendingRemoteLinkInviteStore.get()).not.toBeNull();
      currentUserId = null;
      await act(async () => {
        root!.render(createElement(CloudAuthProvider, null, null));
      });
      expect(pendingRemoteLinkInviteStore.get()).toBeNull();
    } finally {
      await act(async () => {
        root?.unmount();
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("still clears relay tokens, E2E file cache, and push registration on sign-out when environment removal fails", async () => {
    const removeEnvs = vi.fn(async () => ({
      _tag: "Failure" as const,
      cause: new Error("draft archive failed"),
    }));
    vi.mocked(useAtomCommand).mockReturnValue(removeEnvs as never);
    vi.mocked(resolveCloudPublicConfig).mockReturnValue({
      clerk: { publishableKey: "pk_test_123" },
      relay: { url: "https://relay.example.test" },
    } as ReturnType<typeof resolveCloudPublicConfig>);
    vi.mocked(getComposerCloudAccountId).mockResolvedValue("account-1");

    let signedIn = true;
    vi.mocked(useAuth).mockImplementation(
      () =>
        ({
          getToken: vi.fn(async () => "clerk-token"),
          isLoaded: true,
          isSignedIn: signedIn,
          userId: signedIn ? "account-1" : null,
        }) as unknown as ReturnType<typeof useAuth>,
    );

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    let root: Root | null = null;
    try {
      await act(async () => {
        root = createRoot(container);
        root.render(createElement(CloudAuthProvider, null, null));
      });
      await act(async () => {
        await Promise.resolve();
      });
      vi.mocked(runtime.runPromiseExit).mockClear();
      vi.mocked(clearEncryptedFileCache).mockClear();
      vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mockClear();

      signedIn = false;
      await act(async () => {
        root!.render(createElement(CloudAuthProvider, null, null));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(removeEnvs).toHaveBeenCalledWith("account-1");
      expect(clearEncryptedFileCache).toHaveBeenCalledTimes(1);
      expect(unregisterAgentAwarenessDeviceForCurrentUser).toHaveBeenCalledTimes(1);
      expect(runtime.runPromiseExit).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        root?.unmount();
      });
      consoleError.mockRestore();
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });
});
