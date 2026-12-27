// @effect-diagnostics nodeBuiltinImport:off -- The rollout takes a plain promise that switches the release.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { isMissingInstallation } from "./AntigravityProvider.ts";
import { ANTIGRAVITY_AUTH_BROWSER_MARKER } from "./antigravityAuthSupport.ts";
import { NoSignatureVerdictError } from "./MacHarnessIdentity.ts";
import { installRelease, lastUpdate, skipRelease, undoUpdate } from "./HarnessRollout.ts";
import {
  resolveAntigravityReleaseAsset,
  type AntigravityReleaseAsset,
} from "./antigravityRelease.ts";

import antigravityInitialize from "../../../../packages/effect-acp/test/fixtures/antigravity-initialize.json" with { type: "json" };

// Releases with unknown sizes reserve several GiB even for the tiny fixture archives.
const statfs = vi.hoisted(() => vi.fn(async () => ({ bsize: 4096n, bavail: 2n ** 21n })));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs,
}));

const serverContents = "antigravity runtime\n";
const harnessContents = "local harness\n";
const previousReleaseId = "1".repeat(64);
const previousVersion = "fixture-old";
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Whether the provider's status takes this failure for "not installed", as the driver passes it. */
const readsAsMissing = ({ detail }: { readonly detail: string }) =>
  isMissingInstallation(
    new ProviderSetupError({
      instanceId: ProviderInstanceId.make("antigravity"),
      operation: "resolve",
      detail,
    }),
  );

// Small ZIPs made with Python's zipfile module. The unsafe entries are intentional.
const zipFixtures = {
  complete:
    "UEsDBBQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAYWd5X2FjcF9zZXJ2ZXIucGFyS8wryUwvSizLLKlUKCoFcnJTuQBQSwMEFAAAAAgAAAAiXV9yAykQAAAADgAAABUAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWzLyU9OzFHISCzKSy0u5gIAUEsBAhQDFAAAAAgAAAAiXXMTL+gUAAAAFAAAABIAAAAAAAAAAAAAAO2BAAAAAGFneV9hY3Bfc2VydmVyLnBhclBLAQIUAxQAAAAIAAAAIl1fcgMpEAAAAA4AAAAVAAAAAAAAAAAAAADtgUQAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWxQSwUGAAAAAAIAAgCDAAAAhwAAAAAA",
  missingHarness:
    "UEsDBBQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAYWd5X2FjcF9zZXJ2ZXIucGFyS8wryUwvSizLLKlUKCoFcnJTuQBQSwECFAMUAAAACAAAACJdcxMv6BQAAAAUAAAAEgAAAAAAAAAAAAAA7YEAAAAAYWd5X2FjcF9zZXJ2ZXIucGFyUEsFBgAAAAABAAEAQAAAAEQAAAAAAA==",
  duplicate:
    "UEsDBBQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAYWd5X2FjcF9zZXJ2ZXIucGFyS8wryUwvSizLLKlUKCoFcnJTuQBQSwMEFAAAAAgAAAAiXXMTL+gUAAAAFAAAABIAAABhZ3lfYWNwX3NlcnZlci5wYXJLzCvJTC9KLMssqVQoKgVyclO5AFBLAQIUAxQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAAAAAAAAAAADtgQAAAABhZ3lfYWNwX3NlcnZlci5wYXJQSwECFAMUAAAACAAAACJdcxMv6BQAAAAUAAAAEgAAAAAAAAAAAAAA7YFEAAAAYWd5X2FjcF9zZXJ2ZXIucGFyUEsFBgAAAAACAAIAgAAAAIgAAAAAAA==",
  traversal:
    "UEsDBBQAAAAIAAAAIl1zEy/oFAAAABQAAAAVAAAALi5cYWd5X2FjcF9zZXJ2ZXIucGFyS8wryUwvSizLLKlUKCoFcnJTuQBQSwMEFAAAAAgAAAAiXV9yAykQAAAADgAAABUAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWzLyU9OzFHISCzKSy0u5gIAUEsBAhQDFAAAAAgAAAAiXXMTL+gUAAAAFAAAABUAAAAAAAAAAAAAAO2BAAAAAC4uXGFneV9hY3Bfc2VydmVyLnBhclBLAQIUAxQAAAAIAAAAIl1fcgMpEAAAAA4AAAAVAAAAAAAAAAAAAADtgUcAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWxQSwUGAAAAAAIAAgCGAAAAigAAAAAA",
  symlink:
    "UEsDBBQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAYWd5X2FjcF9zZXJ2ZXIucGFyS8wryUwvSizLLKlUKCoFcnJTuQBQSwMEFAAAAAgAAAAiXV9yAykQAAAADgAAABUAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWzLyU9OzFHISCzKSy0u5gIAUEsBAhQDFAAAAAgAAAAiXXMTL+gUAAAAFAAAABIAAAAAAAAAAAAAAO2BAAAAAGFneV9hY3Bfc2VydmVyLnBhclBLAQIUAxQAAAAIAAAAIl1fcgMpEAAAAA4AAAAVAAAAAAAAAAAAAAD/oUQAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWxQSwUGAAAAAAIAAgCDAAAAhwAAAAAA",
  oversizedMember:
    "UEsDBBQAAAAIAAAAIl0WGThFFQAAABUAAAASAAAAYWd5X2FjcF9zZXJ2ZXIucGFyS8wryUwvSizLLKlUKCoFcnJTuSoAUEsDBBQAAAAIAAAAIl1fcgMpEAAAAA4AAAAVAAAAbG9jYWxoYXJuZXNzX2V4dGVybmFsy8lPTsxRyEgsykstLuYCAFBLAQIUAxQAAAAIAAAAIl0WGThFFQAAABUAAAASAAAAAAAAAAAAAADtgQAAAABhZ3lfYWNwX3NlcnZlci5wYXJQSwECFAMUAAAACAAAACJdX3IDKRAAAAAOAAAAFQAAAAAAAAAAAAAA7YFFAAAAbG9jYWxoYXJuZXNzX2V4dGVybmFsUEsFBgAAAAACAAIAgwAAAIgAAAAAAA==",
  windows:
    "UEsDBBQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAYWd5X2FjcF9zZXJ2ZXIuZXhlS8wryUwvSizLLKlUKCoFcnJTuQBQSwMEFAAAAAgAAAAiXV9yAykQAAAADgAAABkAAABsb2NhbGhhcm5lc3NfZXh0ZXJuYWwuZXhly8lPTsxRyEgsykstLuYCAFBLAQIUAxQAAAAIAAAAIl1zEy/oFAAAABQAAAASAAAAAAAAAAAAAADtgQAAAABhZ3lfYWNwX3NlcnZlci5leGVQSwECFAMUAAAACAAAACJdX3IDKRAAAAAOAAAAGQAAAAAAAAAAAAAA7YFEAAAAbG9jYWxoYXJuZXNzX2V4dGVybmFsLmV4ZVBLBQYAAAAAAgACAIcAAACLAAAAAAA=",
};

// The installation checks POSIX exec bits off the real filesystem unless the
// platform is win32, so a linux platform mock cannot pass on NTFS. Default to
// the host and let the fixture names follow; the suite is about install
// mechanics, which are the same on every platform.
const hostPlatform: NodeJS.Platform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";
const completeArchive = Buffer.from(
  hostPlatform === "win32" ? zipFixtures.windows : zipFixtures.complete,
  "base64",
);
const executableName = hostPlatform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
const harnessName =
  hostPlatform === "win32" ? "localharness_external.exe" : "localharness_external";

const releaseAsset = Effect.fn("test.antigravityReleaseAsset")(function* (
  archive: Uint8Array = completeArchive,
  platform: NodeJS.Platform = hostPlatform,
) {
  const crypto = yield* Crypto.Crypto;
  return {
    version: "fixture-new",
    url: "https://dl.google.com/antigravity-test.zip",
    sha256: Hex.encode(yield* crypto.digest("SHA-256", archive).pipe(Effect.orDie)),
    archiveBytes: archive.byteLength,
    executable: {
      name: platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par",
      bytes: Buffer.byteLength(serverContents),
    },
    harness: {
      name: platform === "win32" ? "localharness_external.exe" : "localharness_external",
      bytes: Buffer.byteLength(harnessContents),
    },
  } satisfies AntigravityReleaseAsset;
});

const writeRelease = Effect.fn("test.writeAntigravityRelease")(function* (
  managedDirectory: string,
  asset: AntigravityReleaseAsset,
  active = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(managedDirectory, "versions", asset.sha256);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, asset.executable.name), serverContents, {
    mode: 0o755,
  });
  if (asset.harness)
    yield* fs.writeFileString(path.join(directory, asset.harness.name), harnessContents, {
      mode: 0o755,
    });
  yield* fs.writeFileString(
    path.join(directory, ".install-complete.json"),
    encodeJsonString({
      releaseId: asset.sha256,
      version: asset.version,
      executable: asset.executable,
      harness: asset.harness,
    }),
  );
  if (active) {
    yield* fs.writeFileString(
      path.join(managedDirectory, "active.json"),
      encodeJsonString({ releaseId: asset.sha256 }),
    );
  }
});

