import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ModelCapabilities } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  statBinaryFingerprint,
  statPathsFingerprint,
} from "./snapshotProbe.ts";

const OPENCODE_CUSTOM_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "variant",
      label: "Reasoning",
      type: "select",
      options: [{ id: "medium", label: "Medium", isDefault: true }],
      currentValue: "medium",
    },
    {
      id: "agent",
      label: "Agent",
      type: "select",
      options: [{ id: "build", label: "Build", isDefault: true }],
      currentValue: "build",
    },
  ],
});

describe("providerModelsFromSettings", () => {
  it("adds what an entry says about its model to the driver's own options", () => {
    const [model] = providerModelsFromSettings(
      [],
      [{ slug: "mine", capabilities: { contextWindow: 200_000 } }],
      { ...OPENCODE_CUSTOM_MODEL_CAPABILITIES, imageInput: true },
    );
    expect(model?.capabilities).toEqual({
      contextWindow: 200_000,
      ...OPENCODE_CUSTOM_MODEL_CAPABILITIES,
    });
  });

  it("applies the provided capabilities to custom models", () => {
    const models = providerModelsFromSettings(
      [],
      ["openai/gpt-5"],
      OPENCODE_CUSTOM_MODEL_CAPABILITIES,
    );

    expect(models).toEqual([
      {
        slug: "openai/gpt-5",
        name: "openai/gpt-5",
        isCustom: true,
        capabilities: OPENCODE_CUSTOM_MODEL_CAPABILITIES,
      },
    ]);
  });

  it("keeps an entry's own name and capabilities over the driver default", () => {
    const capabilities = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast Mode", type: "boolean" }],
    });
    const models = providerModelsFromSettings(
      [],
      ["bare", { slug: "named", name: "Named", capabilities }],
      OPENCODE_CUSTOM_MODEL_CAPABILITIES,
    );

    expect(models).toEqual([
      {
        slug: "bare",
        name: "bare",
        isCustom: true,
        capabilities: OPENCODE_CUSTOM_MODEL_CAPABILITIES,
      },
      { slug: "named", name: "Named", isCustom: true, capabilities },
    ]);
  });

  it("renames a built-in model when a named entry uses its slug", () => {
    const capabilities = createModelCapabilities({ optionDescriptors: [] });
    const models = providerModelsFromSettings(
      [
        {
          slug: "gpt-5.5",
          name: "GPT-5.5",
          shortName: "5.5",
          isCustom: false,
          capabilities,
        },
      ],
      [{ slug: "gpt-5.5", name: "Team GPT" }],
      capabilities,
    );

    expect(models).toEqual([{ slug: "gpt-5.5", name: "Team GPT", isCustom: false, capabilities }]);
  });

  it("preserves a custom slug that collides with a provider alias", () => {
    const capabilities = createModelCapabilities({ optionDescriptors: [] });
    const models = providerModelsFromSettings(
      [
        {
          slug: "claude-opus-4-8",
          name: "Claude Opus 4.8",
          isCustom: false,
          capabilities,
        },
      ],
      [" opus "],
      capabilities,
    );

    expect(models.map((model) => model.slug)).toEqual(["claude-opus-4-8", "opus"]);
    expect(models[1]?.isCustom).toBe(true);
  });
});

describe("parseGenericCliVersion", () => {
  it("parses a bare version", () => {
    expect(parseGenericCliVersion("1.14.19")).toBe("1.14.19");
  });

  it("parses a v-prefixed version", () => {
    expect(parseGenericCliVersion("opencode v2.0.3")).toBe("2.0.3");
    expect(parseGenericCliVersion("v22.19.0")).toBe("22.19.0");
  });

  it("parses a version embedded in other output", () => {
    expect(parseGenericCliVersion("codex-cli 0.53.0 (build abc)")).toBe("0.53.0");
  });

  it("returns null when no version is present", () => {
    expect(parseGenericCliVersion("no version here")).toBeNull();
  });

  it("ignores versions glued to other word characters", () => {
    expect(parseGenericCliVersion("build2.0.3artifact")).toBeNull();
  });
});

