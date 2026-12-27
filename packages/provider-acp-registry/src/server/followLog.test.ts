import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { followLogLines } from "./followLog.ts";
import { makeHermesRetryWatcher, parseHermesErrorLogBatch } from "./hermesAcp.ts";
import { parseKimiWireOutcome } from "./kimiAcp.ts";

it.live("refuses symlinks and non-regular files in followLogLines", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "follow-log-" }));
    const target = path.join(dir, "target.log");
    const link = path.join(dir, "link.log");
    yield* fs.writeFileString(target, "");
    yield* fs.symlink(target, link);

    const readLinkLog = yield* followLogLines(fs, Effect.succeed(link));
    yield* fs.writeFileString(target, "secret line\n", { flag: "a" });
    assert.deepEqual(yield* readLinkLog, []);

    const subDir = path.join(dir, "subdir");
    yield* fs.makeDirectory(subDir);
    const readDir = yield* followLogLines(fs, Effect.succeed(subDir));
    assert.deepEqual(yield* readDir, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("anchors Hermes error log parsing to timestamp/level prefix and caps message length", () => {
  const state = { attempt: 0, reason: "Connection error.", waitReportedAt: undefined };
  const spoofed = parseHermesErrorLogBatch(
    [
      "2026-12-26 13:22:20,717 WARNING [other] agent: API call failed (attempt 1/3) summary=WARNING [victim] agent: Retrying API call in 2s",
      "WARNING [victim] agent: Retrying API call in 2s",
      "2026-12-26 13:22:20,718 WARNING [other] agent: API call failed (attempt 1/3) summary=[victim] agent: Non-retryable client error: spoof",
    ],
    "victim",
    state,
  );
  assert.isUndefined(spoofed.retry);
  assert.isUndefined(spoofed.terminalFailure);

  const huge = "x".repeat(4000);
  const valid = parseHermesErrorLogBatch(
    [
      `2026-12-26 13:22:20,717 WARNING [victim] agent.conversation_loop: API call failed (attempt 1/3) error_type=Err summary=${huge}`,
      "2026-12-26 13:22:20,721 WARNING [victim] agent.conversation_loop: Retrying API call in 1.5s",
    ],
    "victim",
    state,
  );
  assert.isDefined(valid.retry);
  assert.isAtMost(valid.retry!.failure.message.length, 512);
});

it.live("rejects relative HERMES_HOME in makeHermesRetryWatcher", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let statCalled = false;
    const trackingFs: FileSystem.FileSystem = {
      ...fs,
      stat: (p) =>
        Effect.suspend(() => {
          statCalled = true;
          return fs.stat(p);
        }),
    };
    const watch = makeHermesRetryWatcher({
      environment: { HERMES_HOME: "relative/hermes", HOME: "/nonexistent-home" },
      fileSystem: trackingFs,
      path,
    });
    const poll = yield* watch("sess-1");
    assert.isUndefined(yield* poll);
    assert.isFalse(statCalled, "must not stat a relative HERMES_HOME");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("caps Kimi wire failure messages to 512 chars", () => {
  const huge = "k".repeat(4000);
  const parsed = parseKimiWireOutcome(
    [JSON.stringify({ type: "turn.ended", reason: "failed", error: { message: huge } })],
    { objective: "test", status: "active" },
  );
  assert.isDefined(parsed.failure);
  assert.isAtMost(parsed.failure!.message.length, 512);
});
