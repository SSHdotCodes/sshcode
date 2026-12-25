import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  linkWriteWarning,
  pendingRemoteLinkMatchCode,
  remoteLinkErrorText,
  remoteLinkOutcomeText,
} from "@t3tools/client-runtime/thread-links";
import {
  CommandId,
  type ThreadLinkErrorReason,
  type ThreadLinkRemoteAudience,
  type ThreadRemoteLinkResult,
} from "@t3tools/contracts";
import { QrCode } from "@t3tools/shared/qrCode";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { Pressable, Share, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ListChoiceRow } from "../../components/ListChoiceRow";
import { ListSection } from "../../components/ListSection";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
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

/** One plain line for a failed `threadLinks.remote` command. */
export function remoteLinkFailureText(result: unknown): string {
  const cause = squashAtomCommandFailure(result as never);
  const record = cause instanceof Error ? cause : null;
  const reason =
    record && "reason" in record && ERROR_REASONS.has(String(record.reason))
      ? (String(record.reason) as ThreadLinkErrorReason)
      : undefined;
  return remoteLinkErrorText({
    message: record?.message || "Could not link to the other computer.",
    ...(reason === undefined ? {} : { reason }),
  });
}

function qrPath(value: string, margin: number) {
  const code = QrCode.encodeText(value, QrCode.Ecc.LOW);
  const parts: string[] = [];
  for (let y = 0; y < code.size; y += 1) {
    let start = -1;
    for (let x = 0; x <= code.size; x += 1) {
      const dark = x < code.size && code.getModule(x, y);
      if (dark) {
        if (start === -1) start = x;
        continue;
      }
      if (start !== -1) {
        parts.push(`M${start + margin} ${y + margin}h${x - start}v1H${start + margin}z`);
        start = -1;
      }
    }
  }
  return { d: parts.join(""), size: code.size + margin * 2 };
}

function InviteQr(props: { readonly value: string }) {
  const qr = useMemo(() => qrPath(props.value, 2), [props.value]);
  return (
    <View accessibilityLabel="Invite QR code" className="items-center py-2">
      <Svg width={164} height={164} viewBox={`0 0 ${qr.size} ${qr.size}`}>
        <Rect width={qr.size} height={qr.size} fill="#fff" />
        <Path d={qr.d} fill="#000" />
      </Svg>
    </View>
  );
}

