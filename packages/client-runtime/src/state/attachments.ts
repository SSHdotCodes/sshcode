// @effect-diagnostics globalDate:off globalTimers:off - Upload callbacks run outside an Effect runtime.
import {
  AttachmentUploadStatus,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  WS_METHODS,
  type AttachmentCreateUploadUrlInput,
  type AttachmentCreateUploadUrlResult,
  type AttachmentDeleteInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";

import { ConnectionTransientError } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentFetchError, type EnvironmentFetch } from "../e2e/fetch.ts";
import { requestGuarded } from "../rpc/client.ts";
import { sendWithSocketRecovery } from "../rpc/pendingSend.ts";
import {
  createEnvironmentRpcCommand,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "./runtime.ts";

/**
 * RPC commands for pending chat attachment uploads. Mirrors
 * `createAssetEnvironmentAtoms`: each client instantiates it with its own
 * connection runtime (`attachmentEnvironment` in web and mobile).
 */
export function createAttachmentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    createUploadUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:attachments:create-upload-url",
      tag: WS_METHODS.attachmentsCreateUploadUrl,
      // Asking again only leaves an unused URL behind, so a dropped socket need not fail the upload.
      execute: (input: AttachmentCreateUploadUrlInput) =>
        sendWithSocketRecovery(requestGuarded(WS_METHODS.attachmentsCreateUploadUrl, input)),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:attachments:delete",
      tag: WS_METHODS.attachmentsDelete,
    }),
  };
}

/**
 * Whether a failed asset lookup means the attachment no longer exists on the
 * server, as opposed to a transient transport failure. Pending uploads expire,
 * so this is the signal to upload the bytes again rather than retry the lookup.
 *
 * A structural `_tag` check rather than a schema check: the squashed cause of
 * a failed RPC is not guaranteed to be a decoded error class instance, only a
 * tagged value.
 */
export function isAssetAttachmentNotFoundFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "AssetAttachmentNotFoundError"
  );
}

export type PersistedAttachmentVerification =
  | { readonly status: "verified" }
  | { readonly status: "missing" }
  | { readonly status: "failed"; readonly error: unknown };

/**
 * Checks that a previously uploaded pending attachment still exists on the
 * server by minting an asset URL for it. `verified` means the send can reuse
 * the stored bytes, `missing` means the upload expired and the bytes must be
 * uploaded again, `failed` means the server could not be asked.
 */
export async function verifyPersistedAttachmentUpload<A, E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly createAssetUrl: (query: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly resource: { readonly _tag: "attachment"; readonly attachmentId: string };
    };
  }) => Atom.Atom<AsyncResult.AsyncResult<A, E>>;
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}): Promise<PersistedAttachmentVerification> {
  const result = await executeAtomQuery(
    input.registry,
    input.createAssetUrl({
      environmentId: input.environmentId,
      input: { resource: { _tag: "attachment", attachmentId: input.attachmentId } },
    }),
    // `refresh` forces a server round trip: the asset URL query atom caches
    // results (SWR), so a retry right after a transient failure would
    // otherwise re-observe the cached failure and never ask the server.
    { reportFailure: false, reportDefect: false, refresh: true },
  );
  if (result._tag === "Success") {
    return { status: "verified" };
  }
  const error = squashAtomCommandFailure(result);
  return isAssetAttachmentNotFoundFailure(error)
    ? { status: "missing" }
    : { status: "failed", error };
}

type AttachmentCreateUploadUrlCommand<E> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  E
>;

type AttachmentRemoveCommand<E> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  E
>;

/** Fire-and-forget delete of a pending upload the client no longer references. */
export function deletePendingAttachmentUpload<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly remove: AttachmentRemoveCommand<E>;
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}): void {
  void runAtomCommand(
    input.registry,
    input.remove,
    { environmentId: input.environmentId, input: { attachmentId: input.attachmentId } },
    { reportFailure: false, reportDefect: false },
  );
}

/** A running byte transfer: resolves when the server accepted the bytes. */
export interface AttachmentByteUpload {
  readonly done: Promise<void>;
  readonly abort: () => void;
}

