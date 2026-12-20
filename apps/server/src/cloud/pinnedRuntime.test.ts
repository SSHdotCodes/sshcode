// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate ephemeral Ed25519 fixtures using Node’s signing API.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  type PinnedRuntimeProgress,
} from "./pinnedRuntime.ts";

// Every install fetches the release archive, verifies it against both
// SHA256SUMS and an independent publisher digest or signature, and unpacks it
// with tar. The fake client serves release assets and GitHub tag metadata; the
// fake runner stands in for tar and drops the executable where extraction would.
const version = "1.2.3";
const archiveName = `t3-${version}-linux-x64.tar.gz`;
const metadataUrl = `https://api.github.com/repos/SSHdotCodes/sshcode/releases/tags/v${version}`;
const archiveBytes = new TextEncoder().encode("not really a tarball");
const archiveHex = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );
const validChecksums = archiveHex(archiveBytes).pipe(
  Effect.map((hex) => `${hex}  ${archiveName}\n`),
);
const validMetadataJson = (checksums: string, expectedHex?: string) =>
  Effect.gen(function* () {
    const digest = expectedHex ?? (yield* archiveHex(archiveBytes));
    const sumsDigest = yield* archiveHex(new TextEncoder().encode(checksums));
    return JSON.stringify({
      tag_name: `v${version}`,
      draft: false,
      assets: [
        { name: archiveName, digest: `sha256:${digest}` },
        { name: "SHA256SUMS", digest: `sha256:${sumsDigest}` },
      ],
    });
  });
const releaseHttpClient = (
  checksums: string,
  requests: string[] = [],
  options?: {
    readonly metadataBody?: string;
    readonly metadataStatus?: number;
    readonly redirects?: ReadonlyArray<string | undefined>;
    readonly signatureBytes?: Uint8Array;
    readonly signatureStatus?: number;
    readonly archiveBody?: Uint8Array;
  },
) =>
  HttpClient.make((request, _url, _signal, fiber) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (options?.redirects !== undefined) {
        (options.redirects as Array<string | undefined>).push(
          Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
        );
      }
      if (request.url === metadataUrl) {
        const body = options?.metadataBody ?? (yield* validMetadataJson(checksums));
        return HttpClientResponse.fromWeb(
          request,
          new Response(body, { status: options?.metadataStatus ?? 200 }),
        );
      }
      if (request.url.endsWith("/SHA256SUMS.sig")) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(options?.signatureBytes ? Buffer.from(options.signatureBytes) : "", {
            status: options?.signatureStatus ?? (options?.signatureBytes ? 200 : 404),
          }),
        );
      }
      const body = request.url.endsWith("/SHA256SUMS")
        ? checksums
        : Buffer.from(options?.archiveBody ?? archiveBytes);
      return HttpClientResponse.fromWeb(request, new Response(body));
    }),
  );
