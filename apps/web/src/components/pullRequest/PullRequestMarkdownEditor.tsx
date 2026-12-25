import { useState } from "react";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { isEditableFocused } from "~/lib/editableFocus";
import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { dropPullRequestEdit, keepPullRequestEdit, usePullRequestEdits } from "./pullRequestEdits";
import { PullRequestMarkdown } from "./PullRequestMarkdown";

/**
 * The box a body is rewritten in — a description, or a remark already posted. It keeps the draft
 * under `editKey` and nothing else: the caller sends the request, says whether it is still in
 * flight and drops the edit once it is saved, so the same box serves every mutation without knowing
 * which one it is.
 *
 * Preview renders through the same component the saved body will be read through, which is the
 * only way to see what a host's markdown will actually become before it is sent.
 */
export function PullRequestMarkdownEditor({
  editKey,
  value,
  cwd,
  environmentId,
  threadRef = null,
  placeholder,
  label,
  saving,
  allowEmpty = false,
  className,
  onSave,
  onCancel,
}: {
  /** From `pullRequestEditKey`. */
  readonly editKey: string;
  readonly value: string;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId;
  /** Thread the editor sits beside, so links in its preview follow the link target setting. */
  readonly threadRef?: ScopedThreadRef | null;
  readonly placeholder?: string | undefined;
  readonly label: string;
  readonly saving: boolean;
  /** A description may be cleared, which is how one is removed; a remark may not be emptied. */
  readonly allowEmpty?: boolean;
  readonly className?: string | undefined;
  readonly onSave: (next: string) => void;
  /** The box is to go; its words are already given up. */
  readonly onCancel: () => void;
}) {
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const edit = usePullRequestEdits((edits) => edits[editKey]);
  // Different words mean a different subject, and the draft starts again from them.
  const draft = edit?.from === value ? edit.text : value;
  const [preview, setPreview] = useState(false);
  // A box that comes back by itself leaves the cursor to whoever is typing somewhere else, also in
  // the same edit shown twice, and does not scroll the page to it.
  const [takeCursor] = useState(() => (box: HTMLTextAreaElement | null) => {
    if (box && !isEditableFocused()) box.focus({ preventScroll: edit !== undefined });
  });
  const cancel = () => {
    dropPullRequestEdit(editKey);
    onCancel();
  };
  // Escape is easy to hit, and rewritten words cannot be brought back. Cancel is a choice.
  const cancelByKey = () => {
    const answer =
      draft === value
        ? undefined
        : requestConfirmDialog("Discard your changes?", { variant: "destructive" });
    if (!answer) return cancel();
    void answer.then((discard) => {
      if (discard) cancel();
    });
  };
  const empty = draft.trim().length === 0;
  const saveDisabled = !canWriteSourceControl || saving || (empty && !allowEmpty);

  return (
    <div
      className={cn("space-y-2", className)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (
          event.key === "Enter" &&
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (
            !saveDisabled &&
            !event.repeat &&
            readEnvironmentScope(environmentId, AuthSourceControlWriteScope)
          )
            onSave(draft);
          return;
        }
        if (event.key !== "Escape" || saving) return;
        event.preventDefault();
        event.stopPropagation();
        cancelByKey();
      }}
    >
      <ToggleGroup
        aria-label="Markdown editor mode"
        variant="segmented"
        value={[preview ? "preview" : "write"]}
        disabled={saving}
        onValueChange={(next) => {
          const mode = next[0];
          if (mode === "write" || mode === "preview") setPreview(mode === "preview");
        }}
      >
        <Toggle value="write">Write</Toggle>
        <Toggle value="preview">Preview</Toggle>
      </ToggleGroup>
      {preview ? (
        <div className="rounded-lg border border-border/60 px-3 py-2">
          {empty ? (
            <p className="text-xs text-muted-foreground">Nothing to preview.</p>
          ) : (
            <PullRequestMarkdown
              text={draft}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
            />
          )}
        </div>
      ) : (
        <Textarea
          ref={takeCursor}
          disabled={saving}
          value={draft}
          rows={6}
          placeholder={placeholder}
          aria-label={label}
          onChange={(event) =>
            keepPullRequestEdit(editKey, { from: value, text: event.target.value })
          }
        />
      )}
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" disabled={saving} onClick={cancel}>
          Cancel
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={!canWriteSourceControl || saving || (empty && !allowEmpty)}
          onClick={() => {
            if (
              !readEnvironmentScope(environmentId, AuthSourceControlWriteScope) ||
              saving ||
              (empty && !allowEmpty)
            )
              return;
            onSave(draft);
          }}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}
