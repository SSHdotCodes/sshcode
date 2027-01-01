import { usePrivateComputers } from "../hooks/usePrivacyMode";
import { DefaultHarnessMascot } from "../components/DefaultHarnessMascot";
import { confirmIdeas } from "../components/notes/pendingIdeas";
import { NoteAddField } from "../components/NoteAddField";
import { useAtomValue } from "@effect/atom-react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isUnanswered, isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { NoteId, type EnvironmentId, type Note, type NoteOperation } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import {
  ChevronDownIcon,
  GripVerticalIcon,
  ListChecksIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
} from "lucide-react";
import {
  type ClipboardEvent,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { SidebarInset } from "../components/ui/sidebar";
import { Skeleton } from "../components/ui/skeleton";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { isElectron } from "../env";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useKeptKeys, useKeptState } from "../hooks/useKeptState";
import { useKeptText } from "../hooks/useKeptText";
import { useScratchProject } from "../hooks/useScratchProject";
import { useStableCallback } from "../hooks/useStableCallback";
import { readLocalApi } from "../localApi";
import { reorderAccessibility } from "../lib/reorderAccessibility";
import { cn } from "../lib/utils";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  usePrimaryEnvironmentPending,
} from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { useAddNote, useNotesComputer } from "../hooks/useNotes";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

/** Deleted ideas cannot be brought back, so every delete asks first. */
async function confirmDelete(message: string) {
  return (await readLocalApi()?.dialogs.confirm(message, { variant: "destructive" })) ?? false;
}

function noteFailure(result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>) {
  if (isUnconfirmed(result))
    return "Could not confirm the change. Check Notes before trying again.";
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error && cause.message ? cause.message : "Could not save this idea.";
}

type IdeaDraft = {
  item: Note;
  base: string;
  text: string;
  pending: string | undefined;
  failure?: string;
};

function hasIdeaEdit(draft: IdeaDraft | null, savedText = draft?.item.text) {
  const text = draft?.text.trim();
  if (!text) return false;
  // Putting the original words back must also undo a save still on its way.
  if (text === draft?.base) return !!draft.pending && text !== draft.pending;
  return text !== savedText;
}

// Moving an idea to the other list replaces its checkbox. If Done is
// collapsed, its disclosure is the way to get back to that idea.
function keepIdeaFocus(slot: HTMLSpanElement | null) {
  if (!slot) return;
  return () => {
    if (!slot.contains(document.activeElement)) return;
    const list = slot.closest("[data-ideas]");
    const id = slot.dataset.idea;
    queueMicrotask(() => {
      if (!list?.isConnected || !id || slot.isConnected || document.activeElement !== document.body)
        return;
      const toggle = list.querySelector<HTMLElement>(
        `[data-idea="${CSS.escape(id)}"] [role="checkbox"]`,
      );
      (
        toggle ??
        list.querySelector<HTMLElement>('[aria-controls="notes-done"][aria-expanded="false"]')
      )?.focus();
    });
  };
}

