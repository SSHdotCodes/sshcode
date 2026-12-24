import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ChatAttachment,
  MessageId,
  OrchestrationV2ProviderThreadNativeMetadata,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Acp from "effect-acp/compat";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);
const decodeMetadata = Schema.decodeUnknownSync(OrchestrationV2ProviderThreadNativeMetadata);
const image = {
  type: "image",
  id: "screen",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 1,
} satisfies ChatAttachment;
const audio = {
  type: "file",
  id: "sound",
  name: "sound.wav",
  mimeType: "audio/wav",
  sizeBytes: 1,
} satisfies ChatAttachment;

const open = Effect.fn("AntigravityInlineMediaTest.open")(function* (
  sessionId: string,
  saved?: OrchestrationV2ProviderThreadNativeMetadata,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* ProviderHost.ProviderHost;
  const resolve = (attachment: ChatAttachment) =>
    resolveAttachmentPath({ attachmentsDir: host.paths.attachmentsDir, attachment });
  yield* fs.writeFileString(resolve(image)!, "abcd");
  yield* fs.writeFileString(resolve(audio)!, "a");
  const instanceId = ProviderInstanceId.make("antigravity-media");
  const threadId = ThreadId.make("thread-media");
  const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: host.paths.baseDir,
  });
  const requests = yield* Queue.unbounded<{
    readonly prompt: ReadonlyArray<Acp.ContentBlock>;
    readonly reply: Deferred.Deferred<boolean>;
  }>();
  let update: Parameters<
    AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
  >[0] = () => Effect.die("Missing session update handler");
  const runtime = Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
    processContainment: "none",
    start: () =>
      Effect.succeed({
        sessionId,
        modelConfigId: undefined,
        sessionSetupResult: { sessionId },
        initializeResult: {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" },
          agentCapabilities: {
            sessionCapabilities: { resume: {} },
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
          },
        },
      }),
    setMode: () => Effect.succeed({}),
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([]),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    handleReadTextFile: () => Effect.void,
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        update = handler;
      }),
    prompt: ({ prompt }, options) =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<boolean>();
        if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
        yield* Queue.offer(requests, { prompt, reply });
        if (yield* Deferred.await(reply)) {
          yield* update({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done." },
            },
          });
        }
        return { stopReason: "end_turn" as const };
      }),
  });
  const adapter = yield* makeAntigravityAdapterV2({
    instanceId,
    selfInvocation: { command: "unused", entrypoint: undefined },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    makeRuntime: () =>
      Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(runtime)),
  }).pipe(
    Effect.provideService(ProviderHost.ProviderHost, { ...host, resolveAttachmentPath: resolve }),
  );
  const input = { threadId, modelSelection, runtimePolicy };
  const session = yield* adapter.openSession({
    ...input,
    providerSessionId: ProviderSessionId.make(`media-${sessionId}`),
    ...(saved === undefined ? {} : { initialNativeThreadId: sessionId }),
  });
  const initial = yield* session.ensureThread(input);
  const providerThread =
    saved === undefined
      ? initial
      : yield* session.resumeThread({ providerThread: { ...initial, nativeMetadata: saved } });

  let ordinal = 0;
  // Deliberately reuse the original thread snapshot on every send.
  const start = (
    attachment?: ChatAttachment,
    hasEarlierTurns = saved !== undefined || ordinal > 0,
  ) =>
    Effect.gen(function* () {
      const turn = makeTurnInput({
        ...input,
        providerThread,
        instanceId,
        ordinal: ++ordinal,
        now: yield* DateTime.now,
      });
      yield* session.startTurn({
        ...turn,
        nativeThreadHasTurns: hasEarlierTurns,
        message: { ...turn.message, attachments: attachment ? [attachment] : [] },
      });
      return { ...(yield* Queue.take(requests)), turn };
    });
  const finish = (reply: Deferred.Deferred<boolean>) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(reply, true);
      const events = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      expect(events.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
      const last = events.findLast((event) => event.type === "provider_thread.updated");
      return decodeMetadata(last?.providerThread.nativeMetadata);
    });
  return { session, providerThread, start, finish, requests, resolve };
});