function SmallButton(props: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-11 flex-1 items-center justify-center rounded-[14px] bg-subtle-strong px-3 active:opacity-70 disabled:opacity-50"
    >
      <Text
        className={
          props.danger
            ? "text-sm font-t3-bold text-danger-foreground"
            : "text-sm font-t3-bold text-foreground"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** Whose computer the other one is, with the write warning when the folder can be changed. */
export function AudienceChoice(props: {
  readonly value: ThreadLinkRemoteAudience;
  readonly onChange: (value: ThreadLinkRemoteAudience) => void;
  readonly writing: boolean;
}) {
  const access = `Messages are delivered, your folder can be read${props.writing ? " and changed" : ""}, your model name is shown.`;
  return (
    <>
      <ListSection footer="You can change this later in Link settings." separated>
        <ListChoiceRow
          label="Another of my computers"
          description={access}
          selected={props.value === "own"}
          onPress={() => props.onChange("own")}
        />
        <ListChoiceRow
          label="Someone else's computer"
          description={`${access} Link only with people you trust.`}
          selected={props.value === "other"}
          onPress={() => props.onChange("other")}
        />
      </ListSection>
      {props.writing ? (
        <Text className="px-2 text-sm text-foreground-muted">{linkWriteWarning()}</Text>
      ) : null}
    </>
  );
}

/** The Another computer pane of Link chats: host an invite or paste one. */
export function RemoteLinkPane({ source }: { readonly source: EnvironmentThreadShell }) {
  const [audience, setAudience] = useState<ThreadLinkRemoteAudience>("own");
  const [invite, setInvite] = useState<{
    readonly linkId: CommandId;
    readonly url: string;
    readonly expiresAt?: string | undefined;
  } | null>(null);
  const [showQr, setShowQr] = useState(false);
  const [inviteText, setInviteText] = useState("");
  const [pasted, setPasted] = useState<{
    readonly linkId: string | null;
    readonly matchCode: string | null;
  } | null>(null);
  // Older hosts send the code a moment later, on the link itself.
  const matchCode =
    pasted === null ? null : pendingRemoteLinkMatchCode(source, pasted.linkId, pasted.matchCode);
  const pastedOutcome = remoteLinkOutcomeText(source, pasted?.linkId);
  const inviteOutcome = remoteLinkOutcomeText(source, invite?.linkId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const permitted = useAtomValue(
    serverEnvironment.threadLinksRemote.permissionAtom(source.environmentId),
  );
  const capabilities = useEnvironmentServerConfig(source.environmentId)?.environment.capabilities;
  const invites = capabilities?.threadLinksRemoteInvites;
  const writing = capabilities?.threadLinksWrite === true;
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote, {
    reportFailure: false,
    reportDefect: false,
  });

  const run = async (
    key: string,
    input:
      | { action: "create-invite"; audience: ThreadLinkRemoteAudience; folderWrite?: boolean }
      | {
          action: "paste-invite";
          inviteUrl: string;
          audience: ThreadLinkRemoteAudience;
          folderWrite?: boolean;
        }
      | { action: "revoke-invite"; linkId: CommandId },
  ): Promise<ThreadRemoteLinkResult | null> => {
    if (busy !== null) return null;
    setBusy(key);
    setError(null);
    const payload = {
      ...input,
      commandId: CommandId.make(uuidv4()),
      threadId: source.id,
    };
    const result = await remoteCommand({ environmentId: source.environmentId, input: payload });
    setBusy(null);
    if (result._tag === "Success") return result.value;
    setError(remoteLinkFailureText(result));
    return null;
  };

  const createInvite = async () => {
    const result = await run("create", {
      action: "create-invite",
      audience,
      ...(writing ? { folderWrite: true } : {}),
    });
    if (result?.linkId && result.inviteUrl) {
      setInvite({
        linkId: result.linkId,
        url: result.inviteUrl,
        expiresAt: result.inviteExpiresAt,
      });
      setShowQr(false);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  };
  const pasteInvite = async () => {
    const result = await run("paste", {
      action: "paste-invite",
      inviteUrl: inviteText.trim(),
      audience,
      ...(writing ? { folderWrite: true } : {}),
    });
    if (result !== null) {
      setPasted({ linkId: result.linkId ?? null, matchCode: result.matchCode?.trim() || null });
      setInviteText("");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  };
  const revokeInvite = async () => {
    if (invite === null) return;
    const result = await run("revoke", { action: "revoke-invite", linkId: invite.linkId });
    if (result !== null) {
      setInvite(null);
      setShowQr(false);
    }
  };

  return (
    <View className="gap-5">
      <AudienceChoice value={audience} onChange={setAudience} writing={writing} />

      <ListSection title="Invite the other computer">
        <View className="gap-3 px-4 py-4">
          {invite === null ? (
            invites !== "ok" ? (
              <Text className="text-sm text-foreground-muted">
                {invites === "encryption-required"
                  ? remoteLinkErrorText({ message: "", reason: "encryption-required" })
                  : "Sign in to T3 Connect in Settings › Connections to create invites here. Or paste their invite below."}
              </Text>
            ) : (
              <RequestActionButton
                label={busy === "create" ? "Creating…" : "Create invite"}
                disabled={!permitted || busy !== null}
                onPress={() => void createInvite()}
              />
            )
          ) : inviteOutcome !== null ? (
            <Text className="text-base text-foreground">{inviteOutcome}</Text>
          ) : (
            <>
              <TextInput
                value={invite.url}
                editable={false}
                accessibilityLabel="Invite link"
                multiline
                className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
              />
              <View className="flex-row gap-2">
                <SmallButton label="Copy" onPress={() => copyTextWithHaptic(invite.url)} />
                <SmallButton
                  label="Share"
                  onPress={() => void Share.share({ message: invite.url })}
                />
                <SmallButton label="Show QR" onPress={() => setShowQr((current) => !current)} />
              </View>
              {showQr ? <InviteQr value={invite.url} /> : null}
              <Text className="text-sm text-foreground-muted">
                Expires in 24 hours. Works once.
              </Text>
              <SmallButton
                label={busy === "revoke" ? "Revoking…" : "Revoke invite"}
                danger
                disabled={busy !== null}
                onPress={() => void revokeInvite()}
              />
            </>
          )}
        </View>
      </ListSection>

      <ListSection title="Paste an invite from the other computer">
        <View className="gap-3 px-4 py-4">
          {pasted === null ? (
            <>
              <TextInput
                value={inviteText}
                onChangeText={setInviteText}
                placeholder="Invite link"
                accessibilityLabel="Invite link"
                autoCapitalize="none"
                autoCorrect={false}
                className="rounded-xl border border-border px-3 py-2 text-base text-foreground"
              />
              <RequestActionButton
                label={busy === "paste" ? "Linking…" : "Link"}
                disabled={!permitted || busy !== null || inviteText.trim().length === 0}
                onPress={() => void pasteInvite()}
              />
            </>
          ) : pastedOutcome !== null ? (
            <Text className="text-base text-foreground">{pastedOutcome}</Text>
          ) : (
            <View className="gap-1">
              <Text className="text-base text-foreground">
                Waiting for approval. Match code{" "}
                <Text className="font-t3-bold">{matchCode ?? "…"}</Text>
              </Text>
              <Text className="text-sm text-foreground-muted">
                Tell the other person this code.
              </Text>
            </View>
          )}
        </View>
      </ListSection>
      {error ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