export type AttachmentUploadCycleResult =
  | { readonly status: "uploaded"; readonly attachmentId: string }
  | { readonly status: "cancelled"; readonly attachmentId: string | null }
  | {
      readonly status: "failed";
      readonly step: "mint" | "resolve-url" | "transfer";
      readonly attachmentId: string | null;
      readonly error: unknown;
    };

/**
 * Bytes that moved this recently still go through, whatever address new requests use. Each new
 * start waits twice as long: on a slow line the system holds a whole photo that is still on its
 * way, and a connection that keeps changing would otherwise start it over forever.
 */
const STALLED_UPLOAD_MS = 5_000;

/**
 * The platform-neutral upload cycle: mint a signed upload URL, resolve it
 * against the environment's HTTP base, and hand the bytes to a
 * platform-specific transport (XHR on web, `expo-file-system` on mobile).
 *
 * On failure the caller owns the returned pending id. Clean up ids
 * abandoned before returning, including an upload replaced on a new route.
 */
export async function runAttachmentUploadCycle<E, RE>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly createUploadUrl: AttachmentCreateUploadUrlCommand<E>;
  readonly remove: AttachmentRemoveCommand<RE>;
  readonly environmentId: EnvironmentId;
  readonly upload: AttachmentCreateUploadUrlInput;
  readonly resolveUploadUrl: (relativeUrl: string) => string | null;
  /** Calls `moved` whenever bytes got through. */
  readonly transport: (url: string, moved: () => void) => AttachmentByteUpload;
  /** A replacement socket can use a different address while the old POST hangs. */
  readonly connection?: Atom.Atom<AsyncResult.AsyncResult<{ readonly phase: string }, unknown>>;
  /** Observe the minted id (for cancellation bookkeeping) before bytes move. */
  readonly onMinted?: (attachmentId: string) => "continue" | "cancel";
  readonly onTransferStart?: (abort: () => void) => void;
  readonly stalledMs?: number;
}): Promise<AttachmentUploadCycleResult> {
  const minted = await runAtomCommand(
    input.registry,
    input.createUploadUrl,
    { environmentId: input.environmentId, input: input.upload },
    { reportFailure: false },
  );
  if (minted._tag !== "Success") {
    return {
      status: "failed",
      step: "mint",
      attachmentId: null,
      error: squashAtomCommandFailure(minted),
    };
  }
  const attachmentId = minted.value.attachmentId;
  const release = () =>
    deletePendingAttachmentUpload({
      registry: input.registry,
      remove: input.remove,
      environmentId: input.environmentId,
      attachmentId,
    });
  if (input.onMinted?.(attachmentId) === "cancel") {
    release();
    return { status: "cancelled", attachmentId };
  }

  const url = input.resolveUploadUrl(minted.value.relativeUrl);
  if (!url) {
    return {
      status: "failed",
      step: "resolve-url",
      attachmentId,
      error: new Error("The computer is not connected."),
    };
  }

  const stalledMs = input.stalledMs ?? STALLED_UPLOAD_MS;
  let movedAt = Date.now();
  const transfer = input.transport(url, () => {
    movedAt = Date.now();
  });
  let rerouted = false;
  let cancelled = false;
  input.onTransferStart?.(() => {
    cancelled = true;
    transfer.abort();
  });
  let recheck: ReturnType<typeof setTimeout> | undefined;
  // The old address can still work. Only bytes that stopped moving start over on the new one.
  const reroute = () => {
    clearTimeout(recheck);
    const next = cancelled || rerouted ? null : input.resolveUploadUrl(minted.value.relativeUrl);
    if (!next || next === url) return;
    const quietMs = Date.now() - movedAt;
    if (quietMs < stalledMs) {
      recheck = setTimeout(reroute, stalledMs - quietMs);
      return;
    }
    rerouted = true;
    transfer.abort();
  };
  const stop =
    input.connection &&
    input.registry.subscribe(input.connection, (state) => {
      if (Option.exists(AsyncResult.value(state), (s) => s.phase === "connected")) reroute();
    });
  try {
    await transfer.done;
  } catch (error) {
    if (rerouted && !cancelled) {
      // An original shares the id of the photo already uploaded. Keep it.
      if (input.upload.type !== "original") release();
      // Mint on the new connection. Never forward a signed URL to another address.
      return runAttachmentUploadCycle({ ...input, stalledMs: stalledMs * 2 });
    }
    return { status: "failed", step: "transfer", attachmentId, error };
  } finally {
    stop?.();
    clearTimeout(recheck);
  }
  return { status: "uploaded", attachmentId };
}