it.layer(layer)("Antigravity inline media", (it) => {
  it.effect(
    "charges repeated prompts by actual encoded bytes and carries the count across reconnects",
    () =>
      Effect.gen(function* () {
        const first = yield* open("original");
        expect(first.providerThread.nativeMetadata?.acpInlineMedia).toEqual({
          sessionId: "original",
          bytes: 0,
        });
        const one = yield* first.start(image);
        expect(one.prompt).toContainEqual({
          type: "image",
          mimeType: "image/png",
          data: "YWJjZA==",
        });
        expect(one.prompt[0]).toMatchObject({
          text: expect.stringContaining(first.resolve(image)!),
        });
        expect((yield* first.finish(one.reply)).acpInlineMedia?.bytes).toBe(8);
        const two = yield* first.start(image);
        const saved = yield* first.finish(two.reply);
        expect(saved.acpInlineMedia).toEqual({ sessionId: "original", bytes: 16 });
        expect(saved.acpInstructions?.blocks).toBeDefined();

        const reconnected = yield* open("original", saved);
        const three = yield* reconnected.start(audio);
        expect(three.prompt).toContainEqual({ type: "audio", mimeType: "audio/wav", data: "YQ==" });
        expect((yield* reconnected.finish(three.reply)).acpInlineMedia?.bytes).toBe(20);
      }),
  );

  it.effect.each([
    { name: "missing", saved: {} },
    { name: "for another native ID", saved: { acpInlineMedia: { sessionId: "other", bytes: 0 } } },
  ])("keeps using saved paths when the resumed session's count is $name", ({ saved }) =>
    Effect.gen(function* () {
      const old = yield* open("legacy", saved);
      const request = yield* old.start(image);
      expect(request.prompt.some((block) => block.type === "image")).toBe(false);
      expect(request.prompt).toContainEqual({
        type: "text",
        text: expect.stringContaining(`Use read_file on ${old.resolve(image)}`),
      });
      yield* old.finish(request.reply);
      const next = yield* old.start(audio);
      expect(next.prompt.some((block) => block.type === "audio")).toBe(false);
      expect((yield* old.finish(next.reply)).acpInlineMedia?.sessionId).not.toBe("legacy");
    }),
  );

  it.effect(
    "resets inherited media on a blank replacement, even when the first turn is text only",
    () =>
      Effect.gen(function* () {
        const previous = { acpInlineMedia: { sessionId: "old", bytes: 16 * 1024 * 1024 } };
        const replacement = yield* open("replacement", previous);
        const first = yield* replacement.start(undefined, false);
        expect((yield* replacement.finish(first.reply)).acpInlineMedia).toEqual({
          sessionId: "replacement",
          bytes: 0,
        });
        const next = yield* replacement.start(image);
        expect(next.prompt.some((block) => block.type === "image")).toBe(true);
        expect((yield* replacement.finish(next.reply)).acpInlineMedia?.bytes).toBe(8);
      }),
  );

  it.effect("a prompt and concurrent steers share the final twelve encoded bytes", () =>
    Effect.gen(function* () {
      const limit = 16 * 1024 * 1024;
      const active = yield* open("busy", {
        acpInlineMedia: { sessionId: "busy", bytes: limit - 12 },
      });
      const { session } = active;
      const owner = yield* active.start(image);
      const running = yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      const steers = yield* Effect.forEach(
        ["first", "second"],
        (id) =>
          session.steerTurn({
            threadId: owner.turn.threadId,
            runId: owner.turn.runId,
            providerThread: active.providerThread,
            providerTurnId: running.providerTurn.id,
            message: { ...owner.turn.message, messageId: MessageId.make(id), attachments: [audio] },
          }),
        { concurrency: 2 },
      ).pipe(Effect.forkScoped);
      const first = yield* Queue.take(active.requests);
      const second = yield* Queue.take(active.requests);
      expect(first.prompt).toContainEqual({ type: "audio", data: "YQ==", mimeType: "audio/wav" });
      expect(second.prompt.some((block) => block.type === "audio")).toBe(false);
      expect(second.prompt).toContainEqual({
        type: "text",
        text: expect.stringContaining(`Use read_file on ${active.resolve(audio)}`),
      });
      // The run can disconnect before any of the three prompts returns.
      const charged = yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_thread.updated"),
        Stream.filter(
          (event) => event.providerThread.nativeMetadata?.acpInlineMedia?.bytes === limit,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(charged.providerThread.status).toBe("active");
      yield* Deferred.succeed(owner.reply, false);
      yield* Deferred.succeed(first.reply, false);
      yield* Fiber.join(steers);
      const saved = yield* active.finish(second.reply);
      expect(saved.acpInlineMedia).toEqual({ sessionId: "busy", bytes: limit });

      const resumed = yield* open("busy", saved);
      const next = yield* resumed.start(image);
      expect(next.prompt.some((block) => block.type === "image")).toBe(false);
      expect((yield* resumed.finish(next.reply)).acpInlineMedia).toEqual(saved.acpInlineMedia);
    }),
  );

  it.effect(
    "charges embedded video resource blob bytes against the session media budget without saving them",
    () =>
      Effect.gen(function* () {
        const video = {
          type: "file",
          id: "clip",
          name: "clip.mp4",
          mimeType: "video/mp4",
          sizeBytes: 4,
        } satisfies ChatAttachment;
        const active = yield* open("video-session");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(active.resolve(video)!, "abcd");
        const request = yield* active.start(video);
        const expectedBlob = Buffer.from("abcd").toString("base64");
        expect(request.prompt).toContainEqual({
          type: "resource",
          resource: {
            uri: expect.stringContaining("clip"),
            mimeType: "video/mp4",
            blob: expectedBlob,
          },
        });
        const saved = yield* active.finish(request.reply);
        expect(saved.acpInlineMedia).toEqual({
          sessionId: "video-session",
          bytes: expectedBlob.length,
        });
        expect(JSON.stringify(saved)).not.toContain(expectedBlob);
      }),
  );
});
