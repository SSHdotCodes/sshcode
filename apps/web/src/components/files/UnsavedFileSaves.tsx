import { useCallback, useEffect, useState } from "react";

import { useChatWindowsStore } from "~/chatWindow/chatWindows";

import { restoreUnsavedProjectFile } from "./projectFilesQueryState";
import { takeOverUnsavedFiles, type UnsavedFile } from "./unsavedFileRecords";
import { useFileSaveCoordinator } from "./useFileSaveCoordinator";

function UnsavedFileSave(props: {
  readonly file: UnsavedFile;
  readonly onSaved: (file: UnsavedFile) => void;
}) {
  const { file, onSaved } = props;
  const onPendingChange = useCallback(
    (_relativePath: string, pending: boolean) => {
      if (!pending) onSaved(file);
    },
    [file, onSaved],
  );
  // Saves the edit once its computer is there, and asks if somebody changed the same lines.
  useFileSaveCoordinator({
    environmentId: file.environmentId,
    cwd: file.cwd,
    relativePath: file.relativePath,
    onPendingChange,
  });
  return null;
}

/** Saves what was typed into files in windows that closed before it was, also with no file open. */
export function UnsavedFileSaves() {
  const [files, setFiles] = useState<ReadonlyArray<UnsavedFile>>([]);
  useEffect(() => {
    const takeOver = () =>
      void takeOverUnsavedFiles(async (file) => {
        if (!(await restoreUnsavedProjectFile(file))) return false;
        setFiles((current) => [...current, file]);
        return true;
      });
    takeOver();
    // A chat's own window that closes leaves its last words to this one.
    return useChatWindowsStore.subscribe(({ windows }, before) => {
      if (windows.length < before.windows.length) takeOver();
    });
  }, []);
  const onSaved = useCallback(
    (saved: UnsavedFile) => setFiles((current) => current.filter((file) => file !== saved)),
    [],
  );
  return files.map((file) => (
    <UnsavedFileSave
      key={JSON.stringify([file.environmentId, file.cwd, file.relativePath])}
      file={file}
      onSaved={onSaved}
    />
  ));
}