interface HarnessOptions {
  readonly baseDir?: string;
  readonly asset?: AntigravityReleaseAsset | null;
  readonly archive?: Buffer;
  readonly registry?: unknown;
  readonly body?: Stream.Stream<Uint8Array> | undefined;
  readonly contentLength?: number;
  readonly contentEncoding?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly path?: string;
  readonly previous?: boolean;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly validate?: AntigravityInstallation.AntigravityInstallationOptions["validate"];
  readonly useDefaultValidation?: boolean;
  readonly connectTimeout?: boolean;
  /** Google's updater manifest for the unified CLI. */
  readonly vendor?: unknown;
  readonly verifyMacIdentity?: AntigravityInstallation.AntigravityInstallationOptions["verifyMacIdentity"];
}

const makeHarness = Effect.fn("test.makeAntigravityInstallation")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir =
    options.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-test-" }));
  const platform = options.platform ?? hostPlatform;
  const arch = options.arch ?? "x64";
  const archive = options.archive ?? completeArchive;
  const asset =
    options.asset === undefined ? yield* releaseAsset(archive, platform) : options.asset;
  const managedDirectory = path.join(baseDir, "tools", "antigravity-acp", `${platform}-${arch}`);
  if (options.previous) {
    yield* writeRelease(managedDirectory, {
      ...(yield* releaseAsset(archive, platform)),
      sha256: previousReleaseId,
      version: previousVersion,
    });
  }
  const stagingReleased = yield* Deferred.make<void>();
  const requests: string[] = [];
  const validations: Array<{
    executable: AntigravityInstallation.AntigravityExecutable;
    version: string;
  }> = [];
  const installationFs = options.fileSystem ?? fs;
  const trackedFs = FileSystem.FileSystem.of({
    ...installationFs,
    makeTempDirectoryScoped: (settings) =>
      settings?.prefix === ".install-"
        ? Effect.acquireRelease(installationFs.makeTempDirectory(settings), (directory) =>
            fs
              .remove(directory, { recursive: true, force: true })
              .pipe(Effect.orDie, Effect.andThen(Deferred.succeed(stagingReleased, undefined))),
          )
        : installationFs.makeTempDirectoryScoped(settings),
  });
  const installation = yield* AntigravityInstallation.makeAntigravityInstallation({
    baseDir,
    releaseAsset: asset,
    ...(options.verifyMacIdentity ? { verifyMacIdentity: options.verifyMacIdentity } : {}),
    ...(options.useDefaultValidation
      ? {}
      : {
          validate: (executable: AntigravityInstallation.AntigravityExecutable, version: string) =>
            Effect.sync(() => validations.push({ executable, version })).pipe(
              Effect.andThen(options.validate?.(executable, version) ?? Effect.void),
            ),
        }),
  }).pipe(
    options.spawner
      ? Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, options.spawner)
      : (effect) => effect,
    Effect.provideService(FileSystem.FileSystem, trackedFs),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, arch),
    Effect.provideService(HostProcess.Environment, { PATH: options.path ?? "" }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.suspend(() => {
          requests.push(request.url);
          if (
            options.registry !== undefined &&
            request.url.includes("/registry/v1/latest/registry.json")
          )
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(encodeJsonString(options.registry))),
            );
          if (options.vendor !== undefined && request.url.includes("antigravity-cli-auto-updater"))
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(encodeJsonString(options.vendor))),
            );
          if (options.connectTimeout) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: new Error("Connect Timeout Error (attempted address: dl.google.com:443)"),
                }),
              }),
            );
          }
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              headers: {
                ...(options.contentLength === undefined
                  ? {}
                  : { "content-length": String(options.contentLength) }),
                ...(options.contentEncoding === undefined
                  ? {}
                  : { "content-encoding": options.contentEncoding }),
              },
            }),
          );
          return Effect.succeed(
            Object.defineProperty(response, "stream", {
              value:
                options.body ??
                Stream.make(
                  archive.subarray(0, 31),
                  archive.subarray(31, 149),
                  archive.subarray(149),
                ),
            }),
          );
        }),
      ),
    ),
  );
  return { installation, fs, path, baseDir, requests, validations, stagingReleased };
});