describe("ProviderCommandNotFoundError", () => {
  it("classifies normalized platform failures without parsing messages", () => {
    expect(
      isCommandMissingCause(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "arbitrary host detail",
        }),
      ),
    ).toBe(true);
    expect(isCommandMissingCause(new Error("spawn provider ENOENT"))).toBe(false);
  });

  it.effect("retains safe failed-command diagnostics without process output", () => {
    const stderr = "'codex' is not recognized: secret-token-value";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(9009)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.encodeText(Stream.make(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    return Effect.gen(function* () {
      const error = yield* spawnAndCollect(
        "C:\\tools\\codex.cmd",
        ChildProcess.make("codex", ["--version"]),
      ).pipe(
        Effect.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.flip,
      );

      if (error._tag !== "ProviderCommandNotFoundError") {
        throw new Error(`Unexpected error: ${error._tag}`);
      }

      expect(error.binaryPath).toBe("C:\\tools\\codex.cmd");
      expect(error.exitCode).toBe(9009);
      expect(error.stdoutLength).toBe(0);
      expect(error.stderrLength).toBe(stderr.length);
      expect(error.message).toBe(
        "Provider command C:\\tools\\codex.cmd was not found (exit code 9009).",
      );
      expect(isCommandMissingCause(error)).toBe(true);
      expect(error).not.toHaveProperty("stdout");
      expect(error).not.toHaveProperty("stderr");
      expect(error.message).not.toContain("secret-token-value");
    });
  });
});

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

it.effect.skipIf(windowsHost)(
  "spawnAndCollect ends a program that ignores the request to stop",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stuck-program-" });
      const started = `${directory}/started`;
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [started]));
      const program = `trap '' TERM; echo $$ > '${started}'; while :; do sleep 0.1; done`;
      const check = yield* spawnAndCollect("sh", ChildProcess.make("sh", ["-c", program])).pipe(
        Effect.timeoutOption("4 seconds"),
        Effect.forkChild,
      );
      yield* fs.readFileString(started);
      yield* TestClock.adjust("4 seconds");
      expect(Option.isNone(yield* Fiber.join(check))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("stat fingerprints", () => {
  // npm tarballs pin every file to this mtime (1985-10-26), in epoch seconds.
  const pinnedMtime = 499_162_500;

  it.effect(
    "statPathsFingerprint sees a file appear, be replaced atomically in place of itself, and go",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "stat-paths-" });
        const file = path.join(dir, "auth.json");
        const fingerprint = statPathsFingerprint([file]).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );

        const missing = yield* fingerprint;
        expect(missing).not.toBeNull();

        yield* fs.writeFileString(file, "aaaa");
        yield* fs.utimes(file, pinnedMtime, pinnedMtime);
        const first = yield* fingerprint;
        expect(first).not.toBe(missing);
        expect(yield* fingerprint).toBe(first);

        // Same size and the same pinned mtime, as a package install leaves them.
        const replacement = path.join(dir, "auth.json.tmp");
        yield* fs.writeFileString(replacement, "bbbb");
        yield* fs.utimes(replacement, pinnedMtime, pinnedMtime);
        yield* fs.rename(replacement, file);
        expect(yield* fingerprint).not.toBe(first);

        yield* fs.remove(file);
        expect(yield* fingerprint).toBe(missing);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("statPathsFingerprint returns null for an error other than a missing file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "stat-paths-" });
      const notADirectory = path.join(dir, "file");
      yield* fs.writeFileString(notADirectory, "x");
      const result = yield* statPathsFingerprint([path.join(notADirectory, "child")]).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      expect(result).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)(
    "statBinaryFingerprint follows a repointed symlink to an identical-looking binary",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "stat-binary-" });
        const binaries = ["v1", "v2"].map((name) => path.join(dir, name));
        for (const binary of binaries) {
          yield* fs.writeFileString(binary, "#!/bin/sh\n");
          yield* fs.chmod(binary, 0o755);
          yield* fs.utimes(binary, pinnedMtime, pinnedMtime);
        }
        const link = path.join(dir, "tool");
        yield* fs.symlink(binaries[0]!, link);
        const fingerprint = statBinaryFingerprint(link, { PATH: "" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );

        const before = yield* fingerprint;
        expect(before).not.toBeNull();
        expect(yield* fingerprint).toBe(before);

        const next = path.join(dir, "tool.next");
        yield* fs.symlink(binaries[1]!, next);
        yield* fs.rename(next, link);
        expect(yield* fingerprint).not.toBe(before);

        const missing = yield* statBinaryFingerprint(path.join(dir, "absent"), { PATH: "" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        expect(missing).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
