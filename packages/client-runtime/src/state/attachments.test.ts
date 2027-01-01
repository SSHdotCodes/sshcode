import { describe, expect, it, onTestFinished, vi } from "@effect/vitest";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type AttachmentCreateUploadUrlInput,
  type AttachmentCreateUploadUrlResult,
  type AttachmentDeleteInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { EnvironmentFetchError, type EnvironmentFetch } from "../e2e/fetch.ts";
import { gotNoAnswer } from "../errors/transport.ts";
import type { AtomCommand } from "./runtime.ts";
import {
  clampFileAttachmentUploadBytes,
  encryptedAttachmentTransfer,
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
  runAttachmentUploadCycle,
  sendAttachmentBytes,
  streamedFileUploadBytes,
  verifyPersistedAttachmentUpload,
  videoPreviewLoadsByItself,
} from "./attachments.ts";

const environmentId = EnvironmentId.make("environment-1");
// The cycle threads the registry through to the commands untouched, so the
// fakes below can ignore it.
const registry = {} as AtomRegistry.AtomRegistry;

type CreateUploadUrlCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  never
>;

type RemoveCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  never
>;

function makeCreateUploadUrl(attachmentId: string): CreateUploadUrlCommand {
  return {
    label: "test:create-upload-url",
    run: async () =>
      AsyncResult.success<AttachmentCreateUploadUrlResult, never>({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      }),
  };
}

const removeCalls: string[] = [];
const remove: RemoveCommand = {
  label: "test:remove",
  run: async (_registry, input) => {
    removeCalls.push(input.input.attachmentId);
    return AsyncResult.success(undefined);
  },
};