function NoteRow({
  environmentId,
  entry,
  canEdit: editable,
  mutate,
  remove,
  startChat,
}: {
  readonly environmentId: EnvironmentId;
  /** Only the id remains when this computer dropped an idea while it was being edited. */
  readonly entry: Note | NoteId;
  readonly canEdit: boolean;
  readonly mutate: (operation: NoteOperation) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly remove: (item: Note) => void;
  readonly startChat: (text: string) => void;
}) {
  const deleted = typeof entry === "string";
  const id = deleted ? entry : entry.id;
  const [draft, setDraft] = useKeptState<IdeaDraft | null>(
    `idea:${environmentId}:${id}`,
    null,
    hasIdeaEdit,
  );
  const item = deleted ? draft?.item : entry;
  const canEdit = editable && !deleted;
  const text = draft?.text;
  const textId = useId();
  const trimmed = text?.trim();
  // The first save may arrive while the same person is already typing the next change.
  const savedText = item?.text ?? "";
  const base = savedText === draft?.pending ? savedText : (draft?.base ?? savedText);
  const changed = hasIdeaEdit(draft, savedText);
  const conflict = deleted || (changed && base !== savedText);
  // After a restart the list may be the only confirmation that this edit was saved.
  const confirmed = !deleted && savedText === trimmed && savedText !== draft?.item.text;
  useEffect(() => {
    if (confirmed || (deleted && !changed)) setDraft(null);
  }, [changed, confirmed, deleted, setDraft]);
  const cancelBlur = useRef(false);
  const saving = useRef<{ draft: IdeaDraft; result: ReturnType<typeof mutate> } | null>(null);
  const save = async () => {
    if (!draft) return;
    if (saving.current?.draft === draft) {
      await saving.current.result;
      return;
    }
    if (!changed || !trimmed) {
      setDraft(null);
      return;
    }
    if (!canEdit || conflict) return;
    const stillCurrent = setDraft(draft);
    const result = mutate({
      type: "updateText",
      id,
      text: trimmed,
      expectedText: base,
      ...(draft.pending && draft.pending !== base ? { pendingText: draft.pending } : {}),
    });
    saving.current = { draft, result };
    const saved = await result;
    if (saving.current?.draft === draft) saving.current = null;
    if (!stillCurrent()) return;
    if (saved._tag === "Success") {
      setDraft(null);
      return;
    }
    // Another idea can save successfully while this edit still needs a retry. Without an answer
    // these words can be saved all the same, so the list showing them is no one else's change.
    setDraft({
      ...draft,
      ...(isUnanswered(saved) ? { pending: trimmed } : {}),
      failure: noteFailure(saved),
    });
  };
  // A shortcut can take the field away without a blur. Keep unsaved edits across that trip.
  const saveOnLeaving = useEffectEvent(save);
  const editing = draft !== null;
  useEffect(() => {
    if (!editing) return;
    let leaving: Promise<void> | undefined;
    const flush = (event: Event) => {
      if (event instanceof CustomEvent) event.detail?.waitUntil?.(leaving ?? saveOnLeaving());
    };
    window.addEventListener("t3code:flush-pending-storage", flush);
    return () => {
      leaving = saveOnLeaving();
      void leaving.finally(() => window.removeEventListener("t3code:flush-pending-storage", flush));
    };
  }, [editing]);
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id,
    disabled: !canEdit || item?.done === true,
  });
  if (!item) return null;
  return (
    <li
      ref={setNodeRef}
      style={{
        transform: DndCSS.Transform.toString(transform),
        transition: transition,
      }}
      className={cn(
        "group flex items-start gap-2 py-0.5 hover:bg-accent/40 focus-within:bg-accent/40 sm:gap-2.5",
        isDragging && "relative z-10 rounded-md bg-background shadow-md",
        (conflict || draft?.failure) && "flex-wrap",
      )}
    >
      {/* Controls sit in first-line-high boxes so they stay level with the
          idea's first line when it wraps. */}
      <span className="flex h-8 shrink-0 items-center">
        {!item.done ? (
          <Button
            variant="ghost-muted"
            size="icon-sm"
            disabled={!canEdit}
            aria-label={`Reorder ${item.text}`}
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon className="size-4" />
          </Button>
        ) : (
          <span aria-hidden className="size-8 shrink-0 sm:size-7" />
        )}
      </span>
      <span ref={keepIdeaFocus} data-idea={item.id} className="flex h-8 shrink-0 items-center">
        <Checkbox
          checked={item.done}
          disabled={!canEdit}
          aria-label={`Mark ${item.text} ${item.done ? "not done" : "done"}`}
          onCheckedChange={(done) => void mutate({ type: "setDone", id: item.id, done })}
        />
      </span>
      {/* Wraps instead of scrolling sideways, so a long idea reads in full. */}
      <textarea
        id={textId}
        aria-label="Idea text"
        rows={1}
        maxLength={10_000}
        readOnly={!canEdit}
        className={cn(
          "field-sizing-content min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm wrap-anywhere outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring rounded-sm",
          item.done && "text-muted-foreground line-through",
        )}
        value={text ?? item.text}
        onChange={(event) =>
          setDraft({
            item,
            base,
            text: event.target.value,
            pending: saving.current?.draft.text.trim() ?? draft?.pending,
          })
        }
        onBlur={() => {
          if (cancelBlur.current) {
            cancelBlur.current = false;
            return;
          }
          void save();
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            cancelBlur.current = true;
            setDraft(null);
            event.currentTarget.blur();
          }
          // Enter saves instead of adding a line break.
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
      <div className="flex h-8 shrink-0 items-center opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 group-focus-within:opacity-100">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost-muted"
                size="icon-sm"
                disabled={!canEdit}
                aria-label="Start a chat"
                aria-describedby={textId}
                onClick={() => startChat(text?.trim() || item.text)}
              />
            }
          >
            <MessageSquarePlusIcon className="size-4" />
          </TooltipTrigger>
          <TooltipPopup>Start a chat</TooltipPopup>
        </Tooltip>
        <Button
          variant="ghost-muted"
          size="icon-sm"
          disabled={!canEdit}
          aria-label={`Delete ${item.text}`}
          onClick={() => remove(item)}
        >
          <Trash2Icon className="size-4" />
        </Button>
      </div>
      {conflict || draft?.failure ? (
        <p role="alert" className="w-full text-sm text-destructive">
          {deleted
            ? "This idea was deleted. Copy your edit, then press Esc to dismiss it."
            : conflict
              ? "This idea changed elsewhere. Copy your edit, then press Esc to see the saved idea."
              : draft?.failure}
        </p>
      ) : null}
    </li>
  );
}

