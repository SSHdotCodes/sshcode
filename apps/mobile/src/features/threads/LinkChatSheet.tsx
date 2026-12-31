import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  supportsRemoteThreadLinks,
  linkCandidates,
  linkDirectionNote,
  linkModelDisplayName,
  linkFolderDisplay,
  linkWorkspaceThreadId,
  matchesLinkSearch,
  type LinkFolderChoice,
} from "@t3tools/client-runtime/thread-links";
import { CommandId, EnvironmentId, type ServerProvider, ThreadId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ListChoiceRow } from "../../components/ListChoiceRow";
import { ListRowLayout } from "../../components/ListRowLayout";
import { ListSection } from "../../components/ListSection";
import { SegmentedControl } from "../../components/SegmentedControl";
import { uuidv4 } from "../../lib/uuid";
import {
  useEnvironmentServerConfig,
  useProjects,
  useThreadShell,
  useThreadShells,
} from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePrivacyLabel, usePrivacyMode } from "../../state/use-privacy-mode";
import { BotSheetFrame } from "../bots/BotSheetFrame";
import { RemoteLinkPane } from "./RemoteLinkPane";

type LinkChatParams = { readonly environmentId: string; readonly threadId: string };

/** "Link to another chat…": the phone's Link chats picker, with the Mac dialog's choices. */
export function LinkChatSheet({ route }: StaticScreenProps<LinkChatParams>) {
  const source = useThreadShell(
    scopeThreadRef(
      EnvironmentId.make(route.params.environmentId),
      ThreadId.make(route.params.threadId),
    ),
  );
  const remoteSupported = supportsRemoteThreadLinks(
    useEnvironmentServerConfig(source?.environmentId ?? null)?.environment.capabilities ?? {},
  );
  if (source === null)
    return (
      <BotSheetFrame title="Link chats">
        <Text className="px-6 pt-6 text-base text-foreground-muted">This chat is gone.</Text>
      </BotSheetFrame>
    );
  // Starting a link needs the server's links with other computers (see phoneLinkMenuEntries);
  // a stale route or deep link lands here without it.
  if (!remoteSupported)
    return (
      <BotSheetFrame title="Link chats">
        <Text className="px-6 pt-6 text-base text-foreground-muted">
          Linking chats is off on this computer.
        </Text>
      </BotSheetFrame>
    );
  return <LinkChatSheetContent key={`${source.environmentId}:${source.id}`} source={source} />;
}

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

