import { isUnanswered } from "@t3tools/client-runtime/state/send-once";
import { isTagged } from "effect/Predicate";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  deletePendingAttachmentUpload,
  formatAttachmentSize,
  runAttachmentUploadCycle,
  streamedFileUploadBytes,
} from "@t3tools/client-runtime/state/attachments";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectSaveFileInput,
} from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { uploadBytes } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { attachmentEnvironment } from "~/state/attachments";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, readPreparedConnection } from "~/state/session";

interface Destination {
  environmentId: EnvironmentId;
  cwd: string;
  folder: string;
}

export function projectUploadLimit(environmentId: EnvironmentId) {
  if (window.desktopBridge?.getClientPlatform?.() !== "darwin") return 0;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const capabilities = config?.environment.capabilities;
  if (
    !config?.projectFileUploads ||
    !capabilities?.attachmentUploads ||
    !readPreparedConnection(environmentId) ||
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
    !readEnvironmentScope(environmentId, AuthFilesystemWriteScope) ||
    !appAtomRegistry.get(projectEnvironment.writeFile.permissionAtom(environmentId))
  )
    return 0;
  return streamedFileUploadBytes(capabilities.fileAttachments?.maxUploadBytes ?? 0);
}

type Decision = "replace" | "both" | "skip";
function ask(relativePath: string, revision: string | undefined, changed: boolean) {
  return new Promise<Decision>((resolve) => {
    const answer = (choice: Decision) => {
      resolve(choice);
      toastManager.close(id);
    };
    const id = toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title: changed ? "The file changed again" : "That name is taken",
        description: relativePath,
        timeout: 0,
        actionProps: { children: "Keep both", onClick: () => answer("both") },
        data: {
          hideCopyButton: true,
          additionalActions: revision
            ? [{ id: "replace", props: { children: "Replace", onClick: () => answer("replace") } }]
            : [],
          secondaryActionProps: { children: "Skip", onClick: () => answer("skip") },
          secondaryActionVariant: "outline",
        },
      }),
      onClose: () => resolve("skip"),
    });
  });
}

function numbered(name: string, number: number) {
  const dot = name.lastIndexOf(".");
  const end = dot > 0 ? dot : name.length;
  return name.slice(0, end) + " " + number + name.slice(end);
}

type Upload = Extract<ProjectSaveFileInput, { upload: unknown }>["upload"];
/** The path saved, null when the person left the file out, undefined when nobody can tell. */
async function save(
  { environmentId, cwd, folder }: Destination,
  name: string,
  upload: Upload,
  executeBits: number | undefined,
) {
  let number = 1;
  let revision: string | undefined;
  for (;;) {
    if (!projectUploadLimit(environmentId))
      throw new Error("Reconnect with file access and try again.");
    const relativePath = folder + (number === 1 ? name : numbered(name, number));
    const write = (checkOnly: boolean) =>
      runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        {
          environmentId,
          input: {
            cwd,
            relativePath,
            upload,
            ...(executeBits ? { executeBits } : {}),
            ...(checkOnly
              ? { checkOnly: true as const, resendAfterSocketLoss: true }
              : revision
                ? { ifRevision: revision }
                : {}),
          },
        },
        { reportFailure: false },
      );
    const result = await write(false);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      if (!isUnanswered(result) && !isTagged(error, "SchemaError")) throw error;
      const progress = toastManager.add({
        type: "loading",
        title: `Checking ${relativePath}…`,
        timeout: 0,
      });
      const checked = await write(true).finally(() => toastManager.close(progress));
      if (checked._tag === "Success" && !checked.value.conflict) return checked.value.relativePath;
      toastManager.add({
        type: "warning",
        title: `Could not confirm the copy of ${relativePath}`,
        description: "Check the folder before trying again.",
      });
      return undefined;
    }
    const conflict = result.value.conflict;
    if (!conflict) return result.value.relativePath;
    // After Keep both, try the next free name even when a second window got there first.
    const decision =
      number === 1 ? await ask(relativePath, conflict.revision, revision !== undefined) : "both";
    if (decision === "skip") return null;
    if (decision === "both") {
      revision = undefined;
      number++;
    } else revision = conflict.revision;
  }
}

