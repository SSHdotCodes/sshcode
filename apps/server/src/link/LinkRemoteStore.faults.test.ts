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
});
