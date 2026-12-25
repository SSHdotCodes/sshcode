import { useAuth, useClerk } from "@clerk/react";
import { ManagedRelay, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  settleAsyncResult,
  settlePromise,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAtomCommand } from "../state/use-atom-command";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
  });
}

const ASK_AGAIN_AFTER_MS = 30_000;
const ASK_AGAIN_MAX_MS = 10 * 60_000;

/** Reads the account again. Clerk has no public way to do that. */
async function reloadAccount(clerk: ReturnType<typeof useClerk>): Promise<void> {
  const { clerkjs } = clerk as {
    readonly clerkjs?: { readonly __internal_reloadInitialResources?: () => Promise<void> };
  };
  await clerkjs?.__internal_reloadInitialResources?.();
  // Clerk picks the session by itself only from its first answer, and only among signed-in sessions.
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- This client is Clerk's record of the sign-in, not an RPC client.
  const signedIn = clerk.client?.signedInSessions ?? [];
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- This client is Clerk's record of the sign-in, not an RPC client.
  const lastActive = clerk.client?.lastActiveSessionId;
  const session = signedIn.find((candidate) => candidate.id === lastActive) ?? signedIn[0];
  if (session && !clerk.session) await clerk.setActive({ session: session.id });
}

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth({
    treatPendingAsSignedOut: false,
  });
  const clerk = useClerk();
  const [askedAgain, setAskedAgain] = useState(false);
  const removeRelayEnvironments = useAtomCommand(environmentCatalog.removeRelayEnvironments, {
    reportFailure: false,
    reportDefect: false,
  });
  const observedAccountRef = useRef<string | null | undefined>(undefined);
  const accountTransitionRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (!isLoaded) {
      return;
    }

    let cancelled = false;
    const previousAccount = observedAccountRef.current;
    const nextAccount = isSignedIn && userId ? userId : null;

    // Clerk also says "signed out" when the internet went away while it loaded. That must not
    // remove the account's computers, so it is asked again once the internet is back.
    const answeredOffline = !askedAgain && !navigator.onLine;
    if (nextAccount === null && previousAccount === undefined && answeredOffline) {
      deactivateManagedRelayAuthentication();
      let timer: number | undefined;
      let loading = false;
      let failures = 0;
      const askAgain = async () => {
        if (loading || cancelled || !navigator.onLine) return;
        window.clearTimeout(timer);
        loading = true;
        const result = await settlePromise(() => reloadAccount(clerk));
        loading = false;
        if (cancelled || !navigator.onLine) return;
        if (result._tag === "Success") setAskedAgain(true);
        else {
          const pause = Math.min(ASK_AGAIN_AFTER_MS * 2 ** failures++, ASK_AGAIN_MAX_MS);
          timer = window.setTimeout(() => void askAgain(), pause);
        }
      };
      const onOnline = () => {
        failures = 0;
        void askAgain();
      };
      window.addEventListener("online", onOnline);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
        window.removeEventListener("online", onOnline);
      };
    }
    observedAccountRef.current = nextAccount;

    const queueAccountCleanup = () => {
      const previousTransition = accountTransitionRef.current ?? Promise.resolve();
      accountTransitionRef.current = previousTransition.then(async () => {
        const results = await Promise.all([
          removeRelayEnvironments(),
          settleAsyncResult(() =>
            runtime.runPromiseExit(
              ManagedRelay.ManagedRelayClient.pipe(
                Effect.flatMap((client) => client.resetTokenCache),
              ),
            ),
          ),
        ]);
        for (const result of results) {
          reportAtomCommandResult(result, { label: "cloud account cleanup" });
        }
      });
      return accountTransitionRef.current;
    };

    if (!isSignedIn || !userId) {
      deactivateManagedRelayAuthentication();
      if (previousAccount !== null) {
        void queueAccountCleanup();
      }
    } else {
      const tokenProvider = () => getToken(resolveRelayClerkTokenOptions());
      const activateSession = () => {
        if (!cancelled) {
          activateManagedRelayAuthentication(userId, tokenProvider);
        }
      };
      const activateAfterTransition = (transition: Promise<void>) => {
        void (async () => {
          const result = await settlePromise(async () => {
            await transition;
            activateSession();
          });
          reportAtomCommandResult(result, { label: "cloud account activation" });
        })();
      };
      if (previousAccount !== undefined && previousAccount !== null && previousAccount !== userId) {
        deactivateManagedRelayAuthentication();
        activateAfterTransition(queueAccountCleanup());
      } else {
        activateAfterTransition(accountTransitionRef.current ?? Promise.resolve());
      }
    }
    return () => {
      cancelled = true;
    };
  }, [askedAgain, clerk, getToken, isLoaded, isSignedIn, removeRelayEnvironments, userId]);

  useEffect(() => () => deactivateManagedRelayAuthentication(), []);

  return children;
}
