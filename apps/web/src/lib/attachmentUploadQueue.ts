import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type ChatAttachment,
  type ChatImageOriginal,
  type EnvironmentId,
} from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  type AttachmentTransfer,
  AttachmentTransferError,
  deletePendingAttachmentUpload,
  encryptedAttachmentTransfer,
  runAttachmentTransfer,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
  type PersistedAttachmentVerification,
} from "@t3tools/client-runtime/state/attachments";
import { create } from "zustand";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import {
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentCatalog } from "../connection/catalog";
import { assetEnvironment } from "../state/assets";
import { attachmentEnvironment } from "../state/attachments";
import { readEnvironmentScope, readPreparedConnection } from "../state/session";
import type { AttachmentUploadState, ReadyAttachmentUpload } from "./attachmentUploadState";
import { environmentFetch, isEncryptedEnvironmentUrl } from "./environmentFetch";

const MAX_UPLOADS_PER_ENVIRONMENT = 3;
/** How long a connection may take no bytes before the upload asks what arrived and goes on. */
const UPLOAD_STALL_MS = 60_000;

interface AttachmentUploadStore {
  readonly uploadsByImageId: Readonly<Record<string, AttachmentUploadState>>;
}

export const useAttachmentUploadStore = create<AttachmentUploadStore>(() => ({
  uploadsByImageId: {},
}));

interface UploadJob {
  readonly image: ComposerImageAttachment | ComposerFileAttachment;
  readonly environmentId: EnvironmentId;
  /**
   * The draft that owned this file when the job started. Completion resolves
   * the current owner because the file can move while the upload is pending.
   */
  readonly draftTarget?: ComposerThreadTarget;
  readonly previous?: ReadyAttachmentUpload;
  /**
   * The draft's persisted server-side upload, to verify instead of re-upload.
   * The draft owns this id; the queue never deletes it on cancel or retry.
   * Deleting it goes through `releasePersistedAttachmentUpload` only.
   */
  readonly persistedAttachmentId?: string;
  readonly settled: Promise<void>;
  resolveSettled: () => void;
  /** Only ids this queue minted itself. Cancel and retry may delete these. */
  attachmentId: string | null;
  cancelled: boolean;
  abort: (() => void) | null;
  stopWatchingConnection: () => void;
}

// Failed jobs retain their source and connection subscription until retry or release.
const jobsByImageId = new Map<string, UploadJob>();
const queue: UploadJob[] = [];
const activeUploadsByEnvironment = new Map<EnvironmentId, number>();

function setUploadState(imageId: string, upload: AttachmentUploadState): void {
  useAttachmentUploadStore.setState((state) => ({
    uploadsByImageId: { ...state.uploadsByImageId, [imageId]: upload },
  }));
}

function clearUploadState(imageId: string): void {
  useAttachmentUploadStore.setState((state) => {
    if (!(imageId in state.uploadsByImageId)) {
      return state;
    }
    const uploadsByImageId = { ...state.uploadsByImageId };
    delete uploadsByImageId[imageId];
    return { uploadsByImageId };
  });
}

export function readAttachmentUpload(imageId: string): AttachmentUploadState | undefined {
  return useAttachmentUploadStore.getState().uploadsByImageId[imageId];
}

/** Finds the file's current same-environment draft after any in-flight move. */
/** What names a queued file's draft: an upload job, or the request that started one. */
type DraftFileRef = Pick<UploadJob, "environmentId" | "image" | "draftTarget">;

function resolveCurrentFileDraftTarget(job: DraftFileRef): ComposerThreadTarget | undefined {
  if (job.draftTarget === undefined || job.image.type !== "file") {
    return undefined;
  }
  const store = useComposerDraftStore.getState();
  for (const [key, draft] of Object.entries(store.draftsByThreadKey)) {
    if (!draft.files.some((file) => file.id === job.image.id)) {
      continue;
    }
    const draftSession = store.draftThreadsByThreadKey[key];
    if (draftSession !== undefined) {
      if (draftSession.environmentId === job.environmentId) {
        return DraftId.make(key);
      }
      continue;
    }
    // Tests and legacy callers can use a DraftId without session metadata.
    // Only its original job supplies enough environment identity to trust it.
    if (typeof job.draftTarget === "string" && job.draftTarget === key) {
      return DraftId.make(key);
    }
    const threadRef = parseScopedThreadKey(key);
    if (threadRef?.environmentId === job.environmentId) {
      return threadRef;
    }
  }
  return undefined;
}

