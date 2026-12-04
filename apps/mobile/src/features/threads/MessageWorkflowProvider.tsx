import { downloadEnvironmentFile, environmentFileIdentity } from "../../lib/environmentFileCache";
import { useNavigation } from "@react-navigation/native";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  sameMessageRewindPlan,
  type MessageRewindPlan,
} from "@t3tools/client-runtime/state/thread-checkpoints";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Alert } from "react-native";
import { MessageMenuContext, type MessageMenuAction } from "../../native/MessageMenuContext";
import type { ThreadFeedMessage } from "../../lib/threadActivity";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  appendComposerDraftAttachments,
  getComposerDraftSnapshot,
  setComposerDraftContext,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { assetEnvironment } from "../../state/assets";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { environmentSession } from "../../state/session";
import { COMPOSER_ATTACHMENT_DIRECTORY } from "../../lib/composerAttachmentFiles";
import type { DraftComposerAttachment } from "../../lib/composerImages";
import * as Option from "effect/Option";
import { useV2ItemSupport } from "../../state/v2-item-support";
import { waitForThreadShellReady } from "./threadForkNavigation";
import {
  canForkMessage,
  editMessageConfirmationText,
  editMessageTarget,
  forkMessageInput,
  mergeRewoundPrompt,
  revertMessageInput,
  rollbackSettled,
} from "./messageWorkflows";

const EMPTY_MENU_ACTIONS: ReadonlyArray<MessageMenuAction> = [];
const NULL_TARGET_ATOM = Atom.make<MessageRewindPlan | null>(null).pipe(
  Atom.withLabel("mobile-edit-message-target:null"),
);

