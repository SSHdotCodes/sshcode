import { enrichedModelDetails, enrichedModelReference } from "../lib/enrichedLinkPresentation";
import { collectModelLinks } from "@t3tools/shared/modelLinks";
import { useModelMentions } from "../state/model-mentions";
import { ComposerContextId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Linking, Platform } from "react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { parseLinkChip } from "@t3tools/shared/githubLinks";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { AssistantCitationSheet } from "./AssistantCitationSheet";
import { ComposerEditor as NativeComposerEditor } from "../native/T3ComposerEditor";
import type { ComposerEditorProps as NativeComposerEditorProps } from "../native/T3ComposerEditor";
import {
  appendComposerDraftAttachments,
  createComposerDraftContextHistory,
  getComposerDraftAfterSelection,
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  insertComposerDraftText,
  rememberComposerDraftSelection,
  setComposerDraftContext,
  setComposerContextImporting,
  useComposerDraft,
  useComposerDraftResetGeneration,
} from "../state/use-composer-drafts";
import { importComposerContextClipboard } from "../lib/composerContextClipboard";
import { useComposerDraftPersistence } from "../state/use-composer-draft-persistence";
import { mobilePreferencesAtom } from "../state/preferences";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { composerAutocorrectHost } from "../lib/composerAutocorrectHost";
import { appAtomRegistry } from "../state/atom-registry";
import { workspaceConnections } from "../state/workspace";
import { ComposerContextSheet } from "./ComposerContextSheet";
import { AppText as Text } from "./AppText";
import {
  composerDocumentAttachment,
  composerMentionPath,
  composerPromptLengthMessage,
  type ComposerDocumentAttachment,
} from "../lib/composerContext";

export type ComposerEditorProps = NativeComposerEditorProps & {
  readonly draftKey?: string | null;
  readonly hidden?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly onOpenMention?: (path: string) => void;
  /** Documents open in the file screen; pictures, video and PDF keep their native viewers. */
  readonly onOpenAttachment?: (attachment: ComposerDocumentAttachment) => void;
  /**
   * A resting composer is a target to type in, not a document to navigate. Its chips go inert
   * so a draft full of them can still be tapped anywhere to start writing; the caller focuses
   * the editor instead. Chips become live again once the composer is open.
   */
  readonly chipsInert?: boolean;
  /** Called instead of opening a chip while `chipsInert` is set. */
  readonly onInertChipPress?: () => void;
};

