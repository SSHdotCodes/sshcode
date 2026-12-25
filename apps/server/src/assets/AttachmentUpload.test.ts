// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { base64UrlEncode, signPayload } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import { parseThreadSegmentFromAttachmentId } from "../attachmentStore.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  attachmentUploadReceivedBytes,
  deletePendingAttachment,
  issueAttachmentUploadUrl,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./AttachmentUpload.ts";

// A plain object in place of the module namespace, so a test can set the free disk space.
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFSP>()),
}));

const layerTest = ServerSecretStore.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-upload-" })),
  Layer.provideMerge(NodeServices.layer),
);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
} as const;

const LegacyAttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
const encodeLegacyAttachmentUploadClaims = Schema.encodeEffect(
  Schema.fromJsonString(LegacyAttachmentUploadClaims),
);

const fileClaims = Effect.fn(function* (name: string, sizeBytes: number) {
  const issued = yield* issueAttachmentUploadUrl({
    type: "file",
    name,
    mimeType: "video/mp4",
    sizeBytes,
  });
  const claims = yield* validateAttachmentUploadToken(
    issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
  );
  if (!claims) throw new Error("Expected valid upload claims.");
  return claims;
});

/** Sends `bytes`, then stays open like a connection the server does not yet know is gone. */
const stalledBody = (bytes: Uint8Array, sent: Deferred.Deferred<void>) =>
  Stream.make(bytes).pipe(
    Stream.concat(
      Stream.fromEffect(Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))),
    ),
  );