/**
 * Persists a finished upload's ids onto the draft that owns the file. The
 * mounted composer effect performs the same write for live UI updates, but a
 * background completion (user navigated away, upload finished, reload) must
 * not depend on a mounted composer to survive. `setFileUpload` no-ops when
 * the draft row is gone or already carries these ids.
 */
function stampDraftFileUpload(job: DraftFileRef, attachmentId: string): void {
  const draftTarget = resolveCurrentFileDraftTarget(job);
  if (draftTarget === undefined) {
    return;
  }
  useComposerDraftStore
    .getState()
    .setFileUpload(draftTarget, job.image.id, job.environmentId, attachmentId);
}

function deletePendingUpload(environmentId: EnvironmentId, attachmentId: string): void {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
  deletePendingAttachmentUpload({
    registry: appAtomRegistry,
    remove: attachmentEnvironment.remove,
    environmentId,
    attachmentId,
  });
}

/** Runs one try of an upload, and breaks it off once no more bytes have left for a while. */
async function untilStalled<A>(
  signal: AbortSignal,
  run: (signal: AbortSignal, progressed: () => void) => Promise<A>,
): Promise<A> {
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progressed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error("Upload stalled")), UPLOAD_STALL_MS);
  };
  progressed();
  try {
    return await run(AbortSignal.any([signal, stalled.signal]), progressed);
  } finally {
    clearTimeout(timer);
  }
}

/** Posts the rest of a file, read from disk as it goes out. XHR reports progress, fetch does not. */
function postFrom(input: {
  readonly url: string;
  readonly body: Blob;
  readonly mimeType: string;
  readonly signal: AbortSignal;
  readonly onSent: (bytes: number) => void;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    // oxlint-disable-next-line t3code/no-plaintext-environment-io -- Native progress for existing plaintext uploads.
    const xhr = new XMLHttpRequest();
    xhr.open("POST", input.url, true);
    xhr.setRequestHeader("Content-Type", input.mimeType);
    xhr.upload.addEventListener("progress", (event) => input.onSent(event.loaded));
    xhr.addEventListener("load", () => resolve(xhr.status));
    xhr.addEventListener("error", () => {
      // A file changed or deleted on disk ends the same way as a lost connection does.
      input.body
        .slice(0, 1)
        .arrayBuffer()
        .then(
          () => reject(new Error("The upload did not work. Try again.")),
          () =>
            reject(
              new AttachmentTransferError({
                message: "The attachment changed or can no longer be read.",
              }),
            ),
        );
    });
    xhr.addEventListener("abort", () => reject(new Error("Upload cancelled")));
    input.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(input.body);
  });
}

/** Sends a file. After a break it goes on from the bytes the computer already has. */
export function uploadBytes(input: {
  readonly url: string;
  readonly file: File;
  readonly mimeType: string;
  readonly onProgress: (progress: number) => void;
}): { readonly done: Promise<void>; readonly abort: () => void } {
  const { file, url, mimeType, onProgress } = input;
  let progressed = () => {};
  const resumable = encryptedAttachmentTransfer({
    url,
    sizeBytes: file.size,
    mimeType,
    fetch: environmentFetch,
    read: async (offset, maxBytes) =>
      new Uint8Array(await file.slice(offset, offset + maxBytes).arrayBuffer()),
    onProgress: (fraction) => {
      progressed();
      onProgress(fraction);
    },
  });
  const send: AttachmentTransfer["send"] = isEncryptedEnvironmentUrl(url)
    ? resumable.send
    : (offset, signal) =>
        postFrom({
          url: `${url}?offset=${offset}`,
          body: file.slice(offset),
          mimeType,
          signal,
          onSent: (bytes) => {
            progressed();
            onProgress((offset + bytes) / file.size);
          },
        });
  return runAttachmentTransfer({
    sizeBytes: file.size,
    received: (signal) => untilStalled(signal, (limited) => resumable.received(limited)),
    send: (offset, signal) =>
      untilStalled(signal, (limited, restart) => {
        progressed = restart;
        return send(offset, limited);
      }),
  });
}

