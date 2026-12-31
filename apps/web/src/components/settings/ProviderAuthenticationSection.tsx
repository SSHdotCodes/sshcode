import { useAccountName } from "~/hooks/useAccountName";
import { usePrivacyMode, usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { lazyChunk } from "~/lib/lazyWithPreload";
import { signedOutByRun } from "@t3tools/client-runtime/providerHealth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { Suspense, useEffect, useRef, useState } from "react";
import { CopyIcon } from "lucide-react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useOwnerActionsRefusal } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

const ProviderAuthTerminal = lazyChunk(() => import("./ProviderAuthTerminal"));

/** All actions target the provider's environment, even when the browser is on another device. */
export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel: computer,
  instanceId,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
}) {
  const hidden = usePrivacyMode();
  const environmentLabel = usePrivacyLabel()("Computer", environmentId, computer);
  const name = useAccountName();
  const account = name(instanceId, provider.displayName ?? provider.driver, provider.driver);
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [methodId, setMethodId] = useState("");
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const openedOnboardingFlow = useRef<string | null>(null);
  const autoOpenedUrl = useRef<string | null>(null);
  const refusal = useOwnerActionsRefusal(environmentId, environmentLabel);
  const queryError =
    query.error !== null && refusal !== null
      ? `${refusal} This provider's own command in a terminal on ${environmentLabel} works too.`
      : query.error;
  const auth = query.data;
  const interaction = auth?.interaction;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const signedOut = signedOutByRun(provider) !== null;
  const muse = provider.driver === "muse";
  const canSignIn = muse
    ? provider.setup?.canAuthenticate === true && (!signedIn || signedOut)
    : provider.setup?.canAuthenticate !== false;
  // It works now, so chats can be running on it. Starting a sign-in stops them.
  const works = signedIn && !signedOut;
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !query.error &&
    auth?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && auth?.methods?.length === 0));
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const signInUnchecked =
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    !usesCredentials;
  // Ready with no account to show: it runs on a saved key or needs none.
  const readyWithoutAccount =
    !signedIn &&
    provider.driver === "acpRegistry" &&
    provider.status === "ready" &&
    provider.auth.status === "unknown";
  const localAntigravitySignIn =
    provider.driver === "antigravity" &&
    interaction?.type === "browser" &&
    interaction.acceptsCallback === false;
  const accountDescription = active
    ? auth?.phase === "starting"
      ? ((hidden ? null : auth.message) ?? (usesCredentials ? "Connecting…" : "Starting sign-in…"))
      : auth?.phase === "verifying"
        ? usesCredentials
          ? "Checking credentials and loading models…"
          : "Checking your account…"
        : interaction?.type === "terminal"
          ? "Complete sign-in in the terminal below."
          : interaction?.type === "credentials"
            ? "Enter your credentials below."
            : interaction?.type === "deviceCode"
              ? "Open the link and enter this code."
              : !hidden && localAntigravitySignIn && auth?.message
                ? auth.message
                : "Finish signing in with your browser."
    : signedOut
      ? "Signed out. Sign in again."
      : signedIn
        ? "Signed in."
        : readyWithoutAccount
          ? "Ready."
          : isDiscovering
            ? "Looking up how to sign in…"
            : needsExternalSetup
              ? "You can't sign in from here. Follow the provider's docs to finish setup."
              : usesCredentials
                ? `Connect on ${environmentLabel} to load models.`
                : signInUnchecked
                  ? "Sign-in not checked yet. Checks on first chat, or sign in below."
                  : muse && !canSignIn
                    ? "Muse is installed."
                    : `Sign in on ${environmentLabel}.`;
  const statusMessage =
    auth?.phase === "failed"
      ? hidden && auth.message
        ? "Sign-in failed. Try again."
        : auth.message
      : null;
  const disabled = readOnly || pending || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;

  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    let succeeded = false;
    try {
      const result = await command();
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error ? failure.message : "Provider sign-in failed. Try again.",
        );
      }
    } catch {
      setError("Provider sign-in failed. Try again.");
    }
    pendingRef.current = false;
    setPending(false);
    return succeeded;
  }

  async function send(response: ProviderAuthResponse) {
    if (!auth?.flowId || !interaction) return false;
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Browsers block tabs opened after an await, so the web build reserves one
    // while the environment records consent.
    const pending = requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pending) pending.opener = null;
    try {
      // Consent is checked on the environment before opening a provider URL locally.
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }))) {
        pending?.close();
        return;
      }
      if (pending) pending.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      if (localAntigravitySignIn && url.startsWith("http://127.0.0.1:")) {
        openedOnboardingFlow.current = auth?.flowId ?? null;
      }
      setError(null);
    } catch {
      pending?.close();
      setError("Could not open the sign-in page. Copy the link and open it in your browser.");
    }
  }

  // agy's onboarding page hands over to Google through the environment, so the
  // Google link arrives here. After Open Antigravity on this Mac, open it too
  // rather than asking for a second trip back to Settings.
  useEffect(() => {
    if (
      readOnly ||
      !localAntigravitySignIn ||
      !url?.startsWith("https://accounts.google.com/") ||
      typeof window === "undefined" ||
      !window.desktopBridge ||
      !auth?.flowId ||
      openedOnboardingFlow.current !== auth.flowId ||
      autoOpenedUrl.current === url
    ) {
      return;
    }
    autoOpenedUrl.current = url;
    void Promise.resolve()
      .then(() => ensureLocalApi().shell.openExternal(url))
      .catch(() => {
        setError("Could not open Google's sign-in page. Choose Open Google.");
      });
  }, [readOnly, localAntigravitySignIn, url, auth?.flowId]);

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  return (
    <SettingsRow
      title="Account"
      description={
        signedIn && !active && provider.auth.email?.trim() ? (
          <span>
            {signedOut ? "Signed out of" : "Signed in as"}{" "}
            <RedactedSensitiveText
              key={provider.auth.email}
              value={provider.auth.email}
              ariaLabel="Toggle account email visibility"
              revealTooltip="Click to reveal email"
              hideTooltip="Click to hide email"
              className="max-w-full truncate"
            />
          </span>
        ) : (
          <span role="status">{accountDescription}</span>
        )
      }
      status={
        statusMessage ? (
          <p role="status" className="[overflow-wrap:anywhere]">
            {statusMessage}
          </p>
        ) : undefined
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {!active && (auth?.methods?.length ?? 0) > 1 ? (
            <Select
              value={auth?.methods?.some((method) => method.id === methodId) ? methodId : ""}
              disabled={disabled}
              onValueChange={(value) => setMethodId(value ?? "")}
            >
              <SelectTrigger size="sm" aria-label="Sign-in method" className="w-44">
                <SelectValue>
                  {auth?.methods?.find((method) => method.id === methodId)?.name ??
                    "Provider default"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">Provider default</SelectItem>
                {auth?.methods?.map((method) => (
                  <SelectItem key={method.id} value={method.id}>
                    {method.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {url ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => void openBrowser()}
              >
                {interaction?.type === "deviceCode"
                  ? "Open sign-in link"
                  : localAntigravitySignIn
                    ? url.startsWith("http://127.0.0.1:")
                      ? "Open Antigravity"
                      : "Open Google"
                    : "Open browser"}
              </Button>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      aria-label="Copy sign-in link"
                      size="icon-sm"
                      variant="ghost-muted"
                      disabled={disabled}
                      onClick={() => {
                        // Copy inside the click so the clipboard keeps the user
                        // activation; the link only works once consent is recorded.
                        const copied = writeTextToClipboard(url, "Provider sign-in link");
                        void (async () => {
                          await copied;
                          if (interaction?.type === "browser" && interaction.requiresConsent)
                            await send({ type: "browser", action: "accept" });
                        })().catch(() => setError("Could not copy the sign-in link."));
                      }}
                    >
                      <CopyIcon />
                    </Button>
                  }
                />
                <TooltipPopup>Copy sign-in link</TooltipPopup>
              </Tooltip>
            </>
          ) : null}
          <>
            {needsExternalSetup && provider.setup?.documentationUrl ? (
              <Button
                size="sm"
                variant="outline"
                render={
                  <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                }
              >
                Open docs
              </Button>
            ) : active && auth?.flowId ? (
              <Button
                size="sm"
                variant="ghost-muted"
                aria-label="Cancel sign-in"
                disabled={disabled}
                onClick={() =>
                  void run(() =>
                    cancel({ environmentId, input: { instanceId, flowId: auth.flowId! } }),
                  )
                }
              >
                Cancel
              </Button>
            ) : !active && !needsExternalSetup && canSignIn ? (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !provider.enabled || !provider.installed || !auth}
                onClick={() => {
                  const signInNow = () =>
                    void run(() =>
                      start({
                        environmentId,
                        input: {
                          instanceId,
                          ...(methodId && auth?.methods?.some((method) => method.id === methodId)
                            ? { methodId }
                            : {}),
                        },
                      }),
                    );
                  if (!works) return signInNow();
                  void ensureLocalApi()
                    .dialogs.confirm(
                      `Start a new sign-in for ${account} on ${environmentLabel}? This stops running chats that share this sign-in. Chat history is kept.`,
                    )
                    .then((confirmed) => {
                      if (confirmed) signInNow();
                    });
                }}
              >
                {works
                  ? "Change account"
                  : auth?.phase === "failed" || auth?.phase === "cancelled"
                    ? "Try again"
                    : usesCredentials
                      ? "Connect"
                      : "Sign in"}
              </Button>
            ) : null}
            {!muse &&
            !active &&
            signedIn &&
            (provider.auth.canLogout ?? provider.setup?.canAuthenticate) ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || !auth}
                onClick={() => {
                  void ensureLocalApi()
                    .dialogs.confirm(
                      `Sign out of ${account} on ${environmentLabel}? This stops running chats that share this sign-in. Chat history is kept.`,
                    )
                    .then((confirmed) => {
                      if (confirmed) void run(() => logout(target));
                    });
                }}
              >
                Sign out
              </Button>
            ) : null}
          </>
        </div>
      }
    >
      {interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      interaction?.type === "deviceCode" ||
      (url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction)) ||
      error ||
      query.error ? (
        <>
          {interaction?.type === "deviceCode" ? (
            <div className="flex items-center gap-2 py-2">
              <code className="select-all font-mono text-xl font-semibold text-foreground">
                {interaction.userCode}
              </code>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void writeTextToClipboard(interaction.userCode, "Sign-in code").catch(() =>
                    setError("Could not copy the sign-in code."),
                  );
                }}
              >
                Copy code
              </Button>
            </div>
          ) : null}
          {interaction?.type === "terminal" ? (
            <div className="py-2">
              <Suspense
                fallback={
                  <p className="text-xs text-muted-foreground">Loading sign-in terminal…</p>
                }
              >
                <ProviderAuthTerminal
                  key={`${auth?.flowId}:${interaction.id}`}
                  output={interaction.output}
                  outputOffset={interaction.outputOffset}
                  onResponse={(response) => {
                    if (readOnly || !auth?.flowId) return;
                    for (
                      let offset = 0;
                      offset < Math.max(1, response.data.length);
                      offset += 4_096
                    ) {
                      terminalQueue.current.push({
                        instanceId,
                        flowId: auth.flowId,
                        interactionId: interaction.id,
                        response: {
                          ...response,
                          data: response.data.slice(offset, offset + 4_096),
                        },
                      });
                    }
                    if (terminalSending.current) return;
                    terminalSending.current = true;
                    void (async () => {
                      while (terminalQueue.current.length > 0) {
                        const input = terminalQueue.current.shift()!;
                        const result = await respond({ environmentId, input });
                        if (result._tag !== "Success") {
                          terminalQueue.current = [];
                          if (!isAtomCommandInterrupted(result))
                            setError("The provider sign-in terminal is no longer available.");
                          break;
                        }
                      }
                    })()
                      .catch(() => {
                        terminalQueue.current = [];
                        setError("Could not send input to the provider sign-in terminal.");
                      })
                      .finally(() => {
                        terminalSending.current = false;
                      });
                  }}
                />
              </Suspense>
            </div>
          ) : null}
          {interaction?.type === "credentials" ? (
            <form
              className="grid gap-2 py-2 text-sm leading-normal"
              onSubmit={(event) => {
                event.preventDefault();
                void send({ type: "credentials", values }).then((sent) => {
                  if (sent) setDraft({ id: "", values: {} });
                });
              }}
            >
              {interaction.fields.map((field) => (
                <label key={field.name} className="grid gap-1">
                  {field.label}
                  <Input
                    size="sm"
                    type={field.secret ? "password" : "text"}
                    autoComplete="off"
                    value={values[field.name] ?? ""}
                    disabled={disabled}
                    maxLength={16_384}
                    onChange={(event) => updateDraft(field.name, event.target.value)}
                  />
                </label>
              ))}
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="w-fit"
                disabled={disabled}
              >
                Connect
              </Button>
            </form>
          ) : null}
          {url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction) ? (
            <form
              className="grid gap-2 py-2 text-sm leading-normal"
              onSubmit={(event) => {
                event.preventDefault();
                if (!auth?.flowId || !values.callback?.trim()) return;
                void run(() =>
                  complete({
                    environmentId,
                    input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
                  }),
                ).then((sent) => {
                  if (sent) setDraft({ id: "", values: {} });
                });
              }}
            >
              <label className="grid gap-1">
                If the final localhost page does not load, paste its full URL here.
                <Input
                  size="sm"
                  id={`provider-callback-${instanceId}`}
                  type="url"
                  autoComplete="off"
                  value={values.callback ?? ""}
                  disabled={disabled}
                  maxLength={16_384}
                  onChange={(event) => updateDraft("callback", event.target.value)}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="w-fit"
                disabled={disabled || !values.callback?.trim()}
              >
                Continue
              </Button>
            </form>
          ) : null}
          {error || query.error ? (
            <p role="alert" className="py-2 text-xs text-destructive">
              {hidden ? "Could not update this account. Try again." : (error ?? queryError)}
            </p>
          ) : null}
        </>
      ) : null}
    </SettingsRow>
  );
}
