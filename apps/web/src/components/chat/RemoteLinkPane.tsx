import { usePrivacyMode, usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { copyHiddenField } from "../../lib/copyHiddenField";
import { useEffect, useState } from "react";
import { CommandId, type ThreadLinkError, type ThreadLinkRemoteAudience } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  linkWriteWarning,
  pendingRemoteLinkMatchCode,
  remoteLinkErrorText,
  remoteLinkOutcomeText,
} from "@t3tools/client-runtime/thread-links";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useServerConfigs } from "~/state/entities";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Radio, RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";

export function remoteLinkFailureText(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const cause = squashAtomCommandFailure(result);
  if (cause instanceof Error) {
    const reason = (cause as Partial<Pick<ThreadLinkError, "reason">>).reason;
    return remoteLinkErrorText({ message: cause.message, ...(reason ? { reason } : {}) });
  }
  return "Could not link to the other computer.";
}

export function AudienceChoice({
  value,
  onChange,
  writing,
}: {
  readonly value: ThreadLinkRemoteAudience;
  readonly onChange: (value: ThreadLinkRemoteAudience) => void;
  readonly writing: boolean;
}) {
  return (
    <div className="grid gap-2">
      <RadioGroup
        aria-label="Who uses the other computer"
        value={value}
        onValueChange={(next) => onChange(next as ThreadLinkRemoteAudience)}
      >
        {(
          [
            [
              "own",
              "Another of my computers",
              `Messages are delivered, your folder can be read${writing ? " and changed" : ""}, your model name is shown.`,
            ],
            [
              "other",
              "Someone else's computer",
              `Messages are delivered, your folder can be read${writing ? " and changed" : ""}, your model name is shown. Link only with people you trust.`,
            ],
          ] as const
        ).map(([choice, label, description]) => (
          <label key={choice} className="flex min-w-0 items-start gap-2 text-sm">
            <Radio value={choice} className="mt-0.5" />
            <span className="grid min-w-0">
              <span className="font-medium">{label}</span>
              <span className="text-xs text-muted-foreground">{description}</span>
            </span>
          </label>
        ))}
      </RadioGroup>
      {writing ? <p className="text-xs text-muted-foreground">{linkWriteWarning()}</p> : null}
      <p className="text-xs text-muted-foreground">You can change this later in Link settings.</p>
    </div>
  );
}