/** The transfer cannot succeed by sending again: the server or this device refused the file. */
export class AttachmentTransferError extends Schema.TaggedError<AttachmentTransferError>()(
  "AttachmentTransferError",
  { message: Schema.String, status: Schema.optionalKey(Schema.Number) },
) {}
const isTransferError = Schema.is(AttachmentTransferError);

/** The reason sending again cannot help, or undefined when only the connection broke. */
const finalFailure = (error: unknown) =>
  isTransferError(error)
    ? error
    : error instanceof EnvironmentFetchError && error.error?._tag === "ConnectionBlockedError"
      ? new AttachmentTransferError({ message: error.message })
      : undefined;
/** Node ends a request that takes over five minutes. The bytes that arrived are kept. */
const REQUEST_TIMEOUT_STATUS = 408;
/** 409: the server holds fewer bytes than this request skipped. The 50x come from a proxy. */
const RESUMABLE_STATUSES: ReadonlySet<number> = new Set([
  REQUEST_TIMEOUT_STATUS,
  409,
  502,
  503,
  504,
]);

const refusedTransfer = (status: number) =>
  new AttachmentTransferError({
    status,
    message:
      status === 413
        ? "This connection does not accept a file this large."
        : status === 507
          ? "The computer does not have enough free disk space for this file."
          : `The computer did not take the file (error ${status}). Try again.`,
  });

/** One attachment's bytes on one kind of connection. */
export interface AttachmentTransfer {
  readonly sizeBytes: number;
  /** Sends everything from `offset` on and gives the response status. Throws when it breaks off. */
  readonly send: (offset: number, signal: AbortSignal) => Promise<number>;
  /** How many bytes the server holds, or null when it cannot say and the file starts over. */
  readonly received: (signal: AbortSignal) => Promise<number | null>;
}

/** Tries in a row that bring no new bytes before an upload gives up: about two minutes. */
const MAX_STALLED_TRIES = 10;
/** Above this a transfer that can't resume asks before it spends more of a phone's data. */
const RESEND_UNASKED_BYTES = 10 * 1024 * 1024;
const stalledDelay = (tries: number) => Duration.seconds(Math.min(15, 2 ** (tries - 1)));

/**
 * Sends an attachment over a connection that may drop. After a break it asks the server how much
 * arrived and sends the rest, so one upload finishes once however often the phone reconnects.
 */
export const sendAttachmentBytes = Effect.fn("AttachmentUpload.send")(function* (
  transfer: AttachmentTransfer,
) {
  // Unknown until the server says how much it holds.
  let offset: number | undefined = 0;
  let furthest = 0;
  let stalledTries = 0;
  for (;;) {
    let status: number | undefined;
    if (offset !== undefined) {
      const from: number = offset;
      status = yield* Effect.tryPromise({
        try: (signal) => transfer.send(from, signal),
        catch: finalFailure,
      }).pipe(
        Effect.catch((failure) => (failure ? Effect.fail(failure) : Effect.succeed(undefined))),
      );
      if (status !== undefined) {
        if (status >= 200 && status < 300) return;
        if (!RESUMABLE_STATUSES.has(status)) return yield* refusedTransfer(status);
      }
    }
    const held = yield* Effect.tryPromise((signal) => transfer.received(signal)).pipe(
      Effect.option,
    );
    if (
      Option.isSome(held) &&
      held.value !== null &&
      (!Number.isInteger(held.value) || held.value < 0 || held.value > transfer.sizeBytes)
    ) {
      return yield* new AttachmentTransferError({
        message: "The upload got mixed up. Try again.",
      });
    }
    // From the start again, the whole file would only run into the same limit.
    if (status === REQUEST_TIMEOUT_STATUS && Option.isSome(held) && held.value === null) {
      return yield* refusedTransfer(status);
    }
    offset = Option.isSome(held) ? (held.value ?? 0) : undefined;
    if (offset === transfer.sizeBytes) return;
    if (offset !== undefined && offset > furthest) {
      furthest = offset;
      stalledTries = 0;
      continue;
    }
    stalledTries += 1;
    if (stalledTries > MAX_STALLED_TRIES) {
      const message = "The connection was lost during the upload. Try again.";
      const startsOver = Option.isSome(held) && held.value === null;
      if (startsOver && transfer.sizeBytes > RESEND_UNASKED_BYTES)
        return yield* new AttachmentTransferError({ message });
      return yield* new ConnectionTransientError({ reason: "transport", detail: message });
    }
    yield* Effect.sleep(stalledDelay(stalledTries));
  }
});

