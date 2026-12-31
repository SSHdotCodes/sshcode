import { PencilIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore } from "../../composerDraftStore";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { promptWithVisibleLabels } from "./composerPromptHistory";
import { isUnchangedQueuedEdit, type RecoveredQueuedEdit } from "./recoveredQueuedEdits";

interface UnsentQueuedEditsProps {
  /** Saved edits of this chat's queued messages, without the one open in the composer. */
  readonly entries: ReadonlyArray<RecoveredQueuedEdit>;
  readonly cwd?: string | undefined;
  /** Null until the chat loads: nothing says yet whether a message is still queued. */
  readonly projection: {
    readonly runs: ReadonlyArray<{ readonly id: string; readonly status: string }>;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly attachments?: ReadonlyArray<unknown> | undefined;
    }>;
  } | null;
  /** Another edit is open or being restored. */
  readonly busy: boolean;
  /** Reopen the edit of a message that is still queued. */
  readonly onResume: (entry: RecoveredQueuedEdit) => void;
  /** Move an edit whose message already left the queue into the composer. */
  readonly onRestore: (entry: RecoveredQueuedEdit) => void;
  readonly onDiscard: (entry: RecoveredQueuedEdit) => void;
}

export function UnsentQueuedEdits({
  entries,
  cwd,
  projection,
  busy,
  onResume,
  onRestore,
  onDiscard,
}: UnsentQueuedEditsProps) {
  const privacy = usePrivacyMode();
  const drafts = useComposerDraftStore(
    useShallow((store) => entries.map((entry) => store.getComposerDraft(entry.draftId))),
  );
  if (projection === null) return null;
  const rows = entries.flatMap((entry, index) => {
    const draft = drafts[index];
    const attachments = projection.messages.find(
      (message) => message.id === entry.messageId,
    )?.attachments;
    // Opening an edit saves a copy before anything is typed; that copy is nothing to give back.
    if (isUnchangedQueuedEdit(entry, draft, attachments)) return [];
    // Restoring a still-queued message's edit would send it twice, so it reopens in place.
    const queued = projection.runs.some((run) => run.id === entry.runId && run.status === "queued");
    const preview = promptWithVisibleLabels(
      draft?.prompt ?? "",
      [...(entry.context?.records ?? []), ...(draft?.threadContexts ?? [])],
      privacy,
      false,
      cwd,
    ).trim();
    return [
      <ComposerBanner.Row key={entry.draftId}>
        <ComposerBanner.Icon>
          <PencilIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span className="shrink-0 text-muted-foreground">
            {queued ? "Unsaved edit" : "Unsent edit"}
          </span>
          <span className="min-w-0 flex-1 truncate">{preview}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => (queued ? onResume(entry) : onRestore(entry))}
          >
            {queued ? "Resume" : "Restore"}
          </Button>
          <Button size="xs" variant="ghost-muted" onClick={() => onDiscard(entry)}>
            Discard
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>,
    ];
  });
  if (rows.length === 0) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>{rows}</ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