function LinkChatSheetContent({ source }: { readonly source: EnvironmentThreadShell }) {
  const navigation = useNavigation();
  const [pane, setPane] = useState<"local" | "remote">("local");
  const [query, setQuery] = useState("");
  const [peerId, setPeerId] = useState<ThreadId | null>(null);
  const [folder, setFolder] = useState<LinkFolderChoice>("from");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const threads = useThreadShells();
  const config = useEnvironmentServerConfig(source.environmentId);
  const remoteSupported = supportsRemoteThreadLinks(config?.environment.capabilities ?? {});
  const activePane = remoteSupported ? pane : "local";
  const projects = useProjects();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(source.environmentId)) ?? EMPTY_PROVIDERS;
  const linkCommand = useAtomCommand(serverEnvironment.threadLinksCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const roots = useMemo(
    () =>
      new Map(
        projects
          .filter((project) => project.environmentId === source.environmentId)
          .map((project) => [project.id, project.workspaceRoot]),
      ),
    [projects, source.environmentId],
  );
  const directory = (thread: EnvironmentThreadShell) =>
    thread.worktreePath ?? roots.get(thread.projectId) ?? null;
  const displayFolder = (path: string | null) =>
    linkFolderDisplay(path, config?.scratchWorkspaceRoot, privacy);
  const modelLabel = (thread: EnvironmentThreadShell) =>
    linkModelDisplayName(thread.modelSelection, providers);
  const candidates = useMemo(() => linkCandidates(threads, source), [source, threads]);
  const visibleCandidates = candidates.filter((thread) => {
    const folder = displayFolder(directory(thread));
    return matchesLinkSearch(
      [
        privateLabel("Chat", thread.id, thread.title),
        folder.path ?? folder.label,
        modelLabel(thread),
        thread.modelSelection.model,
      ],
      query,
    );
  });
  const peer = visibleCandidates.find((thread) => thread.id === peerId);
  const sourcePath = directory(source);
  const peerPath = peer === undefined ? null : directory(peer);
  const sameFolder = sourcePath === peerPath;
  const sourceFolder = displayFolder(sourcePath);
  const peerFolder = displayFolder(peerPath);
  const peerTitle = peer === undefined ? "" : privateLabel("Chat", peer.id, peer.title);
  const direction =
    peer === undefined
      ? null
      : linkDirectionNote(source, peer, privateLabel("Chat", source.id, source.title), peerTitle);

  const folderChoices: ReadonlyArray<readonly [LinkFolderChoice, string, string | undefined]> = [
    ["from", `This chat's folder · ${sourceFolder.label}`, sourceFolder.path],
    ["other", `“${peerTitle}” folder · ${peerFolder.label}`, peerFolder.path],
    ["separate", "Each keeps its own", undefined],
  ];

  const submit = async () => {
    if (peer === undefined || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await linkCommand({
      environmentId: source.environmentId,
      input: {
        action: "link",
        commandId: CommandId.make(uuidv4()),
        threadId: source.id,
        peerThreadId: peer.id,
        workspaceThreadId: linkWorkspaceThreadId({
          sourceId: source.id,
          peerId: peer.id,
          sameFolder,
          choice: folder,
        }),
      },
    });
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      navigation.goBack();
      return;
    }
    const cause = squashAtomCommandFailure(result);
    setError(cause instanceof Error ? cause.message : "Could not link chats.");
    setSubmitting(false);
  };

  return (
    <BotSheetFrame
      title="Link chats"
      action={
        activePane === "local"
          ? {
              label: submitting ? "Linking…" : "Link",
              onPress: () => void submit(),
              disabled: peer === undefined || submitting,
            }
          : undefined
      }
    >
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 px-4 pt-2 pb-6"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {remoteSupported ? (
          <SegmentedControl
            options={[
              { value: "local", label: "This computer" },
              { value: "remote", label: "Another computer" },
            ]}
            selected={pane}
            onSelect={setPane}
            role="tab"
          />
        ) : null}
        {activePane === "remote" ? <RemoteLinkPane source={source} /> : null}
        {activePane === "local" ? (
          <ListSection>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search chats"
              accessibilityLabel="Search chats"
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              className="px-4 py-3 text-base"
            />
          </ListSection>
        ) : null}
        {activePane === "local" ? (
          <View className="gap-2">
            <ListSection title="Choose a chat" separated>
              {visibleCandidates.length === 0 ? (
                <ListRowLayout
                  label={
                    candidates.length === 0
                      ? "No other chats are available to link."
                      : "No matching chats"
                  }
                  disabled
                />
              ) : (
                visibleCandidates.map((thread) => (
                  <ListChoiceRow
                    key={thread.id}
                    label={privateLabel("Chat", thread.id, thread.title)}
                    description={`${displayFolder(directory(thread)).label} · ${modelLabel(thread)}`}
                    selected={peerId === thread.id}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setPeerId(thread.id);
                      setFolder("from");
                    }}
                  />
                ))
              )}
            </ListSection>
            {error ? (
              <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
                {error}
              </Text>
            ) : null}
          </View>
        ) : null}
        {activePane === "local" && peer ? (
          <View className="gap-2">
            <ListSection
              title="Shared folder"
              footer="Both agents are told to work here."
              separated
            >
              {sameFolder ? (
                <ListRowLayout
                  label={sourceFolder.label}
                  {...(sourceFolder.path === undefined ? {} : { description: sourceFolder.path })}
                />
              ) : (
                folderChoices.map(([choice, label, path]) => (
                  <ListChoiceRow
                    key={choice}
                    label={label}
                    {...(path === undefined ? {} : { description: path })}
                    selected={folder === choice}
                    onPress={() => setFolder(choice)}
                  />
                ))
              )}
            </ListSection>
            {direction ? (
              <Text className="px-2 text-sm text-foreground-muted">{direction}</Text>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </BotSheetFrame>
  );
}
