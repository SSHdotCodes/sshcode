import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  linkWriteWarning,
  remoteLinkErrorText,
  remoteLinkFolderAccess,
  remoteThreadLinkEntries,
  supportsRemoteThreadLinks,
} from "@t3tools/client-runtime/thread-links";
import {
  CommandId,
  type ThreadLinkErrorReason,
  type ThreadLinkHeldMessage,
  type ThreadLinkRemoteShell,
  type ThreadLinkShell,
} from "@t3tools/contracts";
import { visibleGuestPrompt } from "@t3tools/shared/guestPrompt";
import { useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestActionButton } from "./RequestActionButton";

const ERROR_REASONS = new Set([
  "no-guest-address",
  "encryption-required",
  "invite-invalid",
  "peer-too-old",
  "link-limit",
]);

function commandErrorText(result: unknown): string {
  const cause = squashAtomCommandFailure(result as never);
  const record = cause instanceof Error ? cause : null;
  const reason =
    record && "reason" in record && ERROR_REASONS.has(String(record.reason))
      ? (String(record.reason) as ThreadLinkErrorReason)
      : undefined;
  return remoteLinkErrorText({
    message: record?.message || "Could not update the link.",
    ...(reason === undefined ? {} : { reason }),
  });
}

function CardShell(props: { readonly children: ReactNode }) {
  return (
    <View className="gap-3 rounded-[22px] border border-border bg-card p-4">{props.children}</View>
  );
}

