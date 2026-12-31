// @effect-diagnostics nodeBuiltinImport:off -- lstat is needed to reject symlinks, and Node exposes Unix socket probes and the account home.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpMiddleware from "effect/http/HttpMiddleware";

import { guardHttpResponseWriteErrors } from "../httpResponseErrorGuard.ts";
import { makeChallenges } from "./ControlChallenges.ts";
import { makeHandler } from "./ControlRoutes.ts";

const MAX_SOCKET_PATH_BYTES = 100;

class ControlListenerError extends Schema.TaggedError<ControlListenerError>()(
  "ControlListenerError",
  { reason: Schema.Literals(["unsupported", "path", "permissions", "occupied"]) },
) {}

const hasCode = (cause: unknown, code: string) =>
  cause instanceof Error && "code" in cause && cause.code === code;

const statEntry = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      try {
        return await NodeFSP.lstat(path);
      } catch (cause) {
        if (hasCode(cause, "ENOENT")) return undefined;
        throw cause;
      }
    },
    catch: () => new ControlListenerError({ reason: "permissions" }),
  });

const ensurePrivateDirectory = Effect.fnUntraced(function* (directory: string, uid: number) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  );
  const info = yield* statEntry(directory);
  if (!info?.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700) {
    return yield* new ControlListenerError({ reason: "permissions" });
  }
});

const checkParentDirectory = Effect.fnUntraced(function* (directory: string, uid: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(directory);
  if (
    info.type !== "Directory" ||
    Option.getOrUndefined(info.uid) !== uid ||
    (info.mode & 0o022) !== 0
  ) {
    return yield* new ControlListenerError({ reason: "permissions" });
  }
});

// A live socket may predate or outlive its runtime record. Only ECONNREFUSED proves
// a leftover socket has no listener. Unknown errors and timeouts leave it alone.
const socketRefusesConnections = (path: string) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.succeed(false));
    });
    socket.once("error", (cause) => resume(Effect.succeed(hasCode(cause, "ECONNREFUSED"))));
    return Effect.sync(() => socket.destroy()).pipe(Effect.asVoid);
  }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }));

const startScoped = Effect.fnUntraced(function* (input: {
  readonly runtimeStatePath: string;
  readonly desktop: boolean;
  readonly accountHome?: string;
  readonly deviceManagement?: Parameters<typeof makeHandler>[2];
  readonly localActivity?: Parameters<typeof makeHandler>[3];
  readonly localAuth?: Parameters<typeof makeHandler>[4];
  readonly restartReview?: Parameters<typeof makeHandler>[5];
  readonly keyChat?: Parameters<typeof makeHandler>[6];
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = process.getuid?.();
  if (uid === undefined) return yield* new ControlListenerError({ reason: "unsupported" });

  const stateDir = path.dirname(input.runtimeStatePath);
  yield* checkParentDirectory(stateDir, uid);
  const controlDir = path.join(stateDir, "control");
  let socketPath = path.join(controlDir, "server.sock");
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    // userInfo reads the OS account record rather than HOME or TMPDIR.
    const home =
      input.accountHome ??
      (yield* Effect.try({
        try: () => NodeOS.userInfo().homedir,
        catch: () => new ControlListenerError({ reason: "path" }),
      }));
    const crypto = yield* Crypto.Crypto;
    const digest = yield* crypto.digest("SHA-256", new TextEncoder().encode(stateDir));
    socketPath = path.join(
      home,
      ".t3c",
      `${Buffer.from(digest).toString("hex").slice(0, 16)}.sock`,
    );
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
      return yield* new ControlListenerError({ reason: "path" });
    }
    yield* checkParentDirectory(home, uid);
    yield* ensurePrivateDirectory(path.dirname(socketPath), uid);
  }
  yield* ensurePrivateDirectory(controlDir, uid);

  const oldSocket = yield* statEntry(socketPath);
  if (oldSocket !== undefined) {
    // The caller holds ServerOwnership. The Unix probe also protects listeners
    // without a runtime record and permits stale sockets after PID reuse.
    if (
      !oldSocket.isSocket() ||
      oldSocket.uid !== uid ||
      !(yield* socketRefusesConnections(socketPath))
    ) {
      return yield* new ControlListenerError({ reason: "occupied" });
    }
    yield* fs.remove(socketPath);
  }

  const server = yield* NodeHttpServer.make(
    () =>
      guardHttpResponseWriteErrors(
        NodeHttp.createServer({
          maxHeaderSize: 8_192,
          headersTimeout: 5_000,
          requestTimeout: 10_000,
          keepAliveTimeout: 1_000,
        }),
      ),
    { path: socketPath, gracefulShutdownTimeout: "1 second" },
  );
  yield* fs.chmod(socketPath, 0o600);
  const challengeDir = path.join(controlDir, "ch");
  yield* ensurePrivateDirectory(challengeDir, uid);
  const challenges = yield* makeChallenges(challengeDir);
  yield* server
    .serve(
      makeHandler(
        challenges,
        input.desktop,
        input.deviceManagement,
        input.localActivity,
        input.localAuth,
        input.restartReview,
        input.keyChat,
      ),
    )
    .pipe(Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true));
  return { path: socketPath, address: server.address };
});

// A partial acquisition closes immediately without taking down the main server.
export const start = Effect.fnUntraced(function* (input: Parameters<typeof startScoped>[0]) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  return yield* startScoped(input).pipe(
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)).pipe(Effect.ignoreCause)),
  );
});

export const startOptional = (input: Parameters<typeof start>[0]) =>
  start(input).pipe(
    Effect.asSome,
    Effect.catchCause((cause) => {
      const error = Option.getOrUndefined(Cause.findErrorOption(cause));
      const reason =
        error?._tag === "ControlListenerError"
          ? error.reason
          : error?._tag === "ServeError"
            ? "bind"
            : error?._tag === "PlatformError"
              ? error.reason._tag
              : "unexpected-error";
      return Effect.logWarning(`Local control listener unavailable (${reason})`).pipe(
        Effect.as(Option.none()),
      );
    }),
  );