const uploadInput: AttachmentCreateUploadUrlInput = {
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

describe("runAttachmentUploadCycle", () => {
  it("mints, transfers, and reports the attachment id", async () => {
    const transferred: string[] = [];
    const result = await runAttachmentUploadCycle({
      registry,
      createUploadUrl: makeCreateUploadUrl("pending-1"),
      remove,
      environmentId,
      upload: uploadInput,
      resolveUploadUrl: (relativeUrl) => `https://environment.test${relativeUrl}`,
      transport: (url) => {
        transferred.push(url);
        return { done: Promise.resolve(), abort: () => {} };
      },
    });

    expect(result).toEqual({ status: "uploaded", attachmentId: "pending-1" });
    expect(transferred).toEqual(["https://environment.test/api/attachments/upload/pending-1"]);
  });

  it("deletes the fresh mint when the caller cancels at onMinted", async () => {
    removeCalls.length = 0;
    const result = await runAttachmentUploadCycle({
      registry,
      createUploadUrl: makeCreateUploadUrl("pending-cancelled"),
      remove,
      environmentId,
      upload: uploadInput,
      resolveUploadUrl: () => "https://environment.test/upload",
      transport: () => {
        throw new Error("transport must not run after cancel");
      },
      onMinted: () => "cancel",
    });

    expect(result).toEqual({ status: "cancelled", attachmentId: "pending-cancelled" });
    expect(removeCalls).toEqual(["pending-cancelled"]);
  });

  it("keeps the fitted photo while its original switches addresses", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    removeCalls.length = 0;
    const registry = AtomRegistry.make();
    const connection = Atom.make(AsyncResult.success({ phase: "connected" }));
    let origin = "https://first.test";
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const tried: string[] = [];
    let moved = () => {};
    const uploading = runAttachmentUploadCycle({
      registry,
      connection,
      createUploadUrl: makeCreateUploadUrl("pending-photo"),
      remove,
      environmentId,
      upload: {
        type: "original",
        attachmentId: "pending-photo",
        name: "picture.png",
        sizeBytes: 3,
        mimeType: "image/png",
      },
      resolveUploadUrl: (relative) => origin + relative,
      transport: (url, onMoved) => {
        moved = onMoved;
        tried.push(new URL(url).origin);
        started.resolve();
        return {
          done: tried.length === 1 ? first.promise : Promise.resolve(),
          abort: () => first.reject(new Error("aborted")),
        };
      },
    });
    await started.promise;
    origin = "https://next.test";
    registry.set(connection, AsyncResult.success({ phase: "connected" }));
    // The old address may work on. Its bytes start over only once they stop moving.
    for (let second = 0; second < 20; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      moved();
    }
    expect(tried).toEqual(["https://first.test"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await uploading).toEqual({ status: "uploaded", attachmentId: "pending-photo" });
    expect(tried).toEqual(["https://first.test", "https://next.test"]);
    expect(removeCalls).toEqual([]);
    registry.dispose();
  });

  it("gets a photo through a slow line whose address keeps changing", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const registry = AtomRegistry.make();
    onTestFinished(() => registry.dispose());
    const connection = Atom.make(AsyncResult.success({ phase: "connected" }));
    let turns = 0;
    const tries: Array<{ left: number; readonly done: PromiseWithResolvers<void> }> = [];
    const results: unknown[] = [];
    void runAttachmentUploadCycle({
      registry,
      connection,
      createUploadUrl: makeCreateUploadUrl("pending-slow"),
      remove,
      environmentId,
      upload: { name: "photo.jpg", sizeBytes: 400_000, mimeType: "image/jpeg" },
      resolveUploadUrl: (relative) => `https://${turns % 2 ? "relay" : "home"}.test${relative}`,
      transport: (_url, moved) => {
        // The system takes every byte at once, and then needs 12 seconds to get them across.
        const done = Promise.withResolvers<void>();
        tries.push({ left: 12, done });
        moved();
        return { done: done.promise, abort: () => done.reject(new Error("aborted")) };
      },
    }).then((value) => results.push(value));
    for (let second = 1; second <= 120 && results.length === 0; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      const current = tries.at(-1)!;
      if (--current.left === 0) current.done.resolve();
      if (second % 8 === 0) {
        turns++;
        registry.set(connection, AsyncResult.success({ phase: "connected" }));
      }
    }
    expect(results).toEqual([{ status: "uploaded", attachmentId: "pending-slow" }]);
    expect(tries.length).toBeLessThanOrEqual(3);
  });

  it("keeps the minted id on transfer failure so the caller can retry or release", async () => {
    removeCalls.length = 0;
    const result = await runAttachmentUploadCycle({
      registry,
      createUploadUrl: makeCreateUploadUrl("pending-failed"),
      remove,
      environmentId,
      upload: uploadInput,
      resolveUploadUrl: () => "https://environment.test/upload",
      transport: () => ({
        done: Promise.reject(new Error("Upload rejected (413)")),
        abort: () => {},
      }),
    });

    expect(result).toMatchObject({
      status: "failed",
      step: "transfer",
      attachmentId: "pending-failed",
    });
    expect(removeCalls).toEqual([]);
  });
});