export function RemoteLinkRequestCard(props: {
  readonly remote: ThreadLinkRemoteShell;
  readonly disabled?: boolean;
  readonly error?: string | null;
  readonly onApprove: () => void;
  readonly onDecline: () => void;
}) {
  const remote = props.remote;
  const model = remote.peerModel?.trim();
  return (
    <CardShell>
      <Text className="text-lg font-t3-bold text-foreground">Link request</Text>
      <View className="gap-1">
        <Text className="text-base text-foreground">
          {remote.peerName.trim() || "Another computer"}
          {model ? ` · ${model}` : ""}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {remote.peerFolder
            ? `Their folder: “${remote.peerFolder.label}” (${remoteLinkFolderAccess(remote.peerFolder)})`
            : "Their folder: not shared"}
        </Text>
      </View>
      <Text
        accessibilityLabel="Match code"
        className="text-center text-4xl font-t3-bold text-foreground"
      >
        {remote.matchCode ?? "····"}
      </Text>
      <Text className="text-sm leading-5 text-foreground-muted">
        Compare this code with the other person by phone or message. Links to other computers go
        through Cloudflare and are not end-to-end encrypted; the code shows the right person pasted
        your invite, not that nobody can read the traffic.
      </Text>
      {remote.state !== "ended" && remote.policy.folderWrite === true ? (
        <Text className="text-sm leading-5 text-foreground-muted">
          {linkWriteWarning(`Linked chat “${remote.peerName.trim() || "Another computer"}”`)}
        </Text>
      ) : null}
      {props.error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <RequestActionButton
            label="Decline"
            tone="secondary"
            disabled={props.disabled}
            onPress={props.onDecline}
          />
        </View>
        <View className="flex-1">
          <RequestActionButton
            label="Approve"
            disabled={props.disabled}
            onPress={props.onApprove}
          />
        </View>
      </View>
    </CardShell>
  );
}

export function RemoteLinkHeldCard(props: {
  readonly peerName: string;
  readonly held: ReadonlyArray<ThreadLinkHeldMessage>;
  readonly ended: boolean;
  readonly disabled?: boolean;
  readonly error?: string | null;
  readonly onDeliver: () => void;
  readonly onDiscard: () => void;
}) {
  const previews = props.held.map((held) => ({ held, preview: visibleGuestPrompt(held.text) }));
  const controlCharacterCount = previews.reduce(
    (total, entry) => total + entry.preview.controlCharacterCount,
    0,
  );
  const disabled = props.disabled === true || props.ended;
  return (
    <CardShell>
      <Text className="text-lg font-t3-bold text-foreground">
        Message from “{props.peerName}” (another computer) is waiting for your review
      </Text>
      {controlCharacterCount > 0 ? (
        <Text accessibilityRole="alert" className="text-sm font-semibold text-danger-foreground">
          Contains hidden control characters (shown as markers). Deliver sends the original text.
        </Text>
      ) : null}
      <View className="gap-3">
        {previews.map(({ held, preview }) => (
          <Text key={held.heldId} selectable style={{ writingDirection: "auto" }}>
            {preview.text}
          </Text>
        ))}
      </View>
      {props.ended ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          This link has ended
        </Text>
      ) : null}
      {props.error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <RequestActionButton
            label="Discard"
            tone="secondary"
            disabled={disabled}
            onPress={props.onDiscard}
          />
        </View>
        <View className="flex-1">
          <RequestActionButton label="Deliver" disabled={disabled} onPress={props.onDeliver} />
        </View>
      </View>
    </CardShell>
  );
}

function linkKey(link: ThreadLinkShell) {
  return String(link.id);
}

/** Remote-link cards that occupy the phone's bottom question-card slot. */
export function RemoteLinkCards({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const supported = supportsRemoteThreadLinks(
    useEnvironmentServerConfig(thread.environmentId)?.environment.capabilities ?? {},
  );
  const permitted = useAtomValue(
    serverEnvironment.threadLinksRemote.permissionAtom(thread.environmentId),
  );
  const command = useAtomCommand(serverEnvironment.threadLinksRemote, {
    reportFailure: false,
    reportDefect: false,
  });
  const links = remoteThreadLinkEntries(thread).map((entry) => ({
    ...entry.link,
    remote: entry.remote,
  }));
  const requestLink = links.find(
    (link) => link.remote.state === "pending" && link.remote.role === "host",
  );
  const heldLink = links.find((link) => (link.remote.heldCount ?? 0) > 0);
  const [held, setHeld] = useState<ReadonlyArray<ThreadLinkHeldMessage>>([]);
  const [heldLoadedKey, setHeldLoadedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supported || !permitted || heldLink === undefined) return;
    let cancelled = false;
    const key = `${linkKey(heldLink)}:${heldLink.remote.heldCount ?? 0}:${heldLink.remote.state}`;
    if (heldLoadedKey === key) return;
    void command({
      environmentId: thread.environmentId,
      input: {
        action: "list-held",
        commandId: CommandId.make(uuidv4()),
        threadId: thread.id,
        linkId: heldLink.id,
      },
    }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setHeld(result.value.held ?? []);
        setHeldLoadedKey(key);
      } else {
        setError(commandErrorText(result));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [command, heldLink, heldLoadedKey, permitted, supported, thread.environmentId, thread.id]);

  if (!supported || (requestLink === undefined && heldLink === undefined)) return null;

  const run = async (
    key: string,
    input:
      | {
          action: "approve" | "decline";
          linkId: CommandId;
          folderWrite?: boolean;
        }
      | {
          action: "deliver-held" | "discard-held";
          linkId: CommandId;
          heldId: string;
        },
  ) => {
    if (busy !== null) return false;
    setBusy(key);
    setError(null);
    const result = await command({
      environmentId: thread.environmentId,
      input: {
        ...input,
        commandId: CommandId.make(uuidv4()),
        threadId: thread.id,
      },
    });
    setBusy(null);
    if (result._tag === "Success") return true;
    setError(commandErrorText(result));
    return false;
  };
  const runHeld = async (action: "deliver-held" | "discard-held") => {
    if (heldLink === undefined) return;
    for (const message of held) {
      const ok = await run(`${action}:${message.heldId}`, {
        action,
        linkId: heldLink.id,
        heldId: message.heldId,
      });
      if (!ok) return;
    }
    setHeld([]);
  };

  return (
    <View className="shrink-0 gap-3 px-4 pb-3">
      {requestLink ? (
        <RemoteLinkRequestCard
          remote={requestLink.remote}
          disabled={busy !== null}
          error={error}
          onApprove={() =>
            void run(`approve:${linkKey(requestLink)}`, {
              action: "approve",
              linkId: requestLink.id,
              ...(requestLink.remote.policy.folderWrite === true ? { folderWrite: true } : {}),
            })
          }
          onDecline={() =>
            void run(`decline:${linkKey(requestLink)}`, {
              action: "decline",
              linkId: requestLink.id,
            })
          }
        />
      ) : null}
      {heldLink ? (
        <RemoteLinkHeldCard
          peerName={heldLink.remote.peerName.trim() || "Another computer"}
          held={held}
          ended={heldLink.remote.state === "ended"}
          disabled={busy !== null || heldLoadedKey === null || held.length === 0}
          error={error}
          onDeliver={() => void runHeld("deliver-held")}
          onDiscard={() => void runHeld("discard-held")}
        />
      ) : null}
    </View>
  );
}
