import { antigravityGlobalMcpServers } from "./AntigravityAcpSupport.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  antigravityMcpServers,
  antigravityPermissionMode,
  antigravitySupportsEmbeddedMedia,
  applyAntigravityAcpModelSelection,
  antigravityClientInfo,
  buildAntigravityPrompt,
} from "./AntigravityAcpSupport.ts";

it("requests lazy MCP only for T3's server on supported agy releases", () => {
  const servers = [
    { name: "t3-code", command: "/cli", args: [], env: [], _meta: { existing: true } },
    { name: "other", command: "/other", args: [], env: [] },
  ] satisfies ReadonlyArray<EffectAcpSchema.McpServer>;
  const handshake = (version: string) =>
    ({
      protocolVersion: 1,
      agentInfo: { name: "Antigravity ACP Server", version },
    }) satisfies EffectAcpSchema.InitializeResponse;
  expect(antigravityMcpServers(servers, handshake("1.5.16"))).toBe(servers);
  expect(antigravityMcpServers(servers, { protocolVersion: 1 })).toBe(servers);
  expect(antigravityMcpServers(servers, handshake("1.5.17"))).toEqual([
    { ...servers[0], _meta: { existing: true, antigravity: { forceAllToolsEager: false } } },
    servers[1],
  ]);
  const withoutMetadata = { name: "t3-code", command: "/cli", args: [], env: [] };
  expect(antigravityMcpServers([withoutMetadata], handshake("1.5.17"))).toEqual([
    { ...withoutMetadata, _meta: { antigravity: { forceAllToolsEager: false } } },
  ]);
});

const modelConfig = {
  id: "model",
  name: "Model",
  type: "select",
  currentValue: "gemini-default",
  options: [
    { value: "gemini-default", name: "Gemini default" },
    { value: "gemini-saved", name: "Gemini saved" },
  ],
} satisfies EffectAcpSchema.SessionConfigOption;

function makeModelRuntime(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [modelConfig],
  failure?: EffectAcpErrors.AcpError,
) {
  const selections: string[] = [];
  const setModel = Effect.fn("AntigravityAcpSupportTest.setModel")(function* (model: string) {
    if (failure) return yield* failure;
    selections.push(model);
  });
  const setConfigOption = Effect.fn("AntigravityAcpSupportTest.setConfigOption")(function* (
    configId: string,
    value: string | boolean,
    options?: { readonly allowUnlistedValue?: boolean },
  ) {
    if (failure) return yield* failure;
    selections.push(
      `${configId}=${String(value)}${options?.allowUnlistedValue === true ? " (unlisted)" : ""}`,
    );
    return { configOptions };
  });
  return {
    runtime: { getConfigOptions: Effect.succeed(configOptions), setModel, setConfigOption },
    selections,
  };
}

describe("applyAntigravityAcpModelSelection", () => {
  it.effect("restores the saved model instead of the cold-resume default", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-saved",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["gemini-saved"]);
    }),
  );

  it.effect("reapplies an explicit selection even when setup reports the same model", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime([
        { ...modelConfig, currentValue: "gemini-saved" },
      ]);
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-saved",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["gemini-saved"]);
    }),
  );

  it.effect.each([undefined, null, ANTIGRAVITY_DEFAULT_MODEL])(
    "uses the native default for %s without sending an internal model ID",
    (requestedModel) =>
      Effect.gen(function* () {
        const { runtime, selections } = makeModelRuntime();
        const model = yield* applyAntigravityAcpModelSelection({
          runtime,
          model: requestedModel,
          mapError: (cause) => cause,
        });

        expect(model).toBe("gemini-default");
        expect(selections).toEqual([]);
      }),
  );

  it.effect("selects the manifest default for the alias when the account offers it", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-saved",
        mapError: (cause) => cause,
      });
      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["gemini-saved"]);

      const { runtime: other, selections: otherSelections } = makeModelRuntime();
      const fallback = yield* applyAntigravityAcpModelSelection({
        runtime: other,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-not-offered",
        mapError: (cause) => cause,
      });
      expect(fallback).toBe("gemini-default");
      expect(otherSelections).toEqual([]);
    }),
  );

  it.effect.each(["gemini-removed", "Gemini saved", "gemini-saved[reasoning=high]"])(
    "rejects unavailable or non-native model ID %s without selecting a fallback",
    (model) =>
      Effect.gen(function* () {
        // What agy 1.6.3 answers for an ID it does not know.
        const { runtime, selections } = makeModelRuntime(
          [modelConfig],
          EffectAcpErrors.AcpRequestError.invalidParams(`Unknown model ID: ${model}`),
        );
        const error = yield* applyAntigravityAcpModelSelection({
          runtime,
          model,
          mapError: (cause) => cause,
        }).pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "AcpRequestError",
          code: -32602,
          errorMessage: expect.stringContaining(`'${model}' is unavailable`),
        });
        expect(selections).toEqual([]);
      }),
  );

  it.effect("asks agy for a model that was added after the session opened", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-new",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-new");
      expect(selections).toEqual(["model=gemini-new (unlisted)"]);
    }),
  );

  it.effect("accepts exact model IDs from grouped native options", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime([
        {
          ...modelConfig,
          options: [{ groupId: "gemini", name: "Gemini", options: modelConfig.options }],
        },
      ]);
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-saved",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["gemini-saved"]);
    }),
  );

  it.effect("reports a native model-selection failure through the adapter error mapper", () =>
    Effect.gen(function* () {
      const nativeError = EffectAcpErrors.AcpRequestError.invalidParams("Model access changed.");
      const { runtime } = makeModelRuntime([modelConfig], nativeError);
      const error = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-saved",
        mapError: (cause) => ({ operation: "select-model", cause }),
      }).pipe(Effect.flip);

      expect(error).toEqual({ operation: "select-model", cause: nativeError });
    }),
  );
});

