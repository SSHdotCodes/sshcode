import { ClerkProvider, useAuth, type TokenCache } from "@clerk/expo";
import { ManagedRelay, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { pendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";
import * as Effect from "effect/Effect";
import * as SecureStore from "expo-secure-store";
import { type ReactNode, useEffect, useRef } from "react";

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
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { ClerkLoadRetry } from "./ClerkLoadRetry";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveCloudPublicConfig, resolveRelayClerkTokenOptions } from "./publicConfig";
import { removeCloudEnvironments } from "./cloud-drafts";

type ClerkSecureStoreApi = Pick<
  typeof SecureStore,
  "getItemAsync" | "setItemAsync" | "deleteItemAsync"
> & {
  readonly AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY?: number;
};

/**
 * Device-only Clerk token cache. Unlike `@clerk/expo/token-cache` (which uses migratable
 * `AFTER_FIRST_UNLOCK` and deletes on any read error), this pins tokens to
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` so they stay off iCloud/device backups and never wipe on
 * transient locked-device reads.
 */
export function createDeviceOnlyClerkTokenCache(
  secureStore: ClerkSecureStoreApi = SecureStore,
): TokenCache {
  let options: SecureStore.SecureStoreOptions | undefined;
  try {
    options =
      typeof secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY === "number"
        ? { keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }
        : undefined;
  } catch {
    options = undefined;
  }
  const read = (key: string) =>
    options ? secureStore.getItemAsync(key, options) : secureStore.getItemAsync(key);
  return {
    getToken: async (key) => {
      try {
        return await read(key);
      } catch {
        // Started before the phone's first unlock: null would sign the user out.
        await whenProtectedDataAvailable();
        return await read(key).catch(() => null);
      }
    },
    saveToken: (key, token) =>
      options
        ? secureStore.setItemAsync(key, token, options)
        : secureStore.setItemAsync(key, token),
    clearToken: (key) =>
      options ? secureStore.deleteItemAsync(key, options) : secureStore.deleteItemAsync(key),
  };
}

const deviceOnlyClerkTokenCache = createDeviceOnlyClerkTokenCache();

function resetManagedRelayTokenCache() {
  return settleAsyncResult(() =>
    runtime.runPromiseExit(
      ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
    ),
  );
}

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
}