/** {@link sendAttachmentBytes} for `runAttachmentUploadCycle`'s transport. */
export function runAttachmentTransfer(transfer: AttachmentTransfer): AttachmentByteUpload {
  const controller = new AbortController();
  return {
    done: Effect.runPromise(sendAttachmentBytes(transfer), { signal: controller.signal }),
    abort: () => controller.abort(),
  };
}

const UPLOAD_CHUNK_BYTES = 256 * 1024;
const ANCHOR_BYTES = 4096;
const CHUNK_SAMPLE_BYTES = 64;
const decodeUploadStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(AttachmentUploadStatus),
);

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

/** An attachment sent inside an encrypted session, which can continue a broken upload. */
export function encryptedAttachmentTransfer(input: {
  /** The signed upload URL on the environment's pseudo-origin. */
  readonly url: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly fetch: EnvironmentFetch;
  /** Reads up to `maxBytes` of the file from `offset`. */
  readonly read: (offset: number, maxBytes: number) => Promise<Uint8Array<ArrayBuffer>>;
  /** Optional metadata check (size, mtime) run before resuming and after the final read. */
  readonly verifyUnchanged?: (() => Promise<boolean>) | undefined;
  readonly onProgress?: ((fraction: number) => void) | undefined;
}): AttachmentTransfer {
  const { sizeBytes } = input;
  let headAnchor: Uint8Array | undefined;
  const chunkSamples = new Map<number, Uint8Array>();

  const recordSamples = (startOffset: number, bytes: Uint8Array) => {
    if (startOffset === 0 && headAnchor === undefined) {
      headAnchor = bytes.slice(0, Math.min(ANCHOR_BYTES, bytes.length));
    }
    if (startOffset % UPLOAD_CHUNK_BYTES === 0 && !chunkSamples.has(startOffset)) {
      chunkSamples.set(startOffset, bytes.slice(0, Math.min(CHUNK_SAMPLE_BYTES, bytes.length)));
    }
  };

  const assertUnchangedBeforeResume = async (from: number) => {
    if (input.verifyUnchanged && !(await input.verifyUnchanged())) {
      throw new AttachmentTransferError({
        message: "The attachment changed during upload.",
      });
    }
    if (from <= 0) return;
    if (headAnchor !== undefined) {
      const checkLen = Math.min(headAnchor.length, from);
      const currentHead = await input.read(0, checkLen);
      if (!bytesEqual(currentHead, headAnchor.subarray(0, checkLen))) {
        throw new AttachmentTransferError({
          message: "The attachment changed during upload.",
        });
      }
    }
    const boundary = Math.floor((from - 1) / UPLOAD_CHUNK_BYTES) * UPLOAD_CHUNK_BYTES;
    const savedSample = chunkSamples.get(boundary);
    if (savedSample !== undefined) {
      const sampleLen = Math.min(savedSample.length, from - boundary);
      const currentSample = await input.read(boundary, sampleLen);
      if (!bytesEqual(currentSample, savedSample.subarray(0, sampleLen))) {
        throw new AttachmentTransferError({
          message: "The attachment changed during upload.",
        });
      }
    }
  };

  return {
    sizeBytes,
    send: async (from, signal) => {
      try {
        await assertUnchangedBeforeResume(from);
      } catch (error) {
        throw isTransferError(error)
          ? error
          : new AttachmentTransferError({
              message: "The attachment changed or can no longer be read.",
            });
      }
      let offset = from;
      let unreadable: AttachmentTransferError | undefined;
      const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
        {
          async pull(stream) {
            try {
              if (input.verifyUnchanged && !(await input.verifyUnchanged())) {
                throw new Error("The attachment changed during upload.");
              }
              const bytes = await input.read(
                offset,
                Math.min(UPLOAD_CHUNK_BYTES, sizeBytes - offset),
              );
              if (bytes.length === 0) throw new Error("The file ended early.");
              recordSamples(offset, bytes);
              offset += bytes.length;
              stream.enqueue(bytes);
              if (offset >= sizeBytes) stream.close();
            } catch (error) {
              unreadable = new AttachmentTransferError({
                message: "The attachment changed or can no longer be read.",
              });
              throw error;
            }
          },
        },
        { highWaterMark: 0 },
      );
      try {
        const response = await input.fetch(`${input.url}?offset=${from}`, {
          method: "POST",
          body,
          signal,
          headers: {
            "Content-Type": input.mimeType,
            "Content-Length": String(sizeBytes - from),
          },
          onUploadProgress: (sent) => input.onProgress?.((from + sent) / sizeBytes),
        });
        await response.body?.cancel();
        return response.status;
      } catch (error) {
        throw unreadable ?? error;
      }
    },
    received: async (signal) => {
      const response = await input.fetch(input.url, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        // A proxy answers for a computer it cannot reach. What arrived there may still be held.
        if (response.status >= 500) throw new Error("The computer did not answer.");
        return null;
      }
      // An older server has no such answer, only a 404 or the app's own page, and takes the whole
      // file again.
      return Option.match(decodeUploadStatus(await response.text()), {
        onNone: () => null,
        onSome: (status) => status.receivedBytes,
      });
    },
  };
}

