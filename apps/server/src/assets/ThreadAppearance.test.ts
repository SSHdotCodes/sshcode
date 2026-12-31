import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  ChatAttachmentId,
  CommandId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { v2Projection } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import * as Config from "../config.ts";
import * as Management from "../orchestration-v2/ThreadManagementService.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import { createAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import { BackgroundChoresDelay, ServerActivation } from "../serverActivation.ts";
import * as Appearance from "./ThreadAppearance.ts";

const isChatAttachmentId = Schema.is(ChatAttachmentId);

it.effect(
  "stores only sniffed bytes, restricts picks to this chat and publishes lazy scans on the host",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* Config.ServerConfig;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const thread = { ...v2Projection.thread, worktreePath: cwd };
      const otherId = ThreadId.make("other-chat");
      const source = createAttachmentId(thread.id)!;
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect fill="#fa1573"/></svg>';
      const base = { threadId: thread.id, commandId: CommandId.make("edit") };
      const changes =
        yield* Queue.unbounded<
          Extract<OrchestrationV2ServerCommand, { type: "thread.metadata.update" }>
        >();
      const received = Queue.take(changes);
      const services = Layer.mergeAll(
        Layer.mock(Management.ThreadManagementService)({
          withIntakeReceipt: (_command, run) => run(false, Effect.succeed(false)),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.metadata.update")
                return yield* Effect.die("Unexpected command");
              yield* Queue.offer(changes, command);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(Projects.ProjectStoreV2)({ getShell: () => Effect.succeed(Option.none()) }),
        Layer.mock(Projections.ProjectionStoreV2)({
          getThread: (id) => Effect.succeed(id === otherId ? { ...thread, id: otherId } : thread),
          getThreadAttachmentIds: (id) => Effect.succeed(id === thread.id ? [source] : []),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* Appearance.ThreadAppearance;
        yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fs.writeFileString(path.join(config.attachmentsDir, source + ".jpg"), svg);
        yield* service.command({
          ...base,
          type: "picture",
          picture: { kind: "image", assetId: source },
        });
        const picked = (yield* received).appearancePatch?.picture;
        if (picked?.kind !== "image") throw new Error("Expected an image");
        expect(picked.mimeType).toBe("image/svg+xml");
        expect(picked.assetId).not.toBe(source);
        expect(isChatAttachmentId(picked.assetId)).toBe(false);
        const file = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: picked.assetId,
        });
        expect(yield* fs.readFileString(file!)).toBe(svg);
        yield* service.command({
          ...base,
          type: "picture",
          picture: { kind: "upload", base64: Buffer.from(svg).toString("base64") },
        });
        expect((yield* received).appearancePatch?.picture).toMatchObject({
          kind: "image",
          mimeType: "image/svg+xml",
        });
        yield* service
          .command({
            ...base,
            type: "picture",
            threadId: otherId,
            picture: { kind: "image", assetId: source },
          })
          .pipe(Effect.flip);
        yield* service
          .command({
            ...base,
            type: "picture",
            picture: { kind: "upload", base64: Buffer.from("not an image").toString("base64") },
          })
          .pipe(Effect.flip);
        expect(yield* Queue.size(changes)).toBe(0);

        yield* fs.writeFileString(path.join(cwd, "favicon.svg"), svg);
        yield* service.schedule([thread, thread]);
        const detected = (yield* received).detectedPicture;
        expect(detected).toMatchObject({ mimeType: picked.mimeType, color: "#fa1573" });
        // The second chat is a queue barrier. A redundant scan of the first would publish first.
        yield* fs.writeFileString(path.join(cwd, "favicon.svg"), svg.replace("#fa1573", "#1533ff"));
        yield* service.schedule([thread, { ...thread, id: otherId }]);
        expect((yield* received).threadId).toBe(otherId);
        yield* service.command({ ...base, type: "rescan" });
        expect((yield* received).detectedPicture?.color).toBe("#1533ff");
        expect(yield* Queue.size(changes)).toBe(0);
      }).pipe(Effect.provide(Appearance.layer.pipe(Layer.provide(services))));
    }).pipe(
      Effect.provide(
        Config.layerTest(process.cwd(), { prefix: "appearance-assets-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "ranks logos per chat title over cached folder listings, refreshes changed/deleted logos on demand after throttle, protects chosen pictures, and filters bulk startup scans",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* Config.ServerConfig;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const alphaSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect fill="#fa1573"/></svg>';
      const betaSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect fill="#1533ff"/></svg>';
      const updatedAlphaSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect fill="#12cc55"/></svg>';
      yield* fs.makeDirectory(path.join(cwd, "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "assets", "alpha-logo.svg"), alphaSvg);
      yield* fs.writeFileString(path.join(cwd, "assets", "beta-logo.svg"), betaSvg);

      const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const recentAt = DateTime.makeUnsafe("2026-12-05T12:00:00.000Z");
      const staleAt = DateTime.makeUnsafe("2026-10-01T12:00:00.000Z");

      const makeThread = (
        id: string,
        overrides: Partial<typeof v2Projection.thread> = {},
      ): typeof v2Projection.thread => ({
        ...v2Projection.thread,
        id: ThreadId.make(id),
        title: id,
        worktreePath: cwd,
        updatedAt: recentAt,
        archivedAt: null,
        detectedPicture: null,
        ...overrides,
      });

      const alphaChat = makeThread("alpha-chat", { title: "Alpha design review" });
      const betaChat = makeThread("beta-chat", { title: "Beta release checklist" });
      const archived = makeThread("archived-chat", { archivedAt: recentAt });
      const stale = makeThread("stale-chat", { updatedAt: staleAt });
      const alreadyFound = makeThread("already-found", {
        title: "Alpha existing",
        detectedPicture: {
          assetId: "picture~abc~1" as never,
          mimeType: "image/svg+xml" as const,
          color: "#fa1573" as never,
        },
      });
      const alreadyChosen = makeThread("already-chosen", {
        title: "Alpha chosen",
        appearance: { picture: { kind: "none" as const } },
      });

      const fileGone = makeThread("file-gone", {
        title: "Beta moved logo",
        detectedPicture: {
          assetId: "picture~abc~2" as never,
          mimeType: "image/png" as const,
          color: "#4eecaa" as never,
        },
      });
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fs.writeFileString(path.join(config.attachmentsDir, "picture~abc~1.svg"), alphaSvg);

      const store = new Map<ThreadId, typeof v2Projection.thread>(
        [alphaChat, betaChat, archived, stale, alreadyFound, alreadyChosen, fileGone].map((t) => [
          t.id,
          t,
        ]),
      );
      const changes =
        yield* Queue.unbounded<
          Extract<OrchestrationV2ServerCommand, { type: "thread.metadata.update" }>
        >();
      const services = Layer.mergeAll(
        Layer.mock(Management.ThreadManagementService)({
          withIntakeReceipt: (_command, run) => run(false, Effect.succeed(false)),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.metadata.update")
                return yield* Effect.die("Unexpected command");
              const current = store.get(command.threadId);
              if (current && command.detectedPicture !== undefined) {
                store.set(command.threadId, {
                  ...current,
                  detectedPicture: command.detectedPicture,
                });
              }
              yield* Queue.offer(changes, command);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(Projects.ProjectStoreV2)({ getShell: () => Effect.succeed(Option.none()) }),
        Layer.mock(Projections.ProjectionStoreV2)({
          getThread: (id) => Effect.succeed(store.get(id) ?? alphaChat),
          getThreadAttachmentIds: () => Effect.succeed([]),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* Appearance.ThreadAppearance;

        // 1. Bulk startup scan filters out archived, stale, already-found, and hand-picked chats,
        //    and ranks logos per chat title within the same folder.
        yield* service.schedule([
          archived,
          stale,
          alreadyFound,
          alreadyChosen,
          alphaChat,
          betaChat,
        ]);
        const first = yield* Queue.take(changes);
        const second = yield* Queue.take(changes);
        expect([first.threadId, second.threadId]).toEqual([alphaChat.id, betaChat.id]);
        expect(first.detectedPicture?.color).toBe("#fa1573");
        expect(second.detectedPicture?.color).toBe("#1533ff");

        // A chat whose found picture lost its file gets a new one without being opened.
        yield* service.schedule([alreadyFound, fileGone]);
        const repaired = yield* Queue.take(changes);
        expect(repaired.threadId).toBe(fileGone.id);
        expect(repaired.detectedPicture?.color).toBe("#1533ff");
        expect(yield* Queue.size(changes)).toBe(0);

        // 2. Hand-picked chat is never replaced even on onDemand scan.
        yield* service.schedule([alreadyChosen], [], { onDemand: true });

        // 3. Updating alpha-logo.svg refreshes alphaChat on the next on-demand scan after the 1h throttle.
        yield* fs.writeFileString(path.join(cwd, "assets", "alpha-logo.svg"), updatedAlphaSvg);
        yield* TestClock.adjust("61 minutes");
        yield* service.schedule([store.get(alphaChat.id)!], [], { onDemand: true });
        const refreshed = yield* Queue.take(changes);
        expect(refreshed.threadId).toBe(alphaChat.id);
        expect(refreshed.detectedPicture?.color).toBe("#12cc55");

        // 4. Deleting both logos clears detectedPicture to null on the next on-demand scan after throttle.
        yield* fs.remove(path.join(cwd, "assets", "alpha-logo.svg"));
        yield* fs.remove(path.join(cwd, "assets", "beta-logo.svg"));
        yield* TestClock.adjust("61 minutes");
        yield* service.schedule([store.get(alphaChat.id)!], [], { onDemand: true });
        const cleared = yield* Queue.take(changes);
        expect(cleared.threadId).toBe(alphaChat.id);
        expect(cleared.detectedPicture).toBeNull();
        expect(yield* Queue.size(changes)).toBe(0);
      }).pipe(Effect.provide(Appearance.layer.pipe(Layer.provide(services))));
    }).pipe(
      Effect.provide(
        Config.layerTest(process.cwd(), { prefix: "appearance-filter-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("opening a chat gets its picture while startup scans wait for other chores", () =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<ThreadId>();
    const now = yield* DateTime.now;
    const fresh = (id: ThreadId) => ({
      ...v2Projection.thread,
      id,
      updatedAt: now,
      archivedAt: null,
      worktreePath: null,
      detectedPicture: null,
    });
    const first = fresh(ThreadId.make("first"));
    const opened = fresh(ThreadId.make("opened"));
    const services = Layer.mergeAll(
      Layer.succeed(BackgroundChoresDelay, Duration.minutes(1)),
      Layer.mock(Management.ThreadManagementService)({}),
      Layer.mock(Projects.ProjectStoreV2)({ getShell: () => Effect.succeed(Option.none()) }),
      Layer.mock(Projections.ProjectionStoreV2)({
        getThread: (id) => Queue.offer(reads, id).pipe(Effect.as(fresh(id))),
      }),
    );
    yield* Effect.gen(function* () {
      const pictures = yield* Appearance.ThreadAppearance;
      yield* pictures.schedule([first, opened]);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.size(reads)).toBe(0);
      yield* pictures.schedule([opened], [], { onDemand: true });
      expect(yield* Queue.take(reads)).toBe(opened.id);
      // The remaining lookups run before the first idle memory check.
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      expect(yield* Queue.size(reads)).toBe(1);
      expect(yield* Queue.take(reads)).toBe(first.id);
      yield* TestClock.adjust("45 seconds");
      expect(yield* Queue.size(reads)).toBe(0);
    }).pipe(Effect.provide(Appearance.layer.pipe(Layer.provide(services))));
  }).pipe(
    Effect.provide(
      Config.layerTest(process.cwd(), { prefix: "appearance-boot-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("stopping within the ten-second startup delay leaves no background scan running", () =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<ThreadId>();
    const activated = yield* Deferred.make<void>();
    const now = yield* DateTime.now;
    const fresh = (id: ThreadId) => ({
      ...v2Projection.thread,
      id,
      updatedAt: now,
      archivedAt: null,
      worktreePath: null,
      detectedPicture: null,
    });
    const chat = fresh(ThreadId.make("stopped-early"));
    const services = Layer.mergeAll(
      Layer.succeed(ServerActivation, Deferred.await(activated)),
      Layer.succeed(BackgroundChoresDelay, Duration.minutes(1)),
      Layer.mock(Management.ThreadManagementService)({}),
      Layer.mock(Projects.ProjectStoreV2)({ getShell: () => Effect.succeed(Option.none()) }),
      Layer.mock(Projections.ProjectionStoreV2)({
        getThread: (id) => Queue.offer(reads, id).pipe(Effect.as(fresh(id))),
      }),
    );
    const runScope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(
      Appearance.layer.pipe(Layer.provide(services)),
      runScope,
    );
    const svc = yield* Appearance.ThreadAppearance.pipe(Effect.provide(ctx));
    yield* svc.schedule([chat]);
    yield* Deferred.succeed(activated, undefined);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Queue.size(reads)).toBe(0);
    // Close the server scope before the ten seconds elapse.
    yield* Scope.close(runScope, Exit.void);
    yield* TestClock.adjust("60 seconds");
    yield* Effect.yieldNow;
    expect(yield* Queue.size(reads)).toBe(0);
  }).pipe(
    Effect.provide(
      Config.layerTest(process.cwd(), { prefix: "appearance-stop-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect(
  "promotes a queued background job to urgent on demand before the 1h throttle and keeps startup scan counts bounded",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect fill="#fa1573"/></svg>';
      yield* fs.writeFileString(path.join(cwd, "favicon.svg"), svg);

      const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const recentAt = DateTime.makeUnsafe("2026-12-05T12:00:00.000Z");
      const staleAt = DateTime.makeUnsafe("2026-10-01T12:00:00.000Z");

      // Comparable 400-chat fixture (250 archived/stale, 137 already-pictured, 13 eligible).
      const eligible = Array.from({ length: 13 }, (_, index) => ({
        ...v2Projection.thread,
        id: ThreadId.make(`eligible-${index}`),
        title: `Eligible ${index}`,
        worktreePath: cwd,
        updatedAt: recentAt,
        archivedAt: null,
        detectedPicture: null,
      }));
      const archived = Array.from({ length: 150 }, (_, index) => ({
        ...v2Projection.thread,
        id: ThreadId.make(`archived-${index}`),
        worktreePath: cwd,
        updatedAt: recentAt,
        archivedAt: recentAt,
        detectedPicture: null,
      }));
      const stale = Array.from({ length: 100 }, (_, index) => ({
        ...v2Projection.thread,
        id: ThreadId.make(`stale-${index}`),
        worktreePath: cwd,
        updatedAt: staleAt,
        archivedAt: null,
        detectedPicture: null,
      }));
      const alreadyFound = Array.from({ length: 137 }, (_, index) => ({
        ...v2Projection.thread,
        id: ThreadId.make(`found-${index}`),
        worktreePath: cwd,
        updatedAt: recentAt,
        archivedAt: null,
        detectedPicture: {
          assetId: `picture~abc~${index}` as never,
          mimeType: "image/svg+xml" as const,
          color: "#fa1573" as never,
        },
      }));
      const byId = new Map(
        [...eligible, ...archived, ...stale, ...alreadyFound].map((t) => [t.id, t]),
      );

      const order: ThreadId[] = [];
      const changes = yield* Queue.unbounded<ThreadId>();
      const services = Layer.mergeAll(
        Layer.mock(Management.ThreadManagementService)({
          withIntakeReceipt: (_command, run) => run(false, Effect.succeed(false)),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.metadata.update")
                return yield* Effect.die("Unexpected command");
              order.push(command.threadId);
              yield* Queue.offer(changes, command.threadId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(Projects.ProjectStoreV2)({ getShell: () => Effect.succeed(Option.none()) }),
        Layer.mock(Projections.ProjectionStoreV2)({
          getThread: (id) => Effect.succeed(byId.get(id) ?? eligible[0]!),
          getThreadAttachmentIds: () => Effect.succeed([]),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* Appearance.ThreadAppearance;
        // Enqueue all 400 chats as bulk startup, then immediately open the LAST eligible chat on demand
        // (while it already has a recent `last` entry from bulk enqueue!).
        yield* service.schedule([...archived, ...stale, ...alreadyFound, ...eligible]);
        const target = eligible.at(-1)!;
        yield* service.schedule([target], [], { onDemand: true });

        for (let i = 0; i < eligible.length; i += 1) {
          yield* Queue.take(changes);
        }
        // Only the 13 eligible chats scanned out of 400 (96.75% filtered out).
        expect(order.length).toBe(13);
        // The promoted last chat must jump ahead of the remaining background queue.
        expect(order.indexOf(target.id)).toBeLessThan(3);
      }).pipe(Effect.provide(Appearance.layer.pipe(Layer.provide(services))));
    }).pipe(
      Effect.provide(
        Config.layerTest(process.cwd(), { prefix: "appearance-promote-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("a workspace path that now leads to another folder gets that folder's picture", () =>
  Effect.gen(function* () {
    // Bug covered: a folder listing kept for an hour remembered the folder it walked, and the
    // detector read from that folder even after the path was pointed somewhere else.
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped();
    const first = path.join(base, "first");
    const second = path.join(base, "second");
    const link = path.join(base, "workspace");
    yield* fs.makeDirectory(first);
    yield* fs.makeDirectory(second);
    const svg = (fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${fill}"/></svg>`;
    yield* fs.writeFileString(path.join(first, "favicon.svg"), svg("#fa1573"));
    yield* fs.writeFileString(path.join(second, "favicon.svg"), svg("#15a3fa"));
    yield* fs.symlink(first, link);

    yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00.000Z"));
    const recentAt = DateTime.makeUnsafe("2026-12-05T12:00:00.000Z");
    const chat = (id: string) => ({
      ...v2Projection.thread,
      id: ThreadId.make(id),
      title: id,
      worktreePath: link,
      updatedAt: recentAt,
      archivedAt: null,
      detectedPicture: null,
    });
    const before = chat("before-retarget");
    const after = chat("after-retarget");
    // This one already shows a picture, so a scan that finds nothing has to say so.
    const gone = {
      ...chat("after-removal"),
      detectedPicture: {
        assetId: "picture~earlier~1" as never,
        mimeType: "image/svg+xml" as const,
        color: "#fa1573" as never,
      },
    };
    const byId = new Map([before, after, gone].map((thread) => [thread.id, thread]));
    const found = new Map<ThreadId, string | null>();
    const changes = yield* Queue.unbounded<ThreadId>();
    const services = Layer.mergeAll(
      Layer.mock(Management.ThreadManagementService)({
        withIntakeReceipt: (_command, run) => run(false, Effect.succeed(false)),
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type !== "thread.metadata.update")
              return yield* Effect.die("Unexpected command");
            found.set(command.threadId, command.detectedPicture?.assetId ?? null);
            yield* Queue.offer(changes, command.threadId);
            return { sequence: 1, storedEvents: [] };
          }),
      }),
      Layer.mock(Projects.ProjectStoreV2)({ getShell: () => Effect.succeed(Option.none()) }),
      Layer.mock(Projections.ProjectionStoreV2)({
        getThread: (id) => Effect.succeed(byId.get(id) ?? before),
        getThreadAttachmentIds: () => Effect.succeed([]),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* Appearance.ThreadAppearance;
      yield* service.schedule([before], [], { onDemand: true });
      expect(yield* Queue.take(changes)).toBe(before.id);

      yield* fs.remove(link);
      yield* fs.symlink(second, link);
      yield* service.schedule([after], [], { onDemand: true });
      expect(yield* Queue.take(changes)).toBe(after.id);
      // An asset id opens with the hash of its bytes: two folders, two different pictures.
      const revision = (id: ThreadId) => found.get(id)?.split("~").slice(0, 2).join("~");
      expect(revision(before.id)).toBeDefined();
      expect(revision(after.id)).toBeDefined();
      expect(revision(after.id)).not.toBe(revision(before.id));

      // And a path that leads nowhere finds nothing, where the old listing still named a
      // file: the picture this chat showed is taken back.
      yield* fs.remove(link);
      yield* service.schedule([gone], [], { onDemand: true });
      expect(yield* Queue.take(changes)).toBe(gone.id);
      expect(found.get(gone.id)).toBeNull();
    }).pipe(Effect.provide(Appearance.layer.pipe(Layer.provide(services))));
  }).pipe(
    Effect.provide(
      Config.layerTest(process.cwd(), { prefix: "appearance-retarget-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
