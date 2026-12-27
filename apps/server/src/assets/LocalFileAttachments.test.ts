// @effect-diagnostics nodeBuiltinImport:off - A named pipe has no FileSystem constructor.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  USER_INPUT_MAX_IMAGE_BYTES,
  USER_INPUT_MAX_IMAGES,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { resolveAttachmentPath, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as LocalFiles from "./LocalFileAttachments.ts";
import { codexAudioInputs } from "../orchestration-v2/Adapters/CodexAudio.ts";

const layer = LocalFiles.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-local-files-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer)("LocalFileAttachments", (it) => {
  it.effect("copies files from both allowed roots into the recipient's store", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const image = path.join(workspaceRoot, "photo.jpg");
      const audio = path.join(attachmentsDir, "source.M4A");
      yield* fs.writeFileString(image, "pixels");
      yield* fs.writeFileString(audio, "recording");
      const result = yield* (yield* LocalFiles.LocalFileAttachments).copyToThread({
        paths: ["photo.jpg", audio],
        workspaceRoot,
        threadId: ThreadId.make("receiver"),
      });
      expect(result.attachments).toMatchObject([
        { type: "image", mimeType: "image/jpeg", name: "photo.jpg", sizeBytes: 6 },
        { type: "file", mimeType: "audio/mp4", name: "source.M4A", sizeBytes: 9 },
      ]);
      yield* fs.remove(audio);
      yield* fs.remove(image);
      const files = result.attachments.map((attachment) => {
        expect(attachment.id).toMatch(/^receiver-/);
        return resolveAttachmentPath({ attachmentsDir, attachment })!;
      });
      expect(yield* Effect.forEach(files, (file) => fs.readFileString(file))).toEqual([
        "pixels",
        "recording",
      ]);
      yield* result.discard;
      expect(yield* Effect.forEach(files, (file) => fs.exists(file))).toEqual([false, false]);
    }),
  );

  it.effect("finds an agent's picture again by its id, whatever its name ends in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const paths = ["shot.png", "photo.jpeg", "photo.jfif"];
      for (const name of paths) yield* fs.writeFileString(path.join(workspaceRoot, name), "pixels");
      const result = yield* (yield* LocalFiles.LocalFileAttachments).copyToThread({
        paths,
        workspaceRoot,
        threadId: ThreadId.make("receiver"),
      });
      expect(
        result.attachments.map(({ id }) =>
          resolveAttachmentPathById({ attachmentsDir, attachmentId: id }),
        ),
      ).toEqual(
        result.attachments.map((attachment) =>
          resolveAttachmentPath({ attachmentsDir, attachment }),
        ),
      );
      yield* result.discard;
    }),
  );

  it.effect("takes a picture's type from its bytes, not from its name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFile(
        path.join(workspaceRoot, "really-a-jpeg.png"),
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]),
      );
      const result = yield* (yield* LocalFiles.LocalFileAttachments).copyToThread({
        paths: ["really-a-jpeg.png"],
        workspaceRoot,
        threadId: ThreadId.make("receiver"),
      });
      expect(result.attachments).toMatchObject([
        { type: "image", mimeType: "image/jpeg", name: "really-a-jpeg.png" },
      ]);
      yield* result.discard;
    }),
  );

  it.effect(
    "drops a picture rewritten in place after its type was read, even at the same size",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped();
        const stagingDirectory = yield* fs.makeTempDirectoryScoped();
        const source = path.join(workspaceRoot, "photo.png");
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
        yield* fs.writeFile(source, png);
        yield* fs.utimes(source, 1000, 1000);
        // Opening the destination falls between reading the header and streaming the bytes.
        const copied = yield* LocalFiles.LocalFileAttachments.pipe(
          Effect.flatMap((files) =>
            files.copyToThread({
              workspaceRoot,
              stagingDirectory,
              paths: ["photo.png"],
              threadId: ThreadId.make("recipient"),
            }),
          ),
          Effect.provide(Layer.fresh(LocalFiles.layer)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            open: (file, options) =>
              fs.open(file, options).pipe(Effect.tap(() => fs.writeFile(source, jpeg))),
          }),
          Effect.result,
        );
        expect([...(yield* fs.readFile(source))]).toEqual([...jpeg]);
        expect(copied._tag).toBe("Failure");
        if (copied._tag === "Failure")
          expect(copied.failure.message).toContain("changed while it was being copied");
        expect(yield* fs.readDirectory(stagingDirectory)).toEqual([]);
      }),
  );

  it.effect("stores TypeScript as text, not as the video its extension also stands for", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(workspaceRoot, "server.test.ts"), "export {};");
      const result = yield* (yield* LocalFiles.LocalFileAttachments).copyToThread({
        paths: ["server.test.ts"],
        workspaceRoot,
        threadId: ThreadId.make("receiver"),
      });
      expect(result.attachments).toMatchObject([{ type: "file", mimeType: "text/plain" }]);
      yield* result.discard;
    }),
  );

  it.effect("passes only the receiving chat's audio copies to Codex, preserving order", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const paths = [
        "test.txt",
        "voice.wav",
        "mobile.M4A",
        "video.webm",
        "talk.webm",
        "data.zip",
        "recording.ogg",
        "memo.mp3",
      ];
      for (const name of paths) {
        const file = path.join(workspaceRoot, name);
        if (name.endsWith("webm")) {
          const video = name.startsWith("video");
          yield* fs.writeFile(
            file,
            Uint8Array.from([
              0x1a,
              0x45,
              0xdf,
              0xa3,
              ...new TextEncoder().encode(video ? "V_VP9 A_OPUS" : "A_OPUS"),
            ]),
          );
        } else yield* fs.writeFileString(file, "bytes");
      }
      const copies = yield* (yield* LocalFiles.LocalFileAttachments).copyToThread({
        paths,
        workspaceRoot,
        threadId: ThreadId.make("delegate"),
      });
      let reads = 0;
      const capable = Effect.sync(() => {
        reads++;
        return true;
      });
      const files = copies.attachments;
      expect(yield* codexAudioInputs([files[0]!], capable, fs, attachmentsDir)).toEqual([]);
      expect(reads).toBe(0);
      expect(yield* codexAudioInputs(files, Effect.succeed(false), fs, attachmentsDir)).toEqual([]);
      const audio = yield* codexAudioInputs(files, capable, fs, attachmentsDir);
      expect(reads).toBe(1);
      expect(audio).toEqual(
        [1, 2, 4, 6, 7].map((index) => ({
          type: "localAudio",
          path: resolveAttachmentPath({ attachmentsDir, attachment: files[index]! }),
        })),
      );
      yield* copies.discard;
    }),
  );

  it.effect("rejects escapes, directories and oversized files, rolling back preceding copies", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const root = yield* fs.makeTempDirectoryScoped();
      const workspaceRoot = path.join(root, "work");
      const outside = path.join(root, "work-sibling");
      yield* fs.makeDirectory(workspaceRoot);
      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(path.join(outside, "clip.mp4"), "outside");
      yield* fs.writeFileString(path.join(workspaceRoot, "ok.wav"), "ok");
      yield* fs.makeDirectory(path.join(workspaceRoot, "folder"));
      const outsideReason =
        "Attach a regular file inside your workspace or the attachments directory.";
      const badPaths: Array<readonly [string, string]> = [
        [outside, outsideReason],
        ["../work-sibling/clip.mp4", outsideReason],
        ["../work-sibling/missing", outsideReason],
        [".", outsideReason],
        ["missing", 'Could not attach "missing": It does not exist.'],
        ["folder", 'Could not attach "folder": It is not a regular file.'],
        ["large.mp4", "Local attachments allow 10 MiB per image and 50 MiB total."],
        ["large.png", "Local attachments allow 10 MiB per image and 50 MiB total."],
        ["empty", 'Could not attach "empty": It is empty.'],
      ];
      if ((yield* HostProcess.Platform) !== "win32") {
        yield* fs.symlink(outside, path.join(workspaceRoot, "link"));
        yield* fs.link(path.join(outside, "clip.mp4"), path.join(workspaceRoot, "hardlink"));
        badPaths.push(
          ["link/clip.mp4", outsideReason],
          ["hardlink", 'Could not attach "hardlink": It has a second hard link; attach a copy.'],
        );
      }
      for (const [name, size] of [
        ["large.mp4", PROVIDER_SEND_TURN_MAX_FILE_BYTES],
        ["large.png", PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1],
        ["empty", 0],
      ] as const) {
        const file = path.join(workspaceRoot, name);
        yield* fs.writeFileString(file, "");
        yield* fs.truncate(file, size);
      }
      const before = yield* fs.readDirectory(attachmentsDir);
      const files = yield* LocalFiles.LocalFileAttachments;
      for (const [file, message] of badPaths) {
        const error = yield* files
          .copyToThread({
            paths: ["ok.wav", file],
            workspaceRoot,
            threadId: ThreadId.make("receiver"),
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("AttachmentClaimError");
        expect(error.message).toBe(message);
        expect(yield* fs.readDirectory(attachmentsDir)).toEqual(before);
      }
    }),
  );

  it.effect(
    "allows same-tree and unshared brief files in attachmentsDir while refusing shared callers on unowned files and refusing unrelated chats, staging, pending/partial files, links, and private state",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir, baseDir, secretsDir, stateDir } = yield* ServerConfig.ServerConfig;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(secretsDir, { recursive: true });

        const uuid = "44444444-4444-4444-8444-444444444444";
        const rootId = ThreadId.make("tree-root");
        const childId = ThreadId.make("tree-child");
        const siblingId = ThreadId.make("tree-sibling");
        const forkId = ThreadId.make("tree-fork");
        const unrelatedId = ThreadId.make("unrelated-chat");

        const workspaceFile = path.join(workspaceRoot, "local.md");
        const rootFile = path.join(attachmentsDir, `tree-root-${uuid}.png`);
        const childFile = path.join(attachmentsDir, `tree-child-${uuid}.png`);
        const siblingFile = path.join(attachmentsDir, `tree-sibling-${uuid}.png`);
        const forkFile = path.join(attachmentsDir, `tree-fork-${uuid}.png`);
        const looseBrief = path.join(attachmentsDir, "push-1206-RULES.md");
        const loosePng = path.join(attachmentsDir, "scroll-bug-1225-end.png");
        const subfolderDir = path.join(attachmentsDir, "push-1219");
        const subfolderBrief = path.join(subfolderDir, "RULES.md");
        const unrelatedFile = path.join(attachmentsDir, `unrelated-chat-${uuid}.png`);
        const unrelatedOriginal = path.join(attachmentsDir, `unrelated-chat-${uuid}.original.png`);
        const subfolderUnrelated = path.join(subfolderDir, `unrelated-chat-${uuid}.png`);
        const pendingFile = path.join(attachmentsDir, `pending-${uuid}.png`);
        const partialFile = path.join(attachmentsDir, `tree-child-${uuid}.png.1234.part`);
        const pictureFile = path.join(attachmentsDir, `picture~${"a".repeat(64)}~${uuid}.png`);
        const stageDir = path.join(attachmentsDir, ".chat-send-0123456789abcdef0123456789abcdef");
        const stagedFile = path.join(stageDir, "0");
        const moveDir = path.join(attachmentsDir, ".move-tree-child");
        const moveStagedFile = path.join(moveDir, "brief.md");
        const secretFile = path.join(secretsDir, "token.txt");
        const stateFile = path.join(stateDir, "notes.txt");
        const botWorkspace = path.join(stateDir, "bots", "bot-one");
        const otherBotWorkspace = path.join(stateDir, "bots", "bot-two");
        const botOwnFile = path.join(botWorkspace, "chart.png");
        const otherBotFile = path.join(otherBotWorkspace, "chart.png");
        yield* fs.makeDirectory(subfolderDir, { recursive: true });
        yield* fs.makeDirectory(stageDir, { recursive: true });
        yield* fs.makeDirectory(moveDir, { recursive: true });
        yield* fs.makeDirectory(botWorkspace, { recursive: true });
        yield* fs.makeDirectory(otherBotWorkspace, { recursive: true });

        for (const file of [
          workspaceFile,
          rootFile,
          childFile,
          siblingFile,
          forkFile,
          looseBrief,
          loosePng,
          subfolderBrief,
          unrelatedFile,
          unrelatedOriginal,
          subfolderUnrelated,
          pendingFile,
          partialFile,
          pictureFile,
          stagedFile,
          moveStagedFile,
          secretFile,
          stateFile,
          botOwnFile,
          otherBotFile,
        ]) {
          yield* fs.writeFile(file, png(2, 2));
        }

        const symlinkToUnrelated = path.join(workspaceRoot, "stolen.png");
        const symlinkToAttachments = path.join(workspaceRoot, "att");
        const symlinkToLooseBrief = path.join(workspaceRoot, "brief-link.md");
        const hardLinkTarget = path.join(workspaceRoot, "hard-source.png");
        const hardLinkCopy = path.join(workspaceRoot, "hard-copy.png");
        yield* fs.writeFile(hardLinkTarget, png(2, 2));
        yield* fs.link(hardLinkTarget, hardLinkCopy);
        yield* fs.symlink(unrelatedFile, symlinkToUnrelated);
        yield* fs.symlink(attachmentsDir, symlinkToAttachments);
        yield* fs.symlink(looseBrief, symlinkToLooseBrief);

        const nodes = [
          {
            id: rootId,
            lineage: { rootThreadId: rootId, parentThreadId: null, relationshipToParent: null },
          },
          {
            id: childId,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "subagent" as const,
            },
          },
          {
            id: siblingId,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "subagent" as const,
            },
          },
          {
            id: forkId,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "fork" as const,
            },
          },
          {
            id: unrelatedId,
            lineage: {
              rootThreadId: unrelatedId,
              parentThreadId: null,
              relationshipToParent: null,
            },
          },
        ];
        const fakeThreads = {
          getThreadShell: (id: ThreadId) =>
            Effect.succeed(nodes.find((node) => node.id === id) ?? null),
          getShellSnapshot: (options?: {
            readonly subagentFamilyOf?: ThreadId;
            readonly excludeSubagents?: boolean;
          }) =>
            Effect.succeed({
              threads: nodes.filter((node) => {
                if (options?.excludeSubagents) {
                  return node.lineage.relationshipToParent !== "subagent";
                }
                if (options?.subagentFamilyOf !== undefined) {
                  const target = nodes.find((n) => n.id === options.subagentFamilyOf);
                  return (
                    node.lineage.relationshipToParent === "subagent" &&
                    node.lineage.rootThreadId === target?.lineage.rootThreadId
                  );
                }
                return true;
              }),
            }),
        };

        const local = yield* LocalFiles.LocalFileAttachments;
        const allowedForChild = LocalFiles.treeAttachmentThreadIds(
          fakeThreads,
          nodes.find((n) => n.id === childId)!,
        );

        // 1. Unshared own chat: self, parent, sibling, fork, plus loose and subfolder brief files all succeed.
        const copied = yield* local.copyToThread({
          paths: [childFile, rootFile, siblingFile, forkFile, looseBrief, loosePng, subfolderBrief],
          workspaceRoot,
          callerThreadId: childId,
          threadId: ThreadId.make("tree-grandchild"),
          allowedAttachmentThreadIds: allowedForChild,
        });
        expect(copied.attachments).toHaveLength(7);
        yield* copied.discard;

        // 2. Guest-shared / linked caller: own workspace and own attachment succeed, while loose and subfolder files in attachmentsDir are refused.
        const sharedAllowed = yield* local.copyToThread({
          paths: [workspaceFile, childFile],
          workspaceRoot,
          callerThreadId: childId,
          shared: true,
          threadId: ThreadId.make("shared-grandchild"),
          allowedAttachmentThreadIds: [childId],
        });
        expect(sharedAllowed.attachments).toHaveLength(2);
        yield* sharedAllowed.discard;

        const before = yield* fs.readDirectory(attachmentsDir);

        for (const sharedForbidden of [
          looseBrief,
          loosePng,
          subfolderBrief,
          symlinkToLooseBrief,
          rootFile,
        ]) {
          const error = yield* local
            .copyToThread({
              paths: [sharedForbidden],
              workspaceRoot,
              callerThreadId: childId,
              shared: true,
              threadId: childId,
              allowedAttachmentThreadIds: [childId],
            })
            .pipe(Effect.flip);
          expect(error._tag).toBe("AttachmentClaimError");
        }
        // Even with a wide workspaceRoot (baseDir), a shared caller cannot attach loose/subfolder store files.
        for (const sharedWideForbidden of [looseBrief, subfolderBrief]) {
          const error = yield* local
            .copyToThread({
              paths: [sharedWideForbidden],
              workspaceRoot: baseDir,
              callerThreadId: childId,
              shared: true,
              threadId: childId,
              allowedAttachmentThreadIds: [childId],
            })
            .pipe(Effect.flip);
          expect(error._tag).toBe("AttachmentClaimError");
        }

        // 3. Refused for everyone: unrelated chat (including .original and inside a subfolder, even when recipient IS that unrelated chat),
        // pending, partial (.part), picture~, .chat-send-* and .move-* staging, symlinks to disallowed targets, and hard-linked files.
        for (const bad of [
          unrelatedFile,
          unrelatedOriginal,
          subfolderUnrelated,
          pendingFile,
          partialFile,
          pictureFile,
          stagedFile,
          moveStagedFile,
          symlinkToUnrelated,
          path.join(symlinkToAttachments, path.basename(unrelatedFile)),
          hardLinkCopy,
        ]) {
          const error = yield* local
            .copyToThread({
              paths: [bad],
              workspaceRoot,
              callerThreadId: childId,
              threadId: unrelatedId,
              allowedAttachmentThreadIds: allowedForChild,
            })
            .pipe(Effect.flip);
          expect(error._tag).toBe("AttachmentClaimError");
        }

        // 4. Wide workspaceRoot (baseDir contains stateDir, secretsDir, attachmentsDir) still refuses private files,
        // while a bot's narrow workspace inside stateDir always counts for both unshared and shared chats.
        for (const privatePath of [
          unrelatedFile,
          secretFile,
          stateFile,
          stagedFile,
          otherBotFile,
        ]) {
          const error = yield* local
            .copyToThread({
              paths: [privatePath],
              workspaceRoot: baseDir,
              callerThreadId: childId,
              threadId: childId,
              allowedAttachmentThreadIds: allowedForChild,
            })
            .pipe(Effect.flip);
          expect(error._tag).toBe("AttachmentClaimError");
        }
        for (const shared of [false, true]) {
          const botCopied = yield* local.copyToThread({
            paths: [botOwnFile],
            workspaceRoot: botWorkspace,
            callerThreadId: childId,
            shared,
            threadId: childId,
          });
          expect(botCopied.attachments.map((a) => a.name)).toEqual(["chart.png"]);
          yield* botCopied.discard;

          const otherBotErr = yield* local
            .copyToThread({
              paths: [otherBotFile],
              workspaceRoot: botWorkspace,
              callerThreadId: childId,
              shared,
              threadId: childId,
            })
            .pipe(Effect.flip);
          expect(otherBotErr._tag).toBe("AttachmentClaimError");
        }

        expect(yield* fs.readDirectory(attachmentsDir)).toEqual(before);

        yield* Effect.forEach(
          [
            rootFile,
            childFile,
            siblingFile,
            forkFile,
            looseBrief,
            loosePng,
            unrelatedFile,
            unrelatedOriginal,
            pendingFile,
            partialFile,
            pictureFile,
            stateFile,
          ],
          (file) => fs.remove(file, { force: true }),
        );
        yield* fs.remove(subfolderDir, { recursive: true, force: true });
        yield* fs.remove(stageDir, { recursive: true, force: true });
        yield* fs.remove(moveDir, { recursive: true, force: true });
        yield* fs.remove(path.join(stateDir, "bots"), { recursive: true, force: true });
        yield* fs.remove(secretsDir, { recursive: true, force: true });
      }),
  );

  it.effect("copies card pictures into the chat with stable ids, size and dimensions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const dir = yield* fs.makeTempDirectoryScoped();
      const a = path.join(dir, "option a.png");
      const b = path.join(dir, "b.gif");
      yield* fs.writeFile(a, png(3, 2));
      yield* fs.writeFile(b, new Uint8Array([...Buffer.from("GIF89a"), 5, 0, 4, 0, 0]));
      const local = yield* LocalFiles.LocalFileAttachments;
      const input = {
        threadId: ThreadId.make("asker"),
        key: "card-1",
        paths: [a, b, a],
        workspaceRoot: null,
        shared: false,
      };
      const images = yield* local.storeQuestionImages(input);
      expect(images).toMatchObject([
        { name: "option a.png", mimeType: "image/png", width: 3, height: 2 },
        { name: "b.gif", mimeType: "image/gif", width: 5, height: 4 },
        { name: "option a.png" },
      ]);
      expect(images[2]).toEqual(images[0]);
      expect(images[0]!.attachmentId).toMatch(/^asker-/);
      // A retried ask keeps its ids.
      expect(yield* local.storeQuestionImages(input)).toEqual(images);
      const stored = resolveAttachmentPath({
        attachmentsDir,
        attachment: {
          type: "image",
          id: images[0]!.attachmentId,
          name: images[0]!.name,
          mimeType: images[0]!.mimeType,
          sizeBytes: 0,
        },
      })!;
      expect(stored.endsWith(".png")).toBe(true);
      expect(new Uint8Array(yield* fs.readFile(stored))).toEqual(png(3, 2));
      if ((yield* HostProcess.Platform) !== "win32")
        expect((yield* fs.stat(stored)).mode & 0o777).toBe(0o600);
      expect(
        (yield* fs.readDirectory(attachmentsDir)).filter((name) => name.endsWith(".part")),
      ).toEqual([]);
      yield* Effect.forEach(images.slice(0, 2), (image) =>
        fs.remove(path.join(attachmentsDir, `${image.attachmentId}${path.extname(image.name)}`)),
      );
    }),
  );

  it.effect("refuses a card picture that is relative, missing, not an image or too big", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const dir = yield* fs.makeTempDirectoryScoped();
      const text = path.join(dir, "notes.png");
      const huge = path.join(dir, "huge.png");
      yield* fs.writeFileString(text, "not really a png");
      yield* fs.writeFile(huge, new Uint8Array(USER_INPUT_MAX_IMAGE_BYTES + 1));
      const local = yield* LocalFiles.LocalFileAttachments;
      const before = yield* fs.readDirectory(attachmentsDir);
      const refuse = (paths: ReadonlyArray<string>) =>
        local
          .storeQuestionImages({
            threadId: ThreadId.make("asker"),
            key: "card",
            paths,
            workspaceRoot: null,
            shared: false,
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
      expect(yield* refuse(["shots/a.png"])).toBe("Image shots/a.png: use an absolute path.");
      expect(yield* refuse([path.join(dir, "gone.png")])).toBe(
        `Image ${path.join(dir, "gone.png")}: not found.`,
      );
      expect(yield* refuse([dir])).toBe(`Image ${dir}: not a regular file.`);
      expect(yield* refuse([text])).toBe(`Image ${text}: not a PNG, JPEG, WebP or GIF image.`);
      expect(yield* refuse([huge])).toBe(`Image ${huge}: larger than 8 MB.`);
      expect(yield* refuse(Array.from({ length: USER_INPUT_MAX_IMAGES + 1 }, () => text))).toBe(
        "A card can show up to 8 images; it has 9.",
      );
      expect(yield* fs.readDirectory(attachmentsDir)).toEqual(before);
    }),
  );

  it.effect(
    "never shows another chat's attachments or SSHCode's private files, linked or not",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir, browserArtifactsDir, secretsDir, stateDir } =
          yield* ServerConfig.ServerConfig;
        const dir = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        yield* fs.makeDirectory(browserArtifactsDir, { recursive: true });
        const uuid = "11111111-1111-4111-8111-111111111111";
        const mine = path.join(attachmentsDir, `asker-${uuid}.png`);
        const theirs = path.join(attachmentsDir, `other-${uuid}.png`);
        const pending = path.join(attachmentsDir, `pending-${uuid}.png`);
        const database = path.join(stateDir, "chart.png");
        const secret = path.join(secretsDir, "key.png");
        const screenshot = path.join(
          browserArtifactsDir,
          "browser-screenshot-site-abc-12345678.png",
        );
        for (const file of [mine, theirs, pending, database, secret, screenshot])
          yield* fs.writeFile(file, png(2, 2));
        // Every way of naming a private file from a folder the agent may use.
        const linkToFile = path.join(dir, "shot.png");
        const linkedFolder = path.join(dir, "shots");
        const hardLink = path.join(dir, "copy.png");
        yield* fs.symlink(theirs, linkToFile);
        yield* fs.symlink(attachmentsDir, linkedFolder);
        yield* fs.link(theirs, hardLink);
        const fifo = path.join(dir, "pipe.png");
        yield* Effect.promise(() =>
          NodeUtil.promisify(NodeChildProcess.execFile)("mkfifo", [fifo]),
        );
        const before = yield* fs.readDirectory(attachmentsDir);
        const local = yield* LocalFiles.LocalFileAttachments;
        const show = (file: string) =>
          local.storeQuestionImages({
            threadId: ThreadId.make("asker"),
            key: "card",
            paths: [file],
            workspaceRoot: null,
            shared: false,
          });
        const refuse = (file: string) =>
          show(file).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        const privateFile = (file: string) =>
          `Image ${file}: belongs to another chat or to SSHCode's private files.`;
        for (const file of [
          theirs,
          pending,
          database,
          secret,
          linkToFile,
          path.join(linkedFolder, path.basename(theirs)),
          path.join(dir, "..", path.relative(path.dirname(dir), theirs)),
        ])
          expect(yield* refuse(file)).toBe(privateFile(file));
        expect(yield* refuse(hardLink)).toBe(`Image ${hardLink}: has a second hard link.`);
        expect(yield* refuse(fifo)).toBe(`Image ${fifo}: not a regular file.`);
        expect(yield* fs.readDirectory(attachmentsDir)).toEqual(before);

        // Its own attachment, by name or through a link, and a preview screenshot are its to show.
        yield* fs.remove(hardLink);
        const linkToMine = path.join(dir, "mine.png");
        yield* fs.symlink(mine, linkToMine);
        const shown = yield* Effect.forEach([mine, linkToMine, screenshot], show);
        expect(shown.map((images) => images[0]!.mimeType)).toEqual([
          "image/png",
          "image/png",
          "image/png",
        ]);
        const added = (yield* fs.readDirectory(attachmentsDir)).filter(
          (name) => !before.includes(name),
        );
        // The same bytes on the same card are one stored picture.
        expect(added.length).toBe(1);
        yield* Effect.forEach(
          [
            ...added.map((name) => path.join(attachmentsDir, name)),
            mine,
            theirs,
            pending,
            database,
          ],
          (file) => fs.remove(file),
        );
        yield* fs.remove(secretsDir, { recursive: true });
        yield* fs.remove(browserArtifactsDir, { recursive: true });
      }),
  );

  it.effect("counts a chat's own workspace as its own, wherever the state folder is", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir, baseDir, stateDir } = yield* ServerConfig.ServerConfig;
      // A bot's chat works in a folder inside the state folder.
      const bot = path.join(stateDir, "bots", "bot-one");
      const otherBot = path.join(stateDir, "bots", "bot-two");
      yield* fs.makeDirectory(bot, { recursive: true });
      yield* fs.makeDirectory(otherBot, { recursive: true });
      const uuid = "33333333-3333-4333-8333-333333333333";
      const made = path.join(bot, "chart.png");
      const others = path.join(otherBot, "chart.png");
      const theirs = path.join(attachmentsDir, `other-${uuid}.png`);
      for (const file of [made, others, theirs]) yield* fs.writeFile(file, png(2, 2));
      const before = yield* fs.readDirectory(attachmentsDir);
      const local = yield* LocalFiles.LocalFileAttachments;
      const show = (file: string, workspaceRoot: string, shared: boolean) =>
        local.storeQuestionImages({
          threadId: ThreadId.make("asker"),
          key: "bot-card",
          paths: [file],
          workspaceRoot,
          shared,
        });
      const privateFile = (file: string) =>
        `Image ${file}: belongs to another chat or to SSHCode's private files.`;
      expect((yield* show(others, bot, false).pipe(Effect.flip)).message).toBe(privateFile(others));
      expect((yield* show(theirs, bot, false).pipe(Effect.flip)).message).toBe(privateFile(theirs));
      // A workspace as wide as the data folder contains the state folder and opens none of it.
      for (const shared of [false, true])
        for (const file of [made, theirs])
          expect((yield* show(file, baseDir, shared).pipe(Effect.flip)).message).toBe(
            privateFile(file),
          );
      expect(yield* fs.readDirectory(attachmentsDir)).toEqual(before);
      for (const shared of [false, true])
        expect((yield* show(made, bot, shared))[0]!.name).toBe("chart.png");
      const added = (yield* fs.readDirectory(attachmentsDir)).filter(
        (name) => !before.includes(name),
      );
      yield* Effect.forEach(
        [...added.map((name) => path.join(attachmentsDir, name)), theirs],
        (file) => fs.remove(file),
      );
      yield* fs.remove(path.join(stateDir, "bots"), { recursive: true });
    }),
  );

  it.effect("lets a shared chat show only its workspace's pictures and its own attachments", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir, browserArtifactsDir } = yield* ServerConfig.ServerConfig;
      const root = yield* fs.makeTempDirectoryScoped();
      const workspace = path.join(root, "work");
      const elsewhere = path.join(root, "work-desktop");
      yield* fs.makeDirectory(path.join(workspace, "shots"), { recursive: true });
      yield* fs.makeDirectory(elsewhere);
      yield* fs.makeDirectory(browserArtifactsDir, { recursive: true });
      const uuid = "22222222-2222-4222-8222-222222222222";
      const inside = path.join(workspace, "shots", "mockup.png");
      const outside = path.join(elsewhere, "private.png");
      const mine = path.join(attachmentsDir, `asker-${uuid}.png`);
      const theirs = path.join(attachmentsDir, `other-${uuid}.png`);
      const screenshot = path.join(browserArtifactsDir, "browser-screenshot-site-abc-12345678.png");
      for (const file of [inside, outside, mine, theirs, screenshot])
        yield* fs.writeFile(file, png(2, 2));
      const linkOut = path.join(workspace, "linked.png");
      const folderOut = path.join(workspace, "desktop");
      yield* fs.symlink(outside, linkOut);
      yield* fs.symlink(elsewhere, folderOut);
      const before = yield* fs.readDirectory(attachmentsDir);
      const local = yield* LocalFiles.LocalFileAttachments;
      const show = (file: string, workspaceRoot: string | null = workspace, shared = true) =>
        local.storeQuestionImages({
          threadId: ThreadId.make("asker"),
          key: "shared-card",
          paths: [file],
          workspaceRoot,
          shared,
        });
      for (const file of [
        outside,
        theirs,
        screenshot,
        linkOut,
        path.join(folderOut, "private.png"),
        path.join(workspace, "..", "work-desktop", "private.png"),
      ])
        expect((yield* show(file).pipe(Effect.flip)).message).toBe(
          `Image ${file}: a linked chat shows pictures only from its workspace or its own attachments.`,
        );
      // A workspace that cannot be found shows nothing.
      expect((yield* show(inside, path.join(root, "gone")).pipe(Effect.flip))._tag).toBe(
        "AttachmentClaimError",
      );
      expect(yield* fs.readDirectory(attachmentsDir)).toEqual(before);

      // The same outside picture is the owner's to show from an unshared chat.
      const shown = yield* Effect.forEach(
        [show(inside), show(mine), show(outside, workspace, false)],
        (effect) => effect,
      );
      expect(shown.map((images) => images[0]!.name)).toEqual([
        "mockup.png",
        `asker-${uuid}.png`,
        "private.png",
      ]);
      const added = (yield* fs.readDirectory(attachmentsDir)).filter(
        (name) => !before.includes(name),
      );
      yield* Effect.forEach(
        [...added.map((name) => path.join(attachmentsDir, name)), mine, theirs],
        (file) => fs.remove(file),
      );
      yield* fs.remove(browserArtifactsDir, { recursive: true });
    }),
  );

  it.effect(
    "lets a subagent show images from its parent chat tree while refusing unrelated chats",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const workspace = yield* fs.makeTempDirectoryScoped();
        const outsideDir = yield* fs.makeTempDirectoryScoped();

        const rootId = ThreadId.make("qtree-root");
        const childId = ThreadId.make("qtree-child");
        const siblingId = ThreadId.make("qtree-sibling");
        const unrelatedId = ThreadId.make("qtree-other");

        const uuid = "44444444-4444-4444-8444-444444444444";
        const rootImg = path.join(attachmentsDir, `qtree-root-${uuid}.png`);
        const siblingImg = path.join(attachmentsDir, `qtree-sibling-${uuid}.png`);
        const unrelatedImg = path.join(attachmentsDir, `qtree-other-${uuid}.png`);
        const pendingImg = path.join(attachmentsDir, `pending-${uuid}.png`);
        const outsideImg = path.join(outsideDir, "owner-shot.png");
        for (const file of [rootImg, siblingImg, unrelatedImg, pendingImg, outsideImg]) {
          yield* fs.writeFile(file, png(4, 3));
        }

        const nodes: ReadonlyArray<LocalFiles.AttachmentTreeNode> = [
          {
            id: rootId,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: null,
              relationshipToParent: null,
            },
          },
          {
            id: childId,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "subagent",
            },
          },
          {
            id: siblingId,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "subagent",
            },
          },
          {
            id: unrelatedId,
            lineage: {
              rootThreadId: unrelatedId,
              parentThreadId: null,
              relationshipToParent: null,
            },
          },
        ];
        const fakeThreads = {
          getThreadShell: (id: ThreadId) =>
            Effect.succeed(nodes.find((node) => node.id === id) ?? null),
          getShellSnapshot: (options?: {
            readonly subagentFamilyOf?: ThreadId;
            readonly excludeSubagents?: boolean;
          }) =>
            Effect.succeed({
              threads: nodes.filter((node) => {
                if (options?.excludeSubagents) {
                  return node.lineage.relationshipToParent !== "subagent";
                }
                if (options?.subagentFamilyOf !== undefined) {
                  const target = nodes.find((entry) => entry.id === options.subagentFamilyOf);
                  return (
                    node.lineage.relationshipToParent === "subagent" &&
                    node.lineage.rootThreadId === target?.lineage.rootThreadId
                  );
                }
                return true;
              }),
            }),
        };

        const before = yield* fs.readDirectory(attachmentsDir);
        const local = yield* LocalFiles.LocalFileAttachments;
        const allowedForChild = LocalFiles.treeAttachmentThreadIds(
          fakeThreads,
          nodes.find((node) => node.id === childId)!,
        );

        // Subagent can show parent and sibling attachments (unshared or shared), and owner's outside image when unshared.
        const unsharedShown = yield* local.storeQuestionImages({
          threadId: childId,
          key: "tree-card",
          paths: [rootImg, siblingImg, outsideImg],
          workspaceRoot: workspace,
          shared: false,
          allowedAttachmentThreadIds: allowedForChild,
        });
        expect(unsharedShown.map((image) => image.name)).toEqual([
          `qtree-root-${uuid}.png`,
          `qtree-sibling-${uuid}.png`,
          "owner-shot.png",
        ]);
        expect(unsharedShown[0]!.attachmentId).toMatch(/^qtree-child-/);

        const sharedShown = yield* local.storeQuestionImages({
          threadId: childId,
          key: "tree-card-shared",
          paths: [rootImg],
          workspaceRoot: workspace,
          shared: true,
          allowedAttachmentThreadIds: allowedForChild,
        });
        expect(sharedShown.map((image) => image.name)).toEqual([`qtree-root-${uuid}.png`]);

        // Unrelated chat and pending store files remain refused.
        for (const forbidden of [unrelatedImg, pendingImg]) {
          const error = yield* local
            .storeQuestionImages({
              threadId: childId,
              key: "tree-card-bad",
              paths: [forbidden],
              workspaceRoot: workspace,
              shared: false,
              allowedAttachmentThreadIds: allowedForChild,
            })
            .pipe(Effect.flip);
          expect(error.message).toBe(
            `Image ${forbidden}: belongs to another chat or to SSHCode's private files.`,
          );
        }

        const added = (yield* fs.readDirectory(attachmentsDir)).filter(
          (name) => !before.includes(name),
        );
        yield* Effect.forEach(
          [
            ...added.map((name) => path.join(attachmentsDir, name)),
            rootImg,
            siblingImg,
            unrelatedImg,
            pendingImg,
          ],
          (file) => fs.remove(file, { force: true }),
        );
      }),
  );
});

/** A PNG header with the given size; enough for sniffing and dimension reads. */
function png(width: number, height: number) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(Buffer.from("IHDR"), 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}