function CloudAuthBridge(props: { readonly children: ReactNode }) {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const removeRelayEnvironments = useAtomCommand(removeCloudEnvironments, {
    reportFailure: false,
    reportDefect: false,
  });
  const previousTokenProviderRef = useRef<{
    readonly userId: string;
    readonly provider: () => Promise<string | null>;
  } | null>(null);
  const observedAccountRef = useRef<string | null | undefined>(undefined);
  const accountTransitionRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!isLoaded) {
      return;
    }

    const previousObservedAccount = observedAccountRef.current;
    const nextAccount = isSignedIn && userId ? userId : null;
    observedAccountRef.current = nextAccount;

    // Every sign-in or account switch that completes during this session (a
    // cold start observes undefined → account and must not re-prompt) requests
    // the T3 Connect onboarding sheet — account transitions clear the
    // connected environments, so each new session starts with no devices to
    // reach. The request itself is issued after the cleanup transition inside
    // activateSession, so the sheet never lists the previous account's
    // environments; sign-out drops any not-yet-presented request instead.
    const isAccountTransition =
      previousObservedAccount !== undefined && previousObservedAccount !== nextAccount;
    // Clear pending Link invites only when leaving an active cloud account (sign-out or
    // account switch), never on cold start or signed-out mounts where direct/Tailscale
    // users open cold-launch invites without T3 Connect.
    if (isAccountTransition && previousObservedAccount !== null) {
      pendingRemoteLinkInviteStore.clear();
    }
    if (isAccountTransition && nextAccount === null) {
      clearConnectOnboardingRequest();
    }

    const cleanUpAccount = async (
      previous: {
        readonly userId: string;
        readonly provider: () => Promise<string | null>;
      } | null,
      accountId: string | null,
    ) => {
      let removalFailure: unknown = null;
      try {
        const removal = await removeRelayEnvironments(accountId);
        if (removal._tag !== "Success") {
          removalFailure = squashAtomCommandFailure(removal);
        }
      } catch (cause) {
        removalFailure = cause;
      }
      // Always revoke cached relay access tokens, unregister push delivery, and clear decrypted
      // E2E file caches even when draft archival or environment registry removal fails.
      const cleanup = [
        resetManagedRelayTokenCache(),
        settlePromise(() => clearEncryptedFileCache()),
        ...(previous
          ? [
              settleAsyncResult(() =>
                runtime.runPromiseExit(
                  unregisterAgentAwarenessDeviceForCurrentUser(previous.provider),
                ),
              ),
            ]
          : []),
      ];
      const results = await Promise.all(cleanup);
      for (const result of results) {
        reportAtomCommandResult(result, { label: "cloud account cleanup" });
      }
      if (removalFailure !== null) throw removalFailure;
    };
    const queueAccountCleanup = (previous: typeof previousTokenProviderRef.current) => {
      const previousTransition = accountTransitionRef.current ?? Promise.resolve();
      accountTransitionRef.current = previousTransition
        .catch(() => {})
        .then(() => cleanUpAccount(previous, previousObservedAccount ?? null));
      return accountTransitionRef.current;
    };

    if (!isSignedIn || !userId) {
      const previous = previousTokenProviderRef.current;
      previousTokenProviderRef.current = null;
      deactivateCloudRelayAccount();
      if (previousObservedAccount !== null) {
        void settlePromise(() => queueAccountCleanup(previous)).then((result) => {
          reportAtomCommandResult(result, { label: "cloud account cleanup" });
        });
      }
      return;
    }

    const previous = previousTokenProviderRef.current;
    const tokenProvider = () => getToken(resolveRelayClerkTokenOptions());
    const activateSession = () => {
      if (cancelled) {
        return;
      }
      previousTokenProviderRef.current = { userId, provider: tokenProvider };
      activateCloudRelayAccount(userId, tokenProvider);
      if (isAccountTransition) {
        requestConnectOnboarding(userId);
      }
    };
    const activateAfterTransition = (transition: Promise<void>) => {
      const activation = (async () => {
        await transition;
        if (cancelled) return;
        const storedAccount = await getComposerCloudAccountId();
        if (storedAccount !== null && storedAccount !== userId) {
          await cleanUpAccount(null, storedAccount);
        }
        if (cancelled) return;
        // Activate the relay session as soon as account isolation is verified so
        // DPoP routes can connect immediately while saved drafts restore in parallel.
        activateSession();
        await restoreCloudComposerDrafts(userId);
      })();
      accountTransitionRef.current = activation;
      void settlePromise(() => activation).then((result) => {
        reportAtomCommandResult(result, { label: "cloud account activation" });
      });
    };
    if (
      previousObservedAccount !== undefined &&
      previousObservedAccount !== null &&
      previousObservedAccount !== userId
    ) {
      previousTokenProviderRef.current = null;
      deactivateCloudRelayAccount();
      activateAfterTransition(queueAccountCleanup(previous));
    } else {
      // A failed disk write can be retried. The persisted account check above
      // still requires cleanup before activating a different account.
      activateAfterTransition((accountTransitionRef.current ?? Promise.resolve()).catch(() => {}));
    }

    return () => {
      cancelled = true;
    };
  }, [getToken, isLoaded, isSignedIn, removeRelayEnvironments, userId]);

  useEffect(
    () => () => {
      previousTokenProviderRef.current = null;
      // Unmounting is not a sign-out: the user is usually still signed in, so
      // detach the provider without ending lock-screen activities or wiping the
      // persisted registration (a remount reuses both).
      releaseAgentAwarenessRelayTokenProvider();
      setManagedRelaySession(appAtomRegistry, null);
    },
    [],
  );

  return props.children;
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  const config = resolveCloudPublicConfig();
  const publishableKey = config.clerk.publishableKey;
  const relayUrl = config.relay.url;

  useEffect(() => {
    if (!publishableKey || !relayUrl) {
      deactivateCloudRelayAccount();
    }
  }, [publishableKey, relayUrl]);

  if (!publishableKey || !relayUrl) {
    return props.children;
  }

  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={deviceOnlyClerkTokenCache}>
      <ClerkLoadRetry />
      <CloudAuthBridge>{props.children}</CloudAuthBridge>
    </ClerkProvider>
  );
}