async function runUpload(job: UploadJob): Promise<void> {
  if (!readEnvironmentScope(job.environmentId, AuthOrchestrationOperateScope)) {
    setUploadState(job.image.id, {
      status: "failed",
      environmentId: job.environmentId,
      reason: "This connection cannot upload attachments.",
      ...(job.previous ? { previous: job.previous } : {}),
    });
    return;
  }
  if (job.persistedAttachmentId) {
    const verification = await verifyPersistedAttachmentUpload({
      registry: appAtomRegistry,
      createAssetUrl: assetEnvironment.createUrl,
      environmentId: job.environmentId,
      attachmentId: job.persistedAttachmentId,
    });
    if (job.cancelled) {
      return;
    }
    if (verification.status === "verified") {
      setUploadState(job.image.id, {
        status: "ready",
        environmentId: job.environmentId,
        attachmentId: job.persistedAttachmentId,
      });
      stampDraftFileUpload(job, job.persistedAttachmentId);
      return;
    }
    if (verification.status === "missing" && !job.image.file && job.image.type === "file") {
      const draftTarget = resolveCurrentFileDraftTarget(job);
      if (
        draftTarget !== undefined &&
        useComposerDraftStore
          .getState()
          .markFileUploadMissing(
            draftTarget,
            job.image.id,
            job.environmentId,
            job.persistedAttachmentId,
          )
      ) {
        clearUploadState(job.image.id);
        return;
      }
    }
    if (verification.status === "failed" || !job.image.file) {
      // No `attachmentId` here: a failed state's id marks a pending upload
      // this queue minted, which retry and release then delete. The persisted
      // id is the only server copy of a hydrated file, so a transient
      // verification failure must leave it in place for the next retry.
      setUploadState(job.image.id, {
        status: "failed",
        environmentId: job.environmentId,
        reason:
          verification.status === "missing"
            ? "The uploaded copy is gone. Remove the file and attach it again."
            : "This file could not be checked. Try again once the computer is connected.",
        ...(job.previous ? { previous: job.previous } : {}),
      });
      return;
    }
  }

  const mimeType =
    job.image.type === "file"
      ? job.image.mimeType.toLowerCase()
      : PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
          (supportedMimeType) => supportedMimeType === job.image.mimeType.toLowerCase(),
        );
  if (!mimeType) {
    setUploadState(job.image.id, {
      status: "failed",
      environmentId: job.environmentId,
      reason: "Unsupported image type",
      ...(job.previous ? { previous: job.previous } : {}),
    });
    return;
  }
  const file = job.image.file;
  if (!file) {
    setUploadState(job.image.id, {
      status: "failed",
      environmentId: job.environmentId,
      reason: "Original file is no longer available",
      ...(job.previous ? { previous: job.previous } : {}),
    });
    return;
  }

  const original =
    job.image.type === "image" && job.image.originalFile && job.image.original
      ? { file: job.image.originalFile, metadata: job.image.original }
      : null;
  const totalBytes = file.size + (original?.file.size ?? 0);
  let lastStep = -1;
  const reportProgress = (loadedBytes: number) => {
    const progress = loadedBytes / totalBytes;
    const step = Math.floor(progress * 20);
    if (step === lastStep || job.cancelled) return;
    lastStep = step;
    setUploadState(job.image.id, {
      status: "uploading",
      environmentId: job.environmentId,
      progress,
      ...(job.previous ? { previous: job.previous } : {}),
    });
  };
  const resolveUploadUrl = (relativeUrl: string) => {
    if (job.cancelled || !readEnvironmentScope(job.environmentId, AuthOrchestrationOperateScope)) {
      return null;
    }
    const connection = readPreparedConnection(job.environmentId);
    return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
  };
  if (!readEnvironmentScope(job.environmentId, AuthOrchestrationOperateScope)) {
    setUploadState(job.image.id, {
      status: "failed",
      environmentId: job.environmentId,
      reason: "This connection cannot upload attachments.",
      ...(job.previous ? { previous: job.previous } : {}),
    });
    return;
  }
  const result = await runAttachmentUploadCycle({
    registry: appAtomRegistry,
    connection: environmentCatalog.stateAtom(job.environmentId),
    createUploadUrl: attachmentEnvironment.createUploadUrl,
    remove: attachmentEnvironment.remove,
    environmentId: job.environmentId,
    upload: {
      ...(job.image.type === "file" ? { type: "file" as const } : {}),
      name: job.image.name,
      mimeType,
      sizeBytes: file.size,
    },
    resolveUploadUrl,
    transport: (url, moved) =>
      uploadBytes({
        url,
        file,
        mimeType,
        onProgress: (progress) => {
          moved();
          reportProgress(file.size * progress);
        },
      }),
    onMinted: (attachmentId) => {
      if (job.cancelled && readEnvironmentScope(job.environmentId, AuthOrchestrationOperateScope)) {
        return "cancel";
      }
      job.attachmentId = attachmentId;
      return "continue";
    },
    onTransferStart: (abort) => {
      job.abort = abort;
    },
  });
  job.abort = null;
  if (result.status === "cancelled" || job.cancelled) {
    return;
  }
  if (result.status === "uploaded") {
    let uploadedOriginal: ChatImageOriginal | undefined;
    if (original) {
      reportProgress(file.size);
      const originalResult = await runAttachmentUploadCycle({
        registry: appAtomRegistry,
        connection: environmentCatalog.stateAtom(job.environmentId),
        createUploadUrl: attachmentEnvironment.createUploadUrl,
        remove: attachmentEnvironment.remove,
        environmentId: job.environmentId,
        upload: { type: "original", attachmentId: result.attachmentId, ...original.metadata },
        resolveUploadUrl,
        transport: (url, moved) =>
          uploadBytes({
            url,
            file: original.file,
            mimeType: original.metadata.mimeType,
            onProgress: (progress) => {
              moved();
              reportProgress(file.size + original.file.size * progress);
            },
          }),
        onMinted: () => (job.cancelled ? "cancel" : "continue"),
        onTransferStart: (abort) => {
          job.abort = abort;
        },
      });
      job.abort = null;
      if (originalResult.status === "cancelled" || job.cancelled) return;
      if (originalResult.status === "uploaded") uploadedOriginal = original.metadata;
    }
    setUploadState(job.image.id, {
      status: "ready",
      environmentId: job.environmentId,
      attachmentId: result.attachmentId,
      ...(uploadedOriginal ? { original: uploadedOriginal } : {}),
    });
    stampDraftFileUpload(job, result.attachmentId);
    if (job.previous) {
      deletePendingUpload(job.previous.environmentId, job.previous.attachmentId);
    }
    return;
  }
  setUploadState(job.image.id, {
    status: "failed",
    environmentId: job.environmentId,
    reason:
      result.step === "mint"
        ? "The upload could not start. Try again."
        : result.step === "resolve-url"
          ? readEnvironmentScope(job.environmentId, AuthOrchestrationOperateScope)
            ? "The computer is not connected. Try again once it is."
            : "This connection cannot upload attachments."
          : result.error instanceof Error
            ? result.error.message
            : "The upload did not work. Try again.",
    ...(result.attachmentId ? { attachmentId: result.attachmentId } : {}),
    ...(job.previous ? { previous: job.previous } : {}),
  });
}