describe("antigravityPermissionMode", () => {
  it.each([
    { runtimeMode: "approval-required", nativeMode: "default" },
    { runtimeMode: "auto", nativeMode: "default" },
    { runtimeMode: "auto-accept-edits", nativeMode: "auto_edit" },
    { runtimeMode: "full-access", nativeMode: "yolo" },
  ] satisfies ReadonlyArray<{ runtimeMode: RuntimeMode; nativeMode: string }>)(
    "maps $runtimeMode to $nativeMode",
    ({ runtimeMode, nativeMode }) => {
      expect(antigravityPermissionMode(runtimeMode)).toBe(nativeMode);
    },
  );
});

const imageAttachment = {
  type: "image",
  id: "thread-00000000-0000-4000-8000-000000000001",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 1,
} satisfies ChatAttachment;

const textAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000002-tsx",
  name: "example.tsx",
  mimeType: "application/octet-stream",
  sizeBytes: 1,
} satisfies ChatAttachment;

const pdfAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000003-pdf",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1,
} satisfies ChatAttachment;

const makeAttachmentFixture = Effect.fn("AntigravityAcpSupportTest.makeAttachmentFixture")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-antigravity-attachments-",
    });
    const write = Effect.fn("AntigravityAcpSupportTest.writeAttachment")(function* (
      attachment: ChatAttachment,
      content: string | Uint8Array,
    ) {
      const filePath = resolveAttachmentPath({ attachmentsDir, attachment });
      if (filePath === null) throw new Error("Invalid test attachment path.");
      if (typeof content === "string") yield* fs.writeFileString(filePath, content);
      else yield* fs.writeFile(filePath, content);
      return { filePath, uri: (yield* path.toFileUrl(filePath)).href };
    });
    return { fs, attachmentsDir, write };
  },
);

// The fake encoder only needs a PNG header and enough bytes to qualify for conversion.
function screenshot() {
  const png = Buffer.alloc(512 * 1024);
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ", "base64").copy(png);
  return png;
}
const losslessWebp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");

