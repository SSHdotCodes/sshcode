// @effect-diagnostics nodeBuiltinImport:off -- Exercises the Unix socket, process and filesystem boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import { describe, expect, it as one } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlError from "effect/sql/SqlError";
import { HttpClient, HttpRouter, HttpServerRequest } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import { PlannedRestart } from "../orchestration-v2/PlannedRestart.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { makeChallenges } from "./ControlChallenges.ts";
import * as ControlListener from "./ControlListener.ts";
import * as ControlRoutes from "./ControlRoutes.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";

const it = sideBySide(one);

const temp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3c-" });
  return {
    stateDir,
    runtimeStatePath: path.join(stateDir, "server-runtime.json"),
    controlDir: path.join(stateDir, "control"),
    challengeDir: path.join(stateDir, "control", "ch"),
  };
});

const state = makePersistedServerRuntimeState({
  config: { host: undefined, devUrl: undefined },
  port: 3773,
});

const fixture = Effect.gen(function* () {
  const paths = yield* temp;
  const control = yield* ControlListener.start({ ...paths, desktop: true });
  const runtime = yield* state;
  yield* persistServerRuntimeState({
    path: paths.runtimeStatePath,
    state: { ...runtime, controlSocketPath: control.path },
  });
  return { ...paths, control };
});

const send = (
  socketPath: string,
  method: string,
  path: string,
  authorization?: string,
  body?: unknown,
) =>
  Effect.promise(
    (signal) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
        const request = NodeHttp.request(
          {
            socketPath,
            method,
            path,
            signal,
            headers: { host: "localhost", ...(authorization && { authorization }) },
          },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.once("error", reject);
            response.once("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        request.once("error", reject);
        request.end(body === undefined ? undefined : JSON.stringify(body));
      }),
  );