const terminalState = (installation: AntigravityInstallation.AntigravityInstallation["Service"]) =>
  installation.changes.pipe(
    Stream.filter((state) => ["succeeded", "failed", "cancelled"].includes(state.phase)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const expectPreviousRelease = Effect.fn("test.expectPreviousAntigravityRelease")(function* (
  installation: AntigravityInstallation.AntigravityInstallation["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* installation.resolve();
  expect(resolved.version).toBe(previousVersion);
  expect(resolved.managedVersionDirectory).toBe(
    path.join(installation.managedDirectory, "versions", previousReleaseId),
  );
  expect(yield* fs.readFileString(resolved.executablePath)).toBe(serverContents);
  expect(yield* fs.readFileString(resolved.harnessPath!)).toBe(harnessContents);
  expect((yield* installation.state).installedVersion).toBe(previousVersion);
});

it.layer(NodeServices.layer)("Antigravity installation", (it) => {
  if (hostPlatform !== "win32")
    it.effect("activates a one-file Google CLI and resolves it after reloading its record", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // tar.gz containing one regular file called antigravity.
        const archive = Buffer.from(
          "H4sIAAAAAAAC/+3NMQrCQBQE0H+UHOEnBC9gFfASW6gEwSJuBG/vaiX2CuJ7zQzTTDnX+biU61xv8SnZbMbxmc17ZvYv/bH3OQwZXcYXrJdalnYf/+lQTvtuu5sCAAAAAAAAAACAn3IH4gkKPgAoAAA=",
          "base64",
        );
        const asset = {
          ...(yield* releaseAsset(archive)),
          version: "1.5.32",
          executable: { name: "agy", bytes: null },
          harness: null,
        };
        const { installation, validations } = yield* makeHarness({ archive, asset });
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        const resolved = yield* installation.resolve();
        expect(resolved).toMatchObject({ version: "1.5.32", harnessPath: null, source: "managed" });
        expect(validations[0]?.executable.harnessPath).toBeNull();
        expect(yield* fs.readFileString(resolved.executablePath)).toBe("fake CLI");
      }),
    );
  // The mocked Linux PATH walk needs POSIX paths; Windows temp paths contain colons.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "accepts the agy CLI without a harness sibling but still requires one for other binaries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-cli-test-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const cliDirectory = path.join(baseDir, "cli");
        yield* fs.makeDirectory(cliDirectory);
        const cli = path.join(cliDirectory, "antigravity");
        const alias = path.join(cliDirectory, "agy");
        const other = path.join(cliDirectory, "custom-acp");
        yield* fs.writeFileString(cli, "cli", { mode: 0o755 });
        yield* fs.symlink(cli, alias);
        yield* fs.writeFileString(other, "other", { mode: 0o755 });
        const { installation } = yield* makeHarness({ baseDir });

        expect(yield* installation.resolve(cli)).toMatchObject({
          executablePath: cli,
          harnessPath: null,
          source: "override",
          version: null,
        });
        expect(yield* installation.resolve(alias)).toMatchObject({
          executablePath: alias,
          harnessPath: null,
        });
        let unrelatedReads = 0;
        const lookup = {
          PATH: [baseDir, cliDirectory].join(":"),
          get UNRELATED() {
            unrelatedReads++;
            return "value";
          },
        };
        expect(yield* installation.resolve("agy", lookup)).toMatchObject({
          executablePath: alias,
          harnessPath: null,
        });
        expect(unrelatedReads).toBe(0);
        expect(yield* installation.resolve(other).pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
        });

        // Version-manager shims dispatch by their invoked name, so the shim path is what runs.
        const shims = path.join(baseDir, "shims");
        const mise = path.join(baseDir, "mise");
        yield* fs.makeDirectory(shims);
        yield* fs.writeFileString(mise, "mise", { mode: 0o755 });
        yield* fs.symlink(mise, path.join(shims, "agy"));
        expect(yield* installation.resolve("agy", { PATH: shims })).toMatchObject({
          executablePath: path.join(shims, "agy"),
          harnessPath: null,
        });

        const { installation: windows } = yield* makeHarness({ baseDir, platform: "win32" });
        for (const name of ["agy.EXE", "agy.cmd"]) {
          const windowsDirectory = path.join(baseDir, `windows-${name}`);
          yield* fs.makeDirectory(windowsDirectory);
          yield* fs.writeFileString(path.join(windowsDirectory, name), "cli");
          const resolved = yield* windows.resolve("agy", { PATH: windowsDirectory });
          expect(resolved.executablePath.toLowerCase()).toBe(
            path.join(windowsDirectory, name).toLowerCase(),
          );
          expect(resolved.harnessPath).toBeNull();
        }
      }),
  );

  it.effect("re-signs the Intel Mac runtime ad hoc and records the signed sizes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const signed: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command))
            return yield* Effect.die("Unexpected spawn.");
          const args = command.args.map(String);
          signed.push([String(command.command), ...args]);
          // codesign rewrites the signature, which changes each file's size.
          for (const file of args.slice(3)) {
            yield* fs.writeFileString(file, "signature", { flag: "a" });
          }
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(900_000_301),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }).pipe(Effect.orDie),
      );
      const { installation, validations } = yield* makeHarness({
        platform: "darwin",
        arch: "x64",
        spawner,
      });
      yield* installation.start;
      expect((yield* terminalState(installation)).phase).toBe("succeeded");
      const validated = validations[0]?.executable;
      expect(signed).toEqual([
        [
          "/usr/bin/codesign",
          "--force",
          "--sign",
          "-",
          validated?.executablePath,
          validated?.harnessPath,
        ],
      ]);
      const selected = yield* installation.resolve();
      expect(yield* fs.readFileString(selected.executablePath)).toBe(`${serverContents}signature`);
    }),
  );

  it.effect("reports missing Node before downloading the standalone provider runtime", () =>
    Effect.gen(function* () {
      const { installation, requests, validations } = yield* makeHarness();
      yield* installation.start;
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "failed",
        message: expect.stringContaining("Install Node.js"),
      });
      expect(requests).toEqual([]);
      expect(validations).toEqual([]);
    }).pipe(Effect.provideService(HostProcess.IsExecutable, true)),
  );

  it.effect("refuses a download without enough space and keeps the active release", () =>
    Effect.gen(function* () {
      const { installation, requests, validations } = yield* makeHarness({ previous: true });
      statfs.mockResolvedValueOnce({ bsize: 4096n, bavail: 0n });
      yield* installation.start;
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "failed",
        message: expect.stringContaining("MiB of free space"),
      });
      expect(requests).toEqual([]);
      expect(validations).toEqual([]);
      yield* expectPreviousRelease(installation);
    }),
  );

  it.effect("verifies both files before activating a streamed download", () =>
    Effect.gen(function* () {
      const enteredValidation = yield* Deferred.make<void>();
      const finishValidation = yield* Deferred.make<void>();
      const { installation, fs, path, validations, requests, stagingReleased } = yield* makeHarness(
        {
          previous: true,
          validate: () =>
            Deferred.succeed(enteredValidation, undefined).pipe(
              Effect.andThen(Deferred.await(finishValidation)),
            ),
        },
      );
      const initial = yield* installation.changes.pipe(
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(initial).toMatchObject({ phase: "idle", installedVersion: previousVersion });
      const started = yield* installation.start;
      expect(started).toMatchObject({ phase: "downloading", downloadedBytes: 0 });
      yield* Deferred.await(enteredValidation);
      yield* expectPreviousRelease(installation);
      const validation = validations[0];
      expect(validation?.version).toBe("fixture-new");
      if (!validation) return yield* Effect.die("Expected runtime validation.");
      expect(yield* fs.readFileString(validation.executable.executablePath)).toBe(serverContents);
      expect(yield* fs.readFileString(validation.executable.harnessPath!)).toBe(harnessContents);

      yield* Deferred.succeed(finishValidation, undefined);
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "succeeded",
        operationId: started.operationId,
        downloadedBytes: completeArchive.byteLength,
        installedVersion: "fixture-new",
      });
      yield* Deferred.await(stagingReleased);
      const selected = yield* installation.resolve();
      expect(selected).toMatchObject({ source: "managed", version: "fixture-new" });
      expect(path.dirname(selected.harnessPath!)).toBe(path.dirname(selected.executablePath));
      expect(yield* fs.readFileString(selected.executablePath)).toBe(serverContents);
      expect(yield* fs.readFileString(selected.harnessPath!)).toBe(harnessContents);
      expect(yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).toEqual(
        expect.arrayContaining([previousReleaseId, (yield* releaseAsset()).sha256]),
      );
      expect(requests).toEqual([(yield* releaseAsset()).url]);
    }),
  );

  it.effect.each(
    [
      {
        name: "the expected release with protocol 1",
        protocolVersion: 1,
        agentName: "antigravity-acp",
        version: "fixture-new",
        valid: true,
      },
      {
        name: "the expected release with protocol 2 and legacy fields",
        protocolVersion: 2,
        agentName: "antigravity-acp",
        version: "fixture-new",
        valid: true,
      },
      {
        name: "an unsupported protocol version",
        protocolVersion: 3,
        agentName: "antigravity-acp",
        version: "fixture-new",
        valid: false,
      },
      { name: "a different agent", agentName: "other-agent", version: "fixture-new", valid: false },
      {
        name: "a different version",
        agentName: "antigravity-acp",
        version: "other-version",
        valid: false,
      },
      {
        name: "the Windows ARM release with locked child processes",
        platform: "win32" as const,
        arch: "arm64" as const,
        agentName: "antigravity-acp",
        version: "fixture-new",
        valid: true,
      },
      {
        name: "an invalid Windows ARM release with locked child processes",
        platform: "win32" as const,
        arch: "arm64" as const,
        agentName: "antigravity-acp",
        version: "other-version",
        valid: false,
      },
      {
        name: "a cancelled Windows ARM verification with locked child processes",
        platform: "win32" as const,
        arch: "arm64" as const,
        agentName: "antigravity-acp",
        version: "fixture-new",
        cancel: true,
        valid: false,
      },
    ].flatMap((testCase) => {
      const cleanupErrorTags =
        testCase.platform === "win32"
          ? (["Unknown", "PermissionDenied", "Busy"] as const)
          : (["Unknown"] as const);
      return cleanupErrorTags.map((cleanupErrorTag) => ({
        ...testCase,
        cleanupErrorTag,
        name: `${cleanupErrorTag}: ${testCase.name}`,
      }));
    }),
  )("validates $name with initialize only and removes the disposable profile", (testCase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = testCase.platform ?? hostPlatform;
      const encoder = new TextEncoder();
      const decodeRequest = Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            id: Schema.Union([Schema.String, Schema.Number]),
            method: Schema.String,
          }),
        ),
      );
      const methods: string[] = [];
      const profiles = new Set<string>();
      const cleanupRetryStarted = yield* Deferred.make<void>();
      const initializationStarted = yield* Deferred.make<void>();
      let childProcessesRunning = false;
      let profileRemovalAttempts = 0;
      let closedRuntimes = 0;
      const spawner = ChildProcessSpawner.make(
        Effect.fn("test.spawnAntigravityValidator")(function* (command) {
          if (command._tag !== "StandardCommand") {
            return yield* Effect.die("Expected one validation process.");
          }
          const profile = command.options.env?.GEMINI_HOME;
          if (!profile) return yield* Effect.die("Expected a disposable validation profile.");
          profiles.add(profile);
          const helper = command.args[0] === "-e";
          if (!helper) childProcessesRunning = true;
          // The runtime unpacks straight into the disposable profile.
          if (!helper) {
            if (platform === "win32") {
              expect(command.options.env?.TEMP).toBe(profile);
              expect(command.options.env?.TMP).toBe(profile);
            } else {
              expect(command.options.env?.TMPDIR).toBe(profile);
            }
          }
          const output = yield* Queue.unbounded<Uint8Array>();
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          const terminate = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.asVoid,
          );
          yield* Effect.addFinalizer(() =>
            terminate.pipe(
              Effect.andThen(Queue.shutdown(output)),
              Effect.andThen(
                Effect.sync(() => {
                  if (!helper) closedRuntimes += 1;
                }),
              ),
            ),
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(helper ? 1 : 2),
            exitCode: helper
              ? Effect.succeed(ChildProcessSpawner.ExitCode(0))
              : Deferred.await(exited),
            isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
            kill: () =>
              Effect.sync(() => {
                if (!helper) childProcessesRunning = false;
              }).pipe(Effect.andThen(terminate)),
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((bytes: Uint8Array) =>
              Effect.gen(function* () {
                const request = yield* decodeRequest(new TextDecoder().decode(bytes)).pipe(
                  Effect.orDie,
                );
                methods.push(request.method);
                if (testCase.cancel) {
                  yield* Deferred.succeed(initializationStarted, undefined);
                  return;
                }
                yield* Queue.offer(
                  output,
                  encoder.encode(
                    `${encodeJsonString({
                      jsonrpc: "2.0",
                      id: request.id,
                      ...(request.method === "initialize"
                        ? {
                            result: {
                              ...antigravityInitialize,
                              protocolVersion: testCase.protocolVersion ?? 2,
                              agentInfo: { name: testCase.agentName, version: testCase.version },
                            },
                          }
                        : {
                            error: {
                              code: -32601,
                              message: "Validation must not sign in or create sessions.",
                            },
                          }),
                    })}\n`,
                  ),
                );
              }),
            ),
            stdout: helper ? Stream.empty : Stream.fromQueue(output),
            stderr: helper
              ? Stream.make(
                  encoder.encode(
                    `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeJsonString(command.args.at(-1))}\n`,
                  ),
                )
              : Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const { installation, stagingReleased } = yield* makeHarness({
        previous: true,
        useDefaultValidation: true,
        platform,
        ...(testCase.arch ? { arch: testCase.arch } : {}),
        archive:
          platform === "win32" ? Buffer.from(zipFixtures.windows, "base64") : completeArchive,
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          remove: (target, options) =>
            Effect.suspend(() => {
              if (platform === "win32" && profiles.has(target)) {
                profileRemovalAttempts += 1;
                expect(childProcessesRunning).toBe(false);
                // Even after the tree exits, Windows can briefly retain a DLL handle.
                if (profileRemovalAttempts === 1) {
                  return Deferred.succeed(cleanupRetryStarted, undefined).pipe(
                    Effect.andThen(
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: testCase.cleanupErrorTag,
                          module: "FileSystem",
                          method: "remove",
                          description: "Unpacked DLL is in use",
                        }),
                      ),
                    ),
                  );
                }
              }
              return fs.remove(target, options);
            }),
        }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const started = yield* installation.start;
      const cancellation = testCase.cancel
        ? yield* Deferred.await(initializationStarted).pipe(
            Effect.andThen(installation.cancel(started.operationId!)),
            Effect.forkChild,
          )
        : undefined;
      if (platform === "win32") {
        yield* Effect.raceFirst(
          Deferred.await(cleanupRetryStarted).pipe(Effect.andThen(TestClock.adjust("100 millis"))),
          terminalState(installation),
        );
      }
      if (cancellation) yield* Fiber.join(cancellation);
      expect((yield* terminalState(installation)).phase).toBe(
        testCase.cancel ? "cancelled" : testCase.valid ? "succeeded" : "failed",
      );
      yield* Deferred.await(stagingReleased);
      expect(methods).toEqual(["initialize"]);
      expect(closedRuntimes).toBe(1);
      expect(profiles.size).toBe(1);
      if (platform === "win32") expect(profileRemovalAttempts).toBe(2);
      for (const profile of profiles) {
        expect(yield* fs.exists(profile)).toBe(false);
      }
      if (testCase.valid) {
        expect((yield* installation.resolve()).version).toBe("fixture-new");
      } else {
        yield* expectPreviousRelease(installation);
      }
    }),
  );

  it.effect.each([
    {
      name: "IPv6 startup failure",
      stderr:
        "enforce_kernel_ipv6_support.cc:70] Check failed: AddressFamilySupported(AF_INET6, &loopback6_ok)",
      message:
        "Antigravity needs IPv6. Turn it on for this computer. On WSL, remove ipv6.disable=1 from .wslconfig and run wsl --shutdown.",
    },
    {
      name: "other startup failure",
      stderr: "Private startup diagnostics: internal runtime failure",
      message: "The downloaded Antigravity does not start on this computer.",
    },
  ])(
    "reports a fixed diagnostic for $name and preserves the previous release after SIGABRT",
    (testCase) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { installation, stagingReleased } = yield* makeHarness({
          previous: true,
          useDefaultValidation: true,
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              spawner.spawn(
                command._tag === "StandardCommand" && command.command.endsWith(executableName)
                  ? ChildProcess.make(process.execPath, [
                      "-e",
                      `process.stderr.write(${encodeJsonString(testCase.stderr)}, () => process.kill(process.pid, 'SIGABRT'));`,
                    ])
                  : command,
              ),
            ),
          ),
        );
        yield* installation.start;
        expect(yield* terminalState(installation)).toMatchObject({
          phase: "failed",
          message: testCase.message,
        });
        yield* Deferred.await(stagingReleased);
        yield* expectPreviousRelease(installation);
      }),
    { skip: hostPlatform === "win32" },
  );

  it.effect("accepts an encoded Content-Length when the body is compressed", () =>
    Effect.gen(function* () {
      // dl.google.com gzips the archive and reports the encoded size. The decoded
      // stream is still checked byte for byte and by hash.
      const { installation, validations } = yield* makeHarness({
        contentLength: completeArchive.byteLength - 1_000,
        contentEncoding: "gzip",
      });
      yield* installation.start;
      const state = yield* terminalState(installation);
      expect(state.phase).toBe("succeeded");
      expect(validations).toHaveLength(1);
    }),
  );

  it.effect.each([
    { name: "checksum mismatch", completeAsset: { sha256: "2".repeat(64) } },
    { name: "short download", archive: completeArchive.subarray(0, -1), completeAsset: {} },
    {
      name: "oversized download",
      archive: Buffer.concat([completeArchive, Buffer.from("extra")]),
      completeAsset: {},
    },
    { name: "wrong Content-Length", contentLength: completeArchive.byteLength + 1 },
    { name: "missing harness", archive: Buffer.from(zipFixtures.missingHarness, "base64") },
    { name: "duplicate executable", archive: Buffer.from(zipFixtures.duplicate, "base64") },
    { name: "path traversal", archive: Buffer.from(zipFixtures.traversal, "base64") },
    { name: "symbolic link", archive: Buffer.from(zipFixtures.symlink, "base64") },
    { name: "oversized member", archive: Buffer.from(zipFixtures.oversizedMember, "base64") },
  ])("rejects $name before runtime validation", ({ completeAsset, ...options }) =>
    Effect.gen(function* () {
      // Pin the asset to the complete archive so the download itself is what disagrees.
      const asset =
        completeAsset === undefined ? undefined : { ...(yield* releaseAsset()), ...completeAsset };
      const { installation, validations, stagingReleased, fs, path } = yield* makeHarness({
        ...options,
        ...(asset === undefined ? {} : { asset }),
        previous: true,
      });
      yield* installation.start;
      const state = yield* terminalState(installation);
      expect(state.phase).toBe("failed");
      expect(state.message).toBeTruthy();
      expect(validations).toEqual([]);
      yield* Deferred.await(stagingReleased);
      yield* expectPreviousRelease(installation);
      expect(yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).toEqual(
        [previousReleaseId],
      );
    }),
  );

  it.effect("keeps the previous release when an Antigravity download stalls", () =>
    Effect.gen(function* () {
      const stalled = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const { installation, stagingReleased } = yield* makeHarness({
        previous: true,
        body: Stream.fromEffect(
          Deferred.succeed(stalled, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(completeArchive),
          ),
        ),
      });
      yield* installation.start;
      yield* Deferred.await(stalled);
      yield* TestClock.adjust("2 minutes");
      yield* Deferred.succeed(resume, undefined);
      const failed = yield* terminalState(installation);
      expect(failed.phase).toBe("failed");
      expect(failed.message).toContain("Check the network connection");
      yield* Deferred.await(stagingReleased);
      yield* expectPreviousRelease(installation);
    }),
  );

  it.effect(
    "names the connection failure instead of disk space when the download cannot connect",
    () =>
      Effect.gen(function* () {
        const { installation, validations } = yield* makeHarness({ connectTimeout: true });
        yield* installation.start;
        const state = yield* terminalState(installation);
        expect(state.phase).toBe("failed");
        expect(state.message).not.toMatch(/disk space/i);
        expect(state.message).toMatch(/connect|network|download/i);
        expect(validations).toEqual([]);
      }),
  );

  // The runtime's own abort is a real process; Windows has no POSIX sh.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "explains that the linux-arm64 runtime needs 4 KiB pages when it aborts on a 16 KiB kernel",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Google's linux-arm64 build aborts like this on Asahi and Raspberry Pi 5 kernels.
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          String(command.command).endsWith(executableName)
            ? realSpawner.spawn(
                ChildProcess.make(
                  "sh",
                  [
                    "-c",
                    "echo 'F1111 11:50:12.383176 page-size.cc:19] Check failed: sysconf(_SC_PAGE_SIZE) == kPageSize (16384 vs. 4096) Compile-time page size does not match runtime page size' >&2; kill -ABRT $$",
                  ],
                  { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
                ),
              )
            : ChildProcess.isStandardCommand(command) && command.command === "getconf"
              ? realSpawner.spawn(ChildProcess.make("sh", ["-c", "echo 4096"], command.options))
              : realSpawner.spawn(command),
        );
        const { installation } = yield* makeHarness({
          arch: "arm64",
          useDefaultValidation: true,
          spawner,
        });
        yield* installation.start;
        const state = yield* terminalState(installation);
        expect(state.phase).toBe("failed");
        expect(state.message).toMatch(/page/i);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a 16 KiB-page linux-arm64 kernel before downloading the runtime",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.command === "getconf"
            ? realSpawner.spawn(ChildProcess.make("sh", ["-c", "echo 16384"], command.options))
            : realSpawner.spawn(command),
        );
        const { installation, requests } = yield* makeHarness({ arch: "arm64", spawner });
        yield* installation.start;
        const state = yield* terminalState(installation);
        expect(state.phase).toBe("failed");
        expect(state.message).toMatch(/4 KiB/);
        expect(requests).toEqual([]);
      }),
  );

  it.effect.each(["download", "extract", "active pointer"] as const)(
    "preserves the old runtime after an ENOSPC error during %s",
    (stage) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const noSpace = PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "write",
          description: "ENOSPC: no space left on device",
        });
        const fileSystem = FileSystem.FileSystem.of({
          ...fs,
          sink: (target, options) =>
            (stage === "download" && target.endsWith("download.zip")) ||
            (stage === "extract" && target.endsWith(executableName))
              ? fs.sink(target, options).pipe(Sink.mapInputEffect(() => Effect.fail(noSpace)))
              : fs.sink(target, options),
          writeFileString: (target, content, options) =>
            stage === "active pointer" && target.endsWith("contents.tmp")
              ? Effect.fail(noSpace)
              : fs.writeFileString(target, content, options),
        });
        const { installation, stagingReleased, path } = yield* makeHarness({
          previous: true,
          fileSystem,
        });
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("failed");
        yield* Deferred.await(stagingReleased);
        yield* expectPreviousRelease(installation);
        expect(
          (yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).some(
            (name) => name.startsWith(".install-"),
          ),
        ).toBe(false);
        expect(yield* fs.readDirectory(installation.managedDirectory)).toEqual([
          "active.json",
          "versions",
        ]);
      }),
  );

  it.effect.each(["downloading", "extracting", "verifying"] as const)(
    "cancels during %s and waits for open resources to close",
    (phase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const barrier = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        );
        const { installation, stagingReleased, path, validations } = yield* makeHarness({
          previous: true,
          body:
            phase === "downloading"
              ? Stream.concat(
                  Stream.make(completeArchive.subarray(0, 31)),
                  Stream.fromEffect(barrier.pipe(Effect.as(completeArchive.subarray(31)))),
                )
              : undefined,
          validate: phase === "verifying" ? () => barrier : undefined,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            sink: (target, options) =>
              phase === "extracting" && target.endsWith(executableName)
                ? fs
                    .sink(target, options)
                    .pipe(
                      Sink.mapInputEffect((chunk: Uint8Array) => barrier.pipe(Effect.as(chunk))),
                    )
                : fs.sink(target, options),
          }),
        });
        const started = yield* installation.start;
        yield* Deferred.await(entered);
        expect((yield* installation.state).phase).toBe(phase);
        expect(
          (yield* installation.cancel(started.operationId ?? "missing-operation-id")).phase,
        ).toBe("cancelled");
        yield* Deferred.await(interrupted);
        yield* Deferred.await(stagingReleased);
        yield* expectPreviousRelease(installation);
        expect(validations).toHaveLength(phase === "verifying" ? 1 : 0);
        expect(
          yield* fs.readDirectory(path.join(installation.managedDirectory, "versions")),
        ).toEqual([previousReleaseId]);
      }),
  );

  it.effect.each([
    { name: "the committed install", restart: false },
    { name: "a newer install", restart: true },
  ])("does not fail $name when old pointer cleanup fails", (testCase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cleanupStarted = yield* Deferred.make<void>();
      const releaseCleanup = yield* Deferred.make<void>();
      const nextValidationStarted = yield* Deferred.make<void>();
      const releaseNextValidation = yield* Deferred.make<void>();
      const firstWorker = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const cleanupError = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "remove",
        description: "EPERM: pointer temp directory is in use",
      });
      let firstPointer = true;
      let validationCount = 0;
      const { installation, stagingReleased } = yield* makeHarness({
        previous: true,
        validate: () => {
          validationCount += 1;
          return validationCount === 2
            ? Deferred.succeed(nextValidationStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNextValidation)),
              )
            : Effect.void;
        },
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          makeTempDirectoryScoped: (settings) => {
            if (settings?.prefix !== "active.json." || !firstPointer) {
              return fs.makeTempDirectoryScoped(settings);
            }
            firstPointer = false;
            return Effect.fiber.pipe(
              Effect.tap((worker) => Deferred.succeed(firstWorker, worker)),
              Effect.andThen(
                Effect.acquireRelease(fs.makeTempDirectory(settings), () =>
                  Deferred.succeed(cleanupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseCleanup)),
                    Effect.andThen(Effect.die(cleanupError)),
                  ),
                ),
              ),
            );
          },
        }),
      });
      yield* Effect.gen(function* () {
        const first = yield* installation.start;
        yield* Deferred.await(cleanupStarted);
        expect(yield* installation.state).toMatchObject({
          operationId: first.operationId,
          phase: "succeeded",
          installedVersion: "fixture-new",
        });
        const current = testCase.restart ? yield* installation.start : first;
        if (testCase.restart) yield* Deferred.await(nextValidationStarted);

        yield* Deferred.succeed(releaseCleanup, undefined);
        yield* Fiber.await(yield* Deferred.await(firstWorker));
        yield* Deferred.await(stagingReleased);
        expect(yield* installation.state).toMatchObject({
          operationId: current.operationId,
          phase: testCase.restart ? "verifying" : "succeeded",
          installedVersion: "fixture-new",
        });
        expect((yield* installation.resolve()).version).toBe("fixture-new");

        yield* Deferred.succeed(releaseNextValidation, undefined);
        expect(yield* terminalState(installation)).toMatchObject({
          operationId: current.operationId,
          phase: "succeeded",
          installedVersion: "fixture-new",
        });
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(releaseCleanup, undefined).pipe(
            Effect.andThen(Deferred.succeed(releaseNextValidation, undefined)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "shares one install across callers and keeps it alive after the caller scope closes",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { installation, requests, stagingReleased } = yield* makeHarness({
          body: Stream.fromEffect(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(completeArchive),
            ),
          ),
        });
        const callerScope = yield* Scope.make();
        const started = yield* installation.start.pipe(Scope.provide(callerScope));
        yield* Deferred.await(entered);
        yield* Scope.close(callerScope, Exit.void);
        const concurrent = yield* Effect.all([installation.start, installation.start], {
          concurrency: "unbounded",
        });
        expect(concurrent.map((state) => state.operationId)).toEqual([
          started.operationId,
          started.operationId,
        ]);
        expect(
          yield* installation.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
        ).toMatchObject({ phase: "downloading", operationId: started.operationId });
        yield* Deferred.succeed(release, undefined);
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        yield* Deferred.await(stagingReleased);

        const next = yield* installation.start;
        expect(next.operationId).not.toBe(started.operationId);
        expect(
          yield* installation
            .cancel(started.operationId ?? "missing-operation-id")
            .pipe(Effect.flip),
        ).toMatchObject({ operation: "cancel" });
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        expect(requests).toHaveLength(1);
      }),
  );

  // Real posix executables in a real temp dir, resolved by a linux-mocked
  // PATH walk; a Windows temp path cannot be split on `:`.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "honors explicit paths and reports invalid overrides without falling back",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-path-test-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const externalDirectory = path.join(baseDir, "external");
        const externalExecutable = path.join(externalDirectory, executableName);
        const externalHarness = path.join(externalDirectory, harnessName);
        yield* fs.makeDirectory(externalDirectory);
        yield* fs.writeFileString(externalExecutable, "external server", { mode: 0o755 });
        yield* fs.writeFileString(externalHarness, "external harness", { mode: 0o755 });
        const { installation } = yield* makeHarness({
          baseDir,
          path: externalDirectory,
          previous: true,
        });
        yield* expectPreviousRelease(installation);
        expect(yield* installation.resolve(undefined, { PATH: externalDirectory })).toMatchObject({
          source: "managed",
          version: previousVersion,
        });
        expect(yield* installation.resolve(externalExecutable)).toMatchObject({
          executablePath: externalExecutable,
          source: "override",
          managedVersionDirectory: null,
        });
        expect(yield* installation.resolve(executableName)).toMatchObject({
          source: "override",
        });
        expect(
          yield* installation
            .resolve(`~/external/${executableName}`)
            .pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir)),
        ).toMatchObject({ source: "override", executablePath: externalExecutable });
        yield* fs.remove(externalHarness);
        expect(yield* installation.resolve(externalExecutable).pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
        });
        expect(
          yield* installation.resolve(path.join(baseDir, "missing")).pipe(Effect.flip),
        ).toMatchObject({
          operation: "resolve",
        });
        yield* expectPreviousRelease(installation);
        yield* fs.writeFileString(externalHarness, "external harness", { mode: 0o755 });
        yield* installation.remove();
        expect(yield* installation.resolve()).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
        });
        const isolated = yield* makeHarness({ baseDir });
        expect(yield* isolated.installation.resolve().pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
        });
        expect(
          yield* isolated.installation.resolve(undefined, { PATH: externalDirectory }),
        ).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
        });
        expect(
          yield* isolated.installation.resolve(executableName, { PATH: externalDirectory }),
        ).toMatchObject({ source: "override", executablePath: externalExecutable });

        const incompleteDirectory = path.join(baseDir, "incomplete");
        yield* fs.makeDirectory(incompleteDirectory);
        yield* fs.writeFileString(path.join(incompleteDirectory, executableName), "no harness", {
          mode: 0o755,
        });
        const shadowedPath = { PATH: `${incompleteDirectory}:${externalDirectory}` };
        expect(yield* isolated.installation.resolve(undefined, shadowedPath)).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
        });
        expect(yield* isolated.installation.resolve(executableName, shadowedPath)).toMatchObject({
          source: "override",
          executablePath: externalExecutable,
        });
      }),
  );

  it.effect("keeps leased releases available while new sessions resolve the new release", () =>
    Effect.gen(function* () {
      const { installation, fs, stagingReleased } = yield* makeHarness({ previous: true });
      const processScope = yield* Scope.make();
      const oldExecutable = yield* installation.acquire().pipe(Scope.provide(processScope));
      yield* installation.start;
      expect((yield* terminalState(installation)).phase).toBe("succeeded");
      yield* Deferred.await(stagingReleased);
      const current = yield* installation.resolve();
      expect(current.version).toBe("fixture-new");
      expect(current.executablePath).not.toBe(oldExecutable.executablePath);
      expect(yield* fs.readFileString(oldExecutable.executablePath)).toBe(serverContents);
      expect(yield* installation.remove().pipe(Effect.flip)).toMatchObject({ operation: "remove" });
      yield* Scope.close(processScope, Exit.void);
      yield* installation.remove();
      expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
    }),
  );

  it.effect.skipIf(hostPlatform === "win32")(
    "startup finds the installed release also on a read-only disk",
    () =>
      Effect.gen(function* () {
        const first = yield* makeHarness({ previous: true });
        const folder = first.path.dirname(first.installation.managedDirectory);
        yield* first.fs.chmod(folder, 0o500);
        yield* Effect.addFinalizer(() => first.fs.chmod(folder, 0o700).pipe(Effect.ignore));
        const second = yield* makeHarness({ baseDir: first.baseDir });
        expect(yield* second.installation.state).toMatchObject({
          phase: "idle",
          installedVersion: previousVersion,
          message: null,
        });
      }),
  );

  it.effect("startup keeps the active release, rollback and another server's leased release", () =>
    Effect.gen(function* () {
      const first = yield* makeHarness({ previous: true });
      const processScope = yield* Scope.make();
      yield* first.installation.acquire().pipe(Scope.provide(processScope));
      yield* first.installation.start;
      expect((yield* terminalState(first.installation)).phase).toBe("succeeded");
      yield* Deferred.await(first.stagingReleased);
      const rollback = "2".repeat(64);
      const obsolete = "3".repeat(64);
      const asset = yield* releaseAsset();
      yield* writeRelease(
        first.installation.managedDirectory,
        { ...asset, sha256: rollback },
        false,
      );
      yield* writeRelease(
        first.installation.managedDirectory,
        { ...asset, sha256: obsolete },
        false,
      );
      yield* first.fs.writeFileString(
        first.path.join(first.installation.managedDirectory, "rollback.json"),
        encodeJsonString(rollback),
      );
      const second = yield* makeHarness({ baseDir: first.baseDir });
      const versions = first.path.join(first.installation.managedDirectory, "versions");
      expect(yield* first.fs.exists(first.path.join(versions, obsolete))).toBe(false);
      expect(yield* first.fs.exists(first.path.join(versions, rollback))).toBe(true);
      expect(yield* first.fs.exists(first.path.join(versions, previousReleaseId))).toBe(true);
      expect(yield* second.installation.remove().pipe(Effect.flip)).toMatchObject({
        operation: "remove",
      });
      yield* Scope.close(processScope, Exit.void);
      expect(yield* first.fs.exists(first.path.join(versions, previousReleaseId))).toBe(false);
      expect(yield* first.fs.exists(first.path.join(versions, asset.sha256))).toBe(true);
    }),
  );

  it.effect(
    "removes an incomplete active release before reinstalling without a PATH fallback",
    () =>
      Effect.gen(function* () {
        const { installation, baseDir, fs, path } = yield* makeHarness({ previous: true });
        const previous = yield* installation.resolve();
        yield* fs.remove(previous.harnessPath!);
        const externalDirectory = path.join(baseDir, "external");
        yield* fs.makeDirectory(externalDirectory);
        yield* fs.writeFileString(path.join(externalDirectory, executableName), "external server", {
          mode: 0o755,
        });
        yield* fs.writeFileString(path.join(externalDirectory, harnessName), "external harness", {
          mode: 0o755,
        });
        const restarted = yield* makeHarness({ baseDir, path: externalDirectory });
        expect(yield* restarted.installation.state).toMatchObject({
          phase: "failed",
          installedVersion: null,
          canRemove: true,
        });
        const incomplete = yield* restarted.installation.resolve().pipe(Effect.flip);
        expect(incomplete).toMatchObject({ operation: "resolve" });
        expect(readsAsMissing(incomplete)).toBe(true);
        yield* restarted.installation.remove();
        expect(yield* restarted.installation.state).toMatchObject({
          phase: "idle",
          canRemove: false,
        });
        expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
        yield* restarted.installation.start;
        expect(yield* terminalState(restarted.installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: "fixture-new",
          canRemove: true,
        });
        yield* Deferred.await(restarted.stagingReleased);
        expect((yield* restarted.installation.resolve()).source).toBe("managed");
      }),
  );

  it.effect(
    "blocks removal of custom managed paths and leaves external executables and profiles intact",
    () =>
      Effect.gen(function* () {
        const { installation, fs, path, baseDir } = yield* makeHarness({ previous: true });
        const managed = yield* installation.resolve();
        const externalDirectory = path.join(baseDir, "external");
        const profileDirectory = path.join(baseDir, "providers", "antigravity", "profile");
        yield* fs.makeDirectory(externalDirectory);
        yield* fs.makeDirectory(profileDirectory, { recursive: true });
        const externalExecutable = path.join(externalDirectory, executableName);
        const externalHarness = path.join(externalDirectory, harnessName);
        const profilePath = path.join(profileDirectory, "preferences.json");
        yield* fs.writeFileString(externalExecutable, "external server", { mode: 0o755 });
        yield* fs.writeFileString(externalHarness, "external harness", { mode: 0o755 });
        yield* fs.writeFileString(profilePath, "{}");
        expect(
          yield* installation.remove([managed.executablePath]).pipe(Effect.flip),
        ).toMatchObject({
          operation: "remove",
        });
        yield* expectPreviousRelease(installation);
        yield* installation.remove([externalExecutable]);
        expect(yield* installation.state).toMatchObject({
          phase: "idle",
          operationId: null,
          installedVersion: null,
        });
        expect(yield* fs.readFileString(externalExecutable)).toBe("external server");
        expect(yield* fs.readFileString(externalHarness)).toBe("external harness");
        expect(yield* fs.readFileString(profilePath)).toBe("{}");
      }),
  );

  it.effect(
    "reuses an immutable Windows release and preserves the pointer when rename is denied",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const archive = Buffer.from(zipFixtures.windows, "base64");
        const asset = yield* releaseAsset(archive, "win32");
        let denyPointerRename = true;
        const renameTargets: string[] = [];
        const { installation, requests, validations } = yield* makeHarness({
          previous: true,
          platform: "win32",
          archive,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            rename: (source, target) => {
              renameTargets.push(target);
              return denyPointerRename
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: target,
                      description: "EPERM: file is in use",
                    }),
                  )
                : fs.rename(source, target);
            },
          }),
        });
        yield* writeRelease(installation.managedDirectory, asset, false);
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("failed");
        yield* expectPreviousRelease(installation);
        expect(renameTargets).toEqual([path.join(installation.managedDirectory, "active.json")]);

        denyPointerRename = false;
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        expect((yield* installation.resolve()).version).toBe("fixture-new");
        expect(requests).toEqual([]);
        expect(validations).toHaveLength(2);
        expect(renameTargets).toEqual([
          path.join(installation.managedDirectory, "active.json"),
          path.join(installation.managedDirectory, "active.json"),
        ]);
      }),
  );

  it.effect("reports unsupported hosts without downloading or changing state", () =>
    Effect.gen(function* () {
      const { installation, requests } = yield* makeHarness({ asset: null, platform: "darwin" });
      expect(yield* installation.start.pipe(Effect.flip)).toMatchObject({ operation: "start" });
      const unsupported = yield* installation.resolve().pipe(Effect.flip);
      expect(unsupported).toMatchObject({ operation: "resolve" });
      expect(readsAsMissing(unsupported)).toBe(true);
      expect(yield* installation.state).toMatchObject({ phase: "idle", operationId: null });
      expect(requests).toEqual([]);
    }),
  );

  it("resolves all supported platform release assets including Intel Mac", () => {
    const supportedPlatforms: Array<{ readonly platform: NodeJS.Platform; readonly arch: string }> =
      [
        { platform: "darwin", arch: "arm64" },
        { platform: "darwin", arch: "x64" },
        { platform: "linux", arch: "x64" },
        { platform: "linux", arch: "arm64" },
        { platform: "win32", arch: "x64" },
        { platform: "win32", arch: "arm64" },
      ];

    for (const { platform, arch } of supportedPlatforms) {
      const asset = resolveAntigravityReleaseAsset(platform, arch);
      expect(asset).not.toBeNull();
      expect(asset?.version).toBe("1.4.1");
      expect(asset?.url).toContain("1.4.1");
      expect(asset?.archiveBytes).toBeGreaterThan(0);
      expect(asset?.executable.bytes).toBeGreaterThan(0);
      expect(asset?.harness?.bytes).toBeGreaterThan(0);
    }

    expect(resolveAntigravityReleaseAsset("freebsd", "x64")).toBeNull();
  });
});