it.layer(NodeServices.layer)("buildAntigravityPrompt", (it) => {
  it.effect("sends image bytes as native image content alongside the user prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY9kAAAAASUVORK5CYII=",
        "base64",
      );
      yield* fixture.write(imageAttachment, bytes);
      const prompt = yield* buildAntigravityPrompt({
        input: "  Explain this image.  ",
        attachments: [imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([
        { type: "text", text: "Explain this image." },
        { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      ]);
    }),
  );

  it.effect("fits exactly 16 MiB of base64 audio and sends one more raw byte by path", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const audio = { ...textAttachment, name: "recording.wav", mimeType: "audio/wav" };
      const { filePath } = yield* fixture.write(audio, "");
      const input = {
        input: undefined,
        attachments: [audio],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { audio: true },
      };
      yield* fixture.fs.truncate(filePath, 12 * 1024 * 1024);
      const [block] = yield* buildAntigravityPrompt(input);
      expect(block?.type === "audio" && block.data.length).toBe(16 * 1024 * 1024);

      yield* fixture.fs.truncate(filePath, 12 * 1024 * 1024 + 1);
      const byPath = yield* buildAntigravityPrompt(input).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () => Stream.die("Audio over budget must stay on disk"),
        }),
      );
      expect(byPath).toEqual([
        { type: "text", text: expect.stringContaining(`Use read_file on ${filePath}`) },
      ]);
    }),
  );

  it.effect("counts padding per block and leaves room for smaller attachments after a miss", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const audio = { ...textAttachment, name: "voice.m4a", mimeType: "audio/mp4" };
      const { filePath } = yield* fixture.write(audio, "abcd");
      const image = yield* fixture.write(imageAttachment, "a");
      const prompt = yield* buildAntigravityPrompt({
        input: "Compare.",
        attachments: [imageAttachment, audio, imageAttachment, imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true },
        remainingInlineMediaBytes: 8,
      });
      expect(prompt).toEqual([
        { type: "text", text: "Compare." },
        { type: "image", data: "YQ==", mimeType: "image/png" },
        { type: "text", text: expect.stringContaining(`Use read_file on ${filePath}`) },
        { type: "image", data: "YQ==", mimeType: "image/png" },
        { type: "text", text: expect.stringContaining(`Use read_file on ${image.filePath}`) },
      ]);
    }),
  );

  it.effect("checks the encoded size again when a file grows after stat", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const image = yield* fixture.write(imageAttachment, "a");
      const prompt = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true },
        remainingInlineMediaBytes: 4,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stat: (path) =>
            fixture.fs.stat(path).pipe(Effect.tap(() => fixture.fs.writeFileString(path, "abcd"))),
        }),
      );
      expect(prompt).toEqual([
        { type: "text", text: expect.stringContaining(`Use read_file on ${image.filePath}`) },
      ]);
    }),
  );

  it.effect("uses original paths without reading or converting media when no budget remains", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const audio = { ...textAttachment, name: "voice.m4a", mimeType: "audio/mp4" };
      const voice = yield* fixture.write(audio, "a");
      const screen = yield* fixture.write(imageAttachment, screenshot());
      const prompt = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [audio, imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: false },
        remainingInlineMediaBytes: 0,
        mediaSpawner: { exitCode: () => Effect.die("Exhausted sessions skip FFmpeg") },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () => Stream.die("Exhausted sessions must not read media"),
        }),
      );
      expect(prompt).toEqual([
        { type: "resource_link", uri: voice.uri, name: audio.name, mimeType: audio.mimeType },
        { type: "text", text: expect.stringContaining(`Use read_file on ${voice.filePath}`) },
        { type: "text", text: expect.stringContaining(`Use read_file on ${screen.filePath}`) },
      ]);
    }),
  );

  it.effect("fits a smaller lossless WebP and audio without rewriting the saved screenshot", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const png = screenshot();
      const original = yield* fixture.write(imageAttachment, png);
      const audio = { ...textAttachment, name: "voice.wav", mimeType: "audio/wav" };
      yield* fixture.write(audio, "a");
      const data = losslessWebp.toString("base64");
      let output = "";
      const prompt = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [imageAttachment, audio],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true },
        remainingInlineMediaBytes: data.length + 4,
        mediaSpawner: {
          exitCode: (command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") return yield* Effect.die("Expected FFmpeg");
              expect(command.command).toBe("ffmpeg");
              expect(command.args.join(" ")).toContain("-c:v libwebp -pix_fmt bgra -lossless 1");
              output = command.args.at(-1)!;
              yield* fixture.fs.writeFile(output, losslessWebp);
              return ChildProcessSpawner.ExitCode(0);
            }),
        },
      });
      expect(prompt).toEqual([
        { type: "image", mimeType: "image/webp", data },
        { type: "audio", mimeType: "audio/wav", data: "YQ==" },
      ]);
      expect(yield* fixture.fs.exists(output)).toBe(false);
      expect(png.equals(yield* fixture.fs.readFile(original.filePath))).toBe(true);
    }),
  );

  it.effect.each(["unavailable", "missing", "larger", "lossy", "resized", "truncated"])(
    "keeps the original PNG when WebP is %s",
    (result) =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const png = screenshot();
        yield* fixture.write(imageAttachment, png);
        const [block] = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [imageAttachment],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { image: true },
          mediaSpawner: {
            exitCode: (command) =>
              Effect.gen(function* () {
                if (command._tag !== "StandardCommand") return yield* Effect.die("Expected FFmpeg");
                if (result === "unavailable") return ChildProcessSpawner.ExitCode(1);
                if (result === "missing") return ChildProcessSpawner.ExitCode(0);
                const output = Buffer.from(losslessWebp);
                if (result === "lossy") output.write("VP8 ", 12);
                if (result === "resized") output[21] = 1;
                const dest = command.args.at(-1)!;
                yield* fixture.fs.writeFile(dest, output);
                if (result === "larger") yield* fixture.fs.truncate(dest, png.length + 1);
                if (result === "truncated") yield* fixture.fs.truncate(dest, output.length - 1);
                return ChildProcessSpawner.ExitCode(0);
              }),
          },
        });
        expect(block?.type === "image" && block.mimeType).toBe("image/png");
        expect(block?.type === "image" && block.data === png.toString("base64")).toBe(true);
      }),
  );

  it.effect.each(["animation", "16-bit", "profile", "custom gamma", "huge dimensions"])(
    "skips WebP for a PNG with %s",
    (kind) =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const png = screenshot();
        if (kind === "animation") png.write("acTL", 37);
        if (kind === "16-bit") png[24] = 16;
        if (kind === "profile") png.write("iCCP", 37);
        if (kind === "custom gamma") png.write("gAMA", 37);
        if (kind === "huge dimensions") png.writeUInt32BE(30_000_000, 16);
        yield* fixture.write(imageAttachment, png);
        const [block] = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [imageAttachment],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { image: true },
          mediaSpawner: { exitCode: () => Effect.die("This PNG must not be converted") },
        });
        expect(block?.type === "image" && block.mimeType).toBe("image/png");
      }),
  );

  it.effect("bounds a stalled encoder and falls back to read_file if the PNG cannot fit", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const original = yield* fixture.write(imageAttachment, screenshot());
      const started = yield* Deferred.make<void>();
      const build = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true },
        remainingInlineMediaBytes: 1024,
        mediaSpawner: {
          exitCode: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(build)).toEqual([
        { type: "text", text: expect.stringContaining(`Use read_file on ${original.filePath}`) },
      ]);
    }),
  );

  it.effect.each(["utf8", "utf16le", "utf16be"] as const)(
    "embeds %s code from the selected environment and keeps the upload in place",
    (encoding) =>
      Effect.gen(function* () {
        const selectedEnvironment = yield* makeAttachmentFixture();
        const otherEnvironment = yield* makeAttachmentFixture();
        const source = '  const name = "caf\u00e9 🚀";\r\n';
        const bytes =
          encoding === "utf8" ? Buffer.from(source) : Buffer.from("\ufeff" + source, "utf16le");
        if (encoding === "utf16be") bytes.swap16();
        const upload = yield* selectedEnvironment.write(textAttachment, bytes);
        yield* otherEnvironment.write(textAttachment, "Different environment.");
        const prompt = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [textAttachment],
          attachmentsDir: selectedEnvironment.attachmentsDir,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        });

        expect(prompt).toEqual([
          {
            type: "resource",
            resource: { uri: upload.uri, mimeType: "application/octet-stream", text: source },
          },
        ]);
        expect(Buffer.from(yield* selectedEnvironment.fs.readFile(upload.filePath))).toEqual(bytes);
        expect(
          yield* selectedEnvironment.fs.readDirectory(selectedEnvironment.attachmentsDir),
        ).toHaveLength(1);
      }),
  );

  it.effect("keeps folded clipboard text out of native context", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const pastedText = {
        ...textAttachment,
        name: "pasted-text.txt",
        mimeType: "text/plain",
        source: { _tag: "pasted-text" as const },
      } satisfies ChatAttachment;
      yield* fixture.write(pastedText, "A very large crash report");

      const prompt = yield* buildAntigravityPrompt({
        input: "Inspect the pasted text only as needed.",
        attachments: [pastedText],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([{ type: "text", text: "Inspect the pasted text only as needed." }]);
    }),
  );

  it.effect("rejects missing folded clipboard text", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const pastedText = {
        ...textAttachment,
        name: "pasted-text.txt",
        mimeType: "text/plain",
        source: { _tag: "pasted-text" as const },
      } satisfies ChatAttachment;

      const error = yield* buildAntigravityPrompt({
        input: "Inspect the pasted text only as needed.",
        attachments: [pastedText],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "Could not read attachment 'pasted-text.txt'.",
      });
    }),
  );

  it.effect.each([
    { name: "archive.zip", mimeType: "application/zip" },
    { name: "large.pdf", mimeType: "application/pdf", sizeBytes: 75_000_000 },
    { name: "large.txt", mimeType: "text/plain", sizeBytes: 1024 * 1024 + 1 },
  ])("keeps $name as a file path without reading or spending the native media budget", (file) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const attachment = { ...textAttachment, sizeBytes: 50 * 1024 * 1024, ...file };
      const upload = yield* fixture.write(attachment, "");
      yield* fixture.fs.truncate(upload.filePath, attachment.sizeBytes);
      const pdf = yield* fixture.write(pdfAttachment, "");
      yield* fixture.fs.truncate(pdf.filePath, 50 * 1024 * 1024);
      const input = `Inspect the file at ${upload.filePath}`;
      const prompt = yield* buildAntigravityPrompt({
        input,
        attachments: [attachment, pdfAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () => {
            throw new Error("Path attachments must not be read into the prompt");
          },
        }),
      );
      expect(prompt).toEqual([
        { type: "text", text: input },
        { type: "resource_link", uri: pdf.uri, name: "report.pdf", mimeType: "application/pdf" },
      ]);
    }),
  );

  it.effect.each([
    {
      name: "clip.MOV",
      declared: "application/octet-stream",
      mimeType: "video/quicktime",
      size: 20 * 1024 * 1024,
    },
    { name: "clip.mp4", declared: "video/mp4", mimeType: "video/mp4", size: 123 },
    { name: "large.mp4", declared: "video/mp4", mimeType: "video/mp4", size: 20 * 1024 * 1024 + 1 },
    { name: "large.wav", declared: "audio/wav", mimeType: "audio/wav", size: 20 * 1024 * 1024 + 1 },
    { name: "recording.aiff", declared: "audio/aiff", mimeType: "audio/aiff", size: 123 },
  ])("links $name with a native viewer instruction", ({ name, declared, mimeType, size }) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const attachment = { ...textAttachment, name, mimeType: declared };
      const file = yield* fixture.write(attachment, "");
      yield* fixture.fs.truncate(file.filePath, size);
      const prompt = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [attachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { audio: true, embeddedContext: true },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () => Stream.die("Must not read media for a link"),
        }),
      );
      expect(prompt).toEqual([
        { type: "resource_link", uri: file.uri, name, mimeType },
        {
          type: "text",
          text: `${size > 20 * 1024 * 1024 ? "Over the 20 MiB inline limit. " : ""}Use read_file on ${file.filePath} for native media.`,
        },
      ]);
    }),
  );

  it.effect("opens M4A through a session-scoped MP4 copy with identical bytes", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const attachment = { ...textAttachment, name: "voice.m4a", mimeType: "audio/mp4" };
      const original = yield* fixture.write(attachment, "MPEG-4 audio");
      const path = yield* Path.Path;
      const copy = yield* Effect.scoped(
        Effect.gen(function* () {
          const blocks = yield* buildAntigravityPrompt({
            input: undefined,
            attachments: [attachment],
            attachmentsDir: fixture.attachmentsDir,
            promptCapabilities: { audio: false, embeddedContext: true },
          });
          const link = blocks[0];
          if (link?.type !== "resource_link") throw new Error("Missing media link");
          const file = yield* path.fromFileUrl(new URL(link.uri));
          expect(file).toMatch(/\.mp4$/);
          expect(yield* fixture.fs.readFileString(file)).toBe("MPEG-4 audio");
          expect(blocks[1]).toEqual({
            type: "text",
            text: `Use read_file on ${file} for native media.`,
          });
          return file;
        }),
      );
      expect(yield* fixture.fs.exists(copy)).toBe(false);
      expect(yield* fixture.fs.readFileString(original.filePath)).toBe("MPEG-4 audio");
      expect(
        yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [attachment],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { audio: true },
        }),
      ).toEqual([
        {
          type: "audio",
          mimeType: "audio/mp4",
          data: Buffer.from("MPEG-4 audio").toString("base64"),
        },
      ]);
    }),
  );

  it.effect.each(["aac", "flac"])("preserves %s audio with a stream-copy remux", (ext) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const media = { ...textAttachment, name: `voice.${ext}`, mimeType: `audio/${ext}` };
      const source = yield* fixture.write(media, "audio frames");
      const input = {
        input: undefined,
        attachments: [media],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { audio: false },
      };
      const prepared = yield* buildAntigravityPrompt({
        ...input,
        mediaSpawner: {
          exitCode: (command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand")
                return yield* Effect.die("Expected a single remux process");
              expect(command.command).toBe("ffmpeg");
              expect(command.args.join(" ")).toContain(
                `-f ${ext} -i ${source.filePath} -map 0:a:0 -c:a copy`,
              );
              const dest = command.args.at(-1)!;
              yield* fixture.fs.writeFileString(dest, "audio packets in MP4");
              return ChildProcessSpawner.ExitCode(0);
            }),
        },
      });
      const link = prepared[0];
      if (link?.type !== "resource_link") return yield* Effect.die("Missing MP4 link");
      expect(link.mimeType).toBe("audio/mp4");
      expect(link.uri.endsWith("/audio.mp4")).toBe(true);

      const failed = yield* buildAntigravityPrompt({
        ...input,
        mediaSpawner: { exitCode: () => Effect.succeed(ChildProcessSpawner.ExitCode(1)) },
      });
      expect(failed).toEqual([
        { type: "resource_link", uri: source.uri, name: media.name, mimeType: media.mimeType },
        {
          type: "text",
          text: `Use read_file on a lossless MP4 remux of ${source.filePath} for native media.`,
        },
      ]);
      expect(yield* buildAntigravityPrompt(input)).toEqual(failed);
      yield* fixture.fs.truncate(source.filePath, 20 * 1024 * 1024 + 1);
      const oversized = yield* buildAntigravityPrompt({
        ...input,
        mediaSpawner: { exitCode: () => Effect.die("Oversized media must stay on disk") },
      });
      expect(oversized[0]).toEqual(failed[0]);
      expect(oversized[1]).toMatchObject({
        text: expect.stringContaining("Over the 20 MiB inline limit."),
      });
    }),
  );

  it.effect.each([undefined, {}, { image: false, audio: false, embeddedContext: false }])(
    "keeps attachments path-only when native prompt capabilities are absent: %s",
    (promptCapabilities) =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const audio = {
          ...textAttachment,
          id: "unsupported-audio",
          name: "audio.wav",
          mimeType: "audio/wav",
        };
        const gifAttachment = {
          ...imageAttachment,
          id: "unsupported-gif",
          name: "animation.gif",
          mimeType: "image/gif",
        };
        const gif = yield* fixture.write(gifAttachment, "GIF89a");
        const image = yield* fixture.write(imageAttachment, "pixels");
        const pdf = yield* fixture.write(pdfAttachment, "%PDF-1.7");
        const text = yield* fixture.write(textAttachment, "hello");
        const sound = yield* fixture.write(audio, "RIFF");
        const input = `Read ${image.filePath}, ${gif.filePath}, ${pdf.filePath}, ${text.filePath}, and ${sound.filePath}`;
        const prompt = yield* buildAntigravityPrompt({
          input,
          attachments: [imageAttachment, gifAttachment, pdfAttachment, textAttachment, audio],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            stream: () =>
              Effect.die("Unnegotiated attachments must not be read").pipe(Stream.fromEffect),
          }),
        );
        expect(prompt).toEqual([
          { type: "text", text: input },
          { type: "resource_link", uri: sound.uri, name: audio.name, mimeType: audio.mimeType },
          { type: "text", text: `Use read_file on ${sound.filePath} for native media.` },
        ]);
        expect(
          yield* buildAntigravityPrompt({
            input: "Continue",
            attachments: [],
            attachmentsDir: fixture.attachmentsDir,
            promptCapabilities,
          }),
        ).toEqual([{ type: "text", text: "Continue" }]);
      }),
  );

  it.effect.each(["audio/wav", "audio/wav;codecs=1", "Audio/WAV \t; codecs=1"])(
    "sends supported audio files as native audio content (%s)",
    (mimeType) =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const audioAttachment = {
          ...textAttachment,
          id: "recording-1",
          name: "recording.wav",
          mimeType,
        } satisfies ChatAttachment;
        const bytes = Buffer.from("RIFF....WAVEfmt ", "latin1");
        yield* fixture.write(audioAttachment, bytes);
        const prompt = yield* buildAntigravityPrompt({
          input: "Transcribe this.",
          attachments: [audioAttachment],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        });

        expect(prompt).toEqual([
          { type: "text", text: "Transcribe this." },
          { type: "audio", data: bytes.toString("base64"), mimeType: "audio/wav" },
        ]);
      }),
  );

  it.effect("uses a PDF file resource link without copying or reading its bytes", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const upload = yield* fixture.write(pdfAttachment, "%PDF-1.7\n");
      const forbidFileAccess = () =>
        Effect.die("PDF prompt construction must only inspect the file.");
      const prompt = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [pdfAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          readFile: forbidFileAccess,
          writeFile: forbidFileAccess,
          writeFileString: forbidFileAccess,
          copyFile: forbidFileAccess,
          copy: forbidFileAccess,
          rename: forbidFileAccess,
        }),
      );

      expect(prompt).toEqual([
        { type: "resource_link", uri: upload.uri, name: "report.pdf", mimeType: "application/pdf" },
      ]);
    }),
  );

  it.effect.each([undefined, {}, { image: false }, { image: true }])(
    "keeps unsupported image formats path-only with capabilities %s",
    (promptCapabilities) =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const attachment = { ...imageAttachment, name: "animation.gif", mimeType: "image/gif" };
        const upload = yield* fixture.write(attachment, "GIF89a");
        const input = `Analyze the image at ${upload.filePath}`;
        const prompt = yield* buildAntigravityPrompt({
          input,
          attachments: [attachment],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            stream: () => Effect.die("Unsupported images must not be read").pipe(Stream.fromEffect),
          }),
        );

        expect(prompt).toEqual([{ type: "text", text: input }]);
      }),
  );

  it.effect("rejects oversized images using file size instead of upload metadata", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const upload = yield* fixture.write(imageAttachment, "");
      yield* fixture.fs.truncate(upload.filePath, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1);
      const error = yield* buildAntigravityPrompt({
        input: "Read this attachment.",
        attachments: [imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        remainingInlineMediaBytes: 0,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: expect.stringContaining("'screen.png' is too large"),
      });
    }),
  );

  it.effect("keeps PDF overflow on the file-path route", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const secondAttachment = {
        ...pdfAttachment,
        id: `${pdfAttachment.id}-second`,
        name: "second.pdf",
      };
      const first = yield* fixture.write(pdfAttachment, "");
      const second = yield* fixture.write(secondAttachment, "");
      yield* fixture.fs.truncate(first.filePath, (50 * 1024 * 1024) / 2);
      yield* fixture.fs.truncate(second.filePath, (50 * 1024 * 1024) / 2);
      const input = {
        input: `Read ${first.filePath} and ${second.filePath}`,
        attachments: [pdfAttachment, secondAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      };
      const prompt = yield* buildAntigravityPrompt(input);
      expect(prompt).toEqual([
        { type: "text", text: input.input },
        {
          type: "resource_link",
          uri: first.uri,
          name: "report.pdf",
          mimeType: "application/pdf",
        },
        {
          type: "resource_link",
          uri: second.uri,
          name: "second.pdf",
          mimeType: "application/pdf",
        },
      ]);

      yield* fixture.fs.truncate(second.filePath, (50 * 1024 * 1024) / 2 + 1);
      expect(yield* buildAntigravityPrompt(input)).toEqual([
        { type: "text", text: input.input },
        {
          type: "resource_link",
          uri: first.uri,
          name: "report.pdf",
          mimeType: "application/pdf",
        },
      ]);
    }),
  );

  it.effect("sends a picture by path when large PDFs already filled the message", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const pdf = yield* fixture.write(pdfAttachment, "");
      yield* fixture.fs.truncate(pdf.filePath, 50 * 1024 * 1024);
      const image = yield* fixture.write(imageAttachment, new Uint8Array([1]));
      const prompt = yield* buildAntigravityPrompt({
        input: "Inspect both attachments.",
        attachments: [pdfAttachment, imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });
      expect(prompt).toEqual([
        { type: "text", text: "Inspect both attachments." },
        { type: "resource_link", uri: pdf.uri, name: "report.pdf", mimeType: "application/pdf" },
        {
          type: "text",
          text: `Use read_file on ${image.filePath} to inspect the original image.`,
        },
      ]);
    }),
  );

  it.effect("rejects aggregate overflow when a text upload grows after its size check", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const pdf = yield* fixture.write(pdfAttachment, "");
      const text = yield* fixture.write(textAttachment, "a");
      yield* fixture.fs.truncate(pdf.filePath, 50 * 1024 * 1024 - 1);
      const error = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [pdfAttachment, textAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stat: Effect.fn("AntigravityAcpSupportTest.growAfterStat")(function* (filePath: string) {
            const info = yield* fixture.fs.stat(filePath);
            if (filePath === text.filePath) {
              yield* fixture.fs.writeFileString(filePath, "ab");
            }
            return info;
          }),
        }),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "Attachment 'example.tsx' changed while being read and is too large.",
      });
    }),
  );

  it.effect.each([
    { bytes: new Uint8Array([0x80]), name: "invalid UTF-8" },
    { bytes: new Uint8Array([0xff, 0xfe, 0x61]), name: "invalid UTF-16LE" },
    { bytes: new Uint8Array([0xfe, 0xff, 0x00, 0x00]), name: "UTF-16BE NUL" },
    { bytes: new Uint8Array([0x61, 0, 0x62]), name: "NUL byte" },
  ])("keeps undecodable code as a file path: $name", ({ bytes }) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      yield* fixture.write(textAttachment, bytes);
      const prompt = yield* buildAntigravityPrompt({
        input: "Read this file.",
        attachments: [textAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([{ type: "text", text: "Read this file." }]);
    }),
  );

  it.effect("reports a missing upload instead of sending only the remaining text", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const error = yield* buildAntigravityPrompt({
        input: "Read this image.",
        attachments: [imageAttachment],
        attachmentsDir: fixture.attachmentsDir,
        remainingInlineMediaBytes: 0,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "Could not read attachment 'screen.png'.",
      });
    }),
  );

  it.effect("sends TypeScript as text also when a picker called it an MPEG video", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const code = { ...textAttachment, id: "code", name: "server.ts", mimeType: "video/mp2t" };
      const file = yield* fixture.write(code, Buffer.from("export {};"));
      const prompt = yield* buildAntigravityPrompt({
        input: "Read it.",
        attachments: [code],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" },
        mediaSpawner: { exitCode: () => Effect.die("Text must not spawn ffmpeg") },
      });
      expect(prompt).toEqual([
        { type: "text", text: "Read it." },
        {
          type: "resource",
          resource: { uri: file.uri, mimeType: "text/plain", text: "export {};" },
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("embeds video, PDF, and link-only audio as resource blobs on agy 1.5.27+", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const video = { ...textAttachment, id: "clip", name: "clip.mp4", mimeType: "video/mp4" };
      const pdf = { ...pdfAttachment, id: "doc", name: "doc.pdf", mimeType: "application/pdf" };
      const aiff = { ...textAttachment, id: "aiff", name: "sound.aiff", mimeType: "audio/aiff" };
      const m4a = { ...textAttachment, id: "m4a", name: "voice.m4a", mimeType: "audio/mp4" };
      const clipBytes = Buffer.from("ftypmp42");
      const pdfBytes = Buffer.from("%PDF-1.7");
      const aiffBytes = Buffer.from("FORM....AIFF");
      const m4aBytes = Buffer.from("ftypM4A ");
      const clipFile = yield* fixture.write(video, clipBytes);
      const pdfFile = yield* fixture.write(pdf, pdfBytes);
      const aiffFile = yield* fixture.write(aiff, aiffBytes);
      const m4aFile = yield* fixture.write(m4a, m4aBytes);

      const prompt = yield* buildAntigravityPrompt({
        input: "Check all four.",
        attachments: [video, pdf, aiff, m4a],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        mediaSpawner: { exitCode: () => Effect.die("Embedded media must not spawn ffmpeg") },
      });

      expect(prompt).toEqual([
        { type: "text", text: "Check all four." },
        {
          type: "resource",
          resource: {
            uri: clipFile.uri,
            mimeType: "video/mp4",
            blob: clipBytes.toString("base64"),
          },
        },
        {
          type: "resource",
          resource: {
            uri: pdfFile.uri,
            mimeType: "application/pdf",
            blob: pdfBytes.toString("base64"),
          },
        },
        {
          type: "resource",
          resource: {
            uri: aiffFile.uri,
            mimeType: "audio/aiff",
            blob: aiffBytes.toString("base64"),
          },
        },
        {
          type: "resource",
          resource: {
            uri: m4aFile.uri,
            mimeType: "audio/mp4",
            blob: m4aBytes.toString("base64"),
          },
        },
      ]);
      // Still sends native audio blocks when audio capability is advertised.
      const nativeAudio = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [m4a],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { audio: true, embeddedContext: true },
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" },
      });
      expect(nativeAudio).toEqual([
        { type: "audio", mimeType: "audio/mp4", data: m4aBytes.toString("base64") },
      ]);
    }),
  );

  it.effect.each([
    { label: "agy 1.5.26", agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" } },
    { label: "unknown version", agentInfo: { name: "Antigravity ACP Server", version: "unknown" } },
    { label: "missing agentInfo", agentInfo: undefined },
    {
      label: "antigravity-acp runtime",
      agentInfo: { name: "antigravity-acp", version: "1.5.31" },
    },
  ])("keeps resource_link fallback for video and PDF on $label", ({ agentInfo }) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const video = { ...textAttachment, id: "clip", name: "clip.mp4", mimeType: "video/mp4" };
      const clipFile = yield* fixture.write(video, "ftypmp42");
      const pdfFile = yield* fixture.write(pdfAttachment, "%PDF-1.7");
      const prompt = yield* buildAntigravityPrompt({
        input: undefined,
        attachments: [video, pdfAttachment],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        agentInfo,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () => Stream.die("Fallback links must not read media bytes"),
        }),
      );
      expect(prompt).toEqual([
        { type: "resource_link", uri: clipFile.uri, name: "clip.mp4", mimeType: "video/mp4" },
        { type: "text", text: `Use read_file on ${clipFile.filePath} for native media.` },
        {
          type: "resource_link",
          uri: pdfFile.uri,
          name: "report.pdf",
          mimeType: "application/pdf",
        },
      ]);
    }),
  );

  it.effect(
    "falls back to resource_link on agy 1.5.27+ when embeddedContext is false, over limit, or over budget",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const video = { ...textAttachment, id: "clip", name: "clip.mp4", mimeType: "video/mp4" };
        const pdf = { ...pdfAttachment, id: "doc", name: "doc.pdf", mimeType: "application/pdf" };
        const clipFile = yield* fixture.write(video, "12345");
        const pdfFile = yield* fixture.write(pdf, "12345");
        const noStreamFs = {
          ...fixture.fs,
          stream: () => Stream.die("Unembedded media must stay on disk"),
        };

        const noCap = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [video],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { image: true, audio: true, embeddedContext: false },
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        }).pipe(Effect.provideService(FileSystem.FileSystem, noStreamFs));
        expect(noCap).toEqual([
          { type: "resource_link", uri: clipFile.uri, name: "clip.mp4", mimeType: "video/mp4" },
          { type: "text", text: `Use read_file on ${clipFile.filePath} for native media.` },
        ]);

        // Over remaining base64 budget (5 bytes -> 8 base64 bytes > 4 remaining)
        const overBudget = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [video, pdf],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          remainingInlineMediaBytes: 4,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        }).pipe(Effect.provideService(FileSystem.FileSystem, noStreamFs));
        expect(overBudget).toEqual([
          { type: "resource_link", uri: clipFile.uri, name: "clip.mp4", mimeType: "video/mp4" },
          { type: "text", text: `Use read_file on ${clipFile.filePath} for native media.` },
          {
            type: "resource_link",
            uri: pdfFile.uri,
            name: "doc.pdf",
            mimeType: "application/pdf",
          },
        ]);

        // Video that grows past remaining budget between stat and read
        const grew = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [video],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { embeddedContext: true },
          remainingInlineMediaBytes: 4,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            stat: (filePath) =>
              fixture.fs
                .stat(filePath)
                .pipe(Effect.tap(() => fixture.fs.writeFileString(filePath, "123456"))),
          }),
        );
        expect(grew).toEqual([
          { type: "resource_link", uri: clipFile.uri, name: "clip.mp4", mimeType: "video/mp4" },
          { type: "text", text: `Use read_file on ${clipFile.filePath} for native media.` },
        ]);

        // Exact 16 MiB base64 budget fits 12 MiB raw video; 1 byte more falls back
        yield* fixture.fs.truncate(clipFile.filePath, 12 * 1024 * 1024 + 1);
        const rawOverBudget = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [video],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { embeddedContext: true },
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        }).pipe(Effect.provideService(FileSystem.FileSystem, noStreamFs));
        expect(rawOverBudget).toEqual([
          { type: "resource_link", uri: clipFile.uri, name: "clip.mp4", mimeType: "video/mp4" },
          { type: "text", text: `Use read_file on ${clipFile.filePath} for native media.` },
        ]);

        // Over 20 MiB raw limit gets the limit message
        yield* fixture.fs.truncate(clipFile.filePath, 20 * 1024 * 1024 + 1);
        const overLimit = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [video],
          attachmentsDir: fixture.attachmentsDir,
          promptCapabilities: { embeddedContext: true },
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        }).pipe(Effect.provideService(FileSystem.FileSystem, noStreamFs));
        expect(overLimit).toEqual([
          { type: "resource_link", uri: clipFile.uri, name: "clip.mp4", mimeType: "video/mp4" },
          {
            type: "text",
            text: `Over the 20 MiB inline limit. Use read_file on ${clipFile.filePath} for native media.`,
          },
        ]);
      }),
  );

  it.effect("rejects an empty turn", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const error = yield* buildAntigravityPrompt({
        input: "  ",
        attachments: [],
        attachmentsDir: fixture.attachmentsDir,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "A turn requires text or supported attachments.",
      });
    }),
  );
});