const extractingRunner = (fs: FileSystem.FileSystem, path: Path.Path, commands: string[] = []) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs
          .writeFileString(path.join(stagingDir, "sshcode"), "#!/bin/sh\n")
          .pipe(Effect.orDie);
        return {
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

it.layer(NodeServices.layer)("ensurePinnedRuntimeInstalled", (it) => {
  it.effect("installs the verified release archive as the runtime executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-" });
      const requests: string[] = [];
      const redirects: Array<string | undefined> = [];
      const commands: string[] = [];
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests, { redirects }),
        releaseBaseUrl: "https://releases.example/download",
        runner: extractingRunner(fs, path, commands),
        validate: (staging) =>
          fs.exists(staging.entryPath).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.die("missing runtime"))),
            Effect.orDie,
          ),
      });
      assert.equal(paths.entryPath, path.join(paths.versionDir, "sshcode"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [
        `https://releases.example/download/v${version}/SHA256SUMS`,
        metadataUrl,
        `https://releases.example/download/v${version}/${archiveName}`,
      ]);
      assert.deepEqual(redirects, ["manual", "manual", "manual"]);
      assert.deepEqual(commands, ["tar"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.isFalse(yield* fs.exists(path.join(paths.versionDir, "t3-runtime-archive")));
    }),
  );

  it.effect.each([true, false])(
    "reports bytes before completion, then verifies and extracts (known size: %s)",
    (knownSize) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-progress-" });
        const firstChunk = yield* Deferred.make<void>();
        let archiveController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const checksums = yield* validChecksums;
        const metadata = yield* validMetadataJson(checksums);
        const progress: PinnedRuntimeProgress[] = [];
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              request.url === metadataUrl
                ? new Response(metadata)
                : request.url.endsWith("/SHA256SUMS")
                  ? new Response(checksums)
                  : new Response(
                      new ReadableStream({
                        start(controller) {
                          archiveController = controller;
                          controller.enqueue(archiveBytes.slice(0, 4));
                        },
                      }),
                      {
                        headers: knownSize ? { "content-length": String(archiveBytes.length) } : {},
                      },
                    ),
            ),
          ),
        );
        const install = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: client,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
          onProgress: (event) => {
            progress.push(event);
            if (event.stage === "download" && event.received === 4) {
              Deferred.doneUnsafe(firstChunk, Effect.void);
            }
          },
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(firstChunk);
        assert.deepEqual(progress.at(-1), {
          stage: "download",
          received: 4,
          total: knownSize ? archiveBytes.length : undefined,
        });
        assert.isFalse(progress.some((event) => event.stage === "extract"));
        assert.isDefined(archiveController);
        archiveController!.enqueue(archiveBytes.slice(4));
        archiveController!.close();
        const installed = yield* Fiber.join(install);
        assert.deepEqual(progress.slice(-4), [
          { stage: "download", received: archiveBytes.length, total: archiveBytes.length },
          { stage: "verify" },
          { stage: "extract" },
          { stage: "validate" },
        ]);
        assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      }),
  );

  it.effect("cleans up an interrupted download without reporting verification or extraction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-progress-failed-" });
      const checksums = yield* validChecksums;
      const metadata = yield* validMetadataJson(checksums);
      const progress: PinnedRuntimeProgress[] = [];
      let cancelled = false;
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url === metadataUrl
              ? new Response(metadata)
              : request.url.endsWith("/SHA256SUMS")
                ? new Response(checksums)
                : new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.enqueue(archiveBytes.slice(0, 4));
                      },
                      cancel() {
                        cancelled = true;
                      },
                    }),
                  ),
          ),
        ),
      );
      const firstChunk = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: client,
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate an interrupted archive"),
        onProgress: (event) => {
          progress.push(event);
          if (event.stage === "download" && event.received === 4)
            Deferred.doneUnsafe(firstChunk, Effect.void);
        },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstChunk);
      yield* Fiber.interrupt(install);
      assert.deepEqual(progress.at(-1), { stage: "download", received: 4, total: undefined });
      assert.isTrue(progress.every((event) => event.stage === "download"));
      assert.isTrue(cancelled);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-bad-" });
      const commands: string[] = [];
      const badHex = "0".repeat(64);
      const badChecksums = `${badHex}  ${archiveName}\n`;
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(badChecksums, [], {
          metadataBody: yield* validMetadataJson(badChecksums, badHex),
        }),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate an unverified archive"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, "verifying the sshcode release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      let validatedDirectory = "";

      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: (staging) =>
          Effect.gen(function* () {
            validatedDirectory = staging.versionDir;
            assert.isFalse(yield* fs.exists(finalPaths.versionDir));
            assert.isTrue(yield* fs.exists(staging.entryPath));
          }).pipe(Effect.orDie),
      });

      assert.notEqual(validatedDirectory, finalPaths.versionDir);
      assert.deepEqual(installed, finalPaths);
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
      assert.equal(yield* fs.readFileString(finalPaths.sentinelPath), `${version}\n`);
    }),
  );

  it.effect("removes staging and leaves no final runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () =>
          Effect.fail(new PinnedRuntimeInstallError({ step: "validating the staged runtime" })),
      }).pipe(Effect.flip);

      assert.isFalse(yield* fs.exists(finalPaths.versionDir));
      assert.deepEqual(
        (yield* fs.readDirectory(path.dirname(finalPaths.versionDir))).filter((entry) =>
          entry.startsWith(".staging-"),
        ),
        [],
      );
    }),
  );

  it.effect("replaces an incomplete pinned runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(finalPaths.versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(finalPaths.versionDir, "partial"), "incomplete\n");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.isFalse(yield* fs.exists(path.join(finalPaths.versionDir, "partial")));
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(finalPaths.entryPath), { recursive: true });
      yield* fs.writeFileString(finalPaths.entryPath, "broken\n");
      yield* fs.writeFileString(finalPaths.sentinelPath, `${version}\n`);

      let validations = 0;
      const requests: string[] = [];
      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        runner: extractingRunner(fs, path),
        validate: (paths) =>
          Effect.gen(function* () {
            validations += 1;
            const source = yield* fs.readFileString(paths.entryPath).pipe(Effect.orDie);
            if (source === "broken\n") {
              return yield* new PinnedRuntimeInstallError({ step: "validating the runtime" });
            }
          }),
      }).pipe(Effect.flip);

      assert.equal(validations, 1);
      assert.deepEqual(requests, []);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "broken\n");
    }),
  );

  it.effect("removes staging when installation is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-interrupt-" });
      const started = yield* Deferred.make<void>();
      const runner = ProcessRunner.ProcessRunner.of({
        run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner,
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);

      yield* Deferred.await(started);
      yield* Fiber.interrupt(install);
      const versionsDir = path.join(baseDir, "runtime", "versions");
      assert.deepEqual(yield* fs.readDirectory(versionsDir), []);
    }),
  );

  it.effect(
    "fails closed for unsafe release base URLs and invalid versions before any network call",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-unsafe-origin-" });
        const requests: string[] = [];
        const commands: string[] = [];

        for (const unsafeUrl of [
          "http://releases.example/download",
          "http://127.0.0.1:8080/download",
          "file:///tmp/mirror",
          "https://user:pass@releases.example/download",
          "https://releases.example/download?token=1",
          "https://releases.example/download#frag",
          "https://releases.example/download/../other",
        ]) {
          const error = yield* ensurePinnedRuntimeInstalled({
            baseDir,
            version,
            fs,
            path,
            platform: "linux",
            arch: "x64",
            httpClient: releaseHttpClient(yield* validChecksums, requests),
            releaseBaseUrl: unsafeUrl,
            runner: extractingRunner(fs, path, commands),
            validate: () => Effect.die("must not validate an unsafe origin"),
          }).pipe(Effect.flip);
          assert.instanceOf(error, PinnedRuntimeInstallError);
          assert.equal(error.step, "validating the t3 release origin");
        }

        const badVersionError = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version: "../escape",
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(yield* validChecksums, requests),
          runner: extractingRunner(fs, path, commands),
          validate: () => Effect.die("must not validate an invalid version"),
        }).pipe(Effect.flip);
        assert.instanceOf(badVersionError, PinnedRuntimeInstallError);
        assert.include(badVersionError.step, "validating t3 release version");
        assert.deepEqual(requests, []);
        assert.deepEqual(commands, []);
      }),
  );

  it.effect(
    "allows official GitHub CDN redirects and rejects protocol downgrades or untrusted hosts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checksums = yield* validChecksums;
        const metadata = yield* validMetadataJson(checksums);

        // Official GitHub release asset -> https://objects.githubusercontent.com succeeds.
        const okBaseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-redir-ok-" });
        const okRequests: string[] = [];
        const okClient = HttpClient.make((request) => {
          okRequests.push(request.url);
          if (request.url === metadataUrl) {
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(metadata)));
          }
          if (request.url.startsWith("https://github.com/")) {
            const suffix = request.url.endsWith("/SHA256SUMS") ? "SHA256SUMS" : archiveName;
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("", {
                  status: 302,
                  headers: {
                    location: `https://objects.githubusercontent.com/assets/${suffix}?sig=ok`,
                  },
                }),
              ),
            );
          }
          const body = request.url.includes("/SHA256SUMS?") ? checksums : Buffer.from(archiveBytes);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
        });
        yield* ensurePinnedRuntimeInstalled({
          baseDir: okBaseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: okClient,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });
        assert.isTrue(
          okRequests.some((url) => url.startsWith("https://objects.githubusercontent.com/")),
        );

        // Downgrade to http://, untrusted host, and raw.githubusercontent.com all fail closed.
        for (const badLocation of [
          "http://objects.githubusercontent.com/assets/t3.tar.gz",
          "https://evil.example/t3.tar.gz",
          "https://raw.githubusercontent.com/user/repo/main/t3.tar.gz",
          "file:///etc/passwd",
        ]) {
          const badBaseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-redir-bad-" });
          const commands: string[] = [];
          const badClient = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("", { status: 302, headers: { location: badLocation } }),
              ),
            ),
          );
          const error = yield* ensurePinnedRuntimeInstalled({
            baseDir: badBaseDir,
            version,
            fs,
            path,
            platform: "linux",
            arch: "x64",
            httpClient: badClient,
            runner: extractingRunner(fs, path, commands),
            validate: () => Effect.die("must not validate after unsafe redirect"),
          }).pipe(Effect.flip);
          assert.instanceOf(error, PinnedRuntimeInstallError);
          assert.include(error.step, "unsafe redirect");
          assert.deepEqual(commands, []);
        }

        // Custom HTTPS mirror allows same-origin redirect but rejects cross-origin redirects.
        const mirrorOkDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-pinned-mirror-redir-",
        });
        const mirrorOkClient = HttpClient.make((request) => {
          if (request.url === metadataUrl) {
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(metadata)));
          }
          if (request.url === `https://releases.example/download/v${version}/${archiveName}`) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("", { status: 302, headers: { location: `/cdn/${archiveName}` } }),
              ),
            );
          }
          const body = request.url.endsWith("/SHA256SUMS") ? checksums : Buffer.from(archiveBytes);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
        });
        yield* ensurePinnedRuntimeInstalled({
          baseDir: mirrorOkDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: mirrorOkClient,
          releaseBaseUrl: "https://releases.example/download",
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });

        const mirrorBadDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-pinned-mirror-cross-",
        });
        const mirrorCrossClient = HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("", {
                  status: 302,
                  headers: { location: "https://objects.githubusercontent.com/SHA256SUMS" },
                }),
              ),
            );
          }
          return Effect.die(`unexpected fetch ${request.url}`);
        });
        const mirrorCrossError = yield* ensurePinnedRuntimeInstalled({
          baseDir: mirrorBadDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: mirrorCrossClient,
          releaseBaseUrl: "https://releases.example/download",
          runner: extractingRunner(fs, path),
          validate: () => Effect.die("must not validate cross-origin mirror redirect"),
        }).pipe(Effect.flip);
        assert.instanceOf(mirrorCrossError, PinnedRuntimeInstallError);
        assert.include(mirrorCrossError.step, "unsafe redirect");

        // Redirect loop fails closed.
        const loopDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-redir-loop-" });
        const loopClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("", { status: 302, headers: { location: request.url } }),
            ),
          ),
        );
        const loopError = yield* ensurePinnedRuntimeInstalled({
          baseDir: loopDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: loopClient,
          releaseBaseUrl: "https://releases.example/download",
          runner: extractingRunner(fs, path),
          validate: () => Effect.die("must not validate redirect loop"),
        }).pipe(Effect.flip);
        assert.instanceOf(loopError, PinnedRuntimeInstallError);
        assert.include(loopError.step, "too many redirects");
      }),
  );

  it.effect("rejects a compromised mirror serving tampered archive + matching SHA256SUMS", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-tampered-mirror-" });
      const tamperedArchive = new TextEncoder().encode("tampered payload");
      const tamperedHex = yield* archiveHex(tamperedArchive);
      const tamperedChecksums = `${tamperedHex}  ${archiveName}\n`;
      const requests: string[] = [];
      const commands: string[] = [];

      // Independent GitHub publisher metadata holds the real archive digest.
      const realMetadata = yield* validMetadataJson(yield* validChecksums);
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(tamperedChecksums, requests, {
          metadataBody: realMetadata,
          archiveBody: tamperedArchive,
        }),
        releaseBaseUrl: "https://mirror.example/t3",
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate tampered mirror"),
      }).pipe(Effect.flip);

      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.include(error.step, "trusted publisher");
      // Fails before downloading the archive or running tar.
      assert.deepEqual(requests, [`https://mirror.example/t3/v${version}/SHA256SUMS`, metadataUrl]);
      assert.deepEqual(commands, []);

      // Missing publisher metadata also fails closed instead of trusting same-origin SHA256SUMS.
      const missingMetaError = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(tamperedChecksums, [], {
          metadataBody: JSON.stringify({ tag_name: `v${version}`, draft: false, assets: [] }),
          archiveBody: tamperedArchive,
        }),
        releaseBaseUrl: "https://mirror.example/t3",
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not fall back to same-origin SHA256SUMS"),
      }).pipe(Effect.flip);
      assert.instanceOf(missingMetaError, PinnedRuntimeInstallError);
      assert.include(missingMetaError.step, "trusted publisher release metadata");
      assert.deepEqual(commands, []);

      // Metadata redirect to an untrusted origin also fails closed.
      const metaRedirectClient = HttpClient.make((request) => {
        if (request.url === metadataUrl) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("", {
                status: 302,
                headers: { location: "https://evil.example/release.json" },
              }),
            ),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(tamperedChecksums)));
      });
      const metaRedirectError = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: metaRedirectClient,
        releaseBaseUrl: "https://mirror.example/t3",
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate after unsafe metadata redirect"),
      }).pipe(Effect.flip);
      assert.instanceOf(metaRedirectError, PinnedRuntimeInstallError);
      assert.include(metaRedirectError.step, "unsafe redirect");

      // Tampered SHA256SUMS bytes (even with matching archive line) fail when
      // GitHub metadata pins SHA256SUMS's own digest.
      const extraCommentChecksums = `${yield* validChecksums}# tampered trailer\n`;
      const sumsMismatchError = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(extraCommentChecksums, [], {
          metadataBody: realMetadata,
        }),
        releaseBaseUrl: "https://mirror.example/t3",
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate tampered SHA256SUMS"),
      }).pipe(Effect.flip);
      assert.instanceOf(sumsMismatchError, PinnedRuntimeInstallError);
      assert.include(sumsMismatchError.step, "trusted publisher metadata");
      assert.deepEqual(commands, []);
    }),
  );

  it.effect("verifies detached Ed25519 SHA256SUMS.sig offline and rejects untrusted keys", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trusted = NodeCrypto.generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const untrusted = NodeCrypto.generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const checksums = yield* validChecksums;
      const checksumsBytes = new TextEncoder().encode(checksums);
      const validSig = new Uint8Array(NodeCrypto.sign(null, checksumsBytes, trusted.privateKey));
      const base64Sig = new TextEncoder().encode(`${Buffer.from(validSig).toString("base64")}\n`);
      const untrustedSig = new Uint8Array(
        NodeCrypto.sign(null, checksumsBytes, untrusted.privateKey),
      );

      // Valid signed mirror install works completely offline without hitting api.github.com.
      for (const sig of [validSig, base64Sig]) {
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-ed25519-ok-" });
        const requests: string[] = [];
        yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(checksums, requests, { signatureBytes: sig }),
          releaseBaseUrl: "https://airgap.example/t3",
          trustedPublicKeys: [trusted.publicKey],
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });
        assert.deepEqual(requests, [
          `https://airgap.example/t3/v${version}/SHA256SUMS`,
          `https://airgap.example/t3/v${version}/SHA256SUMS.sig`,
          `https://airgap.example/t3/v${version}/${archiveName}`,
        ]);
      }

      // Untrusted signing key and missing signature fail closed.
      const badDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-ed25519-bad-" });
      const commands: string[] = [];
      const badKeyError = yield* ensurePinnedRuntimeInstalled({
        baseDir: badDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(checksums, [], { signatureBytes: untrustedSig }),
        releaseBaseUrl: "https://airgap.example/t3",
        trustedPublicKeys: [trusted.publicKey],
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate untrusted signature"),
      }).pipe(Effect.flip);
      assert.instanceOf(badKeyError, PinnedRuntimeInstallError);
      assert.equal(badKeyError.step, "verifying the t3 release checksums signature");

      const missingSigError = yield* ensurePinnedRuntimeInstalled({
        baseDir: badDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(checksums, [], { signatureStatus: 404 }),
        releaseBaseUrl: "https://airgap.example/t3",
        trustedPublicKeys: [trusted.publicKey],
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate missing signature"),
      }).pipe(Effect.flip);
      assert.instanceOf(missingSigError, PinnedRuntimeInstallError);
      assert.equal(missingSigError.step, "downloading the t3 release checksums signature");
      assert.deepEqual(commands, []);
    }),
  );

  it.effect("verifies explicit trusted archive SHA-256 pins offline and rejects mismatches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const expectedHex = yield* archiveHex(archiveBytes);
      const checksums = yield* validChecksums;

      const okDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-digest-ok-" });
      const requests: string[] = [];
      yield* ensurePinnedRuntimeInstalled({
        baseDir: okDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(checksums, requests),
        releaseBaseUrl: "https://airgap.example/t3",
        expectedArchiveSha256: expectedHex.toUpperCase(),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });
      assert.deepEqual(requests, [
        `https://airgap.example/t3/v${version}/SHA256SUMS`,
        `https://airgap.example/t3/v${version}/${archiveName}`,
      ]);

      const badDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-digest-bad-" });
      const commands: string[] = [];
      const mismatch = yield* ensurePinnedRuntimeInstalled({
        baseDir: badDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(checksums),
        releaseBaseUrl: "https://airgap.example/t3",
        expectedArchiveSha256: "f".repeat(64),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate mismatched pin"),
      }).pipe(Effect.flip);
      assert.instanceOf(mismatch, PinnedRuntimeInstallError);
      assert.include(mismatch.step, "trusted publisher digest");
      assert.deepEqual(commands, []);
    }),
  );

  it.effect("flows operator env digest pins and public keys for offline HTTPS mirrors", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const expectedHex = yield* archiveHex(archiveBytes);
      const checksums = yield* validChecksums;

      // 1. Bare digest + multi-platform map via T3CODE_RELEASE_ARCHIVE_SHA256.
      for (const pinValue of [
        expectedHex,
        `darwin-arm64=${"d".repeat(64)},linux-x64=${expectedHex}`,
      ]) {
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-env-sha-" });
        const requests: string[] = [];
        yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(checksums, requests),
          env: {
            T3CODE_RELEASE_BASE_URL: "https://airgap.example/t3",
            T3CODE_RELEASE_ARCHIVE_SHA256: pinValue,
          },
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });
        assert.deepEqual(requests, [
          `https://airgap.example/t3/v${version}/SHA256SUMS`,
          `https://airgap.example/t3/v${version}/${archiveName}`,
        ]);
      }

      // 2. Missing current platform in multi-platform env map fails closed.
      const missingPlatformDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-pinned-env-missing-",
      });
      const missingPlatformErr = yield* ensurePinnedRuntimeInstalled({
        baseDir: missingPlatformDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(checksums),
        env: {
          T3CODE_RELEASE_BASE_URL: "https://airgap.example/t3",
          T3CODE_RELEASE_ARCHIVE_SHA256: `darwin-arm64=${"d".repeat(64)}`,
        },
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate when platform pin is missing"),
      }).pipe(Effect.flip);
      assert.instanceOf(missingPlatformErr, PinnedRuntimeInstallError);
      assert.include(missingPlatformErr.step, "T3CODE_RELEASE_ARCHIVE_SHA256");

      // 3. Operator Ed25519 public key via T3CODE_RELEASE_PUBLIC_KEY (with literal \n escapes).
      const trusted = NodeCrypto.generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const validSig = new Uint8Array(
        NodeCrypto.sign(null, new TextEncoder().encode(checksums), trusted.privateKey),
      );
      const sigDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-env-pubkey-" });
      const sigRequests: string[] = [];
      yield* ensurePinnedRuntimeInstalled({
        baseDir: sigDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(checksums, sigRequests, { signatureBytes: validSig }),
        env: {
          T3CODE_RELEASE_BASE_URL: "https://airgap.example/t3",
          T3CODE_RELEASE_PUBLIC_KEY: trusted.publicKey.replaceAll("\n", "\\n"),
        },
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });
      assert.deepEqual(sigRequests, [
        `https://airgap.example/t3/v${version}/SHA256SUMS`,
        `https://airgap.example/t3/v${version}/SHA256SUMS.sig`,
        `https://airgap.example/t3/v${version}/${archiveName}`,
      ]);
    }),
  );
});
