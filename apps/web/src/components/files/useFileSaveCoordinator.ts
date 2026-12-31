import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  ProjectWriteFileError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { createRef, useEffect, useMemo } from "react";

import { readConnectedEnvironmentIds, useConnectedEnvironmentIds } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { askWhichFileToKeep, sayFileNotSaved, withdrawFileQuestion } from "./askWhichFileToKeep";
import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  checkBeforeFileSave,
  confirmProjectFileQueryData,
  getProjectFileContentsSent,
  getProjectFileWriteCondition,
  getUnsavedProjectFileQueryData,
  rebaseProjectFileQueryData,
  setProjectFileBase,
} from "./projectFilesQueryState";

const FILE_SAVE_DEBOUNCE_MS = 500;
/** A full disk or a drive that is away can be fine again a moment later, without a new edit. */
const FILE_SAVE_RETRY_MS = 15_000;

const isWriteFileError = Schema.is(ProjectWriteFileError);
const isFileChanged = (error: unknown) =>
  isWriteFileError(error) && error.failure === "file_changed";

interface FileSaveOptions {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string;
  onPendingChange: (relativePath: string, pending: boolean) => void;
}

export function useFileSaveCoordinator({
  environmentId,
  cwd,
  relativePath,
  onPendingChange,
}: FileSaveOptions): Pick<FileSaveCoordinator, "change"> {
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const writeFile = useAtomCommand(projectEnvironment.writeFile);
  const session = useMemo(() => {
    const coordinatorRef = createRef<FileSaveCoordinator>();
    return {
      change: (contents: string) => coordinatorRef.current?.change(contents),
      setup: () => {
        const file = [environmentId, cwd, relativePath] as const;
        let saved: string | undefined;
        let retrying = false;
        /** Only the person can say what becomes of the edit. */
        let asked = false;
        const coordinator = new FileSaveCoordinator<unknown, unknown>({
          debounceMs: FILE_SAVE_DEBOUNCE_MS,
          retryMs: FILE_SAVE_RETRY_MS,
          canRetry: () => !asked,
          isConnected: () => readConnectedEnvironmentIds().includes(environmentId),
          canPersist: () => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
          onPendingChange: (pending) => onPendingChange(relativePath, pending),
          persist: async () => {
            // A second editor can pick up the same draft before this save starts. Once
            // either confirms or drops it, the queued copy has no revision to write against.
            saved = undefined;
            asked = false;
            const draft = getUnsavedProjectFileQueryData(...file);
            if (!draft) return AsyncResult.success(undefined);
            let contents = draft.contents;
            let check = checkBeforeFileSave(...file, retrying);
            for (;;) {
              if (check) {
                const both = await rebaseProjectFileQueryData(...file);
                if (!both) return AsyncResult.fail("unreadable");
                if ("conflict" in both) {
                  asked = true;
                  askWhichFileToKeep(file, coordinator, both.conflict);
                  return AsyncResult.fail("conflict");
                }
                contents = both.contents;
                if (both.onDisk) {
                  retrying = false;
                  saved = contents;
                  withdrawFileQuestion(file);
                  return AsyncResult.success(undefined);
                }
              }
              getProjectFileContentsSent(...file)?.add(contents);
              const result = await writeFile({
                environmentId,
                input: {
                  cwd,
                  relativePath,
                  contents,
                  ...getProjectFileWriteCondition(...file),
                  resendAfterSocketLoss: true,
                },
              });
              if (result._tag === "Success") {
                retrying = false;
                getProjectFileContentsSent(...file)?.clear();
                saved = contents;
                withdrawFileQuestion(file);
                setProjectFileBase(...file, contents, result.value?.revision);
                return result;
              }
              const error = squashAtomCommandFailure(result);
              if (!isFileChanged(error)) {
                retrying = true;
                // The computer's own answer. Without a connection the app says so elsewhere.
                if (isWriteFileError(error)) {
                  getProjectFileContentsSent(...file)?.delete(contents);
                  sayFileNotSaved(file, coordinator, error.message);
                }
                return result;
              }
              // An agent changed the file since it was read.
              check = true;
            }
          },
          onConfirmed: () =>
            saved === undefined
              ? !getUnsavedProjectFileQueryData(...file)
              : confirmProjectFileQueryData(...file, saved),
        });
        coordinatorRef.current = coordinator;
        // The window is about to go, and the app waits a moment for what is still being saved.
        const flush = (event: Event) => {
          const saved = coordinator.flush();
          if (event instanceof CustomEvent) event.detail?.waitUntil?.(saved);
        };
        window.addEventListener("t3code:flush-pending-storage", flush);
        window.addEventListener("beforeunload", flush);
        return () => {
          window.removeEventListener("t3code:flush-pending-storage", flush);
          window.removeEventListener("beforeunload", flush);
          coordinatorRef.current = null;
          coordinator.dispose();
        };
      },
    };
  }, [cwd, environmentId, onPendingChange, relativePath, writeFile]);

  // StrictMode replays effect setup. Retired file sessions stay inert, while the
  // replay gets a fresh coordinator instead of reusing a disposed one.
  useEffect(session.setup, [session]);
  // An edit that could not be saved goes out once the computer can take it again.
  useEffect(() => {
    if (!canWriteFiles || !connected) return;
    let cancelled = false;
    // Replay must retire the first session before recovery queues a draft to flush.
    queueMicrotask(() => {
      if (cancelled) return;
      const unsaved = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
      if (unsaved) session.change(unsaved.contents);
    });
    return () => {
      cancelled = true;
    };
  }, [canWriteFiles, connected, cwd, environmentId, relativePath, session]);
  return session;
}
