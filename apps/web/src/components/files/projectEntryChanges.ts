import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  ProjectChangeEntryError,
  type ProjectChangeEntryFailure,
  type ProjectChangeEntryInput,
  type ThreadId,
} from "@t3tools/contracts";
import { isTagged } from "effect/Predicate";
import * as Schema from "effect/Schema";

import { createElement, useEffect } from "react";
import { readComposerDraftStore } from "~/composerDraftStore";
import { privateNameNow, usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  dispatchLocalStorageChange,
  getLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "~/hooks/useLocalStorage";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readThreadShell } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";

import { moveFileCommentDrafts, moveFileCommentsInMessageBox } from "./fileCommentDrafts";
import { refreshProjectFileQuery, unsavedProjectFilePaths } from "./projectFilesQueryState";

/** The project a list of files shows, and the chat whose tabs lie beside it. */
export interface EntryListPlace {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadId: ThreadId;
}

type Outcome =
  | { readonly path: string }
  | {
      readonly error: string;
      readonly reason?: ProjectChangeEntryFailure;
      /** Without a usable answer the change may have happened. */
      readonly unconfirmed?: string;
    };

/**
 * Whether this is the folder that holds one folder per chat without a project, which a new chat
 * shows until its first message. What is added here would not come along into the chat's own.
 */
export function holdsFoldersOfChats(environmentId: EnvironmentId, cwd: string): boolean {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return isScratchProject({ workspaceRoot: cwd }, config?.scratchWorkspaceRoot);
}

/** Computers with an older SSHCode, and connections that may only read, do not offer it. */
export function canChangeEntries(environmentId: EnvironmentId, cwd: string): boolean {
  return (
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.projectFileChanges ===
      true &&
    appAtomRegistry.get(projectEnvironment.changeEntry.permissionAtom(environmentId)) &&
    !holdsFoldersOfChats(environmentId, cwd)
  );
}

const isChangeEntryError = Schema.is(ProjectChangeEntryError);
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const nameOf = (path: string) => privateNameNow("File", path, fileName(path));

// Undo can happen through the menu or in another window while the notice is still up.
function DeletedFileTitle({ entry, close }: { entry: DeletedEntry; close: () => void }) {
  const [entries] = useLocalStorage(DELETED_ENTRIES_KEY, [], DeletedEntries);
  const { path, deletedId } = entry;
  useEffect(() => {
    if (!entries.some((other) => other.deletedId === deletedId)) close();
  }, [entries, deletedId, close]);
  return `Deleted “${usePrivacyLabel()("File", path, fileName(path))}”`;
}

/** How long the last letters may take to reach the disk before a rename or a delete gives up. */
const SAVE_WAIT_MS = 5_000;

/** Typed words are saved half a second later. They have to go along. */
async function editStillUnsaved(place: EntryListPlace, path: string): Promise<string | undefined> {
  const unsaved = () =>
    unsavedProjectFilePaths(place.environmentId, place.cwd).find(
      (file) => file === path || file.startsWith(`${path}/`),
    );
  if (unsaved() === undefined) return undefined;
  const saves: Promise<unknown>[] = [];
  window.dispatchEvent(
    new CustomEvent("t3code:flush-pending-storage", {
      detail: { waitUntil: (saved: Promise<unknown>) => saves.push(saved) },
    }),
  );
  await Promise.race([
    Promise.allSettled(saves),
    new Promise((resolve) => setTimeout(resolve, SAVE_WAIT_MS)),
  ]);
  return unsaved();
}

