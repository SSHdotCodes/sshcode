// @effect-diagnostics nodeBuiltinImport:off -- Test fixtures own their isolated journal files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  LINK_LIMITS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadLinkError,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as LinkFolderReader from "../workspace/LinkFolderReader.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Journal from "./LinkEditJournal.ts";

const layer = Layer.effect(LinkFolderReader.LinkFolderReader, LinkFolderReader.make()).pipe(
  Layer.provideMerge(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
);

it.layer(layer)("Link edit recovery", (it) => {
  const fixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const dir = yield* fs.makeTempDirectoryScoped();
    const folder = yield* Effect.promise(() => NodeFSP.realpath(dir));
    const reader = yield* LinkFolderReader.LinkFolderReader;
    const keys: string[] = [];
    let fail = false;
    const grant = {
      folder,
      threadId: ThreadId.make("fixture-owner"),
      linkId: CommandId.make(NodeCrypto.randomUUID()),
      peer: "Fixture peer",
      authorize: Effect.succeed(true),
    };
    let liveFolder = folder;
    const instanceId = ProviderInstanceId.make("codex");
    const at = yield* DateTime.now;
    const thread = (): OrchestrationV2AppThread => ({
      createdBy: "user",
      creationSource: "web",
      id: grant.threadId,
      projectId: ProjectId.make("fixture-project"),
      title: "Fixture",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "fixture" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: grant.threadId },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      threadLinks: [
        {
          id: grant.linkId,
          anchorThreadId: grant.threadId,
          memberIds: [grant.threadId],
          waking: "unlimited",
          workspace: { ownerThreadId: grant.threadId, directory: liveFolder },
        },
      ],
    });
    const sink = Layer.mock(EventSink.EventSinkV2)({
      changeRemoteLink: ({ key, change }) =>
        Effect.suspend(() =>
          fail
            ? Effect.fail(new ThreadLinkError({ message: "Fixture publication unavailable" }))
            : Effect.map(change(thread(), at), (changed) => {
                keys.push(key);
                return changed?.thread;
              }),
        ),
      readLinkThread: () => Effect.sync(thread),
    });
    const reopen = (writer: LinkFolderReader.LinkFolderReaderShape) =>
      Journal.make(stateDir, writer).pipe(Effect.provide(sink));
    const start = reopen(reader);
    const args = (path: string) => ({
      ...grant,
      args: { path, content: "fixture", baseVersion: null },
    });
    const journalFile = () =>
      Effect.promise(async () => {
        const dir = NodePath.join(stateDir, "link-journal", grant.linkId);
        const filename = (await NodeFSP.readdir(dir)).find((name) => /^\d{13}-/u.test(name))!;
        return { path: NodePath.join(dir, filename), groupId: filename.slice(23, 59) };
      });
    const journalFiles = () =>
      Effect.promise(async () => {
        const dir = NodePath.join(stateDir, "link-journal", grant.linkId);
        const names = (await NodeFSP.readdir(dir)).filter((name) => /^\d{13}-/u.test(name));
        return names.toSorted().map((name) => ({
          path: NodePath.join(dir, name),
          groupId: name.slice(23, 59),
          editId: name.slice(60, 96),
        }));
      });
    return {
      stateDir,
      journalFiles,
      keys,
      grant,
      args,
      journalFile,
      start,
      reopen,
      moveLinkFolder: () => {
        liveFolder = NodePath.join(folder, "different-folder");
      },
      setUnavailable: (value: boolean) => {
        fail = value;
      },
    };
  });

  it.effect("replays an edit whose row could not be published, idempotently", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.setUnavailable(true);
      yield* Effect.scoped(
        Effect.flatMap(f.start, (journal) => journal.write(f.args("fixture.txt"))),
      );
      expect(f.keys).toEqual([]);
      f.setUnavailable(false);
      yield* Effect.scoped(f.start);
      expect(f.keys).toEqual([expect.stringMatching(/^linked-edit:/u)]);
      yield* Effect.scoped(f.start);
      expect(f.keys).toHaveLength(1);
    }),
  );

  it.effect("does not follow a symlink swapped in after the journal was indexed", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const journal = yield* f.start;
      yield* journal.write(f.args("fixture.txt"));
      const { path: file, groupId } = yield* f.journalFile();
      yield* Effect.promise(async () => {
        await NodeFSP.rename(file, NodePath.join(f.stateDir, "safe-fixture.json"));
        await NodeFSP.symlink(NodePath.join(f.stateDir, "safe-fixture.json"), file);
      });
      const status = yield* journal
        .edits({
          action: "status",
          threadId: f.grant.threadId,
          linkId: f.grant.linkId,
          editId: groupId,
        })
        .pipe(Effect.result);
      expect(status._tag).toBe("Failure");
    }),
  );

  it.effect.each([{ applied: true }, { applied: false }])(
    "checks a staged create after an interruption (file write completed: $applied)",
    ({ applied }) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.scoped(
          Effect.flatMap(f.start, (journal) => journal.write(f.args("fixture.txt"))),
        );
        const { path } = yield* f.journalFile();
        yield* Effect.promise(async () => {
          await NodeFSP.rename(path, path.replace(/\.published$/u, ".pending"));
          if (!applied) await NodeFSP.unlink(NodePath.join(f.grant.folder, "fixture.txt"));
        });
        f.keys.length = 0;
        yield* Effect.scoped(f.start);
        expect(f.keys).toHaveLength(applied ? 1 : 0);
      }),
  );

  it.effect("refuses to undo in a directory different from the live Link grant", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const journal = yield* f.start;
      yield* journal.write(f.args("fixture.txt"));
      f.moveLinkFolder();
      const result = yield* journal
        .edits({
          action: "undo-all",
          threadId: f.grant.threadId,
          linkId: f.grant.linkId,
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      const data = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(f.grant.folder, "fixture.txt"), "utf8"),
      );
      expect(data).toBe("fixture");
    }),
  );

  it.effect("retains the hourly quota when the journal and writer are reopened", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* f.start;
          for (let index = 0; index < LINK_LIMITS.writesPerHour; index++) {
            yield* journal.write(f.args(`fixture-${index}.txt`));
          }
        }),
      );
      const fresh = yield* LinkFolderReader.make();
      const after = yield* f.reopen(fresh);
      const result = yield* after.write(f.args("one-more.txt")).pipe(Effect.result);
      expect(result).toMatchObject({ _tag: "Failure", failure: { code: "rate_limited" } });
    }),
  );
  it.effect(
    "charges stored journal bytes and refuses instead of evicting a younger undo",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const journal = yield* f.start;
        yield* journal.write(f.args("src.txt"));
        const { groupId } = yield* f.journalFile();
        const status = () =>
          journal.edits({
            action: "status",
            threadId: f.grant.threadId,
            linkId: f.grant.linkId,
            editId: groupId,
          });
        yield* TestClock.adjust("20 seconds");
        // Control characters triple in JSON; the journal must not store more than it charges.
        const junk = (tail: string) => "\u0001".repeat(LINK_LIMITS.writeFileBytes - 1) + tail;
        const replace = (baseVersion: string | null, content: string) =>
          journal
            .write({ ...f.grant, args: { path: "junk.txt", content, baseVersion } })
            .pipe(Effect.result);
        let version: string | null = null;
        let refused: unknown;
        for (let index = 0; index < 200 && refused === undefined; index++) {
          const result: Effect.Success<ReturnType<typeof replace>> = yield* replace(
            version,
            junk(String(index % 10)),
          );
          if (result._tag === "Failure") refused = result.failure;
          else version = result.success.version;
          yield* TestClock.adjust("31 seconds");
        }
        expect(refused).toMatchObject({ code: "rate_limited" });
        expect(yield* status()).toEqual({ available: true });
        const charged = yield* Effect.promise(async () => {
          const dir = NodePath.join(f.stateDir, "link-journal", f.grant.linkId);
          const usage = JSON.parse(
            await NodeFSP.readFile(NodePath.join(dir, "usage.json"), "utf8"),
          );
          let stored = 0;
          for (const name of await NodeFSP.readdir(dir))
            if (/^\d{13}-/u.test(name))
              stored += (await NodeFSP.stat(NodePath.join(dir, name))).size;
          return {
            usage: usage.reduce((sum: number, entry: { bytes: number }) => sum + entry.bytes, 0),
            stored,
          };
        });
        expect(charged.usage).toBeGreaterThanOrEqual(charged.stored);
      }),
    { timeout: 120_000 },
  );

  it.effect("refuses a write when the link's journal is full of young undo history", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const dir = NodePath.join(f.stateDir, "link-journal", f.grant.linkId);
      const now = yield* Clock.currentTimeMillis;
      const seeded = NodePath.join(
        dir,
        `${String(now).padStart(13, "0")}-00000001-${NodeCrypto.randomUUID()}-${NodeCrypto.randomUUID()}.published`,
      );
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
        await NodeFSP.writeFile(seeded, "");
        await NodeFSP.truncate(seeded, LINK_LIMITS.journalBytesPerLink - 64);
      });
      const journal = yield* f.start;
      const result = yield* journal.write(f.args("fixture.txt")).pipe(Effect.result);
      expect(result).toMatchObject({ _tag: "Failure", failure: { code: "rate_limited" } });
      const exists = (path: string) =>
        Effect.promise(() =>
          NodeFSP.access(path).then(
            () => true,
            () => false,
          ),
        );
      expect(yield* exists(seeded)).toBe(true);
      expect(yield* exists(NodePath.join(f.grant.folder, "fixture.txt"))).toBe(false);
    }),
  );

  it.effect("completes a create interrupted while its temporary hard link existed", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.scoped(
        Effect.flatMap(f.start, (journal) => journal.write(f.args("fixture.txt"))),
      );
      const [file] = yield* f.journalFiles();
      const target = NodePath.join(f.grant.folder, "fixture.txt");
      const temp = NodePath.join(f.grant.folder, `.sshcode-link-${file!.editId}`);
      yield* Effect.promise(async () => {
        await NodeFSP.rename(file!.path, file!.path.replace(/\.published$/u, ".pending"));
        await NodeFSP.link(target, temp);
      });
      f.keys.length = 0;
      const journal = yield* f.start;
      expect(f.keys).toHaveLength(1);
      const gone = (path: string) =>
        Effect.promise(() =>
          NodeFSP.lstat(path).then(
            () => false,
            () => true,
          ),
        );
      expect(yield* gone(temp)).toBe(true);
      expect((yield* Effect.promise(() => NodeFSP.stat(target))).nlink).toBe(1);
      const undo = { threadId: f.grant.threadId, linkId: f.grant.linkId, editId: file!.groupId };
      expect(yield* journal.edits({ action: "status", ...undo })).toEqual({ available: true });
      expect(yield* journal.edits({ action: "undo", ...undo })).toMatchObject({ undone: 1 });
      expect(yield* gone(target)).toBe(true);
    }),
  );

  it.effect("drops a create that never landed so Undo all still works", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.scoped(
        Effect.flatMap(f.start, (journal) =>
          Effect.andThen(journal.write(f.args("kept.txt")), journal.write(f.args("lost.txt"))),
        ),
      );
      const [, lost] = yield* f.journalFiles();
      const temp = NodePath.join(f.grant.folder, `.sshcode-link-${lost!.editId}`);
      yield* Effect.promise(async () => {
        await NodeFSP.rename(lost!.path, lost!.path.replace(/\.published$/u, ".pending"));
        await NodeFSP.rename(NodePath.join(f.grant.folder, "lost.txt"), temp);
      });
      const journal = yield* f.start;
      expect(yield* f.journalFiles()).toHaveLength(1);
      const result = yield* journal.edits({
        action: "undo-all",
        threadId: f.grant.threadId,
        linkId: f.grant.linkId,
      });
      expect(result).toMatchObject({ undone: 1 });
      const names = yield* Effect.promise(() => NodeFSP.readdir(f.grant.folder));
      expect(names).toEqual([]);
    }),
  );
  // Accepted behaviour: files that agent instructions import are ordinary files (see the comment
  // at the never-writable rules). The owner sees the edit and can undo it.
  it.effect("writes a file that CLAUDE.md imports, and Undo restores it", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const rules = NodePath.join(f.grant.folder, "docs/agent-rules.md");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          NodePath.join(f.grant.folder, "CLAUDE.md"),
          "@docs/agent-rules.md\n",
        );
        await NodeFSP.mkdir(NodePath.dirname(rules));
        await NodeFSP.writeFile(rules, "Run tests.\n");
      });
      const reader = yield* LinkFolderReader.LinkFolderReader;
      const baseVersion = yield* reader.inspectVersion({
        folder: f.grant.folder,
        path: "docs/agent-rules.md",
      });
      const journal = yield* f.start;
      yield* journal.write({
        ...f.grant,
        args: { path: "docs/agent-rules.md", content: "Changed.\n", baseVersion },
      });
      const { groupId } = yield* f.journalFile();
      const undone = yield* journal.edits({
        action: "undo",
        threadId: f.grant.threadId,
        linkId: f.grant.linkId,
        editId: groupId,
      });
      expect(undone).toMatchObject({ undone: 1 });
      expect(yield* Effect.promise(() => NodeFSP.readFile(rules, "utf8"))).toBe("Run tests.\n");
    }),
  );
});
