// @effect-diagnostics nodeBuiltinImport:off -- Review-3 reproducer observes real readdir calls made by LinkFolderReader.onDiskSpelling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const readdirTargets = vi.hoisted(() => [] as string[]);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (target: NodeFS.PathLike, options?: unknown) => {
      readdirTargets.push(String(target));
      return actual.readdir(target, options as never);
    },
  };
});

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LinkFolderReader from "./LinkFolderReader.ts";

describe("LinkFolderReader review-3 reproducer (branch t3/link-review-3b)", () => {
  it.live(
    "R3-M3: LinkFolderReader does not call readdir outside the shared folder (via symlink) or inside .ssh before checking confinement/deny rules",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const parent = yield* fs.makeTempDirectoryScoped({ prefix: "link-r3-l5-" });
          const root = NodePath.join(parent, "shared");
          const outside = NodePath.join(parent, "outside");
          NodeFS.mkdirSync(root, { recursive: true });
          NodeFS.mkdirSync(outside, { recursive: true });
          NodeFS.mkdirSync(NodePath.join(root, ".ssh"), { recursive: true });
          NodeFS.symlinkSync(outside, NodePath.join(root, "escape"));
          const realRoot = NodeFS.realpathSync(root);

          readdirTargets.length = 0;
          const reader = yield* LinkFolderReader.make().pipe(Effect.provide(VcsProcess.layer));
          const res1 = yield* reader
            .read({ folder: realRoot, args: { path: "escape/caf\u00e9.txt" } })
            .pipe(Effect.result);
          const res2 = yield* reader
            .read({ folder: realRoot, args: { path: ".ssh/caf\u00e9.txt" } })
            .pipe(Effect.result);
          expect(res1._tag).toBe("Failure");
          expect(res2._tag).toBe("Failure");
          // Expected: neither the symlink target outside root nor denied `.ssh` should ever be passed to `readdir`.
          expect(readdirTargets.filter((p) => p.includes("escape") || p.includes(".ssh"))).toEqual(
            [],
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
