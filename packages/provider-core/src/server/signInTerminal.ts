import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Queue from "effect/Queue";
import * as NodeUtil from "node:util";

import type { ProviderAuthFlowContext } from "./providerAuthFlow.ts";

const MAX_TRANSCRIPT_LENGTH = 16_384;

/** An exit code alone cannot prove the CLI replaced an existing login. */
export const signInCredentialFingerprint = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const crypto = yield* Crypto.Crypto;
  const info = yield* fs
    .stat(file)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (info === null || info.type !== "File" || info.size > 4 * 1024 * 1024) return null;
  const contents = yield* fs.readFile(file);
  return Hex.encode(yield* crypto.digest("SHA-256", contents));
});

/** Runs a scoped login PTY. Providers with their own prompt UI may defer showing the terminal. */
export const runSignInTerminal = Effect.fnUntraced(function* (options: {
  readonly pty: PtyAdapter.PtyAdapter["Service"];
  readonly instanceId: ProviderInstanceId;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly context: Pick<ProviderAuthFlowContext, "setInteraction">;
  readonly onOutput?: (data: string) => void;
  readonly showTerminal?: Effect.Effect<void>;
}) {
  const exited = yield* Deferred.make<number>();
  const output = yield* Queue.sliding<string>(64);
  const process = yield* options.pty
    .spawn({
      shell: options.command,
      args: [...options.args],
      cwd: options.cwd,
      cols: 80,
      rows: 24,
      env: options.env,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "start",
            detail: "Could not open the provider sign-in terminal.",
            cause,
          }),
      ),
    );
  // Capture output in the callback so the exit result includes the last chunk.
  let printed = "";
  let truncated = false;
  const detachData = process.onData((data) => {
    printed += data;
    if (printed.length > 4_096) {
      truncated = true;
      printed = printed.slice(-4_096);
    }
    Queue.offerUnsafe(output, data.slice(-MAX_TRANSCRIPT_LENGTH));
    options.onOutput?.(data);
  });
  const detachExit = process.onExit(({ exitCode }) => {
    Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      detachData();
      detachExit();
      try {
        process.kill();
      } catch {
        /* The login process may already have exited. */
      }
    }),
  );
  let transcript = "";
  let outputOffset = 0;
  let visible = options.showTerminal === undefined;
  const update = () =>
    options.context.setInteraction(
      { type: "terminal", id: "terminal", output: transcript, outputOffset },
      (response) =>
        response.type === "terminal"
          ? Effect.try({
              try: () => {
                if (response.size) process.resize(response.size.cols, response.size.rows);
                if (response.data) process.write(response.data);
              },
              catch: () =>
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "respond",
                  detail: "The provider sign-in terminal is no longer available.",
                }),
            })
          : Effect.void,
    );
  if (visible) yield* update();
  if (options.showTerminal) {
    yield* options.showTerminal.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          visible = true;
          return update();
        }),
      ),
      Effect.forkScoped,
    );
  }
  yield* Queue.take(output).pipe(
    Effect.flatMap((data) => {
      outputOffset += data.length;
      transcript = (transcript + data).slice(-MAX_TRANSCRIPT_LENGTH);
      return visible ? update() : Effect.void;
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  const exitCode = yield* Deferred.await(exited);
  const lines = NodeUtil.stripVTControlCharacters(printed)
    .split("\n")
    .map((line) => line.trimEnd())
    // A carriage return inside a line redraws it.
    .map((line) => line.slice(line.lastIndexOf("\r") + 1).trim());
  return {
    exitCode,
    lastLines: lines.filter((line) => line.length > 0).slice(-5),
    // A clipped line can contain only part of a link, with the scheme already cut off.
    lastCompleteLine: (truncated ? lines.slice(1) : lines).findLast((line) => line.length > 0),
  };
});