/** A server that keeps the bytes of a broken upload, behind a connection the test can break. */
function uploadServer(options: {
  /** For each POST, how many bytes arrive before the connection breaks; undefined lets it finish. */
  readonly breakAfter: (post: number) => number | undefined;
  /** `false`: no such route. `"app page"`: a server from before resuming, whose answer is its page. */
  readonly resumable?: false | "app page";
  /** The status that ends a broken POST, instead of the connection closing without one. */
  readonly breakStatus?: number;
  readonly loseAnswer?: (post: number) => boolean;
}) {
  const state = {
    held: new Uint8Array(0),
    offsets: [] as number[],
    stored: [] as Uint8Array<ArrayBuffer>[],
    status: undefined as number | undefined,
    offline: false,
  };
  const broken = () => new EnvironmentFetchError("The encrypted connection closed.");
  const fetch: EnvironmentFetch = async (input, init) => {
    if (state.offline) throw broken();
    const url = new URL(String(input));
    if (init?.method !== "POST") {
      if (options.resumable === "app page")
        return new Response("<!doctype html><html></html>", {
          headers: { "content-type": "text/html" },
        });
      return options.resumable === false
        ? new Response("Not Found", { status: 404 })
        : Response.json({ receivedBytes: state.stored[0]?.length ?? state.held.length });
    }
    const post = state.offsets.length;
    const offset = Number(url.searchParams.get("offset"));
    state.offsets.push(offset);
    if (state.status !== undefined) return new Response(null, { status: state.status });
    let limit = options.breakAfter(post) ?? Number.POSITIVE_INFINITY;
    const chunks: Uint8Array[] = [state.held.subarray(0, offset)];
    let sent = 0;
    for await (const chunk of init.body as ReadableStream<Uint8Array>) {
      sent += chunk.length;
      init.onUploadProgress?.(sent);
      // The client counts bytes the connection never delivered.
      chunks.push(chunk.subarray(0, Math.max(0, limit)));
      limit -= chunk.length;
      if (limit < 0) break;
    }
    state.held = new Uint8Array(await new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer());
    if (limit < 0) {
      if (options.breakStatus === undefined) throw broken();
      return new Response(null, { status: options.breakStatus });
    }
    expect(new Headers(init.headers).get("content-length")).toBe(String(sent));
    state.stored.push(state.held);
    if (options.loseAnswer?.(post)) throw broken();
    return new Response(null, { status: 204 });
  };
  return { state, fetch };
}

const uploadBytes = Uint8Array.from({ length: 3_000_000 }, (_, index) => (index * 31) % 251);
const sameBytes = (stored: Uint8Array) =>
  stored.length === uploadBytes.length &&
  stored.every((byte, index) => byte === uploadBytes[index]);
const transferOf = (
  fetch: EnvironmentFetch,
  read = async (offset: number, maxBytes: number) => uploadBytes.slice(offset, offset + maxBytes),
  onProgress?: (fraction: number) => void,
) =>
  encryptedAttachmentTransfer({
    url: "https://mac.e2e.invalid/api/attachments/upload/token",
    sizeBytes: uploadBytes.length,
    mimeType: "video/mp4",
    fetch,
    read,
    onProgress,
  });