function pumpUploads(): void {
  for (let index = 0; index < queue.length;) {
    const job = queue[index]!;
    const active = activeUploadsByEnvironment.get(job.environmentId) ?? 0;
    if (active >= MAX_UPLOADS_PER_ENVIRONMENT) {
      index += 1;
      continue;
    }

    queue.splice(index, 1);
    if (job.cancelled) {
      continue;
    }
    activeUploadsByEnvironment.set(job.environmentId, active + 1);
    void runUpload(job)
      .catch(() => {
        if (!job.cancelled) {
          setUploadState(job.image.id, {
            status: "failed",
            environmentId: job.environmentId,
            reason: "The upload did not work. Try again.",
            ...(job.previous ? { previous: job.previous } : {}),
          });
        }
      })
      .finally(() => {
        if (
          jobsByImageId.get(job.image.id) === job &&
          readAttachmentUpload(job.image.id)?.status !== "failed"
        ) {
          job.stopWatchingConnection();
          jobsByImageId.delete(job.image.id);
        }
        const remaining = (activeUploadsByEnvironment.get(job.environmentId) ?? 1) - 1;
        if (remaining > 0) {
          activeUploadsByEnvironment.set(job.environmentId, remaining);
        } else {
          activeUploadsByEnvironment.delete(job.environmentId);
        }
        job.resolveSettled();
        pumpUploads();
      });
  }
}

