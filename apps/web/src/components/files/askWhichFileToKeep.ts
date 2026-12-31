import type { EnvironmentId } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import type { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  type FileConflict,
  getUnsavedProjectFileQueryData,
  keepProjectFileQueryData,
  keepUncontestedFileEdits,
} from "./projectFilesQueryState";

type ToastId = ReturnType<typeof toastManager.add>;
type OpenFile = readonly [environmentId: EnvironmentId, cwd: string, relativePath: string];

/** The question still open per file, and the editor session its answer goes to. */
const open = new Map<
  string,
  {
    readonly id: ToastId;
    readonly coordinator: FileSaveCoordinator;
    readonly conflict: FileConflict;
  }
>();

const QUESTIONS = {
  sameLines: {
    happened: "was changed while you edited it",
    description:
      "Choose which edit to keep where changes overlap. SSHCode will try to keep the rest.",
    other: "Use the other change",
  },
  tooLong: {
    happened: "was changed while you edited it",
    description: "It is now too long to keep both changes, so your edit is not saved yet.",
    other: "Use the other change",
  },
  gone: {
    happened: "was deleted or moved while you edited it",
    description: "Your edit is not saved yet.",
    other: "Drop my edit",
  },
} satisfies Record<FileConflict["reason"], unknown>;

function drop(file: OpenFile, coordinator: FileSaveCoordinator): void {
  withdrawFileQuestion(file);
  clearProjectFileQueryData(...file);
  coordinator.discard();
}

/** The notice of each file that could not be saved. Null once the person closed it. */
const notSaved = new Map<string, ToastId | null>();

/**
 * Nothing else tells that typing in a file no longer reaches the disk: it saves by itself, and by
 * now the file may not even be open. One notice per file, until it is saved or asked about.
 */
export function sayFileNotSaved(
  file: OpenFile,
  coordinator: FileSaveCoordinator,
  reason: string,
): void {
  const key = JSON.stringify(file);
  if (notSaved.has(key)) return;
  const id = toastManager.add({
    ...stackedThreadToast({
      type: "error",
      title: `${file[2].split("/").at(-1)} is not saved`,
      description: `${reason} SSHCode keeps your edit and tries again.`,
      timeout: 0,
      actionProps: { children: "Try again now", onClick: () => void coordinator.flush() },
      data: {
        // The file's folder can be gone for good.
        secondaryActionProps: { children: "Drop my edit", onClick: () => drop(file, coordinator) },
        secondaryActionVariant: "outline",
      },
    }),
    onClose: () => {
      if (notSaved.get(key) === id) notSaved.set(key, null);
    },
  });
  notSaved.set(key, id);
}

/** The file is saved, or its edit was given up, so there is nothing left to say or ask about it. */
export function withdrawFileQuestion(file: OpenFile): void {
  const key = JSON.stringify(file);
  const notice = notSaved.get(key);
  notSaved.delete(key);
  if (notice) toastManager.close(notice);
  const asked = open.get(key);
  if (!asked) return;
  open.delete(key);
  toastManager.close(asked.id);
}

/**
 * An edit does not fit beside somebody else's change of the file, so only the person can say
 * which one counts. Until then the file keeps the other change and the edit stays unsaved.
 */
export function askWhichFileToKeep(
  file: OpenFile,
  coordinator: FileSaveCoordinator,
  conflict: FileConflict,
): void {
  const key = JSON.stringify(file);
  const asked = open.get(key);
  if (asked?.coordinator === coordinator && asked.conflict.reason === conflict.reason) return;
  withdrawFileQuestion(file);
  const question = QUESTIONS[conflict.reason];
  const current = () => open.get(key)?.id === id;
  let checking = false;
  const answered = () => {
    open.delete(key);
    toastManager.close(id);
  };
  const name = file[2].split("/").at(-1);
  const id = toastManager.add({
    ...stackedThreadToast({
      type: "warning",
      title: `${name} ${question.happened}`,
      description: question.description,
      timeout: 0,
      actionProps: {
        children: "Keep my edit",
        onClick: () => {
          if (checking || !current()) return;
          checking = true;
          void keepProjectFileQueryData(...file, conflict, current).then((contents) => {
            checking = false;
            if (!current()) return;
            // The editor may already be closed. Keep the only way to retry the check.
            if (contents === null && getUnsavedProjectFileQueryData(...file)) {
              toastManager.update(id, {
                title: `Could not check ${name}`,
                description: "Your edit is still here. Try again.",
              });
              return;
            }
            answered();
            if (contents !== null) coordinator.saveNow(contents);
          });
        },
      },
      data: {
        secondaryActionProps: {
          children: question.other,
          onClick: () => {
            if (!current()) return;
            answered();
            const contents = keepUncontestedFileEdits(...file, conflict);
            if (contents !== null) coordinator.saveNow(contents);
            else drop(file, coordinator);
          },
        },
        secondaryActionVariant: "outline",
      },
    }),
    onClose: () => {
      if (open.get(key)?.id === id) open.delete(key);
    },
  });
  open.set(key, { id, coordinator, conflict });
}