describe("sendAttachmentBytes", () => {
  it.effect(
    "finishes one upload through 20 dropped connections, sending only what is missing",
    () =>
      Effect.gen(function* () {
        const server = uploadServer({
          breakAfter: (post) => (post < 20 ? 100_000 + post * 1_777 : undefined),
        });
        let readBytes = 0;
        const progress: number[] = [];
        yield* sendAttachmentBytes(
          transferOf(
            server.fetch,
            async (offset, maxBytes) => {
              const bytes = uploadBytes.slice(offset, offset + maxBytes);
              readBytes += bytes.length;
              return bytes;
            },
            (fraction) => progress.push(fraction),
          ),
        );
        expect(server.state.offsets).toHaveLength(21);
        expect(server.state.stored).toHaveLength(1);
        expect(sameBytes(server.state.stored[0]!)).toBe(true);
        // Each drop costs at most the chunks in flight, not the whole file again.
        expect(readBytes).toBeLessThan(uploadBytes.length + 21 * 256 * 1024);
        expect(progress.at(-1)).toBe(1);
      }),
  );

  it.effect("starts over on a server that cannot say how much arrived", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        resumable: false,
        breakAfter: (post) => (post === 0 ? 700_000 : undefined),
      });
      const upload = yield* sendAttachmentBytes(transferOf(server.fetch)).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(upload);
      expect(server.state.offsets).toEqual([0, 0]);
      expect(sameBytes(server.state.stored[0]!)).toBe(true);
    }),
  );

  // regression: such a server answers 200 with the app's page, so the file was never sent again.
  it.effect("starts over on an older server that answers with the app's page", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        resumable: "app page",
        breakAfter: (post) => (post === 0 ? 700_000 : undefined),
      });
      const upload = yield* sendAttachmentBytes(transferOf(server.fetch)).pipe(Effect.forkChild);
      yield* TestClock.adjust("3 minutes");
      yield* Fiber.join(upload);
      expect(server.state.offsets).toEqual([0, 0]);
      expect(sameBytes(server.state.stored[0]!)).toBe(true);
    }),
  );

  // regression: Node ends a request after five minutes with a 408, which a browser reports as an
  // answer, so a file on a slow connection failed for good with most of it already there.
  it.effect("goes on after the server's time limit for one request", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        breakStatus: 408,
        breakAfter: (post) => (post < 2 ? 1_000_000 : undefined),
      });
      yield* sendAttachmentBytes(transferOf(server.fetch));
      expect(server.state.offsets).toEqual([0, 1_000_000, 2_000_000]);
      expect(sameBytes(server.state.stored[0]!)).toBe(true);
    }),
  );

  // A proxy or tunnel answers 502 for a computer that restarts; the bytes there are still held.
  it.effect("goes on where it stopped after a proxy answered for a restarting computer", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        breakStatus: 502,
        breakAfter: (post) => (post === 0 ? 1_000_000 : undefined),
      });
      let unanswered = 2;
      const upload = yield* sendAttachmentBytes(
        transferOf(async (input, init) =>
          init?.method !== "POST" && unanswered-- > 0
            ? new Response("Bad Gateway", { status: 502 })
            : server.fetch(input, init),
        ),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(upload);
      expect(server.state.offsets).toEqual([0, 1_000_000]);
      expect(sameBytes(server.state.stored[0]!)).toBe(true);
    }),
  );

  it.effect("does not run into the time limit again on a server that keeps nothing", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        breakStatus: 408,
        breakAfter: () => 1_000_000,
        resumable: false,
      });
      expect(yield* sendAttachmentBytes(transferOf(server.fetch)).pipe(Effect.flip)).toMatchObject({
        status: 408,
      });
      expect(server.state.offsets).toEqual([0]);
    }),
  );

  it.effect("does not send the file twice when only the answer was lost", () =>
    Effect.gen(function* () {
      const server = uploadServer({ breakAfter: () => undefined, loseAnswer: () => true });
      yield* sendAttachmentBytes(transferOf(server.fetch));
      expect(server.state.stored).toHaveLength(1);
    }),
  );

  it.effect("waits out an outage and gives up when none of it ends", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        breakAfter: (post) => (post === 0 ? 1_000_000 : undefined),
      });
      const transfer = transferOf(server.fetch);
      const send = transfer.send;
      const dropped = {
        ...transfer,
        send: (offset: number, signal: AbortSignal) =>
          send(offset, signal).finally(() => {
            server.state.offline = server.state.offsets.length === 1;
          }),
      };
      const upload = yield* sendAttachmentBytes(dropped).pipe(Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      server.state.offline = false;
      yield* TestClock.adjust("15 seconds");
      yield* Fiber.join(upload);
      expect(server.state.offsets.at(-1)).toBe(1_000_000);

      server.state.offline = true;
      const lost = yield* sendAttachmentBytes(transfer).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("3 minutes");
      const failure = yield* Fiber.join(lost);
      // The socket may be back by the time the old upload gives up. The
      // outbox must still retry the photo before the next message.
      expect(gotNoAnswer(failure)).toBe(true);
      expect(failure).toMatchObject({
        message: "The connection was lost during the upload. Try again.",
      });
    }),
  );

  it.effect.each([
    { sizeBytes: 3_000_000, again: true },
    { sizeBytes: 20_000_000, again: false },
  ])(
    "sends a file that can't resume again later: $sizeBytes bytes, $again",
    ({ sizeBytes, again }) =>
      Effect.gen(function* () {
        const lost = yield* sendAttachmentBytes({
          sizeBytes,
          send: () => Promise.reject(new Error("cut off")),
          received: async () => null,
        }).pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("3 minutes");
        expect(gotNoAnswer(yield* Fiber.join(lost))).toBe(again);
      }),
  );

  it.effect("reports a refused or unreadable file at once", () =>
    Effect.gen(function* () {
      const server = uploadServer({ breakAfter: () => undefined });
      server.state.status = 507;
      expect(yield* sendAttachmentBytes(transferOf(server.fetch)).pipe(Effect.flip)).toMatchObject({
        status: 507,
        message: "The computer does not have enough free disk space for this file.",
      });
      server.state.status = undefined;
      const gone = transferOf(server.fetch, () => Promise.reject(new Error("ENOENT /private")));
      const unreadable = yield* sendAttachmentBytes(gone).pipe(Effect.flip);
      expect(gotNoAnswer(unreadable)).toBe(false);
      expect(unreadable).toMatchObject({
        message: "The attachment changed or can no longer be read.",
      });
      expect(server.state.stored).toEqual([]);
    }),
  );

  it.effect("refuses to join a changed file onto bytes already uploaded before a drop", () =>
    Effect.gen(function* () {
      const server = uploadServer({
        breakAfter: (post) => (post === 0 ? 600_000 : undefined),
      });
      const current = new Uint8Array(uploadBytes);
      let firstAttempt = true;
      const transfer = transferOf(server.fetch, async (offset, maxBytes) => {
        if (!firstAttempt && offset === 600_000) {
          // Mutate the file in place with the same length before the resumed read.
          current[0] = (current[0]! + 1) & 0xff;
          current[600_000] = (current[600_000]! + 1) & 0xff;
        }
        if (offset >= 600_000) firstAttempt = false;
        return current.slice(offset, offset + maxBytes);
      });
      // Flip bytes right after the first drop before resume starts.
      const originalReceived = transfer.received;
      const wrapped = {
        ...transfer,
        received: async (signal: AbortSignal) => {
          current[0] = (current[0]! + 1) & 0xff;
          current[599_999] = (current[599_999]! + 1) & 0xff;
          return originalReceived(signal);
        },
      };
      const error = yield* sendAttachmentBytes(wrapped).pipe(Effect.flip);
      expect(error.message).toContain("changed");
      expect(server.state.stored).toEqual([]);
    }),
  );

  it.effect(
    "rejects out-of-range receivedBytes from the server instead of issuing negative lengths",
    () =>
      Effect.gen(function* () {
        const offsets: number[] = [];
        const error = yield* sendAttachmentBytes({
          sizeBytes: 100,
          send: async (offset) => {
            offsets.push(offset);
            throw new Error("dropped");
          },
          received: async () => 150,
        }).pipe(Effect.flip);
        expect(error._tag).toBe("AttachmentTransferError");
        expect(offsets).toEqual([0]);
      }),
  );
});

