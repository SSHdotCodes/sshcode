import type { StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  linkWriteWarning,
  remoteLinkEndedReasonText,
  remoteLinkFolderAccess,
  remoteLinkPeerName,
  supportsRemoteThreadLinks,
  threadLinkEntryById,
} from "@t3tools/client-runtime/thread-links";
import { linkShortFolder } from "@t3tools/client-runtime/thread-links";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { Alert, ScrollView, Switch, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ListChoiceRow } from "../../components/ListChoiceRow";
import { ListRowLayout } from "../../components/ListRowLayout";
import { ListSection } from "../../components/ListSection";
import { formatTranscriptTimestamp } from "../../lib/time";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig, useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotSheetFrame } from "../bots/BotSheetFrame";
import { RequestActionButton } from "./RequestActionButton";

type LinkSettingsParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly linkId: string;
};

/** Per-link settings for a chat linked with another computer. */
export function LinkSettingsSheet({ route }: StaticScreenProps<LinkSettingsParams>) {
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const threadId = ThreadId.make(route.params.threadId);
  const linkId = CommandId.make(route.params.linkId);
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const capabilities = useEnvironmentServerConfig(environmentId)?.environment.capabilities;
  const supported = supportsRemoteThreadLinks(capabilities ?? {});
  const entry = thread === null ? undefined : threadLinkEntryById(thread, linkId);
  const link = entry?.link;
  const remote = entry?.kind === "remote" ? entry.remote : undefined;
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote, {
    reportFailure: false,
    reportDefect: false,
  });
  const linksCommand = useAtomCommand(serverEnvironment.threadLinksCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const [busy, setBusy] = useState(false);

  if (!supported || thread === null || link === undefined || remote === undefined) {
    return (
      <BotSheetFrame title="Link settings">
        <Text className="px-6 pt-6 text-base text-foreground-muted">This link is gone.</Text>
      </BotSheetFrame>
    );
  }

  const setPolicy = async (
    patch:
      | { incoming: "deliver" | "hold" }
      | { folder: "off" | "read"; folderWrite?: boolean }
      | { showModel: boolean },
  ) => {
    if (busy) return;
    setBusy(true);
    const result = await remoteCommand({
      environmentId,
      input: {
        action: "set-policy",
        commandId: CommandId.make(uuidv4()),
        threadId,
        linkId,
        ...patch,
      },
    });
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    Alert.alert(
      "Could not change link settings",
      error instanceof Error ? error.message : "Try again.",
    );
  };
  const unlink = async () => {
    if (busy) return;
    setBusy(true);
    const result = await linksCommand({
      environmentId,
      input: {
        action: "unlink",
        commandId: CommandId.make(uuidv4()),
        threadId,
        linkId,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    Alert.alert("Could not unlink chats", error instanceof Error ? error.message : "Try again.");
  };

  const ended = remote.state === "ended";
  const peerModel = remote.peerModel?.trim();
  return (
    <BotSheetFrame title="Link settings">
      <ScrollView contentContainerStyle={{ padding: 16, gap: 18, paddingBottom: 40 }}>
        {ended ? (
          <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
            {remote.endedReason
              ? remoteLinkEndedReasonText(remote.endedReason)
              : "This link has ended."}
          </Text>
        ) : null}
        <ListSection title="Incoming messages" separated>
          <ListChoiceRow
            label="Deliver"
            selected={remote.policy.incoming === "deliver"}
            disabled={busy || ended}
            onPress={() => void setPolicy({ incoming: "deliver" })}
          />
          <ListChoiceRow
            label="Hold for my review"
            selected={remote.policy.incoming === "hold"}
            disabled={busy || ended}
            onPress={() => void setPolicy({ incoming: "hold" })}
          />
        </ListSection>
        <ListSection title="My folder" separated>
          <ListChoiceRow
            label="Off"
            selected={remote.policy.folder === "off"}
            disabled={busy || ended}
            onPress={() => void setPolicy({ folder: "off" })}
          />
          <ListChoiceRow
            label="Read"
            description={
              thread.worktreePath === null
                ? "This chat's folder"
                : linkShortFolder(thread.worktreePath)
            }
            selected={remote.policy.folder === "read" && remote.policy.folderWrite !== true}
            disabled={busy || ended}
            onPress={() => void setPolicy({ folder: "read" })}
          />
          {capabilities?.threadLinksWrite === true ? (
            <ListChoiceRow
              label="Read and write"
              selected={remote.policy.folder === "read" && remote.policy.folderWrite === true}
              disabled={busy || ended}
              onPress={() => {
                if (remote.policy.folderWrite === true) return;
                Alert.alert(
                  "Allow writing?",
                  linkWriteWarning(`Linked chat “${remoteLinkPeerName(remote)}”`),
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Allow writing",
                      onPress: () => void setPolicy({ folder: "read", folderWrite: true }),
                    },
                  ],
                );
              }}
            />
          ) : null}
        </ListSection>
        <ListSection>
          <ListRowLayout
            label="Show my model"
            accessory={
              <Switch
                value={remote.policy.showModel}
                disabled={busy || ended}
                onValueChange={(showModel) => void setPolicy({ showModel })}
              />
            }
          />
        </ListSection>
        <ListSection title="Other side">
          <View className="gap-1 px-4 py-3">
            <Text className="text-base font-semibold text-foreground">
              {remote.peerName.trim() || "Another computer"}
            </Text>
            <Text className="text-sm text-foreground-muted">
              {peerModel ? `Model: ${peerModel}` : "Model hidden"}
            </Text>
            <Text className="text-sm text-foreground-muted">
              {remote.offlineSince !== undefined
                ? `Offline since ${formatTranscriptTimestamp(remote.offlineSince)}`
                : remote.peerWorking
                  ? "Working"
                  : "Idle"}
            </Text>
            <Text className="text-sm text-foreground-muted">
              {remote.peerFolder
                ? `Their folder: “${remote.peerFolder.label}” (${remoteLinkFolderAccess(remote.peerFolder)})`
                : "Their folder: not shared"}
            </Text>
          </View>
        </ListSection>
        <RequestActionButton
          label={ended ? "Remove" : "Unlink"}
          tone="danger"
          disabled={busy}
          onPress={() => void unlink()}
        />
      </ScrollView>
    </BotSheetFrame>
  );
}
