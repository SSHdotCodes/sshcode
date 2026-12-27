// @effect-diagnostics globalTimers:off - Plain promises for the apps, outside an Effect runtime.
import {
  FILE_SAVE_FAILURE_MESSAGES,
  FILE_SAVE_STATUS,
  type FileSaveFailure,
} from "@t3tools/contracts";
import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { storedAttachmentName } from "@t3tools/shared/fileLinks";
import { fileBasename } from "@t3tools/shared/path";
import { saveFileName } from "@t3tools/shared/saveFileName";
import * as Effect from "effect/Effect";

import type { PreparedHttpAuthorization } from "./connection/model.ts";
import type { EnvironmentFetch } from "./e2e/fetch.ts";

/** Why a file was not saved. The message is for the person, the same on every device. */
export class FileSaveError extends Error {
  readonly reason: FileSaveFailure | "no_room" | "connection";
  constructor(reason: FileSaveError["reason"], options?: ErrorOptions) {
    super(
      reason === "no_room"
        ? "There is not enough room on this device for the file."
        : reason === "connection"
          ? "The connection was lost. Try again."
          : FILE_SAVE_FAILURE_MESSAGES[reason],
      options,
    );
    this.name = "FileSaveError";
    this.reason = reason;
  }
}

/** The connection broke or went quiet, which says nothing about the file. */
class BrokenTransfer extends Error {}

/** A connection that sends nothing for this long is given up and asked again. */
const QUIET_MS = 60_000;
/** After this long without anything the person is told. */
const WAITING_MS = 5_000;
/** Before each new try. Bytes that arrive in between start the count again. */
const PAUSES_MS = [1_000, 3_000, 10_000];

const failureOf = (status: number): FileSaveFailure =>
  (Object.keys(FILE_SAVE_STATUS) as FileSaveFailure[]).find(
    (reason) => FILE_SAVE_STATUS[reason] === status,
  ) ?? "unreadable";

/** An answer about the file, as opposed to not reaching the server. */
function isAnswer(error: unknown): error is Error {
  if (error instanceof FileSaveError) return error.reason !== "connection";
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
  return tag.startsWith("Asset") || tag === "EnvironmentAuthorizationError";
}

// Browsers say it in words, iPhones in the language of the phone but with Apple's number for it.
const ROOM =
  /no space left|out of space|enough (?:free |disk )?(?:space|room)|ENOSPC|EDQUOT|quota|NSCocoaErrorDomain Code=640\b/i;

/** What went wrong with the device the copy is written to, in words for the person. */
export function writeFailure(cause: unknown): Error {
  const text = cause instanceof Error ? `${cause.name} ${cause.message}` : String(cause);
  if (ROOM.test(text)) return new FileSaveError("no_room", { cause });
  return new Error("The file could not be written on this device.", { cause });
}

export interface FileTransfer {
  /** Asks the computer for a new ticket. It is asked again for every try. */
  readonly sign: () => Promise<{ readonly url: string; readonly revision: string | undefined }>;
  readonly fetch: EnvironmentFetch;
  /** Puts the next bytes at the end of the copy. An empty file gets one empty write. */
  readonly write: (bytes: Uint8Array, offset: number) => Promise<void>;
  readonly signal: AbortSignal;
  readonly onProgress?: (received: number, total: number | undefined) => void;
  /** Nothing arrives any more: the connection broke or is slow. Progress says that it goes on. */
  readonly onWaiting?: () => void;
  readonly quietMs?: number;
  readonly waitingMs?: number;
  readonly pausesMs?: ReadonlyArray<number>;
}

/**
 * Copies a file from its computer piece by piece, so its size never matters to memory. A broken
 * connection continues where it stopped, unless the file is another one by then: a copy is never
 * put together from two versions. Resolves to the size. Rejects with the signal's reason when
 * stopped, and otherwise with an error whose message can be shown.
 */
