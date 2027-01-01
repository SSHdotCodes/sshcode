// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - special files and swaps need the native calls, a real download a plain client.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { FILE_SAVE_FAILURE_MESSAGES, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as OwnerKeys from "../auth/TrustedOwnerKeys.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { layerAssetRoute } from "../http.ts";
import { browserApiCorsAllowedHeaders, browserApiCorsExposedHeaders } from "../httpCors.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as QuickFiles from "../process/QuickFiles.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as GitHubCredentials from "@t3tools/source-control-github/server/GitHubCredentials";
import { issueAssetUrl } from "./AssetAccess.ts";
import { FILE_SAVE_TICKET_TTL_MS } from "./FileSave.ts";
import * as NativeAppIconResolver from "./NativeAppIconResolver.ts";

const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-file-save-test-",
});
const layerTest = Layer.mergeAll(
  NodeHttpPlatform.layer,
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(NativeAppIconResolver.NativeAppIconResolver)({}),
  Layer.mock(GitHubCredentials.GitHubCredentials)({}),
  layerConfig,
  WorkspacePaths.layer,
  ServerSecretStore.layer.pipe(Layer.provide(layerConfig)),
).pipe(Layer.provideMerge(NodeServices.layer));

const save = (path: string) => ({
  resource: {
    _tag: "media-file" as const,
    threadId: ThreadId.make("thread-1"),
    path,
    save: true as const,
  },
  ownerSaves: true,
});

const folder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  // The system's temp folder may itself be a link; tickets name real paths.
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-save-" }));
});

/** Asks the real asset route for `relativeUrl`. */
const makeGet = Effect.gen(function* () {
  const services = yield* Effect.context<Layer.Success<typeof layerTest>>();
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        layerAssetRoute.pipe(
          Layer.provideMerge(Layer.succeedContext(services)),
          Layer.provideMerge(Layer.mock(HttpClient.HttpClient)({} as never)),
        ),
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  return (relativeUrl: string, init?: RequestInit) =>
    Effect.promise(() => handler(new Request(new URL(relativeUrl, "http://localhost"), init)));
});

const refusal = (path: string) =>
  issueAssetUrl(save(path)).pipe(
    Effect.flip,
    Effect.map((error) => (error._tag === "AssetFileSaveError" ? error.reason : error._tag)),
  );