export function startAttachmentUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly image: ComposerImageAttachment | ComposerFileAttachment;
  /** Draft that owns the file; lets a background completion persist its ids. */
  readonly draftTarget?: ComposerThreadTarget;
  /** Upload again even though a ready upload exists, as when the server swept it. */
  readonly force?: boolean;
}): void {
  if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) return;
  const existingJob = jobsByImageId.get(input.image.id);
  if (existingJob?.environmentId === input.environmentId) {
    return;
  }

  const existing = readAttachmentUpload(input.image.id);
  if (
    !input.force &&
    existing?.status === "ready" &&
    existing.environmentId === input.environmentId
  ) {
    return;
  }
  if (existing?.status === "failed" && existing.environmentId === input.environmentId) {
    return;
  }
  if (
    existing &&
    "previous" in existing &&
    existing.previous?.environmentId === input.environmentId
  ) {
    cancelAttachmentUpload(input.image.id);
    if (existing.status === "failed" && existing.attachmentId) {
      deletePendingUpload(existing.environmentId, existing.attachmentId);
    }
    setUploadState(input.image.id, existing.previous);
    // Retargeting a scratch draft cleared the file's upload stamp; restore it for reloads.
    stampDraftFileUpload(input, existing.previous.attachmentId);
    return;
  }

  if (existingJob) {
    cancelAttachmentUpload(input.image.id);
  }
  const previous = existing?.status === "ready" ? existing : existing?.previous;
  let resolveSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const job: UploadJob = {
    image: input.image,
    environmentId: input.environmentId,
    ...(input.draftTarget !== undefined ? { draftTarget: input.draftTarget } : {}),
    ...(previous ? { previous } : {}),
    ...(!input.force &&
    input.image.type === "file" &&
    input.image.uploadEnvironmentId === input.environmentId &&
    input.image.uploadedAttachmentId
      ? { persistedAttachmentId: input.image.uploadedAttachmentId }
      : {}),
    settled,
    resolveSettled,
    attachmentId: null,
    cancelled: false,
    abort: null,
    stopWatchingConnection: () => {},
  };

  jobsByImageId.set(input.image.id, job);
  const connectionAtom = environmentCatalog.stateAtom(job.environmentId);
  const isConnected = () =>
    Option.exists(
      AsyncResult.value(appAtomRegistry.get(connectionAtom)),
      (state) => state.phase === "connected",
    );
  let wasConnected = isConnected();
  job.stopWatchingConnection = appAtomRegistry.subscribe(connectionAtom, () => {
    const connected = isConnected();
    const reconnected = connected && !wasConnected;
    wasConnected = connected;
    if (!reconnected) return;
    // The HTTP failure can arrive after the socket has already reconnected.
    // Wait for that attempt, then retry only if this job still owns the file.
    void job.settled.then(() => {
      if (
        jobsByImageId.get(job.image.id) === job &&
        readAttachmentUpload(job.image.id)?.status === "failed" &&
        isConnected()
      ) {
        retryAttachmentUpload(input);
      }
    });
  });
  queue.push(job);
  setUploadState(input.image.id, {
    status: "uploading",
    environmentId: input.environmentId,
    progress: 0,
    ...(previous ? { previous } : {}),
  });
  pumpUploads();
}

