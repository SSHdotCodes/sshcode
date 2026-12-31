// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NativeSessionError, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { NativeSessionIndex, readNativeSessionTail } from "./NativeSessionIndex.ts";

it.layer(NodeServices.layer)("NativeSessionIndex", (it) => {
  it.effect("replays a cursor without skipping a page and keeps provider instances distinct", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "native-session-index-" });
      const roots = ["first", "second"].map((name) => ({
        directory: path.join(directory, name),
        provider: "codex" as const,
        providerInstanceId: ProviderInstanceId.make(name),
      }));
      for (const root of roots) {
        yield* fs.makeDirectory(root.directory);
        for (const [name, at] of [
          ["new", 20],
          ["old", 10],
        ] as const) {
          const file = path.join(root.directory, name + ".jsonl");
          yield* fs.writeFileString(file, "fixture");
          yield* fs.utimes(file, at, at);
        }
      }
      const index = new NativeSessionIndex(async function* (file) {
        const name = path.basename(file.filePath, ".jsonl");
        yield { nativeId: name, cwd: "/workspace", title: name, firstPrompt: name };
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => index.close()));
      let first = yield* Effect.promise(() => index.discover({ limit: 1 }, roots));
      while (first.sessions.length === 0 && first.nextCursor) {
        first = yield* Effect.promise(() =>
          index.discover({ limit: 1, cursor: first.nextCursor! }, roots),
        );
      }
      expect(first.sessions[0]?.head.nativeId).toBe("new");
      const readSecond = () => index.discover({ limit: 1, cursor: first.nextCursor! }, roots);
      const [second, overlappingRetry] = yield* Effect.promise(() =>
        Promise.all([readSecond(), readSecond()]),
      );
      expect(overlappingRetry).toEqual(second);
      const retry = yield* Effect.promise(() =>
        index.discover({ limit: 1, cursor: first.nextCursor! }, roots),
      );
      expect(retry).toEqual(second);
      const sessions = [...first.sessions, ...second.sessions];
      let cursor = second.nextCursor;
      while (cursor) {
        const page = yield* Effect.promise(() =>
          index.discover({ limit: 1, cursor: cursor! }, roots),
        );
        sessions.push(...page.sessions);
        cursor = page.nextCursor;
      }
      expect(sessions.map((session) => session.head.nativeId)).toEqual([
        "new",
        "new",
        "old",
        "old",
      ]);
      expect(new Set(sessions.map((session) => session.file.providerInstanceId))).toEqual(
        new Set(["first", "second"]),
      );
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a FIFO without waiting in readNativeSessionTail",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "native-session-fifo-" });
        const fifo = path.join(directory, "pipe.jsonl");
        NodeChildProcess.execFileSync("mkfifo", [fifo]);

        const error = yield* Effect.tryPromise(() =>
          readNativeSessionTail({
            directory,
            filePath: fifo,
            provider: "claudeAgent",
            providerInstanceId: ProviderInstanceId.make("claude-1"),
            mtimeMs: 0,
            size: 0,
          }),
        ).pipe(Effect.flip);
        expect(error.cause).toBeInstanceOf(NativeSessionError);
      }),
    3000,
  );
});