describe("FileSave", () => {
  it.effect("downloads the project archive itself, including a partial build", () =>
    Effect.gen(function* () {
      const root = yield* folder;
      const get = yield* makeGet;
      const archive = Buffer.concat([
        Buffer.from(new Uint32Array([4, 20, 16, 12]).buffer),
        Buffer.from('{"files":{}}'),
      ]);
      const file = `${root}/app.asar`;
      for (const bytes of [archive.subarray(0, 5), archive]) {
        NodeFS.writeFileSync(`${root}/build`, bytes);
        NodeFS.renameSync(`${root}/build`, file);
        const { relativeUrl } = yield* issueAssetUrl(save(file));
        const response = yield* get(relativeUrl);
        expect(response.status).toBe(200);
        expect(Buffer.from(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(bytes);
      }
    }).pipe(Effect.provide(QuickFiles.layerFileSystem.pipe(Layer.provideMerge(layerTest)))),
  );

  it.effect("hands out any kind of file as a plain download, never as something to show", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* folder;
      const get = yield* makeGet;
      for (const name of [
        "sales.xlsx",
        "backup",
        "app.apk",
        "page.html",
        "drawing.svg",
        "code.js",
        "report.pdf",
        "picture.png",
        "clip.mp4",
      ]) {
        const bytes = Uint8Array.from([0x50, 0x4b, 0, 1, 2, 255]);
        yield* fs.writeFile(path.join(root, name), bytes);
        const { relativeUrl } = yield* issueAssetUrl(save(path.join(root, name)));
        const response = yield* get(relativeUrl);
        expect(response.status, name).toBe(200);
        expect(Object.fromEntries(response.headers), name).toMatchObject({
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${name}"`,
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "cache-control": "private, no-store, no-transform",
          "content-length": "6",
        });
        expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(bytes);
      }
      yield* fs.writeFile(path.join(root, "empty"), new Uint8Array());
      const empty = yield* get((yield* issueAssetUrl(save(path.join(root, "empty")))).relativeUrl);
      expect([empty.status, empty.headers.get("content-length")]).toEqual([200, "0"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps a hostile file name from breaking the header or hiding its ending",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* folder;
        const get = yield* makeGet;
        for (const [name, disposition] of [
          ['a"\r\nSet-Cookie: x=1\\.zip', 'attachment; filename="a___Set-Cookie_ x=1_.zip"'],
          ["invoice\u202excslx.exe", 'attachment; filename="invoice_xcslx.exe"'],
          [
            "日本 😀.docx",
            `attachment; filename="__ __.docx"; filename*=UTF-8''${encodeURIComponent("日本 😀.docx")}`,
          ],
        ] as const) {
          yield* fs.writeFileString(`${root}/${name}`, "x");
          const { relativeUrl } = yield* issueAssetUrl(save(`${root}/${name}`));
          const response = yield* get(relativeUrl);
          expect(response.headers.get("content-disposition")).toBe(disposition);
          expect(response.headers.has("set-cookie")).toBe(false);
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("makes no ticket unless the caller checked that the owner asks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = `${yield* folder}/report.pdf`;
      yield* fs.writeFileString(file, "x");
      const { resource } = save(file);
      const error = yield* issueAssetUrl({ resource }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "AssetFileSaveError", reason: "not_owner" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "answers at once for a folder, a pipe, a socket, a device and a file that is gone",
    () =>
      Effect.gen(function* () {
        const root = yield* folder;
        NodeChildProcess.execFileSync("mkfifo", [`${root}/pipe`]);
        // A socket's path has to be short.
        const short = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/fs-`);
        const socket = NodeNet.createServer();
        yield* Effect.acquireRelease(
          Effect.promise(
            () => new Promise<void>((resolve) => socket.listen(`${short}/s`, resolve)),
          ),
          () =>
            Effect.promise(async () => {
              await new Promise((resolve) => socket.close(resolve));
              NodeFS.rmSync(short, { recursive: true, force: true });
            }),
        );
        expect(yield* refusal(root)).toBe("not_a_file");
        expect(yield* refusal(`${root}/pipe`)).toBe("not_a_file");
        expect(yield* refusal(`${short}/s`)).toBe("not_a_file");
        expect(yield* refusal("/dev/zero")).toBe("not_a_file");
        expect(yield* refusal(`${root}/gone.xlsx`)).toBe("missing");
        expect(yield* refusal(`${root}/pipe/inside`)).toBe("missing");
      }).pipe(Effect.provide(layerTest)),
    10_000,
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "refuses /proc and /sys virtual files instead of saving empty or broken copies",
    () =>
      Effect.gen(function* () {
        expect(yield* refusal("/proc/version")).toBe("not_a_file");
        expect(yield* refusal("/proc/self/environ")).toBe("not_a_file");
        expect(yield* refusal("/proc/self/mem")).toBe("not_a_file");
        if (NodeFS.existsSync("/sys/class/net/lo/mtu")) {
          expect(yield* refusal("/sys/class/net/lo/mtu")).toBe("not_a_file");
        }
      }).pipe(Effect.provide(layerTest)),
    10_000,
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "says that a file may not be read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = `${yield* folder}/private.xlsx`;
        const get = yield* makeGet;
        yield* fs.writeFileString(file, "x");
        const { relativeUrl } = yield* issueAssetUrl(save(file));
        yield* fs.chmod(file, 0o000);
        expect(yield* refusal(file)).toBe("no_permission");
        const response = yield* get(relativeUrl);
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.text())).toBe(
          FILE_SAVE_FAILURE_MESSAGES.no_permission,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "attack: a ticket leads to its own file only, however the path is changed afterwards",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* folder;
        const get = yield* makeGet;
        const file = `${root}/report.xlsx`;
        const secret = `${root}/secret.key`;
        yield* fs.writeFileString(secret, "secret");
        yield* fs.writeFileString(file, "first");
        const { relativeUrl } = yield* issueAssetUrl(save(file));
        const ticket = relativeUrl.slice(0, relativeUrl.lastIndexOf("/"));
        for (const other of ["secret.key", "report.xlsx", "..%2Fsecret.key", "download%2F..", ""]) {
          expect((yield* get(`${ticket}/${other}`)).status, other).toBe(404);
        }
        expect((yield* get(relativeUrl)).status).toBe(200);
        // Once spent, the same ticket cannot be redeemed again.
        expect((yield* get(relativeUrl)).status).toBe(404);

        // Fresh tickets minted before each swap detect every path/file replacement.
        const forRename = yield* issueAssetUrl(save(file));
        const forRemove = yield* issueAssetUrl(save(file));
        const forSymlink = yield* issueAssetUrl(save(file));
        const forDir = yield* issueAssetUrl(save(file));

        // Another file moved into its place.
        yield* fs.writeFileString(`${root}/next`, "second");
        yield* fs.rename(`${root}/next`, file);
        expect((yield* get(forRename.relativeUrl)).status).toBe(409);
        // A link put into its place, and one put in place of its folder.
        yield* fs.remove(file);
        expect((yield* get(forRemove.relativeUrl)).status).toBe(404);
        yield* fs.symlink(secret, file);
        const swapped = yield* get(forSymlink.relativeUrl);
        expect(swapped.status).toBe(409);
        expect(yield* Effect.promise(() => swapped.text())).not.toContain("secret");
        yield* fs.remove(file);
        yield* fs.makeDirectory(file);
        expect((yield* get(forDir.relativeUrl)).status).toBe(409);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "saves the file behind a link under the name that was clicked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* folder;
        const get = yield* makeGet;
        yield* fs.writeFileString(`${root}/build-41.zip`, "zip");
        yield* fs.symlink(`${root}/build-41.zip`, `${root}/latest.zip`);
        const response = yield* get((yield* issueAssetUrl(save(`${root}/latest.zip`))).relativeUrl);
        expect(response.headers.get("content-disposition")).toContain('"latest.zip"');
        expect(yield* Effect.promise(() => response.text())).toBe("zip");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends a ticket after two minutes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = `${yield* folder}/report.xlsx`;
      const get = yield* makeGet;
      yield* fs.writeFileString(file, "x");
      const { relativeUrl, expiresAt } = yield* issueAssetUrl(save(file));
      expect(expiresAt).toBe(FILE_SAVE_TICKET_TTL_MS);
      yield* TestClock.adjust("121 seconds");
      expect((yield* get(relativeUrl)).status).toBe(404);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("continues a download from where it broke off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = `${yield* folder}/report.xlsx`;
      const get = yield* makeGet;
      yield* fs.writeFileString(file, "0123456789");
      const { relativeUrl, fileRevision } = yield* issueAssetUrl(save(file));
      const rest = yield* get(relativeUrl, { headers: { range: "bytes=4-" } });
      expect([rest.status, rest.headers.get("content-range")]).toEqual([206, "bytes 4-9/10"]);
      expect(rest.headers.get("content-length")).toBe("6");
      expect(yield* Effect.promise(() => rest.text())).toBe("456789");
      const beyond = yield* issueAssetUrl(save(file));
      expect((yield* get(beyond.relativeUrl, { headers: { range: "bytes=10-" } })).status).toBe(
        416,
      );
      // Whoever goes on can tell by the revision that it is still the same content.
      expect((yield* issueAssetUrl(save(file))).fileRevision).toBe(fileRevision);
      yield* fs.writeFileString(file, "9876543210");
      expect((yield* issueAssetUrl(save(file))).fileRevision).not.toBe(fileRevision);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a ranged resume if the file was rewritten in place after signing", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/report.xlsx`;
      const get = yield* makeGet;
      NodeFS.writeFileSync(file, "0123456789");
      NodeFS.utimesSync(file, 1, 1);
      const { relativeUrl } = yield* issueAssetUrl(save(file));
      // Same size, same inode, rewritten in place between sign() and GET Range.
      const fd = NodeFS.openSync(file, "r+");
      NodeFS.writeSync(fd, "ABCDEFGHIJ", 0);
      NodeFS.closeSync(fd);
      const resumed = yield* get(relativeUrl, { headers: { range: "bytes=4-" } });
      expect(resumed.status).toBe(409);
      expect(yield* Effect.promise(() => resumed.text())).toBe(FILE_SAVE_FAILURE_MESSAGES.changed);
    }).pipe(Effect.provide(layerTest)),
  );

  it("allows Range requests and exposes Content-Length/Content-Range across browser origins", () => {
    expect(browserApiCorsAllowedHeaders).toContain("range");
    expect(browserApiCorsExposedHeaders).toContain("content-length");
    expect(browserApiCorsExposedHeaders).toContain("content-range");
  });

  it.live(
    "attack: binds plaintext file-save tickets to the minting session and refuses other devices, revoked sessions, removed owner phones, and malformed tokens",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const authLayer = EnvironmentAuth.layer.pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provideMerge(layerTest),
          );
          yield* Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* folder;
            const file = path.join(root, "secret.xlsx");
            yield* fs.writeFileString(file, "top-secret-bytes");

            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const owner = yield* auth.issueSession({ subject: "owner-a" });
            const other = yield* auth.issueSession({ subject: "device-b" });

            const services = yield* Effect.context<Layer.Success<typeof authLayer>>();
            const { handler } = yield* Effect.acquireRelease(
              Effect.sync(() =>
                HttpRouter.toWebHandler(
                  layerAssetRoute.pipe(
                    Layer.provideMerge(Layer.succeedContext(services)),
                    Layer.provideMerge(Layer.mock(HttpClient.HttpClient)({} as never)),
                  ),
                ),
              ),
              ({ dispose }) => Effect.promise(dispose),
            );
            const get = (relativeUrl: string, headers?: Record<string, string>) =>
              Effect.promise(() =>
                handler(
                  new Request(
                    new URL(relativeUrl, "http://localhost"),
                    headers ? { headers } : undefined,
                  ),
                ),
              );

            const ticket = yield* issueAssetUrl({
              ...save(file),
              ownerSession: { sessionId: owner.sessionId, subject: owner.subject },
            });

            // 1. Unauthenticated caller, another device/session, and malformed tokens are refused
            // without spending the owner's ticket.
            expect((yield* get(ticket.relativeUrl)).status).toBe(404);
            expect(
              (yield* get(ticket.relativeUrl, { authorization: `Bearer ${other.token}` })).status,
            ).toBe(404);
            const parts = ticket.relativeUrl.split("/");
            parts[3] = `${parts[3]}.extra`;
            expect(
              (yield* get(parts.join("/"), { authorization: `Bearer ${owner.token}` })).status,
            ).toBe(404);

            // 2. Owner's own session succeeds once, and replay of the same ticket is refused.
            const own = yield* get(ticket.relativeUrl, {
              authorization: `Bearer ${owner.token}`,
            });
            expect(own.status).toBe(200);
            expect(yield* Effect.promise(() => own.text())).toBe("top-secret-bytes");
            expect(
              (yield* get(ticket.relativeUrl, { authorization: `Bearer ${owner.token}` })).status,
            ).toBe(404);

            // 3. An unbound ticket (missing sessionId) is refused when EnvironmentAuth is active.
            const unbound = yield* issueAssetUrl(save(file));
            expect(
              (yield* get(unbound.relativeUrl, { authorization: `Bearer ${owner.token}` })).status,
            ).toBe(404);

            // 4. Revoking the owner's session immediately invalidates an unspent ticket.
            const forRevoke = yield* issueAssetUrl({
              ...save(file),
              ownerSession: { sessionId: owner.sessionId, subject: owner.subject },
            });
            yield* auth.revokeSession(owner.sessionId);
            expect(
              (yield* get(forRevoke.relativeUrl, { authorization: `Bearer ${owner.token}` }))
                .status,
            ).toBe(404);

            // 5. Removing a trusted owner phone key immediately invalidates an unspent ticket.
            yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));
            OwnerKeys.loadTrustedOwnerKeys(path.join(root, "trusted-owner-keys.json"));
            const phoneThumbprint = "trusted-owner-phone-thumbprint-1234567890";
            const { code } = OwnerKeys.startOwnerPhonePairing();
            expect(
              OwnerKeys.claimOwnerPhonePairing(
                phoneThumbprint,
                OwnerKeys.ownerPhonePairingProof(code, phoneThumbprint),
              ),
            ).toBe("trusted");
            const phoneSession = yield* auth.issueSession({ subject: "owner-phone" });
            const phoneTicket1 = yield* issueAssetUrl({
              ...save(file),
              ownerSession: {
                sessionId: phoneSession.sessionId,
                subject: phoneSession.subject,
                proofKeyThumbprint: phoneThumbprint,
              },
            });
            const phoneTicket2 = yield* issueAssetUrl({
              ...save(file),
              ownerSession: {
                sessionId: phoneSession.sessionId,
                subject: phoneSession.subject,
                proofKeyThumbprint: phoneThumbprint,
              },
            });
            expect(
              (yield* get(phoneTicket1.relativeUrl, {
                authorization: `Bearer ${phoneSession.token}`,
              })).status,
            ).toBe(200);
            OwnerKeys.removeOwnerKey(phoneThumbprint);
            expect(
              (yield* get(phoneTicket2.relativeUrl, {
                authorization: `Bearer ${phoneSession.token}`,
              })).status,
            ).toBe(404);
          }).pipe(Effect.provide(authLayer));
        }),
      ),
  );

  it.live(
    "streams byte-identically on a real authenticated HTTP socket and stops if the session is revoked mid-save",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const authLayer = EnvironmentAuth.layer.pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provideMerge(layerTest),
          );
          yield* Effect.gen(function* () {
            const file = `${yield* folder}/numbers-auth.bin`;
            const contents = new Uint8Array(
              new Uint32Array(2_000_003).map((_, index) => index).buffer,
            );
            NodeFS.writeFileSync(file, contents);
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const owner = yield* auth.issueSession({ subject: "owner-stream" });
            const ticket = yield* issueAssetUrl({
              ...save(file),
              ownerSession: { sessionId: owner.sessionId, subject: owner.subject },
            });
            const services = yield* Effect.context<Layer.Success<typeof authLayer>>();
            const server = Context.get(
              yield* Layer.build(
                HttpRouter.serve(layerAssetRoute, {
                  disableLogger: true,
                  disableListenLog: true,
                }).pipe(
                  Layer.provideMerge(Layer.succeedContext(services)),
                  Layer.provide(Layer.mock(HttpClient.HttpClient)({} as never)),
                  Layer.provideMerge(
                    NodeHttpServer.layer(() => NodeHttp.createServer(), {
                      port: 0,
                      host: "127.0.0.1",
                    }),
                  ),
                ),
              ),
              HttpServer.HttpServer,
            );
            const origin = HttpServer.formatAddress(server.address);
            const downloaded = yield* Effect.promise(async () => {
              const res = await fetch(origin + ticket.relativeUrl, {
                headers: { authorization: `Bearer ${owner.token}` },
              });
              expect(res.status).toBe(200);
              return Buffer.from(await res.arrayBuffer());
            });
            expect(downloaded.equals(contents)).toBe(true);

            // Revoke the session mid-stream -> transfer breaks before completing.
            const big = `${yield* folder}/revoke-mid.bin`;
            NodeFS.writeFileSync(big, "x");
            NodeFS.truncateSync(big, 64 * 1024 * 1024);
            const bigTicket = yield* issueAssetUrl({
              ...save(big),
              ownerSession: { sessionId: owner.sessionId, subject: owner.subject },
            });
            const started = yield* Deferred.make<void>();
            const revoked = yield* Deferred.make<void>();
            yield* Effect.forkScoped(
              Deferred.await(started).pipe(
                Effect.andThen(auth.revokeSession(owner.sessionId)),
                Effect.andThen(Deferred.succeed(revoked, undefined)),
              ),
            );
            const revokeOutcome = yield* Effect.promise(async () => {
              const res = await fetch(origin + bigTicket.relativeUrl, {
                headers: { authorization: `Bearer ${owner.token}` },
              });
              expect(res.status).toBe(200);
              const reader = res.body!.getReader();
              let got = (await reader.read()).value?.byteLength ?? 0;
              Deferred.doneUnsafe(started, Effect.void);
              try {
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) return { ended: "whole" as const, got };
                  got += value.byteLength;
                }
              } catch {
                return { ended: "broken" as const, got };
              }
            });
            yield* Deferred.await(revoked);
            expect(revokeOutcome.ended).toBe("broken");
            expect(revokeOutcome.got).toBeLessThan(64 * 1024 * 1024);
          }).pipe(Effect.provide(authLayer));
        }),
      ),
    30_000,
  );

  /** The real asset route on a socket of its own. */
  const serveOnSocket = Effect.gen(function* () {
    const server = Context.get(
      yield* Layer.build(
        HttpRouter.serve(layerAssetRoute, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provide(Layer.mock(HttpClient.HttpClient)({} as never)),
          Layer.provideMerge(
            NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
          ),
        ),
      ),
      HttpServer.HttpServer,
    );
    return HttpServer.formatAddress(server.address);
  });

  /** Starts a download over a real socket, runs `change` early in it, and reads to its end. */
  const downloadWhile = (change: (file: string) => void) =>
    Effect.gen(function* () {
      const file = `${yield* folder}/big.sqlite`;
      const size = 64 * 1024 * 1024;
      NodeFS.writeFileSync(file, "x");
      NodeFS.truncateSync(file, size);
      NodeFS.utimesSync(file, 1, 1);
      const { relativeUrl } = yield* issueAssetUrl(save(file));
      const origin = yield* serveOnSocket;
      return yield* Effect.promise(async () => {
        const response = await fetch(origin + relativeUrl);
        const reader = response.body!.getReader();
        let received = (await reader.read()).value?.byteLength ?? 0;
        change(file);
        const startedAt = performance.now();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return { ended: "whole" as const, received, size, ms: 0 };
            received += value.byteLength;
          }
        } catch {
          return { ended: "broken" as const, received, size, ms: performance.now() - startedAt };
        }
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped);

  it.live("sends every byte in its place, also to a reader slower than the disk", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/numbers.bin`;
      // No two places in it hold the same number. The last piece is a short one.
      const contents = new Uint8Array(new Uint32Array(5_000_003).map((_, index) => index).buffer);
      NodeFS.writeFileSync(file, contents);
      const { relativeUrl } = yield* issueAssetUrl(save(file));
      const origin = yield* serveOnSocket;
      const received = yield* Effect.promise(async () => {
        const pieces: Uint8Array[] = [];
        for await (const piece of (await fetch(origin + relativeUrl)).body!) {
          pieces.push(piece);
          await new Promise((resolve) => setImmediate(resolve));
        }
        return Buffer.concat(pieces);
      });
      expect(received.equals(contents)).toBe(true);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "breaks the connection at once when the file is cut short or rewritten on the way",
    () =>
      Effect.gen(function* () {
        const cut = yield* downloadWhile((file) => NodeFS.truncateSync(file, 100_000));
        expect(cut.ended).toBe("broken");
        // A kept-alive connection would have held the reader for seconds.
        expect(cut.ms).toBeLessThan(4_000);
        const rewritten = yield* downloadWhile((file) => {
          const handle = NodeFS.openSync(file, "r+");
          NodeFS.writeSync(handle, "new", 40 * 1024 * 1024);
          NodeFS.closeSync(handle);
        });
        expect(rewritten.ended).toBe("broken");
      }),
    30_000,
  );

  it.live(
    "finishes a file that is deleted or only grows on the way",
    () =>
      Effect.gen(function* () {
        const deleted = yield* downloadWhile((file) => NodeFS.rmSync(file));
        expect(deleted).toMatchObject({ ended: "whole", received: deleted.size });
        const grown = yield* downloadWhile((file) => NodeFS.appendFileSync(file, "more"));
        expect(grown).toMatchObject({ ended: "whole", received: grown.size });
      }),
    30_000,
  );
});
