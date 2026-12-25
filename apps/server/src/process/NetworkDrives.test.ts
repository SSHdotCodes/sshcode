import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as NetworkDrives from "./NetworkDrives.ts";

describe("NetworkDrives", () => {
  it("finds network drives in the mount table and leaves local ones out", () => {
    expect(
      NetworkDrives.networkMounts(
        [
          "36 35 98:0 / / rw,noatime master:1 - ext4 /dev/root rw",
          "2839 2816 0:67 /proc/cpuinfo /proc/cpuinfo rw shared:1652 - fuse.lxcfs lxcfs rw",
          "2728 2814 0:142 / /home/me/My\\040Drive rw shared:2223 - fuse.rclone gdrive: rw",
          "90 35 0:50 / /srv/share rw - nfs4 nas:/share rw",
          "91 35 8:17 / /mnt/usb rw - fuseblk /dev/sdb1 rw",
          "",
        ].join("\n"),
      ),
    ).toEqual(["/home/me/My Drive", "/srv/share"]);
  });

  it("tells a computer's own disks from everything else", () => {
    const mounts = [
      "36 35 98:0 / / rw,noatime master:1 - btrfs /dev/root rw",
      "40 36 8:1 / /mnt rw - ext4 /dev/sda1 rw",
      "41 40 0:50 / /mnt/share rw - nfs4 nas:/share rw",
      "42 41 8:2 / /mnt/share/own rw - xfs /dev/sda2 rw",
      "43 36 0:51 / /home/me/My\\040Drive rw - fuse.rclone gdrive: rw",
      "44 36 0:52 / /vm rw - 9p host rw",
      // Mounted over the disk that is there.
      "45 36 8:3 / /data rw - ext4 /dev/sda3 rw",
      "46 45 0:53 / /data rw - cifs //nas/data rw",
      "",
    ].join("\n");
    const local = (path: string) => NetworkDrives.liesOnLocalDisk(mounts, path);
    expect(
      ["/", "/home/me/project", "/mnt", "/mnt/shared", "/mnt//shared/./a/"].filter(
        (path) => !local(path),
      ),
    ).toEqual([]);
    expect(
      [
        "/mnt/share",
        "/mnt/share/a",
        "/home/me/My Drive/a",
        "/vm/a",
        "/data",
        "/data/a",
        // Its own disk, but the way there leads through the drive.
        "/mnt/share/own/a",
      ].filter(local),
    ).toEqual([]);
    // The same places written another way, and those that only the kernel can tell.
    expect(
      ["//mnt/share/a", "/mnt/./share//a", "/home/../mnt/share/a", "mnt/share/a", "a", ""].filter(
        local,
      ),
    ).toEqual([]);
    expect(NetworkDrives.liesOnLocalDisk("", "/home/me")).toBe(false);
  });

  it.effect("keeps a drive that hangs to two calls, whatever its callers do", () =>
    Effect.gen(function* () {
      const drive = "/Users/me/Library/CloudStorage/GoogleDrive-me";
      const answers = yield* Deferred.make<void>();
      const twoStarted = yield* Deferred.make<void>();
      const started: Array<string> = [];
      const layerNative = FileSystem.layerNoop({
        access: (path) =>
          Effect.gen(function* () {
            started.push(path);
            if (!path.startsWith(drive)) return;
            if (started.length === 2) yield* Deferred.succeed(twoStarted, undefined);
            yield* Deferred.await(answers);
          }),
      });
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const [first, ...others] = yield* Effect.forEach(["a", "b", "c", "d"], (name) =>
          fileSystem.exists(`${drive}/${name}`).pipe(Effect.forkChild({ startImmediately: true })),
        );
        yield* Deferred.await(twoStarted);
        // Giving up does not free the thread the call sits on, so it must not free the slot.
        yield* Fiber.interrupt(first!);
        // Local folders do not notice.
        expect(yield* fileSystem.exists("/Users/me/project")).toBe(true);
        expect(started).toEqual([`${drive}/a`, `${drive}/b`, "/Users/me/project"]);

        yield* Deferred.succeed(answers, undefined);
        expect(yield* Effect.forEach(others, Fiber.join)).toEqual([true, true, true]);
      }).pipe(Effect.provide(NetworkDrives.layerFileSystem.pipe(Layer.provide(layerNative))));
    }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
  );
});