const challenge = (input: {
  readonly control: { readonly path: string };
  readonly challengeDir: string;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const response = yield* send(input.control.path, "POST", "/control/challenge");
    expect(response.status).toBe(200);
    const { id } = JSON.parse(response.body) as { id: string };
    const file = path.join(input.challengeDir, id);
    const bytes = yield* fs.readFile(file);
    expect(bytes.byteLength).toBe(32);
    expect(response.body.includes(Buffer.from(bytes).toString("base64url"))).toBe(false);
    return { id, file, proof: Buffer.from(bytes).toString("base64url") };
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Unix control listener", () => {
  it.live("keeps the main HTTP listener separate when control starts or fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture;
      const config = yield* ServerConfig.ServerConfig;
      const index = "<!doctype html><title>Main listener</title>";
      yield* fs.writeFileString(path.join(f.stateDir, "index.html"), index);
      const services = yield* Layer.build(
        HttpRouter.serve(ServerHttp.layerStaticAndDevRoute, { disableListenLog: true }).pipe(
          Layer.provideMerge(ServerConfig.layer({ ...config, staticDir: f.stateDir })),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const client = Context.get(services, HttpClient.HttpClient);
      expect((yield* client.post("/control/challenge")).status).toBe(404);
      const { id, proof } = yield* challenge(f);
      const header = { authorization: `T3-Control ${id}.${proof}` };
      expect((yield* client.post("/e2e/enroll", { headers: header })).status).toBe(404);
      const main = yield* client.get("/e2e/status", { headers: header });
      expect(yield* main.text).toBe(index);
      expect((yield* send(f.control.path, "GET", "/e2e/status", header.authorization)).status).toBe(
        200,
      );

      const other = yield* temp;
      yield* fs.writeFileString(other.controlDir, "Occupied by a regular file.");
      const warnings: string[] = [];
      const logger = Logger.make(({ message }) => {
        warnings.push(String(message));
      });
      const refused = yield* ControlListener.startOptional({ ...other, desktop: false }).pipe(
        Effect.provide(Logger.layer([logger])),
      );
      expect(Option.isNone(refused)).toBe(true);
      expect(warnings).toEqual(["Local control listener unavailable (permissions)"]);
      expect(yield* fs.readFileString(other.controlDir)).toBe("Occupied by a regular file.");
      expect(yield* (yield* client.get("/")).text).toBe(index);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-c-main-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("discloses only a Unix address and allows the shared client to discover it", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      expect(f.control.address._tag).toBe("UnixPathAddress");
      expect((yield* Effect.promise(() => NodeFSP.lstat(f.control.path))).mode & 0o777).toBe(0o600);
      expect((yield* Effect.promise(() => NodeFSP.lstat(f.controlDir))).mode & 0o777).toBe(0o700);
      expect((yield* Effect.promise(() => NodeFSP.lstat(f.challengeDir))).mode & 0o777).toBe(0o700);

      const issued = yield* challenge(f);
      expect((yield* Effect.promise(() => NodeFSP.lstat(issued.file))).mode & 0o777).toBe(0o600);
      for (const route of ["/e2e/status", "/e2e/preflight"] as const) {
        const response = yield* ControlClient.request({
          runtimeStatePath: f.runtimeStatePath,
          method: "GET",
          route,
        });
        expect(JSON.parse(response)).toEqual(
          route === "/e2e/status"
            ? { controlChannel: true, e2eAvailable: false }
            : { blockers: [] },
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "rejects missing, wrong, cross-challenge and replayed proofs with a one-second delay",
    () =>
      Effect.gen(function* () {
        const logs: string[] = [];
        const logger = Logger.make(({ message }) => {
          logs.push(String(message));
        });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const f = yield* fixture;
          const first = yield* challenge(f);
          const second = yield* challenge(f);
          const third = yield* challenge(f);
          const wrong = `${third.proof[0] === "A" ? "B" : "A"}${third.proof.slice(1)}`;
          const proof = `T3-Control ${first.id}.${first.proof}`;
          const accepted = yield* send(f.control.path, "GET", "/e2e/status", proof);
          expect(accepted.status).toBe(200);
          expect(yield* fs.exists(first.file)).toBe(false);

          const cross = yield* challenge(f);
          const requests = [
            undefined,
            `T3-Control ${third.id}.${wrong}`,
            `T3-Control ${cross.id}.${second.proof}`,
            proof,
          ];
          const startedAt = yield* Clock.currentTimeMillis;
          const denied = yield* Effect.forEach(
            requests,
            (authorization) => send(f.control.path, "GET", "/e2e/status", authorization),
            { concurrency: "unbounded" },
          );
          expect((yield* Clock.currentTimeMillis) - startedAt).toBeGreaterThanOrEqual(990);
          expect(denied.map(({ status }) => status)).toEqual([401, 401, 401, 401]);
          expect(yield* fs.exists(second.file)).toBe(true);
          expect(yield* fs.exists(third.file)).toBe(false);
          expect(yield* fs.exists(cross.file)).toBe(false);
          const leaked = [first, second, third, cross].some(({ proof }) =>
            logs.some((line) => line.includes(proof)),
          );
          expect(leaked).toBe(false);
        }).pipe(Effect.provide(Logger.layer([logger])));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("allows exactly one of two concurrent requests using one challenge", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const issued = yield* challenge(f);
      const auth = `T3-Control ${issued.id}.${issued.proof}`;
      const request = send(f.control.path, "GET", "/e2e/status", auth);
      const responses = yield* Effect.all([request, request], { concurrency: "unbounded" });
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 401]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("expires a challenge at ten seconds and answers 401", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* temp;
      const challenges = yield* makeChallenges(stateDir);
      const id = yield* challenges.issue;
      const file = path.join(stateDir, id);
      const proof = Buffer.from(yield* fs.readFile(file)).toString("base64url");
      yield* TestClock.adjust("10 seconds");
      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/e2e/status", {
          headers: { authorization: `T3-Control ${id}.${proof}` },
        }),
      );
      const response = yield* ControlRoutes.makeHandler(challenges, true).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        TestClock.withLive,
      );
      expect(response.status).toBe(401);
      expect(yield* fs.exists(file)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("caps a challenge flood at 16 files and evicts the oldest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* fixture;
      const oldest = yield* challenge(f);
      yield* Effect.forEach(
        Array.from({ length: 24 }),
        () => send(f.control.path, "POST", "/control/challenge"),
        { concurrency: "unbounded", discard: true },
      );
      expect(yield* fs.readDirectory(f.challengeDir)).toHaveLength(16);
      expect(yield* fs.exists(oldest.file)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("returns 404 for desktop enroll-key and 501 for headless enroll-key", () =>
    Effect.gen(function* () {
      const desktop = yield* fixture;
      const headlessPaths = yield* temp;
      const control = yield* ControlListener.start({ ...headlessPaths, desktop: false });
      for (const [f, status] of [
        [desktop, 404],
        [{ ...headlessPaths, control }, 501],
      ] as const) {
        const { id, proof } = yield* challenge(f);
        const response = yield* send(
          f.control.path,
          "POST",
          "/e2e/enroll-key",
          `T3-Control ${id}.${proof}`,
        );
        expect(response.status).toBe(status);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  one.live("uses the same fallback after TMPDIR changes and refuses mode 0755", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* temp;
      const deep = path.join(root.stateDir, "é".repeat(48));
      yield* fs.makeDirectory(deep);
      const input = {
        runtimeStatePath: path.join(deep, "server-runtime.json"),
        desktop: false,
        accountHome: root.stateDir,
      };
      const originalTmp = process.env.TMPDIR;
      const first = yield* Effect.scoped(ControlListener.start(input));
      const second = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          process.env.TMPDIR = root.stateDir;
        }),
        () => Effect.scoped(ControlListener.start(input)),
        () =>
          Effect.sync(() => {
            if (originalTmp === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = originalTmp;
          }),
      );
      expect(second.path).toBe(first.path);
      expect(first.path).toMatch(/\/\.t3c\/[a-f0-9]{16}\.sock$/);
      const fallbackDirectory = path.dirname(first.path);
      expect((yield* Effect.promise(() => NodeFSP.lstat(fallbackDirectory))).mode & 0o777).toBe(
        0o700,
      );
      yield* fs.chmod(fallbackDirectory, 0o755);
      const refused = yield* Effect.flip(ControlListener.start(input));
      expect(refused).toMatchObject({ _tag: "ControlListenerError", reason: "permissions" });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a live socket and replaces the dead process's leftover socket", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* temp;
      const socketPath = NodePath.join(f.controlDir, "server.sock");
      yield* fs.makeDirectory(f.controlDir, { mode: 0o700 });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeChildProcess.spawn(
                process.execPath,
                [
                  "-e",
                  'require("node:net").createServer((socket) => socket.end()).listen(process.argv[1], () => console.log("ready"))',
                  socketPath,
                ],
                { stdio: ["ignore", "pipe", "ignore"] },
              ),
            ),
            (child) =>
              Effect.promise(async () => {
                if (child.exitCode === null && child.signalCode === null) {
                  const exited = new Promise<void>((resolve) => {
                    child.once("exit", () => resolve());
                  });
                  child.kill("SIGKILL");
                  await exited;
                }
              }),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                child.stdout?.once("data", () => resolve());
              }),
          );
          const runtime = yield* state;
          yield* persistServerRuntimeState({
            path: f.runtimeStatePath,
            state: { ...runtime, pid: child.pid ?? 0 },
          });
          const refused = yield* Effect.flip(ControlListener.start({ ...f, desktop: false }));
          expect(refused).toMatchObject({ _tag: "ControlListenerError", reason: "occupied" });
          // The socket stays protected even without the discovery record.
          yield* fs.remove(f.runtimeStatePath);
          const noRecord = yield* Effect.flip(ControlListener.start({ ...f, desktop: false }));
          expect(noRecord).toMatchObject({ _tag: "ControlListenerError", reason: "occupied" });
          yield* persistServerRuntimeState({
            path: f.runtimeStatePath,
            state: { ...runtime, pid: child.pid ?? 0 },
          });
        }),
      );
      expect((yield* Effect.promise(() => NodeFSP.lstat(socketPath))).isSocket()).toBe(true);
      const replaced = yield* ControlListener.start({ ...f, desktop: false });
      expect(replaced.path).toBe(socketPath);
      expect((yield* send(replaced.path, "POST", "/control/challenge")).status).toBe(200);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  // Review: after a crash or power loss the record keeps the dead server's pid, and after a
  // reboot that pid often belongs to an unrelated process. ServerOwnership already proves no
  // server owns this state directory, and the socket refuses connections, so it is a leftover.
  // §9.2 row 2: owner tools read the working count here, never from the main listener.
  it.live("answers /local/activity with the working count only after a proof", () =>
    Effect.gen(function* () {
      const paths = yield* temp;
      let asked = 0;
      const control = yield* ControlListener.start({
        ...paths,
        desktop: true,
        localActivity: Effect.sync(() => ++asked),
      });
      const unproven = yield* send(control.path, "GET", "/local/activity");
      expect(unproven.status).toBe(401);
      expect(asked).toBe(0);
      const { id, proof } = yield* challenge({ control, challengeDir: paths.challengeDir });
      const proven = yield* send(
        control.path,
        "GET",
        "/local/activity",
        `T3-Control ${id}.${proof}`,
      );
      expect(proven.status).toBe(200);
      expect(JSON.parse(proven.body)).toEqual({ working: 1 });

      const failingPaths = yield* temp;
      const failing = yield* ControlListener.start({
        ...failingPaths,
        desktop: true,
        localActivity: Effect.fail(
          new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
        ),
      });
      const second = yield* challenge({
        control: failing,
        challengeDir: failingPaths.challengeDir,
      });
      const failed = yield* send(
        failing.path,
        "GET",
        "/local/activity",
        `T3-Control ${second.id}.${second.proof}`,
      );
      expect(failed.status).toBe(500);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("tells an update what a restart would cut only after a proof", () =>
    Effect.gen(function* () {
      const paths = yield* temp;
      const review = { cut: [{ id: "a", name: "Command · Chat", ranSeconds: 5 }], kept: [] };
      const control = yield* ControlListener.start({
        ...paths,
        desktop: true,
        restartReview: Effect.succeed(review),
      });
      expect((yield* send(control.path, "GET", "/local/restart-review")).status).toBe(401);
      const { id, proof } = yield* challenge({ control, challengeDir: paths.challengeDir });
      const proven = yield* send(
        control.path,
        "GET",
        "/local/restart-review",
        `T3-Control ${id}.${proof}`,
      );
      expect(proven.status).toBe(200);
      expect(JSON.parse(proven.body)).toEqual(review);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("tells a command that holds a key about its chat only after a proof", () =>
    Effect.gen(function* () {
      const paths = yield* temp;
      const asked: string[] = [];
      const control = yield* ControlListener.start({
        ...paths,
        desktop: true,
        keyChat: (chatId) =>
          Effect.sync(() => {
            asked.push(chatId);
            return chatId === "thread:private"
              ? ("private" as const)
              : chatId === "thread:linked"
                ? ("ended" as const)
                : ("unknown" as const);
          }),
      });
      const ask = (chatId: unknown, proven = true) =>
        Effect.gen(function* () {
          const { id, proof } = yield* challenge({ control, challengeDir: paths.challengeDir });
          return (yield* send(
            control.path,
            "POST",
            "/local/key-chat",
            proven ? `T3-Control ${id}.${proof}` : undefined,
            { chatId },
          )).status;
        });
      expect(yield* ask("thread:private", false)).toBe(401);
      expect(asked).toEqual([]);
      // Goes on, ends, and no answer: a server that starts cannot tell yet.
      expect(yield* ask("thread:private")).toBe(204);
      expect(yield* ask("thread:linked")).toBe(403);
      expect(yield* ask("thread:starting")).toBe(503);
      expect(yield* ask(7)).toBe(400);
      expect(asked).toEqual(["thread:private", "thread:linked", "thread:starting"]);
      // A build without the check is no answer either.
      const older = yield* temp;
      const plain = yield* ControlListener.start({ ...older, desktop: true });
      const { id, proof } = yield* challenge({ control: plain, challengeDir: older.challengeDir });
      expect(
        (yield* send(plain.path, "POST", "/local/key-chat", `T3-Control ${id}.${proof}`, {
          chatId: "thread:private",
        })).status,
      ).toBe(501);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("hears of a planned restart only after a proof", () =>
    Effect.gen(function* () {
      const paths = yield* temp;
      const planned = { announcedAt: undefined as number | undefined };
      const control = yield* ControlListener.start({ ...paths, desktop: true }).pipe(
        Effect.provideService(PlannedRestart, planned),
      );
      const announce = (authorization?: string) =>
        send(control.path, "POST", "/local/planned-restart", authorization);
      expect((yield* announce()).status).toBe(401);
      expect(planned.announcedAt).toBeUndefined();
      const { id, proof } = yield* challenge({ control, challengeDir: paths.challengeDir });
      expect((yield* announce(`T3-Control ${id}.${proof}`)).status).toBe(204);
      expect(planned.announcedAt).toBeTypeOf("number");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.live("replaces a leftover socket when the stale record's pid was reused", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* temp;
      const socketPath = NodePath.join(f.controlDir, "server.sock");
      yield* fs.makeDirectory(f.controlDir, { mode: 0o700 });
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          'require("node:net").createServer().listen(process.argv[1], () => console.log("ready"))',
          socketPath,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => child.stdout?.once("data", () => resolve())),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.kill("SIGKILL");
          }),
      );
      expect((yield* Effect.promise(() => NodeFSP.lstat(socketPath))).isSocket()).toBe(true);
      const runtime = yield* state;
      // Any live process stands in for the unrelated process that now has the old pid.
      yield* persistServerRuntimeState({
        path: f.runtimeStatePath,
        state: { ...runtime, pid: process.ppid },
      });
      const control = yield* ControlListener.start({ ...f, desktop: false });
      expect((yield* send(control.path, "POST", "/control/challenge")).status).toBe(200);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