export async function transferFile(input: FileTransfer): Promise<number> {
  const { signal } = input;
  const pauses = input.pausesMs ?? PAUSES_MS;
  let received = 0;
  let total: number | undefined;
  let revision: string | undefined;
  let tries = 0;

  /** Gives up on `work` when it stays quiet or the person stops. */
  const arrive = <A>(work: Promise<A>): Promise<A> => {
    let stop = () => {};
    const waiting = setTimeout(() => input.onWaiting?.(), input.waitingMs ?? WAITING_MS);
    const stopped = new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new BrokenTransfer("Nothing arrived.")),
        input.quietMs ?? QUIET_MS,
      );
      const onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      stop = () => {
        clearTimeout(timer);
        clearTimeout(waiting);
        signal.removeEventListener("abort", onAbort);
      };
    });
    return Promise.race([
      work.catch((cause: unknown) => {
        throw new BrokenTransfer("The connection broke.", { cause });
      }),
      stopped,
    ]).finally(stop);
  };

  const once = async () => {
    const ticket = await arrive(
      // The answer about the file has to come through, so it is not a broken connection.
      input.sign().then(
        (value) => ({ value }),
        (error: unknown) => {
          if (isAnswer(error)) return { error };
          throw error;
        },
      ),
    );
    if ("error" in ticket) throw ticket.error;
    const { url } = ticket.value;
    if (received > 0 && (revision === undefined || ticket.value.revision !== revision))
      throw new FileSaveError("changed");
    revision = ticket.value.revision;
    const request = new AbortController();
    const cancel = () => request.abort(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await arrive(
        input.fetch(url, {
          signal: request.signal,
          ...(received > 0 ? { headers: { Range: `bytes=${received}-` } } : {}),
        }),
      );
      // What stands between here and the computer answered, not the computer.
      if (response.status >= 502 && response.status <= 504)
        throw new BrokenTransfer(`HTTP ${response.status}`);
      if (!response.ok) throw new FileSaveError(failureOf(response.status));
      if (received > 0 && response.status !== 206) throw new FileSaveError("changed");
      const length = Number(response.headers.get("content-length") ?? Number.NaN);
      if (received > 0) {
        const contentRange = response.headers.get("content-range");
        if (contentRange !== null) {
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange.trim());
          if (!match) throw new FileSaveError("changed");
          const rangeStart = Number(match[1]);
          const rangeEnd = Number(match[2]);
          const rangeTotal = Number(match[3]);
          if (
            rangeStart !== received ||
            rangeEnd < rangeStart ||
            rangeEnd + 1 !== rangeTotal ||
            (total !== undefined && rangeTotal !== total) ||
            (Number.isSafeInteger(length) && rangeEnd - rangeStart + 1 !== length)
          ) {
            throw new FileSaveError("changed");
          }
          total = rangeTotal;
        }
      }
      if (Number.isSafeInteger(length)) {
        if (length < 0) throw new FileSaveError("changed");
        if (received > 0 && total !== undefined && received + length !== total)
          throw new FileSaveError("changed");
        total = received + length;
      }
      input.onProgress?.(received, total);
      reader = response.body?.getReader();
      for (;;) {
        const { done, value } = reader
          ? await arrive(reader.read())
          : { done: true as const, value: undefined };
        if (done) break;
        if (value.byteLength === 0) continue;
        if (total !== undefined && received + value.byteLength > total)
          throw new FileSaveError("changed");
        await input.write(value, received).catch((cause: unknown) => {
          throw writeFailure(cause);
        });
        received += value.byteLength;
        input.onProgress?.(received, total);
      }
      if (total !== undefined && received < total)
        throw new BrokenTransfer("The download ended early.");
    } catch (error) {
      request.abort();
      void reader?.cancel().catch(() => undefined);
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };

  for (;;) {
    const before = received;
    try {
      await once();
      if (received === 0) {
        await input.write(new Uint8Array(0), 0).catch((cause: unknown) => {
          throw writeFailure(cause);
        });
      }
      return received;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof BrokenTransfer)) throw error;
      if (received > before) tries = 0;
      const pause = pauses[tries++];
      if (pause === undefined) throw new FileSaveError("connection", { cause: error });
      input.onWaiting?.();
      await Effect.runPromise(Effect.sleep(pause), { signal }).catch(() => undefined);
      signal.throwIfAborted();
    }
  }
}

export interface FileFetchAuth {
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly createDpopProof?: (input: {
    readonly method: "GET";
    readonly url: string;
    readonly accessToken: string;
  }) => Promise<string>;
}

/**
 * Wraps `fetch` so non-E2E `file-save` downloads carry the connection's own credential
 * (cookie, Bearer token, or request-bound DPoP proof). E2E pseudo-origin requests are
 * authenticated by the encrypted session and pass through untouched.
 */
export function authorizedFileFetch(
  request: EnvironmentFetch,
  readAuth: () => FileFetchAuth | null,
): EnvironmentFetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (pseudoOriginTarget(url) !== null) return request(input, init);
    const auth = readAuth();
    if (auth === null) return request(input, init);
    const authorization = auth.httpAuthorization;
    if (authorization === null) {
      return request(input, { ...init, credentials: "include" });
    }
    const headers = new Headers(init?.headers);
    if (authorization._tag === "Bearer") {
      headers.set("Authorization", `Bearer ${authorization.token}`);
      return request(input, { ...init, headers });
    }
    if (!auth.createDpopProof) {
      throw new FileSaveError("connection");
    }
    const proof = await auth.createDpopProof({
      method: "GET",
      url,
      accessToken: authorization.accessToken,
    });
    headers.set("Authorization", `DPoP ${authorization.accessToken}`);
    headers.set("DPoP", proof);
    return request(input, { ...init, headers });
  };
}

/** The name a copy of the file at `path` gets, safe on every device. */
export const savedName = (path: string) =>
  saveFileName(storedAttachmentName(path) ?? fileBasename(path));

/** What stands in the place of a file only another app can show. */
export function noPreviewText(name: string): { readonly title: string; readonly detail: string } {
  const basename = name.split(/[\\/]/).at(-1) ?? "";
  const dot = basename.lastIndexOf(".");
  const extension = dot > 0 && dot < basename.length - 1 ? basename.slice(dot + 1) : null;
  return {
    title: "No preview for this file",
    detail: extension
      ? `Save it to open in an app that supports ${extension} files.`
      : "Save it to open in an app that supports this format.",
  };
}

/** The line under a save to which nothing arrives. */
export const TRANSFER_WAITING = "Waiting for the computer…";

/** The line under a running save, like "340.0 MB of 1.5 GB". */
export function transferLabel(
  received: number,
  total: number | undefined,
  size: (bytes: number) => string,
): string {
  return total === undefined ? size(received) : `${size(received)} of ${size(total)}`;
}