// tar.gz containing one regular file called antigravity ("fake CLI").
const cliArchive = Buffer.from(
  "H4sIAAAAAAAC/+3NMQrCQBQE0H+UHOEnBC9gFfASW6gEwSJuBG/vaiX2CuJ7zQzTTDnX+biU61xv8SnZbMbxmc17ZvYv/bH3OQwZXcYXrJdalnYf/+lQTvtuu5sCAAAAAAAAAACAn3IH4gkKPgAoAAA=",
  "base64",
);
/** Registry and Google updater entries for unified CLI 2.0.0, with optional tampering. */
const unifiedRelease = Effect.fn("test.unifiedAntigravityRelease")(function* (
  platform: "linux" | "darwin",
  tamper: { readonly registry?: boolean; readonly vendor?: boolean } = {},
) {
  const crypto = yield* Crypto.Crypto;
  const digest = (algorithm: "SHA-256" | "SHA-512") =>
    crypto.digest(algorithm, cliArchive).pipe(Effect.orDie, Effect.map(Hex.encode));
  const archive =
    "https://storage.googleapis.com/antigravity-public/antigravity-cli/2.0.0-123/" +
    (platform === "linux" ? "linux-x64/cli_linux_x64.tar.gz" : "darwin-arm/cli_mac_arm64.tar.gz");
  const sha256 = tamper.registry ? "0".repeat(64) : yield* digest("SHA-256");
  const sha512 = tamper.vendor ? "0".repeat(128) : yield* digest("SHA-512");
  return {
    registry: {
      agents: [
        {
          id: "antigravity-acp",
          version: "2.0.0",
          distribution: {
            binary: {
              [platform === "linux" ? "linux-x86_64" : "darwin-aarch64"]: {
                archive,
                cmd: "./antigravity",
                args: ["acp", "--process-per-session"],
                sha256,
              },
            },
          },
        },
      ],
    },
    vendor: { version: "2.0.0", url: archive, sha512 },
    sha256,
  };
});