/**
 * Stops the job and deletes only the pending upload it minted itself. A
 * persisted draft upload survives cancellation (an environment switch cancels
 * the old job, and the draft still references that server copy).
 */
function cancelAttachmentUpload(imageId: string): void {
  const job = jobsByImageId.get(imageId);
  if (!job) {
    return;
  }
  job.cancelled = true;
  job.stopWatchingConnection();
  jobsByImageId.delete(imageId);
  const queuedIndex = queue.indexOf(job);
  if (queuedIndex !== -1) {
    queue.splice(queuedIndex, 1);
  }
  job.abort?.();
  if (job.attachmentId) {
    deletePendingUpload(job.environmentId, job.attachmentId);
  }
  job.resolveSettled();
}

export function releaseAttachmentUpload(imageId: string): void {
  const upload = readAttachmentUpload(imageId);
  cancelAttachmentUpload(imageId);
  if (upload?.status === "ready") {
    deletePendingUpload(upload.environmentId, upload.attachmentId);
  } else if (upload) {
    if (upload.status === "failed" && upload.attachmentId) {
      deletePendingUpload(upload.environmentId, upload.attachmentId);
    }
    if (upload.previous) {
      deletePendingUpload(upload.previous.environmentId, upload.previous.attachmentId);
    }
  }
  clearUploadState(imageId);
}

export function releasePersistedAttachmentUpload(input: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}): void {
  const upload = readAttachmentUpload(input.id);
  if (
    upload?.status === "ready" &&
    upload.environmentId === input.environmentId &&
    upload.attachmentId === input.attachmentId
  ) {
    releaseAttachmentUpload(input.id);
    return;
  }
  const job = jobsByImageId.get(input.id);
  if (
    job?.environmentId === input.environmentId &&
    job.persistedAttachmentId === input.attachmentId
  ) {
    // Tears down the in-flight verification or re-upload. The queue only
    // deletes ids it minted, so the persisted id still needs the delete below.
    releaseAttachmentUpload(input.id);
  }
  deletePendingUpload(input.environmentId, input.attachmentId);
}

export function retryAttachmentUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly image: ComposerImageAttachment | ComposerFileAttachment;
  readonly draftTarget?: ComposerThreadTarget;
}): void {
  if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) return;
  const previous = readAttachmentUpload(input.image.id);
  cancelAttachmentUpload(input.image.id);
  // A failed state's `attachmentId` is always one this queue minted, so this
  // never deletes a persisted draft upload. Retrying a hydrated file whose
  // verification failed leaves the server copy alone and verifies it again.
  if (previous?.status === "failed" && previous.attachmentId) {
    deletePendingUpload(previous.environmentId, previous.attachmentId);
  }
  if (previous && "previous" in previous && previous.previous) {
    setUploadState(input.image.id, previous.previous);
  } else {
    clearUploadState(input.image.id);
  }
  startAttachmentUpload(input);
}

/**
 * Checks that a stashed upload still exists on the server. Pending uploads
 * are swept after 24 hours, so a stash restore asks first instead of handing
 * the composer a dead reference.
 */
export function verifyStashedAttachmentUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}): Promise<PersistedAttachmentVerification> {
  return verifyPersistedAttachmentUpload({
    registry: appAtomRegistry,
    createAssetUrl: assetEnvironment.createUrl,
    environmentId: input.environmentId,
    attachmentId: input.attachmentId,
  });
}

/** Resolves once none of these uploads runs any more, a second try after a reconnect included. */
export async function awaitAttachmentUploads(imageIds: ReadonlyArray<string>): Promise<void> {
  await Promise.all(
    imageIds.map(async (imageId) => {
      let job = jobsByImageId.get(imageId);
      while (job) {
        await job.settled;
        // The retry listens to the same promise and may come after this.
        await Promise.resolve();
        const current = jobsByImageId.get(imageId);
        if (current === job) return;
        job = current;
      }
    }),
  );
}