export function MessageWorkflowProvider(props: {
  readonly children: ReactNode;
  readonly message: ThreadFeedMessage;
  readonly projectedItem: NonNullable<ThreadFeedMessage["projectedItem"]>;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly draftKey: string | null;
  readonly canOperate: boolean;
  readonly supportsRollback: boolean;
  readonly active: boolean;
  readonly rewindInProgress: boolean;
  readonly onRewindingChange: (rewinding: boolean) => void;
}) {
  const navigation = useNavigation();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const fork = useAtomCommand(threadEnvironment.forkFromRun, { reportFailure: false });
  const revert = useAtomCommand(threadEnvironment.revertCheckpoint, { reportFailure: false });
  const latestRef = useRef({ props, navigation, createAssetUrl, fork, revert });
  useLayoutEffect(() => {
    latestRef.current = { props, navigation, createAssetUrl, fork, revert };
  }, [props, navigation, createAssetUrl, fork, revert]);

  // Only completed assistant messages can be forked — skip subscribing to
  // threadAtom on user rows, streaming rows, and read-only threads.
  const projectedInner = props.projectedItem.item;
  const mayFork =
    props.canOperate &&
    !busy &&
    props.message.runId !== null &&
    projectedInner.type === "assistant_message" &&
    projectedInner.status === "completed";
  const support = useV2ItemSupport(
    mayFork
      ? {
          environmentId: props.environmentId,
          sourceThreadId: props.message.sourceThreadId,
          sourceItemId: props.projectedItem.sourceItemId,
        }
      : null,
  );

  // Only idle, local user turns with rollback support can be edited — skip
  // creating a per-row threadAtom subscription on assistant rows and during active runs.
  const mayEdit =
    props.canOperate &&
    props.draftKey !== null &&
    props.supportsRollback &&
    !props.active &&
    !props.rewindInProgress &&
    !busy &&
    props.message.role === "user" &&
    props.message.visibility === "local" &&
    props.message.sourceThreadId === props.threadId &&
    (props.message.inputIntent === "turn_start" || props.message.inputIntent === "queued_turn") &&
    props.message.runId !== null;
  const targetAtom = useMemo(
    () =>
      mayEdit
        ? Atom.make((get) => {
            const projection =
              get(
                environmentThreadDetails.threadAtom(
                  scopeThreadRef(props.environmentId, props.threadId),
                ),
              )?.projection ?? null;
            return editMessageTarget({
              message: props.message,
              projection,
              threadId: props.threadId,
              canOperate: props.canOperate && props.draftKey !== null,
              supportsRollback: props.supportsRollback,
              active: props.active || props.rewindInProgress || busy,
            });
          }).pipe(Atom.withEquality(sameMessageRewindPlan))
        : NULL_TARGET_ATOM,
    [
      mayEdit,
      props.environmentId,
      props.threadId,
      props.message,
      props.canOperate,
      props.draftKey,
      props.supportsRollback,
      props.active,
      props.rewindInProgress,
      busy,
    ],
  );
  const target = useAtomValue(targetAtom);
  const canFork =
    mayFork &&
    canForkMessage({
      canOperate: props.canOperate && !busy,
      runStatus: support.run?.status,
      projectedItem: props.projectedItem,
      capabilities: support.providerSession?.capabilities,
    });
  const forkRunId = canFork ? props.message.runId : null;
  const editRunId = target !== null && props.draftKey !== null ? props.message.runId : null;
  const editDraftKey = target !== null && editRunId !== null ? props.draftKey : null;
  const onPressFork = useCallback(() => {
    if (forkRunId === null || busyRef.current) return;
    const current = latestRef.current;
    const currentProps = current.props;
    busyRef.current = true;
    setBusy(true);
    const targetThreadId = ThreadId.make(uuidv4());
    void current
      .fork(
        forkMessageInput(
          currentProps.environmentId,
          currentProps.message.sourceThreadId,
          targetThreadId,
          forkRunId,
          currentProps.threadTitle,
        ),
      )
      .then(async (result) => {
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        const atom = environmentThreadShells.threadShellAtom(
          scopeThreadRef(currentProps.environmentId, targetThreadId),
        );
        const ready = await waitForThreadShellReady({
          read: () => appAtomRegistry.get(atom) !== null,
        });
        if (!ready)
          throw new Error(
            "The fork was created, but its chat did not reach this device. Reconnect and open it from the chat list.",
          );
        current.navigation.navigate("Thread", {
          environmentId: currentProps.environmentId,
          threadId: targetThreadId,
        });
      })
      .catch((error: unknown) =>
        Alert.alert("Could not open fork", error instanceof Error ? error.message : "Try again."),
      )
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  }, [forkRunId]);

  const onPressEdit = useCallback(() => {
    if (target === null || editDraftKey === null || editRunId === null) return;
    const perform = async (restoreFiles: boolean) => {
      const current = latestRef.current;
      const currentProps = current.props;
      if (busyRef.current || currentProps.rewindInProgress) return;
      const ref = scopeThreadRef(currentProps.environmentId, currentProps.threadId);
      const atom = environmentThreadDetails.threadAtom(ref);
      const projection = appAtomRegistry.get(atom)?.projection ?? null;
      if (
        !sameMessageRewindPlan(
          editMessageTarget({
            message: currentProps.message,
            projection,
            threadId: currentProps.threadId,
            canOperate: currentProps.canOperate,
            supportsRollback: currentProps.supportsRollback,
            active:
              currentProps.active || !currentProps.canOperate || !currentProps.supportsRollback,
          }),
          target,
        )
      ) {
        Alert.alert(
          "Can't edit message",
          "The conversation changed. Try again when the run is finished.",
        );
        return;
      }
      busyRef.current = true;
      setBusy(true);
      currentProps.onRewindingChange(true);
      const commandId = CommandId.make(uuidv4());
      const preparedFiles: DraftComposerAttachment[] = [];
      const preparedPaths: string[] = [];
      try {
        if (currentProps.message.attachments.length > 0) {
          const preparedConnection = appAtomRegistry.get(
            environmentSession.preparedConnectionValueAtom(currentProps.environmentId),
          );
          if (Option.isNone(preparedConnection))
            throw new Error("Reconnect to restore this message's attachments.");
          const { Directory, File, Paths } = await import("expo-file-system");
          const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
          directory.create({ idempotent: true, intermediates: true });
          for (const attachment of currentProps.message.attachments) {
            const resource = { _tag: "attachment", attachmentId: attachment.id } as const;
            const result = await current.createAssetUrl({
              environmentId: currentProps.environmentId,
              input: { resource },
            });
            if (result._tag !== "Success") throw new Error(`Could not load ${attachment.name}.`);
            const url = resolveAssetUrl(
              preparedConnection.value.httpBaseUrl,
              result.value.relativeUrl,
            );
            if (!url) throw new Error(`Could not load ${attachment.name}.`);
            const file = new File(directory, `${uuidv4()}-attachment`);
            preparedPaths.push(file.uri);
            await downloadEnvironmentFile(url, file, environmentFileIdentity(resource));
            const common = {
              id: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
              fileUri: file.uri,
              uploadedAttachmentId: attachment.id,
              uploadEnvironmentId: currentProps.environmentId,
            };
            preparedFiles.push(
              attachment.type === "image"
                ? { ...common, type: "image", previewUri: file.uri }
                : {
                    ...common,
                    type: "file",
                    ...(attachment.type === "file" &&
                    "source" in attachment &&
                    attachment.source?._tag === "pasted-text"
                      ? { source: attachment.source }
                      : {}),
                  },
            );
          }
        }
        const refreshed = appAtomRegistry.get(atom)?.projection ?? null;
        const refreshedProps = latestRef.current.props;
        if (
          !sameMessageRewindPlan(
            editMessageTarget({
              message: refreshedProps.message,
              projection: refreshed,
              threadId: refreshedProps.threadId,
              canOperate: refreshedProps.canOperate,
              supportsRollback: refreshedProps.supportsRollback,
              active: refreshedProps.active,
            }),
            target,
          )
        )
          throw new Error("The conversation changed. Try again when the run is finished.");
        await new Promise<void>((resolve, reject) => {
          let accepted = false;
          let finished = false;
          let unsubscribe = () => {};
          const finish = (error?: Error) => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            unsubscribe();
            if (error) reject(error);
            else resolve();
          };
          const inspect = () => {
            const nextProjection = appAtomRegistry.get(atom)?.projection;
            if (!nextProjection) return;
            const status = rollbackSettled(nextProjection, editRunId, target.turnCount, commandId);
            if (status === "failed")
              finish(
                new Error(nextProjection.thread.rollbackFailure?.message ?? "Could not rewind."),
              );
            else if (accepted && status === "complete") finish();
          };
          const timeout = setTimeout(
            () =>
              finish(
                new Error(
                  "The rewind is still pending. Check the conversation before trying again.",
                ),
              ),
            120_000,
          );
          unsubscribe = appAtomRegistry.subscribe(atom, inspect);
          void latestRef.current
            .revert(
              revertMessageInput(
                refreshedProps.environmentId,
                refreshedProps.threadId,
                target.turnCount,
                commandId,
                restoreFiles && target.canRestoreFiles,
              ),
            )
            .then((result) => {
              if (result._tag === "Failure") {
                const error = squashAtomCommandFailure(result);
                finish(error instanceof Error ? error : new Error(String(error)));
                return;
              }
              accepted = true;
              inspect();
            })
            .catch((error: unknown) =>
              finish(error instanceof Error ? error : new Error("Could not rewind.")),
            );
        });
        const restored = mergeRewoundPrompt(
          getComposerDraftSnapshot(editDraftKey),
          latestRef.current.props.message,
          preparedFiles,
        );
        setComposerDraftText(editDraftKey, restored.text);
        if (restored.context) setComposerDraftContext(editDraftKey, restored.context);
        appendComposerDraftAttachments(editDraftKey, restored.attachments, { restore: true });
        if (restored.duplicates.length > 0) {
          const { File } = await import("expo-file-system");
          for (const attachment of restored.duplicates) {
            try {
              if (attachment.fileUri) new File(attachment.fileUri).delete();
            } catch {
              /* Best effort cleanup. */
            }
          }
        }
        preparedPaths.length = 0;
      } catch (error) {
        if (preparedPaths.length > 0) {
          const { File } = await import("expo-file-system");
          for (const path of preparedPaths) {
            try {
              new File(path).delete();
            } catch {
              /* Best effort cleanup. */
            }
          }
        }
        Alert.alert(
          "Could not edit message",
          error instanceof Error ? error.message : "Try again.",
        );
      } finally {
        busyRef.current = false;
        setBusy(false);
        latestRef.current.props.onRewindingChange(false);
      }
    };
    // Stopped right away and nothing changed on disk: one tap, no questions.
    if (target.skipConfirmation) {
      void perform(false);
      return;
    }
    if (!target.canRestoreFiles) {
      Alert.alert("Edit and resend?", editMessageConfirmationText(target), [
        { text: "Cancel", style: "cancel" },
        {
          text: "Edit and resend",
          onPress: () => {
            void perform(false);
          },
        },
      ]);
      return;
    }
    Alert.alert("Edit and resend?", editMessageConfirmationText(target), [
      { text: "Cancel", style: "cancel" },
      {
        text: "Revert files too",
        style: "destructive",
        onPress: () =>
          Alert.alert("Revert files too?", "Files changed since then will be restored.", [
            { text: "Cancel", style: "cancel" },
            {
              text: "Revert files too",
              style: "destructive",
              onPress: () => {
                void perform(true);
              },
            },
          ]),
      },
      {
        text: "Revert and keep changes",
        onPress: () => {
          void perform(false);
        },
      },
    ]);
  }, [editDraftKey, editRunId, target]);

  const hasEditAction = target !== null && editDraftKey !== null && editRunId !== null;
  const editInline = target?.stoppedLatestRun === true;
  const items = useMemo<ReadonlyArray<MessageMenuAction>>(() => {
    if (forkRunId === null && !hasEditAction) return EMPTY_MENU_ACTIONS;
    if (forkRunId !== null && hasEditAction) {
      return [
        { text: "Fork from here", icon: "arrow.triangle.branch", onPress: onPressFork },
        { text: "Edit and resend", icon: "pencil", inline: editInline, onPress: onPressEdit },
      ];
    }
    if (forkRunId !== null) {
      return [{ text: "Fork from here", icon: "arrow.triangle.branch", onPress: onPressFork }];
    }
    return [{ text: "Edit and resend", icon: "pencil", inline: editInline, onPress: onPressEdit }];
  }, [editInline, forkRunId, hasEditAction, onPressEdit, onPressFork]);
  return <MessageMenuContext value={items}>{props.children}</MessageMenuContext>;
}