if (hostPlatform !== "win32")
  it.effect(
    "updates from the registry only when Google's updater names the same build, then reports the digest check",
    () =>
      Effect.gen(function* () {
        const release = yield* unifiedRelease("linux");
        const harness = yield* makeHarness({
          platform: "linux",
          previous: true,
          archive: cliArchive,
          registry: release.registry,
          vendor: release.vendor,
          validate: (): Effect.Effect<void, AntigravityInstallation.AntigravityInstallationError> =>
            Effect.gen(function* () {
              expect((yield* harness.installation.resolve()).version).toBe(previousVersion);
            }),
        });
        const old = yield* harness.installation.resolve();
        const capabilities = yield* harness.installation.maintenance();
        expect(capabilities.latestVersion).toBe("2.0.0");
        const installation = capabilities.update!.installation!;
        expect(installation.sourceChecks!()).toEqual([]);
        yield* capabilities.update!.run!;
        expect((yield* harness.installation.resolve()).version).toBe("2.0.0");
        expect(installation.sourceChecks!()).toEqual(["digest"]);
        expect(yield* harness.fs.exists(old.executablePath)).toBe(true);
        const overridden = yield* harness.installation.maintenance(
          (yield* harness.installation.resolve()).executablePath,
        );
        expect(overridden.update).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect("new chats start while an update downloads, and a cut update can be tried again", () =>
    Effect.gen(function* () {
      const release = yield* unifiedRelease("linux");
      const downloading = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        platform: "linux",
        previous: true,
        archive: cliArchive,
        registry: release.registry,
        vendor: release.vendor,
        body: Stream.fromEffect(Deferred.succeed(downloading, undefined)).pipe(
          Stream.flatMap(() => Stream.never),
        ),
      });
      const capabilities = yield* harness.installation.maintenance();
      const update = yield* Effect.forkChild(capabilities.update!.run!);
      yield* Deferred.await(downloading);

      const used = yield* harness.installation.acquire().pipe(Effect.scoped);
      expect(used.version).toBe(previousVersion);
      expect((yield* Effect.flip(capabilities.update!.run!)).message).toContain("already running");

      yield* Fiber.interrupt(update);
      expect((yield* harness.installation.state).phase).toBe("cancelled");
      yield* harness.installation.remove();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect("the check of a finished update leaves an installation that runs beside it alone", () =>
    Effect.gen(function* () {
      const release = yield* unifiedRelease("linux");
      const downloading = yield* Deferred.make<void>();
      const { installation } = yield* makeHarness({
        platform: "linux",
        previous: true,
        registry: release.registry,
        vendor: release.vendor,
        body: Stream.fromEffect(Deferred.succeed(downloading, undefined)).pipe(
          Stream.flatMap(() => Stream.never),
        ),
      });
      const { check } = (yield* installation.maintenance()).update!.installation!;
      const started = yield* installation.start;
      yield* Deferred.await(downloading);
      yield* Effect.promise((signal) => check("", previousVersion, signal));
      expect(yield* installation.state).toMatchObject({
        phase: "downloading",
        operationId: started.operationId,
        version: "fixture-new",
        installedVersion: previousVersion,
      });
      // A second press finds the running one, it does not start another beside it.
      expect((yield* installation.start).operationId).toBe(started.operationId);
      yield* installation.cancel(started.operationId!);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect.each([
    { case: "registry SHA-256", tamper: { registry: true } },
    { case: "Google's SHA-512", tamper: { vendor: true } },
  ])("keeps the previous runtime when the download fails the $case", ({ tamper }) =>
    Effect.gen(function* () {
      const release = yield* unifiedRelease("linux", tamper);
      const harness = yield* makeHarness({
        platform: "linux",
        previous: true,
        archive: cliArchive,
        registry: release.registry,
        vendor: release.vendor,
      });
      const capabilities = yield* harness.installation.maintenance();
      expect((yield* Effect.exit(capabilities.update!.run!))._tag).toBe("Failure");
      expect((yield* harness.installation.resolve()).version).toBe(previousVersion);
      expect(harness.validations).toEqual([]);
      expect(capabilities.update!.installation!.sourceChecks!()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect(
    "offers no update when Google's updater is on another version or unreachable, or a legacy release is unpinned",
    () =>
      Effect.gen(function* () {
        const release = yield* unifiedRelease("linux");
        for (const [registry, vendor] of [
          [release.registry, { ...release.vendor, version: "2.0.1" }],
          // No manifest answer: makeHarness fails the request like a dropped connection.
          [release.registry, undefined],
          [
            {
              agents: [
                {
                  id: "antigravity-acp",
                  version: "2.0.0",
                  distribution: {
                    binary: {
                      "linux-x86_64": {
                        archive: "https://dl.google.com/agy-extensions/releases/linux/test.zip",
                        cmd: "./agy_acp_server.par",
                        sha256: release.sha256,
                      },
                    },
                  },
                },
              ],
            },
            release.vendor,
          ],
        ] as const) {
          const harness = yield* makeHarness({
            platform: "linux",
            previous: true,
            archive: cliArchive,
            registry,
            vendor,
            connectTimeout: vendor === undefined,
          });
          const capabilities = yield* harness.installation.maintenance();
          expect(capabilities.latestVersion).toBeNull();
          // What is left of the update is Undo; running it installs nothing.
          yield* capabilities.update!.run!;
          expect((yield* harness.installation.resolve()).version).toBe(previousVersion);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect("an update can be undone while Google's release list cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-agy-undo-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const release = yield* unifiedRelease("linux");
      const online = yield* makeHarness({
        baseDir,
        platform: "linux",
        archive: cliArchive,
        registry: release.registry,
        vendor: release.vendor,
      });
      const root = online.installation.managedDirectory;
      const asset = yield* releaseAsset(cliArchive, "linux");
      yield* writeRelease(root, { ...asset, sha256: previousReleaseId, version: "1.9.0" });
      yield* writeRelease(root, { ...asset, sha256: "2".repeat(64), version: "2.0.0" }, false);
      const { sourceChecks: _, ...installation } = (yield* online.installation.maintenance())
        .update!.installation!;
      const updated = yield* Effect.promise(() =>
        installRelease(
          installation,
          "1.9.0",
          "2.0.0",
          // Switched by a rename, as install does.
          async () => {
            const pointer = path.join(root, "active.json");
            await NodeFSP.writeFile(
              `${pointer}.tmp`,
              encodeJsonString({ releaseId: "2".repeat(64) }),
            );
            await NodeFSP.rename(`${pointer}.tmp`, pointer);
          },
          AbortSignal.timeout(60_000),
        ),
      );
      expect(updated.phase).toBe("updated");

      // After a restart without internet.
      const offline = yield* makeHarness({ baseDir, platform: "linux", connectTimeout: true });
      const capabilities = yield* offline.installation.maintenance();
      expect(capabilities.latestVersion).toBeNull();
      const undone = yield* Effect.promise(() =>
        undoUpdate(capabilities.update!.installation!, updated.id, AbortSignal.timeout(60_000)),
      );
      expect(undone.phase).toBe("undone");
      expect((yield* offline.installation.resolve()).version).toBe("1.9.0");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect.each([
    {
      case: "names another download",
      vendor: (vendor: { readonly url: string }) => ({
        ...vendor,
        url: vendor.url.replace("-123/", "-124/"),
      }),
    },
    { case: "has no valid SHA-512", vendor: (vendor: object) => ({ ...vendor, sha512: "b" }) },
  ])(
    "records a refusal without downloading and keeps the runtime when Google's updater $case",
    ({ vendor }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // The rollout requires a canonical anchor; macOS temp paths resolve through /private.
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-refusal-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const release = yield* unifiedRelease("linux");
        const harness = yield* makeHarness({
          baseDir,
          platform: "linux",
          archive: cliArchive,
          registry: release.registry,
          vendor: vendor(release.vendor),
        });
        yield* writeRelease(harness.installation.managedDirectory, {
          ...(yield* releaseAsset(cliArchive, "linux")),
          sha256: previousReleaseId,
          version: "1.9.0",
        });
        const capabilities = yield* harness.installation.maintenance();
        expect(capabilities.latestVersion).toBe("2.0.0");
        const installation = capabilities.update!.installation!;
        const refusal = yield* Effect.flip(capabilities.update!.run!);
        expect(refusal).toMatchObject({ operation: "verify" });
        // The rollout awaits that same run; Settings reads its record as a source refusal.
        const record = yield* Effect.promise(() =>
          installRelease(
            installation,
            "1.9.0",
            "2.0.0",
            () => Promise.reject(refusal),
            AbortSignal.timeout(60_000),
          ),
        );
        expect(record).toMatchObject({ phase: "failed", sourceRefused: true, from: "1.9.0" });
        expect((yield* Effect.promise(() => lastUpdate(installation)))?.sourceRefused).toBe(true);
        expect(installation.sourceChecks!()).toEqual([]);
        expect(harness.requests.some((url) => url.endsWith(".tar.gz"))).toBe(false);
        expect(harness.validations).toEqual([]);
        expect((yield* harness.installation.resolve()).version).toBe("1.9.0");
        // A separately installed CLI still learns nothing from a refused release.
        const external = yield* harness.installation.maintenance(
          (yield* harness.installation.resolve()).executablePath,
        );
        expect(external).toMatchObject({ update: null, latestVersion: null });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect("checks the Mac signature and Team ID before any candidate runs, staged ones too", () =>
    Effect.gen(function* () {
      const release = yield* unifiedRelease("darwin");
      const checked: Array<readonly [string, string]> = [];
      let refuse = false;
      const harness = yield* makeHarness({
        platform: "darwin",
        arch: "arm64",
        previous: true,
        archive: cliArchive,
        registry: release.registry,
        vendor: release.vendor,
        verifyMacIdentity: async (installed, candidate) => {
          checked.push([installed, candidate]);
          if (refuse) throw new Error("Team ID changed");
          return "team";
        },
        validate: () => Effect.sync(() => expect(checked.length).toBeGreaterThan(0)),
      });
      const old = yield* harness.installation.resolve();
      const versions = harness.path.join(harness.installation.managedDirectory, "versions");

      refuse = true;
      const refused = yield* harness.installation.maintenance();
      expect((yield* Effect.exit(refused.update!.run!))._tag).toBe("Failure");
      expect((yield* harness.installation.resolve()).version).toBe(previousVersion);
      expect(harness.validations).toEqual([]);
      expect(refused.update!.installation!.sourceChecks!()).toEqual([]);
      expect(checked.at(-1)?.[0]).toBe(old.executablePath);
      expect(checked.at(-1)?.[1].endsWith("/runtime/agy")).toBe(true);

      // A candidate staged by an earlier run with Google's bytes is checked the same way before it runs.
      yield* writeRelease(
        harness.installation.managedDirectory,
        {
          ...(yield* releaseAsset(cliArchive, "darwin")),
          version: "2.0.0",
          sha256: release.sha256,
          executable: { name: "agy", bytes: 8 },
          harness: null,
        },
        false,
      );
      yield* harness.fs.writeFileString(
        harness.path.join(versions, release.sha256, "agy"),
        "fake CLI",
      );
      const before = checked.length;
      const staged = yield* harness.installation.maintenance();
      expect((yield* Effect.exit(staged.update!.run!))._tag).toBe("Failure");
      expect(checked.length).toBe(before + 1);
      expect(checked.at(-1)?.[1]).toBe(harness.path.join(versions, release.sha256, "agy"));
      expect(harness.validations).toEqual([]);
      expect((yield* harness.installation.resolve()).version).toBe(previousVersion);

      refuse = false;
      const accepted = yield* harness.installation.maintenance();
      yield* accepted.update!.run!;
      expect((yield* harness.installation.resolve()).version).toBe("2.0.0");
      expect(accepted.update!.installation!.sourceChecks!()).toEqual(["digest", "team"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

it.effect("rechecks a newer managed Antigravity install instead of downgrading to the pin", () =>
  Effect.gen(function* () {
    const pinned = { ...(yield* releaseAsset()), version: "1.4.1" };
    const original = yield* makeHarness({ asset: pinned });
    yield* writeRelease(original.installation.managedDirectory, {
      ...pinned,
      version: "1.5.1",
      sha256: previousReleaseId,
    });
    const h = yield* makeHarness({ baseDir: original.baseDir, asset: pinned });
    expect((yield* h.installation.state).version).toBe("1.5.1");
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: "1.5.1",
      version: "1.5.1",
    });
    expect((yield* h.installation.resolve()).version).toBe("1.5.1");
    expect(h.requests).toEqual([]);
    expect(h.validations.map((entry) => entry.version)).toEqual(["1.5.1"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

if (hostPlatform !== "win32")
  it.effect.each(["linux", "darwin"] as const)(
    "verifies a previously unpacked %s CLI against the vendor archive before reuse",
    (platform) =>
      Effect.gen(function* () {
        for (const matches of [false, true]) {
          const release = yield* unifiedRelease(platform);
          const signed: string[] = [];
          const harness = yield* makeHarness({
            platform,
            ...(platform === "darwin"
              ? {
                  arch: "arm64" as const,
                  verifyMacIdentity: async (_installed: string, candidate: string) => {
                    signed.push(candidate);
                    return "team" as const;
                  },
                }
              : {}),
            previous: true,
            archive: cliArchive,
            registry: release.registry,
            vendor: release.vendor,
          });
          const root = harness.installation.managedDirectory;
          yield* writeRelease(
            root,
            {
              ...(yield* releaseAsset(cliArchive, platform)),
              version: "2.0.0",
              sha256: release.sha256,
              executable: { name: "agy", bytes: 8 },
              harness: null,
            },
            false,
          );
          const entry = harness.path.join(root, "versions", release.sha256, "agy");
          // Same size as Google's "fake CLI", so only the vendor digest tells them apart.
          yield* harness.fs.writeFileString(entry, matches ? "fake CLI" : "evil CLI");
          const capabilities = yield* harness.installation.maintenance();
          const outcome = yield* Effect.exit(capabilities.update!.run!);
          expect(outcome._tag).toBe(matches ? "Success" : "Failure");
          expect((yield* harness.installation.resolve()).version).toBe(
            matches ? "2.0.0" : previousVersion,
          );
          expect(capabilities.update!.installation!.sourceChecks!()).toEqual(
            matches ? (platform === "darwin" ? ["digest", "team"] : ["digest"]) : [],
          );
          expect(signed.includes(entry)).toBe(matches && platform === "darwin");
          if (!matches)
            expect(harness.validations.some((v) => v.executable.executablePath === entry)).toBe(
              false,
            );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

if (hostPlatform !== "win32")
  it.effect.each([
    // The connection dropped, or Google's two lists named different builds for a while.
    { case: "a download that broke off", offline: true, again: true, reason: "Could not download" },
    { case: "lists that disagree", build: "-124/", again: true, reason: "does not confirm" },
    // A busy computer.
    {
      case: "a first start without an answer",
      validate: Effect.never,
      again: true,
      reason: "too long",
    },
    // The release itself.
    {
      case: "a program that does not start",
      validate: Effect.fail(
        new AntigravityInstallation.AntigravityInstallationError({
          operation: "verify",
          detail: "The downloaded Antigravity does not start on this computer.",
        }),
      ),
      again: false,
      reason: "does not start",
    },
    // A Mac whose codesign has no answer says nothing about the release; one that refuses does.
    {
      case: "a signature that could not be checked",
      mac: () => Promise.reject(new NoSignatureVerdictError(new Error("spawn EAGAIN"))),
      again: true,
      reason: "could not check who signed",
    },
    {
      case: "a build signed by someone else",
      mac: () => Promise.reject(new Error("Team ID changed")),
      again: false,
      reason: "signed by someone else",
    },
    { case: "a missing Node", noNode: true, again: true, reason: "Install Node.js" },
  ])("after $case, automatic updates try the release again: $again", (row) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-agy-again-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const platform = row.mac ? "darwin" : "linux";
      const release = yield* unifiedRelease(platform);
      const starting = yield* Deferred.make<void>();
      const { validate } = row;
      const harness = yield* makeHarness({
        baseDir,
        platform,
        ...(row.mac ? { arch: "arm64" as const, verifyMacIdentity: row.mac } : {}),
        archive: cliArchive,
        registry: release.registry,
        vendor: row.build
          ? { ...release.vendor, url: release.vendor.url.replace("-123/", row.build) }
          : release.vendor,
        connectTimeout: row.offline === true,
        ...(validate
          ? {
              validate: () => Deferred.succeed(starting, undefined).pipe(Effect.andThen(validate)),
            }
          : {}),
      });
      yield* writeRelease(harness.installation.managedDirectory, {
        ...(yield* releaseAsset(cliArchive, platform)),
        sha256: previousReleaseId,
        version: "1.9.0",
      });
      const update = (yield* harness.installation.maintenance()).update!;
      const runPromise = yield* FiberSet.makeRuntimePromise();
      const rollout = yield* Effect.promise(() =>
        installRelease(
          // Going back to the old version checks that one, which is fine.
          { ...update.installation!, check: async () => {} },
          "1.9.0",
          "2.0.0",
          () =>
            runPromise(
              row.noNode
                ? update.run!.pipe(Effect.provideService(HostProcess.IsExecutable, true))
                : update.run!,
            ),
          AbortSignal.timeout(60_000),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      if (validate === Effect.never) {
        yield* Deferred.await(starting);
        yield* TestClock.adjust("90 seconds");
      }
      const record = yield* Fiber.join(rollout);
      expect(record).toMatchObject({ phase: "failed", from: "1.9.0", to: "2.0.0" });
      expect(record.reason).toContain(row.reason);
      const later = Date.parse(record.at) + 31 * 60_000;
      expect(skipRelease(record, "2.0.0", later)).toBe(!row.again);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
