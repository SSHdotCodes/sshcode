// @effect-diagnostics nodeBuiltinImport:off - the mount table is read at once, inside synchronous path checks.
/**
 * A file call into a network drive that stopped answering holds one of the server's few file
 * threads until the drive answers, whatever its caller does. Four of them stop every file read
 * in the server. So calls into one drive share two slots, and the rest wait without a thread.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

const SLOTS_PER_DRIVE = 2;
// Reading it takes 60 µs. Until then a drive that was just mounted passes for the folder below it.
const MOUNT_TABLE_AGE_MS = 1_000;
const NETWORK_TYPES = /^(?:fuse\..+|nfs4?|cifs|smb3|smbfs|davfs|ceph|afs)$/;
const LOCAL_TYPES = /^(?:ext[234]|btrfs|xfs|zfs|f2fs|bcachefs|tmpfs|overlay)$/;
// Where macOS puts drives of Finder and of cloud apps. Its mount table takes a program to read.
const MAC_DRIVE =
  /^(?:\/Volumes\/[^/]+|\/Users\/[^/]+\/Library\/(?:CloudStorage\/[^/]+|Mobile Documents))(?=\/|$)/;

interface Mount {
  readonly point: string;
  readonly type: string;
}

/** The mounts in the text of `/proc/self/mountinfo`, a later one over the earlier ones. */
const mountsIn = (mountInfo: string): ReadonlyArray<Mount> =>
  mountInfo.split("\n").flatMap((line) => {
    const [mount = "", source = ""] = line.split(" - ", 2);
    const point = mount
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    return point === undefined ? [] : [{ point, type: source.split(" ")[0] ?? "" }];
  });

const networkPoints = (mounts: ReadonlyArray<Mount>) =>
  mounts
    .filter(({ point, type }) => NETWORK_TYPES.test(type) && !/^\/(?:proc|sys|dev)\//.test(point))
    .map(({ point }) => point);

/** The mount points of network drives in the text of `/proc/self/mountinfo`. */
export const networkMounts = (mountInfo: string) => networkPoints(mountsIn(mountInfo));

/** Whether a real path lies on a disk of this computer, by the text of `/proc/self/mountinfo`. */
export const liesOnLocalDisk = (mountInfo: string, realPath: string) =>
  onLocalMount(otherThanLocal(mountsIn(mountInfo)), realPath);

/**
 * Where something other than a local disk is mounted. What lies below counts as well, even a
 * local disk: the way to it leads through there. No mount for "/" is one more unknown.
 */
const otherThanLocal = (mounts: ReadonlyArray<Mount>): ReadonlyArray<string> => {
  const types = new Map([["/", ""], ...mounts.map(({ point, type }) => [point, type] as const)]);
  return [...types].flatMap(([point, type]) => (LOCAL_TYPES.test(type) ? [] : [point]));
};

const onLocalMount = (others: ReadonlyArray<string>, path: string) => {
  // Only the kernel knows where a relative path starts, and what is above the target of a link.
  if (!path.startsWith("/") || path.includes("/..")) return false;
  const place = NodePath.posix.normalize(path);
  return !others.some(
    (point) =>
      place.startsWith(point) &&
      (place.length === point.length || point === "/" || place[point.length] === "/"),
  );
};

let otherLinuxMounts: ReadonlyArray<string> = ["/"];
let linuxMounts: ReadonlyArray<string> = [];
let linuxMountsReadAt = -Infinity;
const readLinuxMounts = () => {
  const now = performance.now();
  if (now - linuxMountsReadAt > MOUNT_TABLE_AGE_MS) {
    linuxMountsReadAt = now;
    let mounts: ReadonlyArray<Mount> = [];
    try {
      mounts = mountsIn(NodeFS.readFileSync("/proc/self/mountinfo", "utf8"));
    } catch {
      // Without the table nothing counts as local.
    }
    otherLinuxMounts = otherThanLocal(mounts);
    linuxMounts = networkPoints(mounts);
  }
  return linuxMounts;
};

/** Whether a real path of a Linux computer lies on one of its own disks. Unknown is no. */
export const onLocalDisk = (realPath: string) => {
  readLinuxMounts();
  return onLocalMount(otherLinuxMounts, realPath);
};

/** The network drive `path` names a place on, or undefined. Never touches the path itself. */
const driveOf = (path: string, platform: NodeJS.Platform): string | undefined => {
  if (platform === "darwin") return MAC_DRIVE.exec(path)?.[0];
  if (platform !== "linux") return undefined;
  let drive: string | undefined;
  for (const mount of readLinuxMounts())
    if (
      (path === mount || path.startsWith(`${mount}/`)) &&
      (drive === undefined || mount.length > drive.length)
    )
      drive = mount;
  return drive;
};

const slots = new Map<string, Semaphore.Semaphore>();

/**
 * Runs one file call on a drive once it has a slot. Interrupting the caller frees the caller;
 * the slot stays taken until the call itself ends, as its thread does.
 */
export const onDrive = <A, E, R>(drive: string, call: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const own = slots.get(drive) ?? Semaphore.makeUnsafe(SLOTS_PER_DRIVE);
      slots.set(drive, own);
      yield* restore(own.take(1));
      const running = yield* call.pipe(Effect.ensuring(own.release(1)), Effect.forkDetach);
      return yield* restore(Fiber.join(running));
    }),
  );

export const driveFor = Effect.map(
  HostProcess.Platform,
  (platform) => (path: string) => driveOf(path, platform),
);

/** Replaces the provided file system with one that keeps to the slots on network drives. */
export const layerFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const native = yield* FileSystem.FileSystem;
    const drive = yield* driveFor;
    const limited =
      <Args extends readonly [string, ...ReadonlyArray<unknown>], A, E, R>(
        operation: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) => {
        const found = drive(args[0]);
        return found === undefined ? operation(...args) : onDrive(found, operation(...args));
      };
    return FileSystem.make({
      ...native,
      access: limited(native.access),
      chmod: limited(native.chmod),
      copy: limited(native.copy),
      copyFile: limited(native.copyFile),
      makeDirectory: limited(native.makeDirectory),
      open: limited(native.open),
      readDirectory: limited(native.readDirectory),
      readFile: limited(native.readFile),
      readLink: limited(native.readLink),
      realPath: limited(native.realPath),
      remove: limited(native.remove),
      rename: limited(native.rename),
      stat: limited(native.stat),
      truncate: limited(native.truncate),
      utimes: limited(native.utimes),
      writeFile: limited(native.writeFile),
    });
  }),
);
