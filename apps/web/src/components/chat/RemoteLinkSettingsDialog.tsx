import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useMemo, useState } from "react";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import {
  linkWriteWarning,
  remoteLinkEndedReasonText,
  remoteLinkFolderAccess,
  remoteLinkPeerName,
  threadLinkEntryById,
} from "@t3tools/client-runtime/thread-links";
import { useClientSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { toastCommandFailure } from "~/state/commandFailureToast";
import { useServerConfigs, useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Switch } from "../ui/switch";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

function SettingSelect({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly choices: ReadonlyArray<readonly [string, string]>;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => next !== null && onChange(next)}
      >
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue>{choices.find(([choice]) => choice === value)?.[1] ?? value}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {choices.map(([choice, choiceLabel]) => (
            <SelectItem key={choice} value={choice}>
              {choiceLabel}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );
}

/** Per-link settings. Incoming policy and this side's live folder/model facts are editable. */
export function RemoteLinkSettingsDialog({
  environmentId,
  threadId,
  linkId,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly linkId: CommandId | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const thread = useThreadShell({ environmentId, threadId });
  const entry = useMemo(
    () => (linkId === null ? undefined : threadLinkEntryById(thread, linkId)),
    [linkId, thread],
  );
  const remote = entry?.kind === "remote" ? entry.remote : undefined;
  const privateLabel = usePrivacyLabel();
  const peerName =
    remote === undefined
      ? "the other computer"
      : privateLabel("Chat", linkId ?? "", remoteLinkPeerName(remote));
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote);
  const unlinkCommand = useAtomCommand(serverEnvironment.threadLinksCommand);
  const [busy, setBusy] = useState(false);
  const [confirmWriting, setConfirmWriting] = useState(false);
  const canWrite =
    useServerConfigs().get(environmentId)?.environment.capabilities.threadLinksWrite === true;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const ended = remote?.state === "ended";

  const setPolicy = async (patch: {
    readonly incoming?: "deliver" | "hold";
    readonly folder?: "off" | "read";
    readonly folderWrite?: boolean;
    readonly showModel?: boolean;
  }) => {
    if (linkId === null || busy) return;
    setBusy(true);
    const result = await remoteCommand({
      environmentId,
      input: {
        action: "set-policy",
        commandId: CommandId.make(randomUUID()),
        threadId,
        linkId,
        ...patch,
      },
    });
    setBusy(false);
    toastCommandFailure(result, "Could not change this link");
  };

  const unlink = async () => {
    if (entry === undefined || busy) return;
    setBusy(true);
    const result = await unlinkCommand({
      environmentId,
      input: {
        action: "unlink",
        commandId: CommandId.make(randomUUID()),
        threadId,
        linkId: entry.link.id,
      },
    });
    setBusy(false);
    if (result._tag === "Success") onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setConfirmWriting(false);
        onOpenChange(next);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Link settings</DialogTitle>
          <DialogDescription>
            Settings for the link with “{peerName}
            ”.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {remote === undefined ? (
            <p className="text-sm text-muted-foreground">This link is no longer here.</p>
          ) : ended ? (
            <div className="grid gap-3">
              <p className="text-sm">
                {remote.endedReason
                  ? remoteLinkEndedReasonText(remote.endedReason)
                  : "This link has ended."}
              </p>
              <div>
                <Button type="button" variant="ghost-destructive" onClick={unlink} disabled={busy}>
                  Remove
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-3">
                <SettingSelect
                  label="Incoming messages"
                  value={remote.policy.incoming}
                  disabled={busy}
                  choices={[
                    ["deliver", "Deliver"],
                    ["hold", "Hold for my review"],
                  ]}
                  onChange={(incoming) =>
                    void setPolicy({ incoming: incoming as "deliver" | "hold" })
                  }
                />
                <SettingSelect
                  label="My folder"
                  value={
                    remote.policy.folder === "read" && remote.policy.folderWrite
                      ? "write"
                      : remote.policy.folder
                  }
                  disabled={busy}
                  choices={[
                    ["off", "Off"],
                    [
                      "read",
                      `Read${thread?.worktreePath ? ` · ${thread.worktreePath.split(/[\\/]/u).findLast(Boolean) ?? thread.worktreePath}` : ""}`,
                    ],
                    ...(canWrite ? [["write", "Read and write"] as const] : []),
                  ]}
                  onChange={(folder) => {
                    if (folder === "write") {
                      if (remote.policy.folderWrite !== true) setConfirmWriting(true);
                    } else {
                      setConfirmWriting(false);
                      void setPolicy({
                        folder: folder === "off" ? "off" : "read",
                        folderWrite: false,
                      });
                    }
                  }}
                />
                {confirmWriting ? (
                  <section className="grid gap-2 rounded-md border border-border p-3 text-sm">
                    <p>{linkWriteWarning(`Linked chat “${peerName}”`)}</p>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        onClick={() => {
                          setConfirmWriting(false);
                          void setPolicy({ folder: "read", folderWrite: true });
                        }}
                        disabled={busy}
                      >
                        Allow writing
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setConfirmWriting(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </section>
                ) : null}
                <label className="flex items-center justify-between gap-3 text-sm">
                  <span className="font-medium">Show my model</span>
                  <Switch
                    checked={remote.policy.showModel}
                    disabled={busy}
                    onCheckedChange={(showModel) => void setPolicy({ showModel })}
                  />
                </label>
              </div>
              <section className="grid gap-2 rounded-md border border-border/70 p-3 text-sm">
                <h3 className="font-medium">Other side</h3>
                <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
                  <p>
                    <span className="text-muted-foreground">Name</span> {peerName}
                  </p>
                  {remote.peerModel ? (
                    <p>
                      <span className="text-muted-foreground">Model</span> {remote.peerModel}
                    </p>
                  ) : null}
                  <p>
                    <span className="text-muted-foreground">Status</span>{" "}
                    {remote.offlineSince
                      ? `Offline since ${formatDayAwareTimestamp(remote.offlineSince, timestampFormat)}`
                      : remote.peerWorking
                        ? "Working"
                        : "Idle"}
                  </p>
                  <p>
                    <span className="text-muted-foreground">Folder</span>{" "}
                    {remote.peerFolder
                      ? `“${privateLabel("Folder", remote.peerFolder.label, remote.peerFolder.label)}” (${remoteLinkFolderAccess(remote.peerFolder)})`
                      : "Not shared"}
                  </p>
                </div>
              </section>
              <div className="flex items-center justify-between border-t border-border pt-3">
                <Button type="button" variant="ghost-destructive" onClick={unlink} disabled={busy}>
                  Unlink
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    setConfirmWriting(false);
                    onOpenChange(false);
                  }}
                >
                  Done
                </Button>
              </div>
            </>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
