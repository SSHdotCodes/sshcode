import { Alert, AlertDescription } from "../ui/alert";
import type { AuthSessionState } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import React, { startTransition, useEffect, useRef, useState, useCallback } from "react";

import { APP_DISPLAY_NAME } from "../../branding";
import { connectPairing } from "../../connection/onboarding";
import {
  dismissPendingPairingToken,
  peekPairingTokenFromUrl,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
  takePairingTokenFromUrl,
  type PendingUrlPairingState,
} from "../../environments/primary";
import { fetchSessionState } from "../../environments/primary/auth";
import { RemotePairingUrlInvalidError } from "@t3tools/shared/remote";

import {
  clearOpenedHostedPairingRequest,
  openedHostedPairingRequest,
  type HostedPairingRequest,
} from "../../hostedPairing";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { useAtomCommand } from "../../state/use-atom-command";

export function PairingPendingSurface() {
  return (
    <StandalonePage tone="pairing">
      <StandalonePageHeader
        eyebrow={APP_DISPLAY_NAME}
        title="Pairing with this computer"
        description="Validating the pairing link and preparing your session."
      />
    </StandalonePage>
  );
}

export function PairingRouteSurface({
  auth,
  initialErrorMessage,
  urlPairing,
  onAuthenticated,
  onKeepCurrentSignIn,
}: {
  auth: AuthSessionState["auth"];
  initialErrorMessage?: string;
  urlPairing?: PendingUrlPairingState;
  onAuthenticated: () => void;
  onKeepCurrentSignIn?: () => void;
}) {
  // If a token is still in the address bar (e.g. direct render without the route gate),
  // take and strip it immediately and verify session state before deciding whether to submit.
  const [fallbackUrlToken] = useState<string | null>(() =>
    urlPairing ? null : takePairingTokenFromUrl(),
  );
  const [resolvedUrlPairing, setResolvedUrlPairing] = useState<PendingUrlPairingState | null>(
    () => urlPairing ?? null,
  );
  const [isCheckingSession, setIsCheckingSession] = useState(
    () => urlPairing === undefined && fallbackUrlToken !== null,
  );
  const [credential, setCredential] = useState(() => urlPairing?.token ?? fallbackUrlToken ?? "");
  const [errorMessage, setErrorMessage] = useState(initialErrorMessage ?? "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const autoSubmitAttemptedRef = useRef(false);

  const submitCredential = useCallback(
    async (nextCredential: string) => {
      setIsSubmitting(true);
      setErrorMessage("");

      const submitError = await submitServerAuthCredential(nextCredential).then(
        () => null,
        (error) => errorMessageFromUnknown(error),
      );

      setIsSubmitting(false);

      if (submitError) {
        setErrorMessage(submitError);
        return;
      }

      startTransition(() => {
        onAuthenticated();
      });
    },
    [onAuthenticated],
  );

  const handleSubmit = useCallback(
    async (event?: React.SubmitEvent<HTMLFormElement>) => {
      event?.preventDefault();
      await submitCredential(credential);
    },
    [submitCredential, credential],
  );

  const handleKeepCurrentSignIn = useCallback(() => {
    dismissPendingPairingToken();
    if (onKeepCurrentSignIn) {
      onKeepCurrentSignIn();
      return;
    }
    window.location.replace("/");
  }, [onKeepCurrentSignIn]);

  // Ensure any stray pairing token leaves the address bar and history at once.
  useEffect(() => {
    stripPairingTokenFromUrl();
  }, []);

  // When rendered directly with a URL token and no pre-checked gate state,
  // wait for the session check; if it fails, never submit automatically.
  useEffect(() => {
    if (urlPairing !== undefined || fallbackUrlToken === null) {
      return;
    }
    let cancelled = false;
    const onPairRoute = window.location.pathname.replace(/\/+$/, "") === "/pair";
    void fetchSessionState().then(
      (session) => {
        if (cancelled) return;
        setResolvedUrlPairing({
          token: fallbackUrlToken,
          alreadyAuthenticated: session.authenticated,
          autoSubmit: !session.authenticated && onPairRoute,
        });
        setIsCheckingSession(false);
      },
      (error) => {
        if (cancelled) return;
        setErrorMessage(errorMessageFromUnknown(error));
        setIsCheckingSession(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fallbackUrlToken, urlPairing]);

  useEffect(() => {
    const activePairing = urlPairing ?? resolvedUrlPairing;
    if (
      !activePairing ||
      !activePairing.autoSubmit ||
      activePairing.alreadyAuthenticated ||
      autoSubmitAttemptedRef.current
    ) {
      return;
    }

    autoSubmitAttemptedRef.current = true;
    stripPairingTokenFromUrl();
    void submitCredential(activePairing.token);
  }, [resolvedUrlPairing, submitCredential, urlPairing]);

  // A second pairing link opened in this tab only changes the part after the #, which loads nothing.
  useEffect(() => {
    const pairWithNewLink = () => {
      if (peekPairingTokenFromUrl()) window.location.reload();
    };
    window.addEventListener("hashchange", pairWithNewLink);
    return () => window.removeEventListener("hashchange", pairWithNewLink);
  }, []);

  if (isCheckingSession) {
    return <PairingPendingSurface />;
  }

  const activePairing = urlPairing ?? resolvedUrlPairing;
  if (activePairing?.alreadyAuthenticated) {
    return (
      <StandalonePage tone="pairing">
        <StandalonePageHeader
          eyebrow={APP_DISPLAY_NAME}
          title="Already signed in"
          description="This browser is already signed in to this computer. Using this link will replace your current sign-in."
        />

        {errorMessage ? (
          <Alert variant="error" className="mt-5">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        ) : null}

        <div className="mt-6 flex flex-wrap gap-2">
          <Button disabled={isSubmitting} onClick={handleKeepCurrentSignIn} size="sm">
            Keep the current sign-in
          </Button>
          <Button
            disabled={isSubmitting}
            onClick={() => void submitCredential(activePairing.token)}
            size="sm"
            variant="outline"
          >
            {isSubmitting ? "Pairing…" : "Use the link instead"}
          </Button>
        </div>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage tone="pairing">
      <StandalonePageHeader
        eyebrow={APP_DISPLAY_NAME}
        title="Pair with this computer"
        description={describeSupportedMethods(auth.bootstrapMethods)}
      />

      <form className="mt-6 space-y-4" onSubmit={(event) => void handleSubmit(event)}>
        <div className="flex flex-col gap-2">
          <label className="text-sm font-medium" htmlFor="pairing-token">
            Pairing token
          </label>
          <Input
            id="pairing-token"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            disabled={isSubmitting}
            nativeInput
            onChange={(event) => setCredential(event.currentTarget.value)}
            placeholder="Paste a one-time token or pairing secret"
            spellCheck={false}
            value={credential}
          />
        </div>

        {errorMessage ? (
          <Alert variant="error">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Button disabled={isSubmitting || !credential.trim()} size="sm" type="submit">
            {isSubmitting ? "Pairing…" : "Continue"}
          </Button>
          <Button
            disabled={isSubmitting}
            onClick={() => window.location.reload()}
            size="sm"
            variant="outline"
          >
            Reload app
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}

function hostedPairingRefusalReason(request: HostedPairingRequest | null): string | null {
  if (!request) {
    return "This pairing link is missing its address or token.";
  }
  if (request.hostError === "credentials") {
    return "This pairing link includes a username or password, which is not allowed.";
  }
  if (request.hostError === "insecure") {
    return "This pairing link uses an unencrypted address. Use an https address for computers outside your local network.";
  }
  if (request.hostError === "invalid") {
    return "This pairing link's address is not valid.";
  }
  if (request.serverKeyDamaged === true) {
    // Never pair without the key the link carried: that would trust whoever answers first.
    return new RemotePairingUrlInvalidError({ serverKey: true }).message;
  }
  return null;
}

export function HostedPairingRouteSurface() {
  const connectPairingEnvironment = useAtomCommand(connectPairing, {
    reportFailure: false,
  });
  const [request, setRequest] = useState<HostedPairingRequest | null>(() =>
    openedHostedPairingRequest(),
  );
  const initialRefusal = hostedPairingRefusalReason(request);
  const [status, setStatus] = useState<"asking" | "pairing" | "paired" | "error">(() =>
    initialRefusal === null ? "asking" : "error",
  );
  const [message, setMessage] = useState(
    () =>
      initialRefusal ??
      "Continue only if you made this link or were expecting it. What you send in chats there goes to that computer.",
  );
  const [canRetry, setCanRetry] = useState(false);
  const tokenSubmittedRef = useRef(false);

  const submitHostedPairingRequest = useCallback(async () => {
    const refusal = hostedPairingRefusalReason(request);
    if (refusal !== null || request === null) {
      clearOpenedHostedPairingRequest();
      setRequest(null);
      setStatus("error");
      setMessage(refusal ?? "This pairing link is missing its address or token.");
      setCanRetry(false);
      return;
    }

    if (tokenSubmittedRef.current) {
      setStatus("error");
      setMessage("This one-time pairing token was already submitted. Request a new pairing link.");
      setCanRetry(false);
      return;
    }

    setStatus("pairing");
    setMessage("Connecting to this computer.");
    setCanRetry(false);
    tokenSubmittedRef.current = true;

    const result = await connectPairingEnvironment({
      host: request.host,
      pairingCode: request.token,
      ...(request.serverKey === undefined ? {} : { serverKey: request.serverKey }),
    });
    if (result._tag === "Success") {
      clearOpenedHostedPairingRequest();
      setStatus("paired");
      setMessage(`${request.label || "The computer"} is saved in this browser.`);
      return;
    }

    tokenSubmittedRef.current = false;
    setStatus("error");
    setCanRetry(true);
    setMessage(
      `${errorMessageFromUnknown(squashAtomCommandFailure(result))} If this keeps happening, ask for a new pairing link: each one works once.`,
    );
  }, [connectPairingEnvironment, request]);

  const handleCancel = useCallback(() => {
    clearOpenedHostedPairingRequest();
    setRequest(null);
    window.location.href = "/";
  }, []);

  // Anyone can send a link, so opening one adds nothing: the person at the browser says yes first.
  // Taking the token out of the address makes the router look again, so the request stays kept until
  // it is used or cancelled, or the root route sees another page: without it this page would close.
  useEffect(() => stripPairingTokenFromUrl(), []);

  const showAddress =
    request !== null && request.hostError === undefined && request.host.length > 0;

  return (
    <StandalonePage tone="pairing">
      <StandalonePageHeader
        eyebrow={APP_DISPLAY_NAME}
        title={
          status === "paired"
            ? "Computer paired"
            : status === "error"
              ? "Pairing failed"
              : status === "asking"
                ? "Add this computer?"
                : "Pairing computer"
        }
        description={message}
      />

      {showAddress ? (
        <div className="mt-5 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
          Address: <span className="font-mono text-foreground/80">{request.host}</span>
        </div>
      ) : null}

      {status === "error" && canRetry ? (
        <Alert variant="error" className="mt-5">
          <AlertDescription>
            Check that the computer is on and reachable from this browser. This page can only
            connect to an https address when it was opened over https itself.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="mt-6 flex flex-wrap gap-2">
        {status === "asking" ? (
          <>
            <Button size="sm" onClick={() => void submitHostedPairingRequest()}>
              Add computer
            </Button>
            <Button size="sm" variant="outline" onClick={handleCancel}>
              Cancel
            </Button>
          </>
        ) : status === "pairing" ? (
          <Button disabled size="sm">
            Pairing…
          </Button>
        ) : canRetry ? (
          <>
            <Button size="sm" onClick={() => void submitHostedPairingRequest()}>
              Try again
            </Button>
            <Button size="sm" variant="outline" onClick={handleCancel}>
              Cancel
            </Button>
          </>
        ) : status === "error" ? (
          <Button size="sm" variant="outline" onClick={handleCancel}>
            Cancel
          </Button>
        ) : null}
        {status === "paired" ? (
          <Button size="sm" variant="outline" onClick={handleCancel}>
            Open app
          </Button>
        ) : null}
      </div>
    </StandalonePage>
  );
}

function errorMessageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return "Authentication failed.";
}

function describeSupportedMethods(bootstrapMethods: ReadonlyArray<string>): string {
  if (
    bootstrapMethods.includes("desktop-bootstrap") &&
    bootstrapMethods.includes("one-time-token")
  ) {
    return "Open this computer from its desktop app, or enter a one-time pairing token.";
  }

  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return "Open this computer from its desktop app, or paste a pairing token if you were given one.";
  }

  return "Open a pairing link, or paste its one-time token here.";
}