/** Changes one entry, and moves the tabs and the shown contents along. */
export async function changeEntry(
  place: EntryListPlace,
  change: ProjectChangeEntryInput["change"],
): Promise<Outcome> {
  const { environmentId, cwd, threadId } = place;
  if (change.kind !== "create" && change.kind !== "restore") {
    const unsaved = await editStillUnsaved(place, change.path);
    if (unsaved !== undefined)
      return {
        error: `“${nameOf(unsaved)}” has an edit that is not saved yet. Try again after that.`,
      };
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.changeEntry,
    { environmentId, input: { cwd, change } },
    { reportFailure: false },
  );
  if (result._tag !== "Success") {
    const error = squashAtomCommandFailure(result);
    const unconfirmed = isTagged(error, "SchemaError")
      ? "The answer could not be read"
      : isUnconfirmed(result)
        ? "The computer did not answer"
        : null;
    if (unconfirmed)
      return { error: `${unconfirmed}. Look in the list before you try again.`, unconfirmed };
    return {
      error: error instanceof Error ? error.message : "Nothing was changed.",
      ...(isChangeEntryError(error) ? { reason: error.failure } : {}),
    };
  }
  const { path } = result.value;
  if (change.kind === "move") {
    moveFileCommentDrafts(environmentId, cwd, change.path, path);
    moveFileCommentsInMessageBox({ environmentId, threadId }, change.path, path);
    const { byThreadKey, moveFile } = useRightPanelStore.getState();
    moveFile({ environmentId, threadId }, change.path, path);
    // A comment can still be waiting in another chat after its file tab was closed.
    const moved = (file: string) => file === change.path || file.startsWith(`${change.path}/`);
    const affected = new Set<string>();
    for (const [key, panel] of Object.entries(byThreadKey))
      if (
        panel.surfaces.some(
          (tab) => tab.kind === "file" && !tab.attachment && moved(tab.relativePath),
        )
      )
        affected.add(key);
    const { draftsByThreadKey, draftThreadsByThreadKey } = readComposerDraftStore();
    for (const [key, draft] of Object.entries(draftsByThreadKey))
      if (draft.reviewComments.some((comment) => moved(comment.filePath))) affected.add(key);
    for (const key of affected) {
      const draft = draftThreadsByThreadKey[key];
      const ref = draft
        ? scopeThreadRef(draft.environmentId, draft.threadId)
        : parseScopedThreadKey(key);
      if (!ref || ref.environmentId !== environmentId || ref.threadId === threadId) continue;
      const thread = draft ?? readThreadShell(ref);
      if (!thread) continue;
      const folder =
        thread.worktreePath ??
        readProject({ environmentId, projectId: thread.projectId })?.workspaceRoot;
      if (folder !== cwd) continue;
      moveFileCommentsInMessageBox(ref, change.path, path);
      moveFile(ref, change.path, path);
    }
  }
  // A tab can hold what was read when the file was not there.
  for (const changed of new Set([change.path, path]))
    refreshProjectFileQuery(environmentId, cwd, changed);
  return result.value;
}

const fileKey = (environmentId: EnvironmentId, cwd: string, path: string) =>
  JSON.stringify([environmentId, cwd, path]);
let fileToTypeIn: string | null = null;

/** Opens a file that was just made as text, whatever such files usually open as, ready to type. */
export function openNewFile({ environmentId, cwd, threadId }: EntryListPlace, path: string): void {
  fileToTypeIn = fileKey(environmentId, cwd, path);
  useRightPanelStore.getState().openFile({ environmentId, threadId }, path, 1);
}

/** Whether the editor of this file should take the keyboard, once. */
export function takeNewFile(environmentId: EnvironmentId, cwd: string, path: string): boolean {
  if (fileToTypeIn !== fileKey(environmentId, cwd, path)) return false;
  fileToTypeIn = null;
  return true;
}

const sayFailed = (title: string, outcome: Extract<Outcome, { error: string }>) =>
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: outcome.unconfirmed ?? title,
      description: outcome.unconfirmed ? "Look in the list before you try again." : outcome.error,
    }),
  );

/** `onChanged` gets the path of the entry to show, if there is one. */
type Changed = (path?: string) => void;

export async function duplicateEntry(place: EntryListPlace, path: string, onChanged: Changed) {
  const outcome = await changeEntry(place, { kind: "duplicate", path });
  if (!("error" in outcome)) return onChanged(outcome.path);
  sayFailed(`“${nameOf(path)}” was not duplicated`, outcome);
  onChanged();
}

const DELETED_ENTRIES_KEY = "t3code.deletedFiles";
/** The server keeps them for a week. */
const DELETED_ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DELETED_ENTRIES = 100;
const DeletedEntry = Schema.Struct({
  /** The project it was deleted in. */
  project: Schema.String,
  path: Schema.String,
  deletedId: Schema.String,
  at: Schema.Number,
});
type DeletedEntry = typeof DeletedEntry.Type;
const DeletedEntries = Schema.Array(DeletedEntry);
const projectKey = ({ environmentId, cwd }: EntryListPlace) => JSON.stringify([environmentId, cwd]);

/** What can be put back, the last one at the end. A restart does not forget it. */
function readDeletedEntries(): readonly DeletedEntry[] {
  try {
    return getLocalStorageItem(DELETED_ENTRIES_KEY, DeletedEntries) ?? [];
  } catch {
    return [];
  }
}

