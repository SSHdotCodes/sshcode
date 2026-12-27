import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";

import {
  emptyLinkCounters,
  makeLinkRemoteStore,
  type StoredRemoteLink,
} from "./LinkRemoteStore.ts";

const link = (linkId: string): StoredRemoteLink => ({
  linkId,
  role: "dialer",
  state: "active",
  createdAt: 1,
  lastSeenAt: 1,
  peerCaps: [],
  outbox: [],
  seenMessageIds: [],
  counters: emptyLinkCounters(),
});

describe("LinkRemoteStore when something goes wrong", () => {
  it.effect("links that can't be looked up at start are not replaced by the next one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-store-faults-" });
      const file = `${stateDir}/link-remote.json`;
      yield* Effect.scoped(
        Effect.flatMap(makeLinkRemoteStore({ stateDir }), (store) => store.putLink(link("old"))),
      );
      const busy = {
        ...fs,
        exists: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "access",
              description: "EMFILE: too many open files",
            }),
          ),
      } as FileSystem.FileSystem;
      yield* Effect.scoped(
        Effect.flatMap(makeLinkRemoteStore({ stateDir }), (store) =>
          store.putLink(link("new")).pipe(Effect.exit),
        ),
      ).pipe(Effect.provideService(FileSystem.FileSystem, busy));
      expect(yield* fs.readFileString(file)).toContain('"old"');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "a failed stat at startup does not leave policyStamp null and disable tamper checks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-store-stat-start-" });
        const file = `${stateDir}/link-remote.json`;
        yield* Effect.scoped(
          Effect.flatMap(makeLinkRemoteStore({ stateDir }), (store) => store.putLink(link("old"))),
        );
        let failOnce = true;
        const flakyStat = {
          ...fs,
          stat: (target: string) =>
            failOnce && target === file
              ? ((failOnce = false),
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "stat",
                    description: "EMFILE: too many open files",
                  }),
                ))
              : fs.stat(target),
        } as FileSystem.FileSystem;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* makeLinkRemoteStore({ stateDir });
            // Tamper with the file externally right after startup.
            yield* fs.writeFileString(file, JSON.stringify({ version: 1, links: {} }));
            const error = yield* store.listLinks.pipe(Effect.flip);
            expect(error.reason).toBe("tampered");
          }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, flakyStat));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a file limit reached for a moment at start does not end the saved links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-store-busy-start-" });
      yield* Effect.scoped(
        Effect.flatMap(makeLinkRemoteStore({ stateDir }), (store) => store.putLink(link("old"))),
      );
      let failures = 2;
      const busy = {
        ...fs,
        readFileString: (target: string) =>
          Effect.suspend(() =>
            failures-- > 0
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "readFileString",
                    description: "EMFILE: too many open files",
                  }),
                )
              : fs.readFileString(target),
          ),
      } as FileSystem.FileSystem;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* makeLinkRemoteStore({ stateDir });
          expect(yield* store.isHealthy).toBe(true);
          expect((yield* store.listLinks).map(({ linkId }) => linkId)).toEqual(["old"]);
        }),
      ).pipe(Effect.provideService(FileSystem.FileSystem, busy));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a failed stat after rename locks down instead of leaving policyStamp null", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-store-stat-save-" });
      const file = `${stateDir}/link-remote.json`;
      let failStat = false;
      const flakyStat = {
        ...fs,
        rename: (oldPath: string, newPath: string) =>
          fs.rename(oldPath, newPath).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (newPath === file) failStat = true;
              }),
            ),
          ),
        stat: (target: string) =>
          Effect.suspend(() =>
            failStat && target === file
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "stat",
                    description: "EMFILE: too many open files",
                  }),
                )
              : fs.stat(target),
          ),
      } as FileSystem.FileSystem;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* makeLinkRemoteStore({ stateDir });
          const first = yield* store.putLink(link("one")).pipe(Effect.flip);
          expect(first.reason).toBe("io");
          // Even after stat recovers, the store must not keep running with policyStamp === null.
          failStat = false;
          expect(yield* store.isHealthy).toBe(false);
          const second = yield* store.listLinks.pipe(Effect.flip);
          expect(second.reason).toBe("tampered");
        }),
      ).pipe(Effect.provideService(FileSystem.FileSystem, flakyStat));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
