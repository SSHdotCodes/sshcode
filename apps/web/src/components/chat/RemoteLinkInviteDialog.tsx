import { usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  CommandId,
  type EnvironmentId,
  type ThreadId,
  type ThreadLinkRemoteAudience,
} from "@t3tools/contracts";
import {
  type PendingRemoteLinkInvite,
  pendingRemoteLinkInviteStore,
  pendingRemoteLinkMatchCode,
  remoteLinkInviteChats,
  remoteLinkInviteNote,
  remoteLinkInviteRequest,
  remoteLinkOutcomeText,
} from "@t3tools/client-runtime/thread-links";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useLinkedThreadShell, useServerConfigs, useThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { AudienceChoice, remoteLinkFailureText } from "./RemoteLinkPane";

interface LinkedInvite {
  readonly host: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly linkId: string | null;
  readonly matchCode: string | null;
}

const getServerSnapshot = () => null;

const chatKey = (chat: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  `${chat.environmentId}:${chat.id}`;

/**
 * Opens when an invite link reaches the app (an `sshcode` deep link from the invite page, or an
 * https invite link while SSHCode is the default browser). Nothing links until the user picks a
 * chat and presses Link, and the inviting side still approves. The secret lives only in the
 * in-memory store; it is cleared on Link or Cancel.
 */
export function RemoteLinkInviteDialogHost() {
  const pending = useSyncExternalStore(
    pendingRemoteLinkInviteStore.subscribe,
    pendingRemoteLinkInviteStore.get,
    getServerSnapshot,
  );
  const [linked, setLinked] = useState<LinkedInvite | null>(null);
  if (linked !== null)
    return <RemoteLinkWaitingDialog linked={linked} onClose={() => setLinked(null)} />;
  if (pending === null) return null;
  return <RemoteLinkInviteDialog key={pending.seq} invite={pending} onLinked={setLinked} />;
}

function RemoteLinkInviteDialog({
  invite,
  onLinked,
}: {
  readonly invite: PendingRemoteLinkInvite;
  readonly onLinked: (linked: LinkedInvite) => void;
}) {
  const configs = useServerConfigs();
  const shells = useThreadShells();
  const chats = remoteLinkInviteChats(shells, configs);
  // None preselected: a link can read and change the chat's folder.
  const [picked, setPicked] = useState<string>("");
  const [audience, setAudience] = useState<ThreadLinkRemoteAudience>("other");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote);
  const chat = chats.find((entry) => chatKey(entry) === picked);
  // Before a pick, describe every computer offering chats; after it, only the chat's.
  const computers = (chat === undefined ? chats : [chat]).map((entry) =>
    configs.get(entry.environmentId),
  );
  const writing = computers.some(
    (config) => config?.environment.capabilities.threadLinksWrite === true,
  );
  const switchOff = computers.some((config) => config?.settings.remoteLinks === false);
  // `remoteLinks` is absent on servers that can't link with other computers at all.
  const connecting = configs.size === 0;
  const unsupported =
    !connecting &&
    ![...configs.values()].some((config) => config.settings.remoteLinks !== undefined);
  const privateLabel = usePrivacyLabel();
  const manyComputers = new Set(chats.map((entry) => entry.environmentId)).size > 1;

  const cancel = () => pendingRemoteLinkInviteStore.clear();

  const link = async () => {
    if (chat === undefined) return;
    const config = configs.get(chat.environmentId);
    setBusy(true);
    setError(null);
    const result = await remoteCommand({
      environmentId: chat.environmentId,
      input: remoteLinkInviteRequest({
        commandId: CommandId.make(randomUUID()),
        threadId: chat.id,
        inviteUrl: invite.inviteUrl,
        audience,
        writing: config?.environment.capabilities.threadLinksWrite === true,
        remoteLinks: config?.settings.remoteLinks,
      }),
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(remoteLinkFailureText(result) ?? "Could not link to the other computer.");
      return;
    }
    // The secret was used once; drop it before showing anything else.
    pendingRemoteLinkInviteStore.clear();
    onLinked({
      host: invite.host,
      environmentId: chat.environmentId,
      threadId: chat.id,
      linkId: result.value.linkId ?? null,
      matchCode: result.value.matchCode?.trim() || null,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) cancel();
      }}
    >
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Link with another computer</DialogTitle>
          <DialogDescription>
            Invite from{" "}
            <span className="font-medium text-foreground">
              {privateLabel("Site", invite.host, invite.host)}
            </span>
            . {remoteLinkInviteNote(writing)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {unsupported ? (
            <p className="text-sm text-muted-foreground">
              {configs.size === 1
                ? "This computer can't link chats with other computers."
                : "None of your computers can link chats with other computers."}
            </p>
          ) : (
            <div className="grid gap-4">
              <section className="grid gap-2">
                <h3 className="text-sm font-medium">Chat to link</h3>
                {chats.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {connecting
                      ? "Connecting to your computers…"
                      : "No chats yet. Start one, then open the invite again."}
                  </p>
                ) : (
                  <RadioGroup
                    aria-label="Chat to link"
                    value={picked}
                    onValueChange={(next) => setPicked(String(next))}
                  >
                    {chats.map((entry) => {
                      const label = manyComputers
                        ? configs.get(entry.environmentId)?.environment.label
                        : undefined;
                      const computer =
                        label && privateLabel("Computer", entry.environmentId, label);
                      return (
                        <label
                          key={chatKey(entry)}
                          className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-accent/40"
                        >
                          <Radio value={chatKey(entry)} />
                          <span className="min-w-0 truncate">
                            {privateLabel("Chat", entry.id, entry.title || "New chat")}
                          </span>
                          {computer ? (
                            <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                              {computer}
                            </span>
                          ) : null}
                        </label>
                      );
                    })}
                  </RadioGroup>
                )}
              </section>
              <AudienceChoice value={audience} onChange={setAudience} writing={writing} />
              {switchOff ? (
                <p className="text-xs text-muted-foreground">
                  This also turns on linking with other computers here. You can turn it off in
                  Settings › Connections.
                </p>
              ) : null}
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={cancel} disabled={busy}>
            Cancel
          </Button>
          {unsupported ? null : (
            <Button type="button" onClick={() => void link()} disabled={busy || chat === undefined}>
              {busy ? "Linking…" : "Link"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RemoteLinkWaitingDialog({
  linked,
  onClose,
}: {
  readonly linked: LinkedInvite;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const ref = { environmentId: linked.environmentId, threadId: linked.threadId };
  const shell = useLinkedThreadShell(ref);
  // Older hosts send the code a moment later, on the link itself.
  const matchCode = pendingRemoteLinkMatchCode(shell, linked.linkId, linked.matchCode);
  const privateLabel = usePrivacyLabel();
  const outcome = remoteLinkOutcomeText(shell, linked.linkId, usePrivacyMode());
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup showCloseButton>
        <DialogHeader>
          <DialogTitle>{outcome ?? "Waiting for approval"}</DialogTitle>
          {outcome === null ? (
            <DialogDescription>
              {privateLabel("Site", linked.host, linked.host)} sees the same code and presses
              Approve. Tell them the code if you're not sure it's them.
            </DialogDescription>
          ) : null}
        </DialogHeader>
        {outcome === null ? (
          <DialogPanel>
            <p className="text-sm text-muted-foreground">Match code</p>
            <p className="font-mono text-3xl font-semibold tracking-widest text-foreground">
              {matchCode ?? "…"}
            </p>
          </DialogPanel>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Done
          </Button>
          <Button
            type="button"
            onClick={() => {
              onClose();
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(ref),
              });
            }}
          >
            Open chat
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
