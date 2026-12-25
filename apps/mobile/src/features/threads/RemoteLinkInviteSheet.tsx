import {
  type PendingRemoteLinkInvite,
  pendingRemoteLinkInviteStore,
  pendingRemoteLinkMatchCode,
  remoteLinkInviteChats,
  remoteLinkInviteNote,
  remoteLinkInviteRequest,
  remoteLinkOutcomeText,
} from "@t3tools/client-runtime/thread-links";
import { CommandId, type ScopedThreadRef, type ThreadLinkRemoteAudience } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";

import { AppSheet } from "../../components/AppSheet";
import { AppText as Text } from "../../components/AppText";
import { ListChoiceRow } from "../../components/ListChoiceRow";
import { ListRowLayout } from "../../components/ListRowLayout";
import { ListSection } from "../../components/ListSection";
import { uuidv4 } from "../../lib/uuid";
import { useServerConfigs, useThreadShell, useThreadShells } from "../../state/entities";
import { useEnvironmentDisplayLabels } from "../../state/environment-labels";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePrivacyLabel } from "../../state/use-privacy-mode";
import { AudienceChoice, remoteLinkFailureText } from "./RemoteLinkPane";
import { RequestActionButton } from "./RequestActionButton";

interface LinkedInvite {
  /** The invite's `seq`, so the sheet stays up from the invite to the waiting state. */
  readonly seq: number;
  readonly host: string;
  readonly chat: ScopedThreadRef;
  readonly linkId: string | null;
  readonly matchCode: string | null;
}

/**
 * Opens when a Link invite reaches the phone (Open in SSHCode on the invite page). Nothing links
 * until the user picks a chat and presses Link, and the inviting side still approves. The secret
 * lives only in the in-memory invite store; Link and Cancel clear it.
 */
export function RemoteLinkInviteSheetHost({
  onOpen,
}: {
  readonly onOpen: (chat: ScopedThreadRef) => void;
}) {
  const pending = useSyncExternalStore(
    pendingRemoteLinkInviteStore.subscribe,
    pendingRemoteLinkInviteStore.get,
  );
  const [linked, setLinked] = useState<LinkedInvite | null>(null);
  // The invite works once. Clear it after the waiting state commits: clearing in the same tick
  // would render a frame with neither and close the sheet.
  useEffect(() => {
    if (linked !== null) pendingRemoteLinkInviteStore.clear();
  }, [linked]);
  const seq = linked?.seq ?? pending?.seq;
  if (seq === undefined) return null;
  return (
    <RemoteLinkInviteSheet
      key={seq}
      invite={pending}
      linked={linked}
      onLinked={setLinked}
      onDone={() => setLinked(null)}
      onOpen={onOpen}
    />
  );
}