describe("verifyPersistedAttachmentUpload", () => {
  it("hits the server on every verification instead of reusing a cached failure", async () => {
    // Mirrors the app's asset URL query atom: SWR-cached with a long stale
    // window and kept alive across calls. Without a forced refresh, the
    // second verification would read the cached failure and never retry.
    let lookups = 0;
    const assetUrlAtom = Atom.make(
      // Async like the real RPC, so the first read is still in flight when
      // the query decides whether a refresh is needed.
      Effect.promise(() => Promise.resolve()).pipe(
        Effect.flatMap(() => {
          lookups += 1;
          return lookups === 1
            ? Effect.fail({ _tag: "TransportError" } as const)
            : Effect.succeed({ url: "/api/assets/pending-1" });
        }),
      ),
    ).pipe(Atom.swr({ staleTime: 60_000 }), Atom.keepAlive);
    const liveRegistry = AtomRegistry.make();

    const verify = () =>
      verifyPersistedAttachmentUpload({
        registry: liveRegistry,
        createAssetUrl: () => assetUrlAtom,
        environmentId,
        attachmentId: "pending-1",
      });

    const first = await verify();
    expect(first).toMatchObject({ status: "failed" });

    const second = await verify();
    expect(second).toEqual({ status: "verified" });
    expect(lookups).toBe(2);
  });
});