async function copyFile(target: Destination, file: File, stop: AbortController) {
  const { environmentId } = target;
  const limit = projectUploadLimit(environmentId);
  if (!limit) throw new Error("Reconnect with file access and try again.");
  if (file.size > limit)
    throw new Error(`This connection accepts files up to ${formatAttachmentSize(limit)}.`);
  if (
    !file.name ||
    file.name.trim() !== file.name ||
    file.name === "." ||
    file.name === ".." ||
    /[\\/]/.test(file.name)
  )
    throw new Error("Rename the file and try again.");
  const executeBits = await window.desktopBridge?.getFileExecuteBits?.(file).catch(() => 0);
  if (!file.size) return save(target, file.name, null, executeBits);
  let attachmentId: string | undefined;
  let abortTransfer: (() => void) | undefined;
  let progress: string | undefined;
  let last = 0;
  const showProgress = () => {
    progress = toastManager.add({
      type: "loading",
      title: `Copying ${file.name}…`,
      timeout: 0,
      actionProps: {
        children: "Stop",
        onClick: () => {
          if (!progress) return;
          stop.abort();
          abortTransfer?.();
        },
      },
      onClose: () => {
        progress = undefined;
      },
    });
  };
  // A quick local copy only needs the result.
  const timer = file.size >= 1024 * 1024 ? undefined : setTimeout(showProgress, 350);
  if (timer === undefined) showProgress();
  const hideProgress = () => {
    clearTimeout(timer);
    if (progress !== undefined) toastManager.close(progress);
    progress = undefined;
  };
  try {
    const mimeType = "application/octet-stream";
    const result = await runAttachmentUploadCycle({
      registry: appAtomRegistry,
      environmentId,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      upload: { type: "file", name: file.name, sizeBytes: file.size, mimeType },
      resolveUploadUrl: (relative) => {
        const connection = readPreparedConnection(environmentId);
        return connection && projectUploadLimit(environmentId)
          ? resolveAssetUrl(connection.httpBaseUrl, relative)
          : null;
      },
      transport: (url) =>
        uploadBytes({
          url,
          file,
          mimeType,
          onProgress: (fraction) => {
            const now = performance.now();
            if (progress === undefined || now - last < 200) return;
            last = now;
            toastManager.update(progress, {
              description: `${Math.floor(fraction * 100)}% of ${formatAttachmentSize(file.size)}`,
            });
          },
        }),
      onMinted: (id) => {
        if (stop.signal.aborted) return "cancel";
        attachmentId = id;
        return "continue";
      },
      onTransferStart: (abort) => {
        abortTransfer = abort;
      },
    });
    if (stop.signal.aborted || result.status === "cancelled") return null;
    if (result.status === "failed") throw result.error;
    hideProgress();
    return await save(
      target,
      file.name,
      {
        attachmentId: result.attachmentId,
        sizeBytes: file.size,
      },
      executeBits,
    );
  } finally {
    hideProgress();
    if (attachmentId)
      deletePendingAttachmentUpload({
        registry: appAtomRegistry,
        remove: attachmentEnvironment.remove,
        environmentId,
        attachmentId,
      });
  }
}

/** Capture the destination at drop. A chat change never retargets an upload or its question. */
export async function copyFilesIntoProject(target: Destination, files: readonly File[]) {
  const stop = new AbortController();
  const saved: string[] = [];
  let missing = 0;
  for (const file of files) {
    if (stop.signal.aborted) break;
    try {
      const path = await copyFile(target, file, stop);
      if (path) saved.push(path);
      else if (path === undefined) missing++;
    } catch (error) {
      missing++;
      toastManager.add({
        type: "error",
        title: `Could not copy ${file.name}`,
        description: error instanceof Error ? error.message : "Try again.",
      });
    }
  }
  if (saved.length && missing)
    toastManager.add({
      type: "warning",
      title: `Confirmed ${saved.length} of ${saved.length + missing} copies`,
    });
  else if (saved.length)
    toastManager.add({
      type: "success",
      title: saved.length === 1 ? `Copied ${saved[0]}` : `Copied ${saved.length} files`,
    });
  return saved;
}
