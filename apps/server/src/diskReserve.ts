// @effect-diagnostics nodeBuiltinImport:off -- free space and truncation have no Effect FileSystem equivalent.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as ServerConfig from "./config.ts";
import { freeDiskBytes } from "./project/diskSpace.ts";
import { forkParkedChore } from "./serverActivation.ts";

const MB = 1024 ** 2;
export const RESERVE_BYTES = 32 * MB;
/** A start on 3,590 chats saves under 2 MB before it serves them. */
const ROOM_FOR_A_START = 16 * MB;
/** Free space that lets the server take its reserve again. */
const PLENTY = 2048 * MB;

export const reservePath = (stateDir: string) => NodePath.join(stateDir, "disk-reserve");

const reserveSize = (stateDir: string) =>
  NodeFSP.stat(reservePath(stateDir)).then(
    (stat) => stat.size,
    () => 0,
  );

/**
 * Run before a start writes anything: on a full disk the server could not even lock its folder,
 * so nobody could read a chat. Gives back half of what is left, for the next start may find the
 * disk just as full.
 */
export const releaseDiskReserve = Effect.fn("releaseDiskReserve")(function* (
  stateDir: string,
  freeBytes: Effect.Effect<number | null> = freeDiskBytes(stateDir),
) {
  const free = yield* freeBytes;
  if (free === null || free >= ROOM_FOR_A_START) return;
  const released = yield* Effect.promise(async () => {
    const size = await reserveSize(stateDir);
    const kept = Math.floor(size / 2);
    try {
      if (kept >= 4 * MB) await NodeFSP.truncate(reservePath(stateDir), kept);
      else await NodeFSP.rm(reservePath(stateDir), { force: true });
      return size - (kept >= 4 * MB ? kept : 0);
    } catch {
      return 0;
    }
  });
  yield* Effect.logWarning("The disk is full; using the space kept for a start", {
    freeBytes: free,
    releasedBytes: released,
  });
});

/** Puts the space for `releaseDiskReserve` aside once the disk has plenty. */
export const keepDiskReserve = Effect.fn("keepDiskReserve")(function* (
  stateDir: string,
  freeBytes: Effect.Effect<number | null> = freeDiskBytes(stateDir),
) {
  const free = yield* freeBytes;
  if (free === null || free < PLENTY) return;
  yield* Effect.tryPromise(async () => {
    if ((await reserveSize(stateDir)) >= RESERVE_BYTES) return;
    // Random, because a file system that compresses would keep no space for zeros.
    const block = NodeCrypto.randomBytes(MB);
    const file = await NodeFSP.open(reservePath(stateDir), "w", 0o600);
    try {
      for (let written = 0; written < RESERVE_BYTES; written += block.length) {
        await file.write(block);
      }
    } finally {
      await file.close();
    }
  }).pipe(Effect.ignore({ log: true }));
});

/** Looks every hour, for the disk may get its space back while the server runs. */
export const layer = Layer.effectDiscard(
  Effect.flatMap(ServerConfig.ServerConfig, ({ stateDir }) =>
    forkParkedChore(
      keepDiskReserve(stateDir).pipe(Effect.repeat(Schedule.spaced(Duration.hours(1)))),
    ),
  ),
);