describe("AttachmentUpload", () => {
  it.effect("signs the attachment metadata and validates the upload token", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      expect(parseThreadSegmentFromAttachmentId(issued.attachmentId)).toBe("pending");

      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      expect(yield* validateAttachmentUploadToken(token)).toMatchObject({
        kind: "attachment-upload",
        attachmentId: issued.attachmentId,
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 6,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects tampered and malformed upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const [payload, signature] = token.split(".");

      expect(yield* validateAttachmentUploadToken(`${payload}x.${signature}`)).toBeNull();
      expect(yield* validateAttachmentUploadToken(`${token}.extra`)).toBeNull();
      expect(yield* validateAttachmentUploadToken("garbage")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("accepts unexpired image upload tokens issued before file support", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const secret = yield* secretStore.getOrCreateRandom("asset-access-signing-key", 32);
      const encodedPayload = base64UrlEncode(
        yield* encodeLegacyAttachmentUploadClaims({
          version: 1,
          kind: "attachment-upload",
          attachmentId: issued.attachmentId,
          name: uploadInput.name,
          mimeType: uploadInput.mimeType,
          sizeBytes: uploadInput.sizeBytes,
          expiresAt: issued.expiresAt,
        }),
      );
      const legacyToken = `${encodedPayload}.${signPayload(encodedPayload, secret)}`;

      expect(yield* validateAttachmentUploadToken(legacyToken)).toMatchObject({
        type: "image",
        attachmentId: issued.attachmentId,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects expired upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);

      yield* TestClock.adjust("11 minutes");
      expect(yield* validateAttachmentUploadToken(token)).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes expired pending uploads while issuing a new upload URL", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const staleId = "pending-00000000-0000-4000-8000-0000000000cc";
      const stalePath = NodePath.join(config.attachmentsDir, `${staleId}.png`);
      NodeFS.writeFileSync(stalePath, Buffer.from("pixels"));
      NodeFS.utimesSync(stalePath, 0, 0);

      yield* TestClock.adjust("25 hours");
      yield* issueAttachmentUploadUrl(uploadInput);

      expect(NodeFS.existsSync(stalePath)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores the expected bytes without leaving temporary files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3]))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(6))).toEqual({ ok: true });
      expect(
        NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.png`)),
      ).toBe(true);
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")),
      ).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("streams generic files to a path with their original extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "report.PDF",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(
        yield* storeAttachmentUpload(
          claims,
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        ),
      ).toEqual({ ok: true });
      expect(issued.attachmentId).toMatch(/-pdf$/);
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.pdf`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      yield* deletePendingAttachment(issued.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes partial streamed uploads that exceed their signed size", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, Stream.make(new Uint8Array(7)))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes partial streamed uploads when the upload is interrupted", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      const nextChunkRequested = yield* Deferred.make<void>();
      const body = Stream.make(new Uint8Array([1, 2, 3])).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.succeed(nextChunkRequested, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      const upload = yield* storeAttachmentUpload(claims, body).pipe(Effect.forkScoped);

      yield* Deferred.await(nextChunkRequested);
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")),
      ).toHaveLength(1);

      yield* Fiber.interrupt(upload);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("continues a broken upload from the bytes it kept, over the stale request", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* fileClaims("clip.mp4", 6);
      const stored = NodePath.join(config.attachmentsDir, `${claims.attachmentId}.mp4`);
      const sent = yield* Deferred.make<void>();
      const first = yield* storeAttachmentUpload(
        claims,
        stalledBody(new Uint8Array([1, 2, 3, 4]), sent),
        0,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(sent);
      expect(yield* attachmentUploadReceivedBytes(claims)).toBe(4);

      // The client saw only 3 of the 4 bytes confirmed. The older request must stop writing first.
      expect(yield* storeAttachmentUpload(claims, new Uint8Array([4, 5, 6]), 3)).toEqual({
        ok: true,
      });
      expect(yield* Fiber.join(first)).toMatchObject({ ok: false });
      expect(NodeFS.readFileSync(stored)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([NodePath.basename(stored)]);
      // A lost answer: the client learns that nothing is left to send.
      expect(yield* attachmentUploadReceivedBytes(claims)).toBe(6);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps an interrupted upload for its next request and refuses a gap", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* fileClaims("clip.mp4", 6);
      const sent = yield* Deferred.make<void>();
      const first = yield* storeAttachmentUpload(
        claims,
        stalledBody(new Uint8Array([1, 2]), sent),
        0,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(sent);
      yield* Fiber.interrupt(first);
      expect(yield* attachmentUploadReceivedBytes(claims)).toBe(2);
      expect(yield* storeAttachmentUpload(claims, new Uint8Array([5, 6]), 4)).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(yield* attachmentUploadReceivedBytes(claims)).toBe(2);

      yield* deletePendingAttachment(claims.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("gives a large upload time to resume on a slow link", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 101 * 1024 * 1024,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      yield* TestClock.adjust("20 minutes");
      expect(yield* validateAttachmentUploadToken(token)).not.toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts large uploads in progress against the free disk space", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1;
      const disk = yield* Effect.promise(() => NodeFSP.statfs(config.attachmentsDir));
      // One byte short of two uploads: each needs its size twice, on top of the 1 GiB reserve.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(NodeFSP, "statfs")
            .mockResolvedValue({ ...disk, bavail: sizeBytes * 4 + 1024 ** 3 - 1, bsize: 1 }),
        ),
        (statfs) => Effect.sync(() => statfs.mockRestore()),
      );

      // The first upload keeps its whole claim while its bytes arrive.
      const reading = yield* Deferred.make<void>();
      const first = yield* storeAttachmentUpload(
        yield* fileClaims("first.mp4", sizeBytes),
        stalledBody(new Uint8Array(1), reading),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reading);

      const second = yield* fileClaims("second.mp4", sizeBytes);
      expect(
        yield* storeAttachmentUpload(second, Stream.die("A refused upload must not be read.")),
      ).toMatchObject({ ok: false, status: 507 });

      // An interrupted upload gives its room back, so the next one is read.
      yield* Fiber.interrupt(first);
      expect(yield* storeAttachmentUpload(second, Stream.make(new Uint8Array(1)))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("continues a large upload that broke off when the rest of it still fits", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1;
      const heldBytes = sizeBytes - 3;
      const disk = yield* Effect.promise(() => NodeFSP.statfs(config.attachmentsDir));
      // Just enough for one upload when it started; what arrived since is on the disk.
      let bavail = sizeBytes * 2 + 1024 ** 3;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(NodeFSP, "statfs")
            .mockImplementation(() => Promise.resolve({ ...disk, bavail, bsize: 1 })),
        ),
        (statfs) => Effect.sync(() => statfs.mockRestore()),
      );
      const startAndHold = Effect.fn(function* (name: string) {
        bavail = sizeBytes * 2 + 1024 ** 3;
        const claims = yield* fileClaims(name, sizeBytes);
        const sent = yield* Deferred.make<void>();
        const request = yield* storeAttachmentUpload(
          claims,
          stalledBody(new Uint8Array(1), sent),
          0,
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(sent);
        const part = NodeFS.readdirSync(config.attachmentsDir).find((entry) =>
          entry.startsWith(claims.attachmentId),
        );
        // Grown without writing 50 MB.
        NodeFS.truncateSync(NodePath.join(config.attachmentsDir, part!), heldBytes);
        bavail -= heldBytes;
        return { claims, request };
      });

      const broken = yield* startAndHold("broken.mp4");
      yield* Fiber.interrupt(broken.request);
      expect(yield* storeAttachmentUpload(broken.claims, new Uint8Array(3), heldBytes)).toEqual({
        ok: true,
      });

      // The phone is back before the server can tell that its old connection is gone.
      const stale = yield* startAndHold("stale.mp4");
      expect(yield* storeAttachmentUpload(stale.claims, new Uint8Array(3), heldBytes)).toEqual({
        ok: true,
      });
      expect(yield* Fiber.join(stale.request)).toMatchObject({ ok: false, status: 409 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores an original beside its sent copy and deletes both together", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const sentClaims = yield* validateAttachmentUploadToken(
        issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      if (!sentClaims) throw new Error("Expected valid upload claims.");
      expect(yield* storeAttachmentUpload(sentClaims, new Uint8Array(6))).toEqual({ ok: true });

      const originalIssued = yield* issueAttachmentUploadUrl({
        type: "original",
        attachmentId: issued.attachmentId,
        name: "../full-size.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      expect(originalIssued.attachmentId).toBe(issued.attachmentId);
      const originalClaims = yield* validateAttachmentUploadToken(
        originalIssued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      if (!originalClaims) throw new Error("Expected valid original upload claims.");
      expect(yield* storeAttachmentUpload(originalClaims, new Uint8Array([9, 8, 7, 6]))).toEqual({
        ok: true,
      });

      const originalPath = NodePath.join(
        config.attachmentsDir,
        `${issued.attachmentId}.original.png`,
      );
      expect(NodeFS.readFileSync(originalPath)).toEqual(Buffer.from([9, 8, 7, 6]));
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.png`)),
      ).toEqual(Buffer.from(new Uint8Array(6)));
      yield* deletePendingAttachment(issued.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not store an original whose sent copy is missing", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const originalIssued = yield* issueAttachmentUploadUrl({
        type: "original",
        attachmentId: issued.attachmentId,
        name: "full-size.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      const claims = yield* validateAttachmentUploadToken(
        originalIssued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      if (!claims) throw new Error("Expected valid original upload claims.");
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(4))).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects originals above the signed storage cap", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const originalIssued = yield* issueAttachmentUploadUrl({
        type: "original",
        attachmentId: issued.attachmentId,
        name: "full-size.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      const claims = yield* validateAttachmentUploadToken(
        originalIssued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      if (!claims) throw new Error("Expected valid original upload claims.");
      expect(
        yield* storeAttachmentUpload(
          { ...claims, sizeBytes: IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES + 1 },
          new Uint8Array(0),
        ),
      ).toMatchObject({ ok: false, status: 413 });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletes pending uploads without deleting thread-owned copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = NodePath.join(config.attachmentsDir, `pending-${uuid}.png`);
      const claimedPath = NodePath.join(config.attachmentsDir, `thread-1-${uuid}.png`);
      NodeFS.writeFileSync(pendingPath, Buffer.from("pixels"));
      NodeFS.writeFileSync(claimedPath, Buffer.from("pixels"));

      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`thread-1-${uuid}`);

      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(claimedPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not report an upload as stored when its last byte arrived but it was not", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* fileClaims("clip.mp4", 6);
      // The connection or the server ended between the last byte and the final name.
      NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${claims.attachmentId}.mp4.${claims.uploadId}.part`),
        Buffer.from([1, 2, 3, 4, 5, 6]),
      );
      const held = yield* attachmentUploadReceivedBytes(claims);
      expect(held).toBeLessThan(6);
      expect(
        yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3, 4, 5, 6]).slice(held), held),
      ).toEqual({ ok: true });
      expect(yield* attachmentUploadReceivedBytes(claims)).toBe(6);
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${claims.attachmentId}.mp4`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("isolates separate original upload mints so two uploads never mix bytes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const sent = yield* issueAttachmentUploadUrl(uploadInput);
      const sentClaims = yield* validateAttachmentUploadToken(
        sent.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      expect(yield* storeAttachmentUpload(sentClaims!, new Uint8Array(6))).toEqual({ ok: true });

      const firstMint = yield* issueAttachmentUploadUrl({
        type: "original",
        attachmentId: sent.attachmentId,
        name: "full.png",
        mimeType: "image/png",
        sizeBytes: 6,
      });
      const secondMint = yield* issueAttachmentUploadUrl({
        type: "original",
        attachmentId: sent.attachmentId,
        name: "full.png",
        mimeType: "image/png",
        sizeBytes: 6,
      });
      const firstClaims = yield* validateAttachmentUploadToken(
        firstMint.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      const secondClaims = yield* validateAttachmentUploadToken(
        secondMint.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );

      const stalled = yield* Deferred.make<void>();
      const firstUpload = yield* storeAttachmentUpload(
        firstClaims!,
        stalledBody(new Uint8Array([1, 2, 3]), stalled),
        0,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      yield* Fiber.interrupt(firstUpload);

      expect(yield* attachmentUploadReceivedBytes(firstClaims!)).toBe(3);
      // A second upload mint for the same attachmentId must NOT see the first upload's partial bytes.
      expect(yield* attachmentUploadReceivedBytes(secondClaims!)).toBe(0);
      expect(
        yield* storeAttachmentUpload(secondClaims!, new Uint8Array([9, 8, 7, 6, 5, 4]), 0),
      ).toEqual({ ok: true });
      const finalPath = NodePath.join(config.attachmentsDir, `${sent.attachmentId}.original.png`);
      expect(NodeFS.readFileSync(finalPath)).toEqual(Buffer.from([9, 8, 7, 6, 5, 4]));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletePendingAttachment removes partial files for images and originals too", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const imageMint = yield* issueAttachmentUploadUrl(uploadInput);
      const imageClaims = yield* validateAttachmentUploadToken(
        imageMint.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      const stalledImage = yield* Deferred.make<void>();
      const imageUpload = yield* storeAttachmentUpload(
        imageClaims!,
        stalledBody(new Uint8Array([1, 2]), stalledImage),
        0,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(stalledImage);
      yield* Fiber.interrupt(imageUpload);

      const originalMint = yield* issueAttachmentUploadUrl({
        type: "original",
        attachmentId: imageMint.attachmentId,
        name: "full.png",
        mimeType: "image/png",
        sizeBytes: 6,
      });
      const originalClaims = yield* validateAttachmentUploadToken(
        originalMint.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      const stalledOriginal = yield* Deferred.make<void>();
      const originalUpload = yield* storeAttachmentUpload(
        originalClaims!,
        stalledBody(new Uint8Array([3, 4]), stalledOriginal),
        0,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(stalledOriginal);
      yield* Fiber.interrupt(originalUpload);

      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")).length,
      ).toBe(2);

      yield* deletePendingAttachment(imageMint.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "an already-completed resumable upload does not leave a stray partial file when a late offset=0 retry arrives",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const claims = yield* fileClaims("clip.mp4", 6);
        expect(yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3, 4, 5, 6]), 0)).toEqual(
          { ok: true },
        );
        // Late retry with offset=0 must recognize completion immediately without reading the body or creating a .part file.
        expect(
          yield* storeAttachmentUpload(
            claims,
            Stream.die("An already-completed upload must not read the body."),
            0,
          ),
        ).toEqual({ ok: true });
        expect(
          NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${claims.attachmentId}.mp4`)),
        ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
        expect(
          NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")),
        ).toEqual([]);
      }).pipe(Effect.provide(layerTest)),
  );
});