/** The `Another computer` pane: create an invite here, or paste one from the other computer. */
export function RemoteLinkPane({ source }: { readonly source: EnvironmentThreadShell }) {
  const hidden = usePrivacyMode();
  const label = usePrivacyLabel();
  const [audience, setAudience] = useState<ThreadLinkRemoteAudience>("own");
  const [invite, setInvite] = useState<{
    readonly linkId: CommandId;
    readonly url: string;
    readonly expiresAt: string | null;
  } | null>(null);
  const inviteOutcome = remoteLinkOutcomeText(source, invite?.linkId, hidden);
  const [showQr, setShowQr] = useState(false);
  const [copied, setCopied] = useState(false);
  const [inviteUrl, setInviteUrl] = useState("");
  const [pasted, setPasted] = useState<{
    readonly linkId: string | null;
    readonly matchCode: string | null;
  } | null>(null);
  // Older hosts send the code a moment later, on the link itself.
  const matchCode =
    pasted === null ? null : pendingRemoteLinkMatchCode(source, pasted.linkId, pasted.matchCode);
  const pastedOutcome = remoteLinkOutcomeText(source, pasted?.linkId, hidden);
  const [busy, setBusy] = useState<"create" | "revoke" | "paste" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote);
  // The server says whether it can invite: a T3 Connect address, and no required encryption.
  const capabilities = useServerConfigs().get(source.environmentId)?.environment.capabilities;
  const invites = capabilities?.threadLinksRemoteInvites;
  const writing = capabilities?.threadLinksWrite === true;

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const run = async (
    action: "create" | "revoke" | "paste",
    input: Parameters<typeof remoteCommand>[0]["input"],
  ) => {
    setBusy(action);
    setError(null);
    const result = await remoteCommand({ environmentId: source.environmentId, input });
    setBusy(null);
    if (result._tag === "Success") return result.value;
    const text = remoteLinkFailureText(result);
    if (text !== null) setError(text);
    return null;
  };

  const createInvite = async () => {
    const value = await run("create", {
      action: "create-invite",
      commandId: CommandId.make(randomUUID()),
      threadId: source.id,
      audience,
      ...(writing ? { folderWrite: true } : {}),
    });
    if (value?.linkId && value.inviteUrl) {
      setInvite({
        linkId: value.linkId,
        url: value.inviteUrl,
        expiresAt: value.inviteExpiresAt ?? null,
      });
      setShowQr(false);
    }
  };

  const revokeInvite = async () => {
    if (invite === null) return;
    const value = await run("revoke", {
      action: "revoke-invite",
      commandId: CommandId.make(randomUUID()),
      threadId: source.id,
      linkId: invite.linkId,
    });
    if (value !== null) {
      // The secret was returned once. Revoking ends the only client-side copy too.
      setInvite(null);
      setShowQr(false);
    }
  };

  const pasteInvite = async () => {
    const value = await run("paste", {
      action: "paste-invite",
      commandId: CommandId.make(randomUUID()),
      threadId: source.id,
      inviteUrl,
      audience,
      ...(writing ? { folderWrite: true } : {}),
    });
    if (value !== null) {
      setPasted({ linkId: value.linkId ?? null, matchCode: value.matchCode?.trim() || null });
      setInviteUrl("");
    }
  };

  const copyInvite = async () => {
    if (invite === null) return;
    try {
      await writeTextToClipboard(invite.url, "invite link");
      setCopied(true);
      toastManager.add({ type: "success", title: "Invite link copied" });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "Could not copy invite link",
        description: cause instanceof Error ? cause.message : "Try again.",
      });
    }
  };

  return (
    <div className="grid min-w-0 gap-4" data-remote-link-pane>
      <AudienceChoice value={audience} onChange={setAudience} writing={writing} />

      <section className="grid gap-2 rounded-lg border border-border/70 p-3">
        <div>
          <h3 className="text-sm font-medium">Invite the other computer</h3>
        </div>
        {invites !== "ok" ? (
          <p className="text-xs text-muted-foreground">
            {invites === "encryption-required"
              ? remoteLinkErrorText({ message: "", reason: "encryption-required" })
              : "Sign in to T3 Connect in Settings › Connections to create invites here. Or paste their invite below."}
          </p>
        ) : invite === null ? (
          <div>
            <Button type="button" onClick={createInvite} disabled={busy !== null}>
              {busy === "create" ? "Creating…" : "Create invite"}
            </Button>
          </div>
        ) : inviteOutcome !== null ? (
          <p role="status" className="text-sm">
            {inviteOutcome}
          </p>
        ) : (
          <div className="grid gap-2">
            <Input
              readOnly
              value={label("Site", invite.linkId, invite.url)}
              onCopy={copyHiddenField(hidden, invite.url)}
              font="mono"
              aria-label="Invite link"
            />
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={copyInvite}>
                {copied ? "Copied" : "Copy"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={hidden}
                aria-expanded={!hidden && showQr}
                onClick={() => setShowQr((current) => !current)}
              >
                {!hidden && showQr ? "Hide QR" : "Show QR"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost-destructive"
                className="ml-auto"
                onClick={revokeInvite}
                disabled={busy !== null}
              >
                Revoke invite
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">Expires in 24 hours. Works once.</p>
            {!hidden && showQr ? (
              <div className="w-fit rounded-xl bg-white p-3 text-black shadow-xs">
                <QRCodeSvg value={invite.url} size={160} />
              </div>
            ) : null}
          </div>
        )}
      </section>

      <section className="grid gap-2 rounded-lg border border-border/70 p-3">
        <h3 className="text-sm font-medium">Paste an invite from the other computer</h3>
        {pasted === null ? (
          <div className="grid gap-2">
            <Input
              type={hidden ? "password" : undefined}
              value={inviteUrl}
              onCopy={copyHiddenField(hidden, inviteUrl)}
              onChange={(event) => setInviteUrl(event.currentTarget.value)}
              placeholder="Invite link"
              aria-label="Invite link"
              font="mono"
            />
            <div>
              <Button
                type="button"
                variant="composer-send"
                onClick={pasteInvite}
                disabled={busy !== null || inviteUrl.trim() === ""}
              >
                {busy === "paste" ? "Linking…" : "Link"}
              </Button>
            </div>
          </div>
        ) : pastedOutcome !== null ? (
          <p role="status" className="text-sm">
            {pastedOutcome}
          </p>
        ) : (
          <div className="grid gap-1 text-sm">
            <p>
              Waiting for approval. Match code <strong>{matchCode ?? "…"}</strong>
            </p>
            <p className="text-muted-foreground">Tell the other person this code.</p>
          </div>
        )}
      </section>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