describe("Antigravity legacy model IDs", () => {
  it.effect("passes a model ID saved on runtime 1.3 to the agent as its 1.4 family", () =>
    Effect.gen(function* () {
      // The cold-resume model has no thinking option, so the level is unknown locally.
      const { runtime, selections } = makeModelRuntime([
        {
          ...modelConfig,
          currentValue: "gpt-oss-120b-medium",
          options: [
            { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
            { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        },
      ]);
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-3.8-flash-low",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-3.8-flash");
      expect(selections).toEqual(["model=gemini-3.8-flash-low (unlisted)"]);
    }),
  );
});

describe("Antigravity client identity", () => {
  it.each([
    [{ name: "Antigravity ACP Server", version: "1.5.26" }, false],
    [{ name: "Antigravity ACP Server", version: "1.5.27" }, true],
    [{ name: "Antigravity ACP Server", version: "1.6.2" }, true],
    [{ name: "antigravity-acp", version: "1.6.2" }, false],
    [{ name: "Antigravity ACP Server", version: "unknown" }, false],
    [undefined, false],
  ])("embedded media support for %j is %s", (agentInfo, expected) => {
    expect(antigravitySupportsEmbeddedMedia(agentInfo)).toBe(expected);
  });

  it.each([
    ["1.4.1", "zed"],
    ["1.5.0", "zed"],
    ["1.5.1", "t3-code"],
    ["1.5.2", "t3-code"],
    ["1.6.0", "t3-code"],
    ["2.0.0", "t3-code"],
    [" 1.5.1 ", "t3-code"],
    [undefined, "zed"],
    [null, "zed"],
    ["unknown", "zed"],
  ])("identifies client for %s as %s", (version, name) => {
    expect(antigravityClientInfo(version).name).toBe(name);
    if (name === "t3-code")
      expect(antigravityClientInfo(version)).toMatchObject({ title: "SSHCode" });
  });
});

it("keeps global HTTP and stdio servers on the first session without shadowing SSHCode or broadening native-only rules", () => {
  const servers = antigravityGlobalMcpServers(
    JSON.stringify({
      mcpServers: {
        docs: { serverUrl: "https://fixture.invalid/mcp" },
        local: { command: "test-mcp", args: ["--fixture"] },
        skipped: { command: "restricted", disabledTools: ["write"] },
        disabled: { command: "disabled", disabled: true },
        "t3-code": { command: "override" },
      },
    }),
  );
  expect(servers.map((s) => s.name)).toEqual(["docs", "local"]);
});