export function ComposerEditor({
  draftKey,
  hidden,
  environmentId,
  onOpenMention,
  onOpenAttachment,
  chipsInert,
  onInertChipPress,
  ...props
}: ComposerEditorProps) {
  const draft = useComposerDraft(draftKey ?? null);
  const readResetGeneration = useComposerDraftResetGeneration(draftKey ?? null);
  const models = useModelMentions(environmentId ?? draft.project?.environmentId, props.value);
  useComposerDraftPersistence(draftKey);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const preferredEnterBehavior = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.composerEnterBehavior
    : undefined;
  const sourceEnvironmentId = environmentId ?? draft.project?.environmentId;
  // Apple's keyboard autocorrects first, as always; SSHCode's corrector only looks at words it
  // left as typed (its replacements never read as a typed boundary). iOS only, like the editor.
  const fixTypos =
    Platform.OS === "ios" &&
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.composerAutocorrectEnabled !== false;
  const readPersonalWords = useAtomCommand(serverEnvironment.getComposerPersonalWords, {
    reportFailure: false,
  });
  useEffect(() => {
    if (!fixTypos || !sourceEnvironmentId) return;
    // Start loading the corrector before the first word is finished.
    composerAutocorrectHost.want(sourceEnvironmentId);
    composerAutocorrectHost.refreshPersonalWords(sourceEnvironmentId, () =>
      readPersonalWords({ environmentId: sourceEnvironmentId, input: {} }).then((result) =>
        result._tag === "Success" ? result.value : undefined,
      ),
    );
  }, [fixTypos, sourceEnvironmentId, readPersonalWords]);
  const contextHistory = useMemo(
    () => createComposerDraftContextHistory(sourceEnvironmentId),
    [draftKey, sourceEnvironmentId],
  );
  useEffect(() => () => contextHistory.dispose(), [contextHistory]);
  const changeText = (text: string) => {
    if (props.readOnly || props.editable === false) return;
    const restored = contextHistory.restore(
      text,
      draftKey ? getComposerDraftSnapshot(draftKey) : draft,
    );
    props.onChangeText(text);
    if (draftKey) {
      setComposerDraftContext(draftKey, restored.context);
      appendComposerDraftAttachments(draftKey, restored.attachments, { restore: true });
    }
  };
  const [selected, setSelected] = useState<{ source: string; start: number; end: number } | null>(
    null,
  );
  const importRef = useRef<AbortController | null>(null);
  const [importing, setImporting] = useState(false);
  useEffect(
    () => () => {
      importRef.current?.abort();
    },
    [draftKey],
  );
  const pasteContext = async (
    clipboard: Parameters<NonNullable<NativeComposerEditorProps["onPasteContext"]>>[0],
  ) => {
    if (!draftKey || importRef.current || props.readOnly || props.editable === false) return;
    const insertion = { text: clipboard.value, ...clipboard.selection };
    const controller = new AbortController();
    importRef.current = controller;
    setImporting(true);
    setComposerContextImporting(draftKey, true);
    try {
      const retained = getComposerDraftAfterSelection(draftKey, insertion);
      const result = await importComposerContextClipboard(
        clipboard,
        retained.attachments.length,
        controller.signal,
        appAtomRegistry
          .get(workspaceConnections.environmentsAtom)
          .map((environment) => environment.environmentId),
        retained.context?.records.length ?? 0,
      );
      if (!result) {
        insertComposerDraftText(draftKey, clipboard.text, insertion);
        return;
      }
      if (!insertComposerDraftContext(draftKey, result, insertion)) {
        Alert.alert(
          "Could not paste context",
          "Remove some attachments or context items from the draft, then paste again.",
        );
        return;
      }
      if (result.failures.length > 0)
        Alert.alert(
          "Some attachments could not be copied",
          "Reconnect to the source environment and copy them again. References without their files are marked unavailable.",
        );
    } catch (error) {
      if (!controller.signal.aborted)
        Alert.alert(
          "Could not paste context",
          error instanceof Error ? error.message : "Try copying again.",
        );
    } finally {
      setComposerContextImporting(draftKey, false);
      importRef.current = null;
      setImporting(false);
    }
  };
  const clipboardFragment = useMemo(
    () =>
      environmentId && draft.context
        ? encodeComposerContextFragment({
            version: 1,
            source: { environmentId },
            records: draft.context.records.map((record) => {
              if (!("attachmentId" in record)) return record;
              const attachment = draft.attachments.find(
                (entry) => entry.id === record.attachmentId,
              );
              return {
                ...record,
                attachmentId:
                  attachment?.uploadEnvironmentId === environmentId
                    ? (attachment.uploadedAttachmentId ?? record.attachmentId)
                    : record.attachmentId,
              };
            }),
          })
        : "",
    [environmentId, draft.context, draft.attachments],
  );
  const navigation = useNavigation();
  const selectedReference = selected
    ? collectComposerContextReferences(selected.source)[0]
    : undefined;
  const selectedSkillName = selected?.source.match(/^\p{Sc}(.+)$/u)?.[1];
  const selectedSkill = selectedSkillName
    ? props.skills?.find((skill) => skill.name === selectedSkillName)
    : undefined;
  const record = draft.context?.records.find(
    (entry) => entry.contextId === selectedReference?.contextId,
  );
  const selectedCitation = selected
    ? collectAssistantCitations(selected.source)[0]?.citation
    : undefined;
  const editable = !props.readOnly && props.editable !== false;
  // Edits apply only while the chip still sits where it was tapped.
  const selectedStillInDraft = () =>
    selected !== null && props.value.slice(selected.start, selected.end) === selected.source;
  const removeSelected = () => {
    if (selected && selectedStillInDraft()) {
      let { start, end } = selected;
      if (props.value[end] === " ") end += 1;
      else if (props.value[start - 1] === " ") start -= 1;
      let next = props.value.slice(0, start) + props.value.slice(end);
      let cursor = start;
      if (cursor >= next.length) {
        next = next.trimEnd();
        cursor = next.length;
      }
      changeText(next);
      props.onSelectionChange?.({ start: cursor, end: cursor });
    }
    setSelected(null);
  };
  const commentSelectedCitation = (comment: string) => {
    if (!selected || !selectedCitation || !selectedStillInDraft()) return true;
    const next = serializeAssistantCitation(
      withAssistantCitationComment(selectedCitation, comment),
    );
    const text = props.value.slice(0, selected.start) + next + props.value.slice(selected.end);
    const tooLong = composerPromptLengthMessage(text);
    if (tooLong) {
      Alert.alert("Comment not saved", tooLong);
      return false;
    }
    if (draftKey) {
      const cursor = selected.start + next.length;
      rememberComposerDraftSelection(draftKey, text, { start: cursor, end: cursor });
    }
    changeText(text);
    return true;
  };
  return (
    <>
      {/* Fabric recreates a hidden native view; its JS revision history must restart with it. */}
      <NativeComposerEditor
        key={hidden ? "hidden" : "visible"}
        {...props}
        readResetGeneration={draftKey ? readResetGeneration : props.readResetGeneration}
        models={models}
        enterBehavior={props.enterBehavior ?? preferredEnterBehavior}
        fixTypos={fixTypos}
        // Two correctors would fight over the same word.
        autoCorrect={props.autoCorrect}
        onChangeText={changeText}
        readOnly={props.readOnly || importing}
        onSubmit={importing ? undefined : props.onSubmit}
        clipboardFragment={clipboardFragment ?? undefined}
        onPasteContext={(clipboard) => void pasteContext(clipboard)}
        context={draft.context}
        onContextPress={(selection) => {
          if (chipsInert) {
            onInertChipPress?.();
            return;
          }
          const path = composerMentionPath(selection.source, draft.context);
          if (path && onOpenMention) {
            onOpenMention(path);
            return;
          }
          if (collectModelLinks(selection.source).length > 0) return;
          const model = enrichedModelReference(selection.source, models);
          if (model) {
            Alert.alert(model.label, enrichedModelDetails(model));
            return;
          }
          // A GitHub or Hugging Face chip opens its page, as the chip does on web.
          if (parseLinkChip(selection.source)) {
            void Linking.openURL(selection.source);
            return;
          }
          const document = composerDocumentAttachment(selection.source, draft.context);
          if (document && onOpenAttachment) {
            onOpenAttachment(document);
            return;
          }
          setSelected(selection);
        }}
        onSelectionChange={(selection) => {
          if (draftKey)
            rememberComposerDraftSelection(
              draftKey,
              getComposerDraftSnapshot(draftKey).text,
              selection,
            );
          props.onSelectionChange?.(selection);
        }}
      />
      {importing ? (
        <Text className="py-2 text-xs text-foreground-muted">Copying context…</Text>
      ) : null}
      {selectedCitation ? (
        <AssistantCitationSheet
          citation={selectedCitation}
          onClose={() => setSelected(null)}
          {...(editable
            ? { onCommentChange: commentSelectedCitation, onRemove: removeSelected }
            : {})}
        />
      ) : null}
      {selected && (selectedReference || selectedSkill) ? (
        <ComposerContextSheet
          label={
            selectedReference?.label ?? selectedSkill?.displayName ?? selectedSkill?.name ?? "Skill"
          }
          record={
            record ??
            (selectedSkill
              ? {
                  version: 1,
                  kind: "skill",
                  contextId: ComposerContextId.make("skill-preview"),
                  label: selectedSkill.name,
                  name: selectedSkill.name,
                }
              : undefined)
          }
          {...(selectedSkill?.description ? { skillDescription: selectedSkill.description } : {})}
          {...(selectedSkill?.path && onOpenMention
            ? {
                onOpenSkill: () => {
                  setSelected(null);
                  onOpenMention(selectedSkill.path!);
                },
              }
            : {})}
          onOpenThread={(thread) => {
            setSelected(null);
            navigation.navigate("Thread", {
              environmentId: String(thread.environmentId),
              threadId: String(thread.threadId),
            });
          }}
          environmentId={environmentId ?? draft.project?.environmentId}
          projectId={draft.project?.projectId}
          records={draft.context?.records}
          attachments={draft.attachments}
          onClose={() => setSelected(null)}
          onRemove={editable ? removeSelected : undefined}
        />
      ) : null}
    </>
  );
}
export type {
  ComposerEditorHandle,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "../native/T3ComposerEditor";