function RemoteLinkInviteSheet(props: {
  readonly invite: PendingRemoteLinkInvite | null;
  readonly linked: LinkedInvite | null;
  readonly onLinked: (linked: LinkedInvite) => void;
  readonly onDone: () => void;
  readonly onOpen: (chat: ScopedThreadRef) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { invite, linked } = props;
  const outcome = remoteLinkOutcomeText(useThreadShell(linked?.chat ?? null), linked?.linkId);
  return (
    <AppSheet
      title={linked === null ? "Link with another computer" : (outcome ?? "Waiting for approval")}
      onClose={linked === null ? () => pendingRemoteLinkInviteStore.clear() : props.onDone}
      hideHeaderAction
      preventNativeDismiss={busy}
    >
      {linked !== null ? (
        <WaitingBody
          linked={linked}
          waiting={outcome === null}
          onDone={props.onDone}
          onOpen={props.onOpen}
        />
      ) : invite !== null ? (
        <InviteBody invite={invite} busy={busy} onBusy={setBusy} onLinked={props.onLinked} />
      ) : null}
    </AppSheet>
  );
}

function InviteBody(props: {
  readonly invite: PendingRemoteLinkInvite;
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly onLinked: (linked: LinkedInvite) => void;
}) {
  const { invite, busy } = props;
  const configs = useServerConfigs();
  const labels = useEnvironmentDisplayLabels();
  const privateLabel = usePrivacyLabel();
  const shells = useThreadShells();
  const chats = remoteLinkInviteChats(shells, configs);
  // None preselected: a link can read and change the chat's folder.
  const [picked, setPicked] = useState<ScopedThreadRef | null>(null);
  const [audience, setAudience] = useState<ThreadLinkRemoteAudience>("other");
  const [error, setError] = useState<string | null>(null);
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote, {
    reportFailure: false,
    reportDefect: false,
  });
  const chat = chats.find(
    (entry) => entry.environmentId === picked?.environmentId && entry.id === picked.threadId,
  );
  // Before a pick, describe every computer offering chats; after it, only the chat's.
  const computers = (chat === undefined ? chats : [chat]).map((entry) =>
    configs.get(entry.environmentId),
  );
  const writing = computers.some(
    (config) => config?.environment.capabilities.threadLinksWrite === true,
  );
  const switchOff = computers.some((config) => config?.settings.remoteLinks === false);
  const unsupported =
    configs.size > 0 &&
    ![...configs.values()].some((config) => config.settings.remoteLinks !== undefined);

  const link = async () => {
    if (chat === undefined || busy) return;
    const config = configs.get(chat.environmentId);
    props.onBusy(true);
    setError(null);
    const result = await remoteCommand({
      environmentId: chat.environmentId,
      input: remoteLinkInviteRequest({
        commandId: CommandId.make(uuidv4()),
        threadId: chat.id,
        inviteUrl: invite.inviteUrl,
        audience,
        writing: config?.environment.capabilities.threadLinksWrite === true,
        remoteLinks: config?.settings.remoteLinks,
      }),
    });
    props.onBusy(false);
    if (result._tag !== "Success") {
      setError(remoteLinkFailureText(result));
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    props.onLinked({
      seq: invite.seq,
      host: invite.host,
      chat: { environmentId: chat.environmentId, threadId: chat.id },
      linkId: result.value.linkId ?? null,
      matchCode: result.value.matchCode?.trim() || null,
    });
  };

  return (
    <ScrollView
      contentContainerClassName="gap-5 p-4 pb-8"
      contentInsetAdjustmentBehavior="automatic"
    >
      <Text className="px-2 text-sm text-foreground-muted">
        Invite from <Text className="font-t3-bold text-foreground">{invite.host}</Text>.{" "}
        {remoteLinkInviteNote(writing)}
      </Text>
      {unsupported ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {configs.size === 1
            ? "This computer can't link chats with other computers."
            : "None of your computers can link chats with other computers."}
        </Text>
      ) : (
        <>
          <ListSection title="Chat to link" separated>
            {chats.length === 0 ? (
              <ListRowLayout
                label={
                  // Right after a cold launch from the invite page the computers are still
                  // connecting; "No chats yet" would be wrong for a moment.
                  configs.size === 0
                    ? "Connecting to your computers…"
                    : "No chats yet. Start one, then open the invite again."
                }
                disabled
              />
            ) : (
              chats.map((entry) => {
                const computer =
                  labels.get(entry.environmentId) ??
                  configs.get(entry.environmentId)?.environment.label;
                return (
                  <ListChoiceRow
                    key={`${entry.environmentId}:${entry.id}`}
                    label={privateLabel("Chat", entry.id, entry.title || "New chat")}
                    {...(configs.size > 1 && computer
                      ? { description: privateLabel("Computer", entry.environmentId, computer) }
                      : {})}
                    selected={entry.environmentId === chat?.environmentId && entry.id === chat.id}
                    disabled={busy}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setPicked({ environmentId: entry.environmentId, threadId: entry.id });
                    }}
                  />
                );
              })
            )}
          </ListSection>
          <AudienceChoice value={audience} onChange={setAudience} writing={writing} />
          {switchOff ? (
            <Text className="px-2 text-sm text-foreground-muted">
              This also turns on linking with other computers here. You can turn it off in Settings
              › Connections.
            </Text>
          ) : null}
        </>
      )}
      {error ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row gap-2">
        <View className="flex-1">
          <RequestActionButton
            label="Cancel"
            tone="secondary"
            disabled={busy}
            onPress={() => pendingRemoteLinkInviteStore.clear()}
          />
        </View>
        {unsupported ? null : (
          <View className="flex-1">
            <RequestActionButton
              label={busy ? "Linking…" : "Link"}
              disabled={busy || chat === undefined}
              onPress={() => void link()}
            />
          </View>
        )}
      </View>
    </ScrollView>
  );
}

function WaitingBody(props: {
  readonly linked: LinkedInvite;
  readonly waiting: boolean;
  readonly onDone: () => void;
  readonly onOpen: (chat: ScopedThreadRef) => void;
}) {
  const { linked } = props;
  const shell = useThreadShell(linked.chat);
  // Older hosts send the code a moment later, on the link itself.
  const matchCode = pendingRemoteLinkMatchCode(shell, linked.linkId, linked.matchCode);
  return (
    <ScrollView
      contentContainerClassName="gap-5 p-4 pb-8"
      contentInsetAdjustmentBehavior="automatic"
    >
      {props.waiting ? (
        <>
          <Text className="px-2 text-sm text-foreground-muted">
            {linked.host} sees the same code and presses Approve. Tell them the code if you're not
            sure it's them.
          </Text>
          <View className="gap-1 px-2">
            <Text className="text-sm text-foreground-muted">Match code</Text>
            <Text
              selectable
              accessibilityLiveRegion="polite"
              className="font-mono text-3xl tracking-widest text-foreground"
            >
              {matchCode ?? "…"}
            </Text>
          </View>
        </>
      ) : null}
      <View className="flex-row gap-2">
        <View className="flex-1">
          <RequestActionButton label="Done" tone="secondary" onPress={props.onDone} />
        </View>
        <View className="flex-1">
          <RequestActionButton
            label="Open chat"
            onPress={() => {
              props.onDone();
              props.onOpen(linked.chat);
            }}
          />
        </View>
      </View>
    </ScrollView>
  );
}