export const lastDeletedEntry = (place: EntryListPlace): DeletedEntry | undefined =>
  readDeletedEntries().findLast(
    ({ project, at }) =>
      project === projectKey(place) && Date.now() - at < DELETED_ENTRY_MAX_AGE_MS,
  );

const forgetDeletedEntry = (deletedId: string) =>
  writeLocalStorageValue(
    DELETED_ENTRIES_KEY,
    (entries) => entries.filter((entry) => entry.deletedId !== deletedId),
    [],
    DeletedEntries,
    { keepRejected: true },
  );

// Undo is recorded before the delete leaves. If it overtakes that request, the computer
// sees no deleted file and the window would throw away the only way to get it back.
const changing = new Set<string>();
async function withDeletion(deletedId: string, run: () => Promise<unknown>) {
  const busy = () => {
    toastManager.add({
      type: "info",
      title: "Still working on this file. Try Undo again in a moment.",
    });
  };
  if (navigator.locks) {
    await navigator.locks.request(
      `t3code:deleted-file:${deletedId}`,
      { ifAvailable: true },
      (lock) => (lock ? run() : busy()),
    );
    return;
  }
  if (changing.has(deletedId)) return busy();
  changing.add(deletedId);
  try {
    await run();
  } finally {
    changing.delete(deletedId);
  }
}

export function deleteEntry(place: EntryListPlace, path: string, onChanged: Changed) {
  const entry = { project: projectKey(place), path, deletedId: randomUUID(), at: Date.now() };
  return withDeletion(entry.deletedId, () => deleteFile(place, entry, onChanged));
}

async function deleteFile(place: EntryListPlace, entry: DeletedEntry, onChanged: Changed) {
  const { path, deletedId } = entry;
  // Only this record can restore the file after a reload or a lost reply.
  try {
    setLocalStorageItem(
      DELETED_ENTRIES_KEY,
      // A list that cannot be read offers no Undo any more. It must not stop every later delete.
      [...readDeletedEntries(), entry].slice(-MAX_DELETED_ENTRIES),
      DeletedEntries,
    );
  } catch {
    sayFailed(`“${nameOf(path)}” was not deleted`, {
      error: "SSHCode could not save Undo. Check the available space and try again.",
    });
    return;
  }
  dispatchLocalStorageChange(DELETED_ENTRIES_KEY);
  const outcome = await changeEntry(place, { kind: "delete", path, deletedId });
  onChanged();
  if ("error" in outcome) {
    if (!outcome.unconfirmed) forgetDeletedEntry(deletedId);
    sayFailed(`“${nameOf(path)}” was not deleted`, outcome);
    return;
  }
  const close = (): void => toastManager.close(notice);
  const notice = toastManager.add(
    stackedThreadToast({
      type: "success",
      title: createElement(DeletedFileTitle, { entry, close }),
      timeout: 15_000,
      actionProps: {
        children: "Undo",
        onClick: () => {
          close();
          void restoreEntry(place, entry, onChanged);
        },
      },
      actionVariant: "outline",
      data: { hideCopyButton: true },
    }),
  );
}

const restoring = new Set<string>();

export async function restoreEntry(place: EntryListPlace, entry: DeletedEntry, onChanged: Changed) {
  const { deletedId } = entry;
  // The second click of a double click has nothing to add.
  if (restoring.has(deletedId)) return;
  restoring.add(deletedId);
  await withDeletion(deletedId, () => restoreFile(place, entry, onChanged)).finally(() =>
    restoring.delete(deletedId),
  );
}

async function restoreFile(place: EntryListPlace, entry: DeletedEntry, onChanged: Changed) {
  const { path, deletedId } = entry;
  // A window can close before the answer. Keep Undo until the computer says it is done.
  if (!readDeletedEntries().some((other) => other.deletedId === deletedId)) return;
  const outcome = await changeEntry(place, { kind: "restore", path, deletedId });
  if (!("error" in outcome) || outcome.reason === "gone") forgetDeletedEntry(deletedId);
  if (!("error" in outcome)) return onChanged(outcome.path);
  onChanged();
  if (outcome.reason === "gone")
    return sayFailed(`“${nameOf(path)}” was not put back`, {
      error: "It was put back before, or it is not kept any more.",
    });
  sayFailed(
    `“${nameOf(path)}” was not put back`,
    outcome.reason === "exists"
      ? { error: "Something else has its name now. Rename that first, then undo the delete again." }
      : outcome,
  );
}