/** Revalidate ready uploads at send time; a long-lived draft can outlive server cleanup. */
export async function refreshExpiredAttachmentUploads(input: {
  readonly environmentId: EnvironmentId;
  readonly images: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly draftTarget?: ComposerThreadTarget;
}): Promise<void> {
  const canVerify = readEnvironmentScope(input.environmentId, AuthOrchestrationReadScope);
  await Promise.all(
    input.images.map(async (image) => {
      const upload = readAttachmentUpload(image.id);
      if (upload?.status !== "ready" || upload.environmentId !== input.environmentId) return;
      if (!canVerify) {
        if (image.file) {
          startAttachmentUpload({
            environmentId: input.environmentId,
            image,
            force: true,
            ...(input.draftTarget !== undefined ? { draftTarget: input.draftTarget } : {}),
          });
        } else {
          setUploadState(image.id, {
            status: "failed",
            environmentId: input.environmentId,
            previous: upload,
            reason: "Uploaded attachment could not be verified. Attach the file again.",
          });
        }
        return;
      }
      const verification = await verifyStashedAttachmentUpload({
        environmentId: input.environmentId,
        attachmentId: upload.attachmentId,
      }).catch((error: unknown): PersistedAttachmentVerification => ({ status: "failed", error }));
      // The user may have removed or replaced the attachment while verification was in flight.
      if (readAttachmentUpload(image.id) !== upload) return;
      if (verification.status === "verified") return;
      if (verification.status === "missing" && image.file) {
        clearUploadState(image.id);
        startAttachmentUpload({
          environmentId: input.environmentId,
          image,
          force: true,
          ...(input.draftTarget !== undefined ? { draftTarget: input.draftTarget } : {}),
        });
        return;
      }
      setUploadState(image.id, {
        status: "failed",
        environmentId: input.environmentId,
        previous: upload,
        reason:
          verification.status === "missing"
            ? "The uploaded copy is gone. Remove the file and attach it again."
            : "This file could not be checked. Try again once the computer is connected.",
      });
    }),
  );
  await awaitAttachmentUploads(input.images.map((image) => image.id));
}

export function getUploadedAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly images: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
}): ChatAttachment[] | null {
  const attachments: ChatAttachment[] = [];
  for (const image of input.images) {
    const upload = readAttachmentUpload(image.id);
    if (upload?.status !== "ready" || upload.environmentId !== input.environmentId) {
      return null;
    }
    attachments.push({
      type: image.type,
      id: upload.attachmentId,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      ...(image.source ? { source: image.source } : {}),
      ...(image.type === "image" && upload.original
        ? { original: upload.original, sentSize: image.sentSize }
        : {}),
    });
  }
  return attachments;
}

/**
 * The one owner for discarding a draft attachment's server-side upload. The
 * queue-keyed release only sees in-memory state, so after a reload it finds
 * nothing and the pending upload leaks. When the draft carries a persisted
 * `uploadedAttachmentId` (which survives reloads), route through the persisted
 * release; it still prefers the queue path when the queue owns that same
 * attachment. Every draft discard path must funnel through here.
 */
export function releaseDraftAttachment(
  attachment: ComposerImageAttachment | ComposerFileAttachment,
): void {
  if (
    attachment.type === "file" &&
    attachment.uploadedAttachmentId !== undefined &&
    attachment.uploadEnvironmentId !== undefined
  ) {
    releasePersistedAttachmentUpload({
      id: attachment.id,
      environmentId: attachment.uploadEnvironmentId,
      attachmentId: attachment.uploadedAttachmentId,
    });
    // A failed re-upload after verification can hold a newer minted
    // attachment under the queue key. Release whatever is left so neither
    // copy stays behind. (The pending delete is idempotent server-side.)
    if (jobsByImageId.has(attachment.id) || readAttachmentUpload(attachment.id)) {
      releaseAttachmentUpload(attachment.id);
    }
    return;
  }
  releaseAttachmentUpload(attachment.id);
}

export function releaseDraftAttachments(
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
): void {
  for (const attachment of attachments) {
    releaseDraftAttachment(attachment);
  }
}