describe("file attachment limits", () => {
  it("reports a measured size, including files just past the displayed limit", () => {
    const maxBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    expect(fileAttachmentTooLargeMessage("IMG_2434.mov", maxBytes, 63 * 1024 * 1024)).toBe(
      "'IMG_2434.mov' is 63 MB; the limit is 50 MB.",
    );
    expect(fileAttachmentTooLargeMessage("IMG_2434.mov", maxBytes, maxBytes + 1)).toBe(
      "'IMG_2434.mov' is 52428801 bytes; the limit is 50 MB.",
    );
    expect(fileAttachmentTooLargeMessage("IMG_2434.mov", 2 * 1024 ** 3, 3 * 1024 ** 3)).toBe(
      "'IMG_2434.mov' is 3 GB; the limit is 2 GB.",
    );
  });

  it("clamps the advertised limit for a client that sends a file in one request", () => {
    expect(clampFileAttachmentUploadBytes(1024)).toBe(1024);
    expect(clampFileAttachmentUploadBytes(PROVIDER_SEND_TURN_MAX_FILE_BYTES * 2)).toBe(
      PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    );
  });

  it("takes the server's offer up to the turn contract cap", () => {
    expect(streamedFileUploadBytes(1024)).toBe(1024);
    expect(streamedFileUploadBytes(PROVIDER_SEND_TURN_MAX_FILE_BYTES)).toBe(
      PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    );
    expect(streamedFileUploadBytes(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES * 2)).toBe(
      PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
    );
  });

  it("formats attachment row sizes", () => {
    expect(formatAttachmentSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatAttachmentSize(0)).toBe("0 bytes");
    expect(formatAttachmentSize(1)).toBe("1 KB");
    expect(formatAttachmentSize(1_047_552)).toBe("1023 KB");
    expect(formatAttachmentSize(1_047_553)).toBe("1.0 MB");
    expect(formatAttachmentSize(1.4 * 1024 ** 3)).toBe("1.4 GB");
  });

  it("formats small upload limits without rounding them to zero MB", () => {
    expect(fileAttachmentTooLargeMessage("tiny.txt", 1)).toBe(
      "'tiny.txt' exceeds the 1 byte attachment limit.",
    );
    expect(fileAttachmentTooLargeMessage("small.txt", 1024)).toBe(
      "'small.txt' exceeds the 1 KB attachment limit.",
    );
    expect(fileAttachmentTooLargeMessage("exact.txt", 1025)).toBe(
      "'exact.txt' exceeds the 1025 bytes attachment limit.",
    );
    expect(fileAttachmentTooLargeMessage("medium.zip", 512 * 1024)).toBe(
      "'medium.zip' exceeds the 512 KB attachment limit.",
    );
  });

  it("keeps whole-MB upload limits for standard server caps", () => {
    expect(fileAttachmentTooLargeMessage("one.bin", 1024 * 1024)).toBe(
      "'one.bin' exceeds the 1 MB attachment limit.",
    );
    expect(fileAttachmentTooLargeMessage("big.zip", 50 * 1024 * 1024)).toBe(
      "'big.zip' exceeds the 50 MB attachment limit.",
    );
  });
});

it("leaves a large video for a tap only where its preview would download all of it", () => {
  const large = 101 * 1024 * 1024;
  expect(videoPreviewLoadsByItself(large, "https://mac.e2e.invalid/")).toBe(false);
  expect(videoPreviewLoadsByItself(large, "http://192.168.1.5:3773/")).toBe(true);
  expect(videoPreviewLoadsByItself(6 * 1024 * 1024, "https://mac.e2e.invalid/")).toBe(true);
});