// Textareas silently clip a paste to maxLength, even when replacing a selection.
function preventClippedPaste(event: ClipboardEvent) {
  const field = event.target;
  if (!(field instanceof HTMLTextAreaElement) || field.readOnly || field.maxLength < 0) return;
  const kept = field.value.length - (field.selectionEnd - field.selectionStart);
  const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
  if (kept + text.length <= field.maxLength) return;
  event.preventDefault();
  toastManager.add({
    type: "error",
    title: "Text too long to paste",
    description: `An idea can have up to ${field.maxLength.toLocaleString()} characters. Paste a shorter selection.`,
  });
}

function EnvironmentNotes({
  environmentId,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}) {
  const query = useEnvironmentQuery(serverEnvironment.notesState({ environmentId, input: {} }));
  const permission = useAtomValue(serverEnvironment.mutateNotes.permissionAtom(environmentId));
  const canEdit = permission && connected && query.isSuccess;
  const runMutation = useAtomCommand(serverEnvironment.mutateNotes, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const newThread = useNewThreadHandler();
  const [text, setText] = useKeptText(`note:${environmentId}`);
  const [error, setError] = useState<{
    message: string;
    unconfirmed?: Pick<Note, "id" | "text">;
  } | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const startingChat = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const items = query.data?.items ?? [];
  const unconfirmed = error?.unconfirmed;
  if (
    unconfirmed &&
    items.some((item) => item.id === unconfirmed.id && item.text === unconfirmed.text)
  ) {
    setError(null);
  }
  // Keep the same keyed row and its focus if another window deletes an idea mid-edit.
  const prefix = `idea:${environmentId}:`;
  const ids = useMemo(
    () => new Set<string>(query.data?.items.map((item) => item.id)),
    [query.data],
  );
  useEffect(() => {
    if (ids.size > 0) confirmIdeas(environmentId, ids);
  }, [environmentId, ids]);
  const drafts = useKeptKeys();
  const deleted =
    query.data && query.isSuccess
      ? drafts
          .filter((key) => key.startsWith(prefix) && !ids.has(key.slice(prefix.length)))
          .map((key) => NoteId.make(key.slice(prefix.length)))
      : [];
  // The notes subscription stays open, so it never stops "waiting": it has
  // loaded once its first state has arrived.
  const loading = query.data === null && query.error === null;
  const active = items.filter((item) => !item.done);
  const done = items.filter((item) => item.done);
  const onlyDone = done.length > 0 && active.length === 0 && deleted.length === 0;

  const send = (input: NoteOperation) => runMutation({ environmentId, input });
  const heard = (result: AtomCommandResult<unknown, unknown>, operation: NoteOperation) => {
    if (result._tag === "Success") {
      setError(null);
      return;
    }
    setError({
      message: noteFailure(result),
      ...(isUnanswered(result) && operation.type === "add" ? { unconfirmed: operation } : {}),
    });
  };
  const mutate = async (operation: NoteOperation) => {
    const result = await send(operation);
    if (operation.type !== "updateText") heard(result, operation);
    return result;
  };
  // A second window can edit an idea or mark more done while the question is open.
  const removeConfirmed = useStableCallback((shown: Note | readonly Note[]) => {
    if (!canEdit) return;
    const current = "id" in shown ? items.find((item) => item.id === shown.id) : done;
    if (!Equal.equals(shown, current)) {
      setError({ message: "The ideas changed. Check them and try again." });
      return;
    }
    void mutate(
      "id" in shown
        ? { type: "delete", id: shown.id, expectedUpdatedAt: shown.updatedAt }
        : {
            type: "clearDone",
            expectedDone: shown.map(({ id, updatedAt }) => ({ id, updatedAt })),
          },
    );
  });
  const remove = async (item: Note) => {
    const firstLine = item.text.split("\n", 1)[0]!.slice(0, 120);
    if (await confirmDelete(`Delete this idea?\n${firstLine}`)) removeConfirmed(item);
  };
  const add = useAddNote(environmentId, heard);
  const startChat = async (idea: string) => {
    if (startingChat.current) return;
    startingChat.current = true;
    try {
      const project = await openScratchProject(environmentId);
      if (!project) return;
      const draft = await newThread(scopeProjectRef(environmentId, project.id));
      if (draft) useComposerDraftStore.getState().setPrompt(draft.draftId, idea);
    } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : "Could not start a chat." });
    } finally {
      startingChat.current = false;
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onPaste={preventClippedPaste}>
      <div className="mx-auto w-full max-w-4xl px-5 pt-3 sm:px-6">
        <NoteAddField
          inputRef={inputRef}
          value={text}
          // A short drop of the line must not take the focus away from someone typing.
          disabled={connected && !permission}
          canAdd={canEdit}
          onChange={setText}
          onAdd={async () => {
            const idea = text.trim();
            if (!idea || !canEdit) return;
            setText("");
            inputRef.current?.focus();
            await add(idea, "draft");
          }}
        />
        {error || query.error ? (
          <div
            role="alert"
            className="mt-3 flex flex-wrap items-center gap-2 text-sm text-destructive"
          >
            <span className="min-w-0 wrap-anywhere">{query.error ?? error?.message}</span>
            {connected && query.error ? (
              <Button size="sm" variant="outline" onClick={query.refresh}>
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
        {connected && !permission ? (
          <p className="mt-3 text-sm text-muted-foreground">
            This connection has read-only access to notes.
          </p>
        ) : null}
      </div>
      <WorkspacePageContainer data-ideas className="min-h-0 flex-1 gap-0 pt-2 pb-1">
        <div className="min-h-0 overflow-y-auto">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            accessibility={reorderAccessibility(
              active.map((item) => item.id),
              (id) => active.find((item) => item.id === id)?.text,
            )}
            onDragEnd={({ active: dragged, over }) => {
              if (!over || dragged.id === over.id) return;
              const from = active.findIndex((item) => item.id === dragged.id);
              const to = active.findIndex((item) => item.id === over.id);
              const item = active[from];
              if (!item || to < 0) return;
              const beforeId = from < to ? (active[to + 1]?.id ?? null) : active[to]!.id;
              void mutate({ type: "reorder", id: item.id, beforeId });
            }}
          >
            <SortableContext
              items={active.map((item) => item.id)}
              strategy={verticalListSortingStrategy}
            >
              <ul className="divide-y divide-border/60" aria-label="Ideas">
                {[...active, ...deleted].map((item) => (
                  <NoteRow
                    key={typeof item === "string" ? item : item.id}
                    environmentId={environmentId}
                    entry={item}
                    canEdit={canEdit}
                    mutate={mutate}
                    remove={remove}
                    startChat={(idea) => void startChat(idea)}
                  />
                ))}
              </ul>
            </SortableContext>
          </DndContext>
          {items.length === 0 && deleted.length === 0 && connected && !query.error ? (
            loading ? (
              <div
                role="status"
                aria-live="polite"
                aria-label="Loading ideas"
                className="divide-y divide-border/60"
              >
                {(["medium", "long", "short"] as const).map((width) => (
                  <div key={width} className="flex h-9 items-center gap-2 sm:gap-2.5">
                    <span className="flex w-8 shrink-0 justify-center sm:w-7">
                      <Skeleton className="size-4" />
                    </span>
                    <Skeleton className="size-4 shrink-0" />
                    <Skeleton
                      shape="pill"
                      className={
                        width === "short"
                          ? "h-3.5 w-1/2"
                          : width === "medium"
                            ? "h-3.5 w-3/5"
                            : "h-3.5 w-2/3"
                      }
                    />
                  </div>
                ))}
                <span className="sr-only">Loading ideas…</span>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <DefaultHarnessMascot environmentId={environmentId} state="idea" />
                <p className="text-sm text-muted-foreground">A little space for your next idea.</p>
              </div>
            )
          ) : null}
        </div>
        {/* Moving focus to Done must not scroll the remaining ideas out of view. */}
        {done.length > 0 ? (
          <section
            className={cn(
              "flex min-h-0 flex-col border-t border-border",
              !onlyDone && "max-h-2/5 shrink-0",
            )}
          >
            <div className="flex shrink-0 items-center justify-between py-1.5">
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={doneOpen}
                aria-controls="notes-done"
                onClick={() => setDoneOpen((open) => !open)}
              >
                <ChevronDownIcon className={cn("size-4", !doneOpen && "-rotate-90")} />
                Done ({done.length})
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!canEdit}
                onClick={async () => {
                  const what = done.length === 1 ? "1 done idea" : `${done.length} done ideas`;
                  if (await confirmDelete(`Delete ${what}?`)) {
                    removeConfirmed(done);
                  }
                }}
              >
                Clear done
              </Button>
            </div>
            {doneOpen ? (
              <ul id="notes-done" className="min-h-0 divide-y divide-border/60 overflow-y-auto">
                {done.map((item) => (
                  <NoteRow
                    key={item.id}
                    environmentId={environmentId}
                    entry={item}
                    canEdit={canEdit}
                    mutate={mutate}
                    remove={remove}
                    startChat={(idea) => void startChat(idea)}
                  />
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
      </WorkspacePageContainer>
    </div>
  );
}

function NotesPage() {
  const primary = usePrimaryEnvironmentId();
  const environments = usePrivateComputers(useEnvironments().environments);
  const [selected, setSelected] = useNotesComputer();
  // Saved computers load before this one: until it is here, theirs are not the notes to show.
  const primaryPending = usePrimaryEnvironmentPending();
  const environment =
    environments.find((entry) => entry.environmentId === selected) ??
    environments.find((entry) => entry.environmentId === primary) ??
    (primaryPending ? undefined : environments[0]);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <ListChecksIcon className="size-4" />
        <h1 className="text-sm font-medium">Notes</h1>
        {/* Up here, so the list below does not move each time the line drops. */}
        {environment && environment.connection.phase !== "connected" ? (
          <p className="min-w-0 truncate text-xs text-muted-foreground">
            Reconnect to sync your ideas.
          </p>
        ) : null}
        {environment && environments.length > 1 ? (
          <select
            aria-label="Computer for notes"
            className="ml-auto min-w-0 max-w-full rounded-md border border-border/70 bg-card px-2 py-1 text-xs text-foreground"
            value={environment.environmentId}
            onChange={(event) => setSelected(event.target.value as EnvironmentId)}
          >
            {environments.map((entry) => (
              <option key={entry.environmentId} value={entry.environmentId}>
                {entry.label}
              </option>
            ))}
          </select>
        ) : null}
      </WorkspacePageHeader>
      {environment ? (
        <EnvironmentNotes
          key={environment.environmentId}
          environmentId={environment.environmentId}
          connected={environment.connection.phase === "connected"}
        />
      ) : primaryPending ? null : (
        <div className="flex flex-1 items-center justify-center p-6 text-center">
          <p className="text-sm text-muted-foreground">
            Connect to a computer to keep your ideas in sync.
          </p>
        </div>
      )}
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/notes")({ component: NotesPage });
