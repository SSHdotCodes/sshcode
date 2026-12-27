import type { EnvironmentId } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import type { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  type FileConflict,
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

/** The file is saved, so there is nothing left to ask about it. */
export function withdrawFileQuestion(file: OpenFile): void {
  const key = JSON.stringify(file);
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
  const answered = () => {
    open.delete(key);
    toastManager.close(id);
  };
  const relativePath = file[2];
  const id = toastManager.add({
    ...stackedThreadToast({
      type: "warning",
      title: `${relativePath.split("/").at(-1)} ${question.happened}`,
      description: question.description,
      timeout: 0,
      actionProps: {
        children: "Keep my edit",
        onClick: () => {
          answered();
          void keepProjectFileQueryData(...file, conflict).then((contents) => {
            if (contents !== null) coordinator.saveNow(contents);
          });
        },
      },
      data: {
        secondaryActionProps: {
          children: question.other,
          onClick: () => {
            answered();
            const contents = keepUncontestedFileEdits(...file, conflict);
            if (contents !== null) coordinator.saveNow(contents);
            else {
              clearProjectFileQueryData(...file);
              coordinator.discard();
            }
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
