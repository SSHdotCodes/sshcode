import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type * as AcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type { AcpAdapterV2ExtensionContext } from "@t3tools/provider-acp/server/adapter";
import { makeQwenBackgroundWork, qwenSessionRoot } from "./qwenAcp.ts";

const makeAnswerJsonl = (text: string) =>
  `${JSON.stringify({ type: "assistant", message: { parts: [{ text }] } })}\n`;

const runBackgroundSubagent = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sessionRoot: string | undefined,
  outputFile: string,
) =>
  Effect.gen(function* () {
    const work = makeQwenBackgroundWork({
      fileSystem,
      path,
      sessionRoot: () => sessionRoot,
    });
    const handlers: Array<(n: AcpSchema.SessionNotification) => Effect.Effect<void>> = [];
    const finished: Array<{ readonly result: string | null }> = [];
    const context = {
      runtime: {
        handleSessionUpdate: (handler: (n: AcpSchema.SessionNotification) => Effect.Effect<void>) =>
          Effect.sync(() => {
            handlers.push(handler);
            return () => {};
          }),
        handleExtRequest: () => Effect.void,
        handleExtNotification: () => Effect.void,
      },
      finishSubagent: (input: { readonly result: string | null }) =>
        Effect.sync(() => {
          finished.push(input);
        }),
      reportForegroundWork: () => Effect.void,
      reportGoal: () => Effect.void,
      reportNotice: () => Effect.void,
      endReply: () => Effect.void,
    } as unknown as AcpAdapterV2ExtensionContext;

    yield* work.registerExtensions(context);

    const launchNotification = {
      sessionId: "s-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_agent",
        status: "completed",
        _meta: { toolName: "agent" },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: `Background agent launched successfully.\noutput_file: ${outputFile} (for review after completion)`,
            },
          },
        ],
      },
    } as unknown as AcpSchema.SessionNotification;
    work.flavor.normalizeSessionUpdate(launchNotification);

    const completeNotification = {
      sessionId: "s-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Background work completed." },
        _meta: {
          source: "background_task_completed",
          backgroundTask: {
            kind: "agent",
            status: "completed",
            toolUseId: "call_agent",
          },
        },
      },
    } as unknown as AcpSchema.SessionNotification;

    for (const handler of handlers) {
      yield* handler(completeNotification);
    }
    return finished[0]?.result ?? null;
  });

it.live(
  "reads subagent answers only from regular files inside Qwen's session dir with a bounded read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "qwen-answer-" }));
      const qwenHome = path.join(dir, "qwen-home");
      const sessionDir = path.join(qwenHome, "projects", "demo", "subagents", "s-1");
      yield* fs.makeDirectory(sessionDir, { recursive: true });

      const sessionRoot = qwenSessionRoot({ QWEN_HOME: qwenHome }, path);
      assert.equal(sessionRoot, path.join(qwenHome, "projects"));
      assert.isUndefined(qwenSessionRoot({ QWEN_HOME: "relative/qwen", HOME: dir }, path));

      const legitimateFile = path.join(sessionDir, "agent-1.jsonl");
      yield* fs.writeFileString(legitimateFile, makeAnswerJsonl("LEGIT_ANSWER"));

      const outsideFile = path.join(dir, "secret.jsonl");
      yield* fs.writeFileString(outsideFile, makeAnswerJsonl("TOP_SECRET_DATA"));

      const qwenHomeSibling = path.join(qwenHome, "other.jsonl");
      yield* fs.writeFileString(qwenHomeSibling, makeAnswerJsonl("OUTSIDE_PROJECTS"));

      const escapeLink = path.join(sessionDir, "escape.jsonl");
      yield* fs.symlink(outsideFile, escapeLink);

      const insideLink = path.join(sessionDir, "inside-link.jsonl");
      yield* fs.symlink(legitimateFile, insideLink);

      const fakeSpecial = path.join(sessionDir, "special.jsonl");
      yield* fs.writeFileString(fakeSpecial, "");

      let streamedSpecial = false;
      let lastBytesToRead: unknown = undefined;
      const guardedFs: FileSystem.FileSystem = {
        ...fs,
        stat: (target) =>
          target === fakeSpecial || target === "/dev/zero"
            ? Effect.succeed({
                type: "CharacterDevice",
                size: 0n as unknown as FileSystem.File.Info["size"],
              } as FileSystem.File.Info)
            : fs.stat(target),
        stream: (target, options) => {
          lastBytesToRead = options?.bytesToRead;
          if (target === fakeSpecial || target === "/dev/zero") {
            streamedSpecial = true;
            return Stream.empty;
          }
          return fs.stream(target, options);
        },
      };

      // Legitimate file inside Qwen's session directory succeeds with bounded bytesToRead.
      assert.equal(
        yield* runBackgroundSubagent(guardedFs, path, sessionRoot, legitimateFile),
        "LEGIT_ANSWER",
      );
      assert.equal(lastBytesToRead, 256 * 1024);

      // Files outside Qwen's session dir, symlinks, relative paths, and special files are rejected.
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, outsideFile));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, qwenHomeSibling));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, escapeLink));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, insideLink));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, "agent-1.jsonl"));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, "/dev/zero"));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, sessionRoot, fakeSpecial));
      assert.isNull(yield* runBackgroundSubagent(guardedFs, path, undefined, legitimateFile));
      assert.isFalse(streamedSpecial, "must never stream a non-regular file");
    }).pipe(Effect.provide(NodeServices.layer)),
);