/**
 * The largest file a client may send; each reads it from disk as it goes out. A server offers more
 * than the usual cap only to a connection that can carry it: an encrypted session, or a direct
 * route.
 */
export function streamedFileUploadBytes(advertisedMaxUploadBytes: number): number {
  return Math.min(advertisedMaxUploadBytes, PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES);
}

/**
 * The same for a client that sends a file in one request, without `runAttachmentTransfer`: the
 * new phone app, `apps/mobile-nitro`, on its own branch.
 */
export function clampFileAttachmentUploadBytes(advertisedMaxUploadBytes: number): number {
  return Math.min(advertisedMaxUploadBytes, PROVIDER_SEND_TURN_MAX_FILE_BYTES);
}

/**
 * Whether a sent video may fetch its preview picture by itself. A direct connection reads only the
 * start of the file; an encrypted session has to download all of it, so a large one waits for a tap.
 */
export function videoPreviewLoadsByItself(
  sizeBytes: number | undefined,
  httpBaseUrl: string | null,
): boolean {
  return (
    sizeBytes === undefined ||
    sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES ||
    httpBaseUrl === null ||
    pseudoOriginTarget(httpBaseUrl) === null
  );
}

/** "1.4 GB" / "3.2 MB" / "48 KB" label for attachment rows. Never shows "0 KB". */
export function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes === 0) return "0 bytes";
  const kilobytes = Math.max(1, Math.ceil(sizeBytes / 1024));
  if (kilobytes >= 1024 * 1024) return `${(sizeBytes / 1024 ** 3).toFixed(1)} GB`;
  return kilobytes >= 1024 ? `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB` : `${kilobytes} KB`;
}

/** User-facing rejection for a file over the effective upload limit. */
export function fileAttachmentTooLargeMessage(
  name: string,
  maxUploadBytes: number,
  actualSizeBytes?: number,
): string {
  const maxUploadSize =
    maxUploadBytes >= 1024 ** 3 && maxUploadBytes % 1024 ** 3 === 0
      ? `${maxUploadBytes / 1024 ** 3} GB`
      : maxUploadBytes >= 1024 * 1024 && maxUploadBytes % (1024 * 1024) === 0
        ? `${maxUploadBytes / (1024 * 1024)} MB`
        : maxUploadBytes >= 1024 && maxUploadBytes % 1024 === 0
          ? `${maxUploadBytes / 1024} KB`
          : `${maxUploadBytes} ${maxUploadBytes === 1 ? "byte" : "bytes"}`;
  if (actualSizeBytes === undefined) {
    return `'${name}' exceeds the ${maxUploadSize} attachment limit.`;
  }
  const actualSize = formatAttachmentSize(actualSizeBytes).replace(/\.0 ([MG]B)$/, " $1");
  const actualLabel = actualSize === maxUploadSize ? `${actualSizeBytes} bytes` : actualSize;
  return `'${name}' is ${actualLabel}; the limit is ${maxUploadSize}.`;
}
