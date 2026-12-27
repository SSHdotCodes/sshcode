import * as BoxFaces from "../sessionBoxes/boxFaces.ts";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TextGenerationError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ChatTabs from "../sessionBoxes/chatTabs.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { placeholderThreadTitle } from "./placeholderThreadTitle.ts";
import { boxNamerCache, boxTitles, subscribeRetitle } from "../sessionBoxes/boxNamerCache.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:title-regeneration");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in title regeneration tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

function makeHarness(
  options: {
    readonly generateTabs?: TextGeneration.TextGeneration["Service"]["generateChatTabs"];
    readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-title-regeneration" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest({});
  const chatTabs = ChatTabs.make().store;
  const layerChatTabs = Layer.succeed(ChatTabs.ChatTabs, chatTabs);
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerChatTabs),
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const generateChatTabs = vi.fn(
    options.generateTabs ?? (() => Effect.succeed({ assignments: [] })),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: "Project",
              workspaceRoot: "/repo",
              defaultModelSelection: modelSelection,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              createdAt: "2026-06-20T00:00:00.000Z",
              updatedAt: "2026-06-20T00:00:00.000Z",
              deletedAt: null,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(layerChatTabs),
    Layer.provide(Layer.sync(BoxFaces.BoxFaces, () => BoxFaces.make().store)),
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        Layer.mock(TextGeneration.TextGeneration)({ generateThreadTitle, generateChatTabs }),
        layerServerSettings,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
    ),
    generateThreadTitle,
    generateChatTabs,
    chatTabs,
  };
}

function createThread(input: {
  readonly command: string;
  readonly thread: string;
  readonly title?: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(input.command),
      threadId,
      projectId,
      title: input.title ?? "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function dispatchUserMessage(input: {
  readonly command: string;
  readonly threadId: ThreadId;
  readonly text: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(input.command),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.command}:message`),
      text: input.text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

function armRegeneration(input: { readonly command: string; readonly threadId: ThreadId }) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const requestId = CommandId.make(input.command);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId: input.threadId,
      regenerateTitle: true,
    });
    return requestId;
  });
}

describe("titleContextMessages", () => {
  const message = (role: string, createdBy: string, text: string, streaming = false) => ({
    role,
    createdBy,
    text,
    streaming,
  });

  it("drops automatic wake-ups so the owner's own messages are what gets sampled", () => {
    const kept = ThreadTitleRegeneration.titleContextMessages([
      message("user", "user", "Make the phone app faster"),
      message("assistant", "agent", "Started a build."),
      message("user", "agent", 'Monitor "Build 12" exited with code 0'),
      message("user", "agent", "Continue where you left off."),
      message("user", "user", "also fix the title bug"),
      message("assistant", "agent", "Still typing", true),
    ]);

    assert.deepStrictEqual(
      kept.map((entry) => entry.text),
      ["Make the phone app faster", "Started a build.", "also fix the title bug"],
    );
  });

  it("keeps an agent's brief when nobody else wrote to the chat", () => {
    const kept = ThreadTitleRegeneration.titleContextMessages([
      message("user", "agent", "Fix the flaky upload test"),
      message("assistant", "agent", "Found the race."),
      message("user", "agent", "Subagent finished"),
    ]);

    assert.equal(kept.length, 3);
  });
});

describe("formatThreadTitleContext", () => {
  const attachment = (id: string): ChatAttachment => ({
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 1,
  });

  it("builds a newest-first digest, skipping system messages and empty sections", () => {
    const context = ThreadTitleRegeneration.formatThreadTitleContext([
      { role: "user", text: "First question" },
      { role: "system", text: "Hidden instructions" },
      { role: "assistant", text: "" },
      { role: "assistant", text: "Second answer", attachments: [attachment("shot")] },
    ]);
    assert.equal(
      context.message,
      "USER:\nFirst question\n\nASSISTANT:\nSecond answer\n[Attachments: shot.png]",
    );
    assert.deepEqual(
      context.attachments.map((entry) => entry.name),
      ["shot.png"],
    );
  });

  it("pins the first user message ahead of the retained tail once content stops fitting", () => {
    const context = ThreadTitleRegeneration.formatThreadTitleContext([
      { role: "user", text: `Ancient context that anchors the topic ${"x".repeat(600)}` },
      { role: "assistant", text: "y".repeat(6_000) },
      { role: "user", text: "z".repeat(1_500) },
    ]);
    assert.isTrue(context.message.includes("USER:\nAncient context that anchors the topic"));
    assert.isTrue(context.message.includes("[Earlier content truncated]\n\n"));
    assert.isTrue(context.message.includes("y".repeat(100)));
  });

  it("truncates an oversized pinned first user message", () => {
    const context = ThreadTitleRegeneration.formatThreadTitleContext([
      { role: "user", text: `Topic anchor ${"a".repeat(4_000)}` },
      { role: "assistant", text: "y".repeat(9_000) },
      { role: "user", text: "z".repeat(1_500) },
    ]);
    assert.isTrue(context.message.includes("USER:\nTopic anchor"));
    assert.isTrue(context.message.includes("[Content truncated]"));
    assert.isTrue(context.message.includes("[Earlier content truncated]\n\n"));
  });

  it("retains at most four attachments from the newest messages", () => {
    const context = ThreadTitleRegeneration.formatThreadTitleContext([
      { role: "user", text: "older", attachments: [attachment("a"), attachment("b")] },
      {
        role: "user",
        text: "newer",
        attachments: [attachment("c"), attachment("d"), attachment("e")],
      },
    ]);
    assert.deepEqual(
      context.attachments.map((entry) => entry.name),
      ["a.png", "c.png", "d.png", "e.png"],
    );
  });
});

describe("ThreadTitleRegenerationService", () => {
  it.effect(
    "backfills duplicate titles in one batch including archived chats, without changing history or the manual look",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          generateTabs: ({ chats }) =>
            Effect.succeed({ assignments: chats.map(({ id }) => ({ id, look: "TWL212" })) }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadManagement.ThreadManagementService;
          const a = yield* createThread({ command: "new-a", thread: "a" });
          const b = yield* createThread({ command: "new-b", thread: "b" });
          const c = yield* createThread({ command: "new-c", thread: "c" });
          yield* service.dispatch({
            type: "thread.metadata.update",
            threadId: c,
            commandId: CommandId.make("set-manual"),
            appearancePatch: { background: { effect: "none", color: "auto" } },
          });
          yield* service.dispatch({
            type: "thread.archive",
            threadId: b,
            commandId: CommandId.make("archive-b"),
          });
          const before = (yield* service.getThreadProjection(a)).thread;
          yield* TestClock.adjust("16 seconds");
          assert.equal(harness.generateChatTabs.mock.calls.length, 1);
          const batch = harness.generateChatTabs.mock.calls[0]![0];
          assert.isTrue(batch.looksOnly);
          assert.deepStrictEqual(batch.chats, [{ id: "c1", title: "Seed title" }]);
          const current = (yield* service.getThreadProjection(a)).thread;
          assert.equal(current.appearance?.titleLook, "TWL212");
          assert.deepStrictEqual(current.updatedAt, before.updatedAt);
          const archived = (yield* service.getThreadProjection(b)).thread;
          assert.equal(archived.appearance?.titleLook, "TWL212");
          assert.isNotNull(archived.archivedAt);
          assert.isTrue(harness.chatTabs.looksPicked());
          assert.equal(harness.generateThreadTitle.mock.calls.length, 0);
          assert.deepStrictEqual((yield* service.getThreadProjection(c)).thread.appearance, {
            background: { effect: "none", color: "auto" },
          });
        }).pipe(Effect.provide(harness.layer));
      }),
  );
  it.effect(
    "fills misses even after a whole blank batch, without repeating successful titles",
    () =>
      Effect.gen(function* () {
        const seen: string[][] = [];
        const harness = makeHarness({
          generateTabs: ({ chats }) => {
            seen.push(chats.map((c) => c.title));
            return Effect.succeed({
              assignments: chats.flatMap(({ id, title }) => {
                if (seen.length === 1 && title !== "A") return [];
                if (seen.length === 2) return [];
                return [{ id, look: seen.length === 1 ? "TWL212" : "MAO111" }];
              }),
            });
          },
        });
        harness.chatTabs.markExistingSorted();
        yield* Effect.gen(function* () {
          const service = yield* ThreadManagement.ThreadManagementService;
          const a = yield* createThread({ command: "a", thread: "a", title: "A" });
          const b = yield* createThread({ command: "b", thread: "b", title: "B" });
          yield* TestClock.adjust("16 seconds");
          assert.equal(harness.chatTabs.looksPicked(), false);
          yield* TestClock.adjust("42 seconds");
          assert.deepStrictEqual(
            seen.map((titles) => titles.toSorted()),
            [["A", "B"], ["B"], ["B"]],
          );
          assert.equal(
            (yield* service.getThreadProjection(a)).thread.appearance?.titleLook,
            "TWL212",
          );
          assert.equal(
            (yield* service.getThreadProjection(b)).thread.appearance?.titleLook,
            "MAO111",
          );
          assert.isTrue(harness.chatTabs.looksPicked());
        }).pipe(Effect.provide(harness.layer));
      }),
  );
  it.effect("stops after bounded retries and leaves an unavailable model resumable", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      harness.chatTabs.markExistingSorted();
      yield* Effect.gen(function* () {
        yield* createThread({ command: "no-pick", thread: "no-pick" });
        yield* TestClock.adjust("15 minutes");
        assert.equal(harness.generateChatTabs.mock.calls.length, 3);
        assert.isFalse(harness.chatTabs.looksPicked());
      }).pipe(Effect.provide(harness.layer));
    }),
  );
  it.effect(
    "rejects stale model replies after a rename or manual edit inside the thread lock",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* ThreadManagement.ThreadManagementService;
          const a = yield* createThread({ command: "create-race", thread: "look-race" });
          const update = (name: string, forTitle: string) =>
            service.dispatch({
              type: "thread.metadata.update",
              threadId: a,
              commandId: CommandId.make(name),
              appearancePatch: { suggested: { code: "TWL212", forTitle } },
            });
          yield* update("renamed", "Old title");
          assert.isUndefined((yield* service.getThreadProjection(a)).thread.appearance?.titleLook);
          yield* service.dispatch({
            type: "thread.metadata.update",
            threadId: a,
            commandId: CommandId.make("set-custom"),
            appearancePatch: { background: { effect: "rain", color: "auto" } },
          });
          yield* update("changed", "Seed title");
          assert.deepStrictEqual((yield* service.getThreadProjection(a)).thread.appearance, {
            background: { effect: "rain", color: "auto" },
          });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("keeps a title set before the first message unless it is a placeholder", () =>
    Effect.gen(function* () {
      const seed = "work on this and pr to dev";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // An MCP launch names the thread, or leaves a placeholder, and sends no message.
        for (const [key, title, expectedTitle, generates] of [
          ["preset", "[API] #4821 — retry webhook deliveries after a timeout", undefined, false],
          ["placeholder", placeholderThreadTitle("Parent", 0), seed, true],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:${key}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`command:title:${key}:create`),
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          const requestId = CommandId.make(`command:title:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle ?? title, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the name a fork was given before its first message", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sourceThreadId = yield* createThread({
          command: "command:title:fork:create",
          thread: "thread:title:fork",
        });
        yield* dispatchUserMessage({
          command: "command:title:fork:message",
          threadId: sourceThreadId,
          text: "Speed up the search",
        });
        const { runs } = yield* threads.getThreadProjection(sourceThreadId);
        yield* threads.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make("command:title:fork:end"),
          threadId: sourceThreadId,
          runId: runs[0]!.id,
          failure: {
            class: "provider_error",
            message: "No provider in this test",
            code: null,
            retryable: null,
          },
        });

        for (const [key, rename, expected] of [
          ["renamed", "Search with an index", "Search with an index"],
          ["untouched", undefined, "Try an index"],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:fork:${key}`);
          yield* threads.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`command:title:fork:${key}`),
            sourceThreadId,
            targetThreadId: threadId,
            sourcePoint: { type: "run", runId: runs[0]!.id },
            title: "Seed title fork",
            createdBy: "user",
            creationSource: "web",
          });
          if (rename !== undefined)
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`command:title:fork:${key}:rename`),
              threadId,
              title: rename,
            });
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:title:fork:${key}:message`),
            threadId,
            messageId: MessageId.make(`command:title:fork:${key}:message:message`),
            text: "Try an index",
            titleSeed: "Try an index",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal((yield* threads.getThreadProjection(threadId)).thread.title, expected, key);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("titles a chat again when its first message was taken back and another one sent", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const events = yield* EventSink.EventSinkV2;
        for (const { key, status, rename, again } of [
          { key: "taken-back", status: "rolled_back", again: true },
          { key: "still-there", status: "completed", again: false },
          { key: "renamed", status: "rolled_back", rename: "My own name", again: false },
        ] as const) {
          const threadId = yield* createThread({
            command: `command:title:over:${key}:create`,
            thread: `thread:title:over:${key}`,
            title: "Fix the login",
          });
          yield* dispatchUserMessage({
            command: `command:title:over:${key}:first`,
            threadId,
            text: "Fix the login",
          });
          if (rename !== undefined)
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`command:title:over:${key}:rename`),
              threadId,
              title: rename,
            });
          const run = (yield* threads.getThreadProjection(threadId)).runs[0]!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make(`event:title:over:${key}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status, startedAt: now, completedAt: now },
              },
            ],
          });
          const second = CommandId.make(`command:title:over:${key}:second`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: second,
            threadId,
            messageId: MessageId.make(`${second}:message`),
            text: "Write a poem",
            titleSeed: "Write a poem",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          // The title stays until the new one is written, so a small correction does not flicker.
          const { thread } = yield* threads.getThreadProjection(threadId);
          assert.equal(thread.title, rename ?? "Fix the login", key);
          assert.deepEqual(
            (yield* outbox.listByCommandId(second)).flatMap(({ request }) =>
              request.type === "thread-title.generate" ? [request.kind] : [],
            ),
            again ? [{ type: "initial", messageId: MessageId.make(`${second}:message`) }] : [],
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("arms and clears the regeneration marker through metadata commands", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* createThread({
          command: "command:title:arm:create",
          thread: "thread:title:arm",
        });

        const firstRequest = yield* armRegeneration({ command: "command:title:arm:1", threadId });
        const armed = yield* threads.getThreadProjection(threadId);
        assert.equal(armed.thread.titleRegeneration?.requestId, firstRequest);
        assert.deepEqual(
          (yield* outbox.listByCommandId(firstRequest)).map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
        );

        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:abandon"),
          threadId,
          regenerateTitle: false,
        });
        const abandoned = yield* threads.getThreadProjection(threadId);
        assert.isNotOk(abandoned.thread.titleRegeneration);

        yield* armRegeneration({ command: "command:title:arm:2", threadId });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:rename"),
          threadId,
          title: "Manual title",
        });
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Manual title");
        assert.isNotOk(renamed.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("follows the work: retitles a chat that moved on, never one renamed by hand", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThread({
          command: "command:title:follow:create",
          thread: "thread:title:follow",
        });
        const titleOf = threads
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.title));
        const waitForTitle = (expected: string) =>
          titleOf.pipe(
            Effect.filterOrFail((title) => title === expected),
            Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 100 }),
          );
        // The model's Title line decides renames; its now line alone never does.
        const read = (title: string, requestId: string, retitle: string | null) =>
          Effect.sync(() =>
            boxNamerCache.put(threadId, { title, requestId, name: null, now: retitle, retitle }),
          );

        // Two requests on the same new topic: the chat takes it as its title.
        yield* read("Seed title", "follow-1", "Studio phone pairing");
        yield* read("Seed title", "follow-2", "Pairing Studio with the iPhone");
        yield* waitForTitle("Pairing Studio with the iPhone");
        assert.isFalse(boxTitles.isByHand(threadId));

        // The user renames it: later topics leave that title alone.
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:follow:rename"),
          threadId,
          title: "My own title",
        });
        assert.isTrue(boxTitles.isByHand(threadId));
        const candidates: string[] = [];
        const unsubscribe = subscribeRetitle((candidate) => candidates.push(candidate.requestId));
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* read("My own title", "follow-3", "Needs you rules");
        yield* read("My own title", "follow-4", "Needs you rules for chats");
        // put processes each result synchronously. A manual title publishes no work to retitle.
        assert.deepEqual(candidates, []);
        assert.equal(yield* titleOf, "My own title");

        // Regenerating hands the title back.
        yield* armRegeneration({ command: "command:title:follow:regenerate", threadId });
        assert.isFalse(boxTitles.isByHand(threadId));
      }).pipe(Effect.provide(harness.layer), TestClock.withLive);
    }),
  );

  it.effect("skips execution when the marker was superseded by a newer request", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:stale:create",
          thread: "thread:title:stale",
        });
        const staleRequest = yield* armRegeneration({ command: "command:title:stale:1", threadId });
        const currentRequest = yield* armRegeneration({
          command: "command:title:stale:2",
          threadId,
        });

        yield* titleRegeneration.execute({
          threadId,
          requestId: staleRequest,
          kind: { type: "regenerate" },
        });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 0);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.equal(projection.thread.titleRegeneration?.requestId, currentRequest);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("lands the regenerated title from the conversation digest", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Fresh title" }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:landing:create",
          thread: "thread:title:landing",
        });
        yield* dispatchUserMessage({
          command: "command:title:landing:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:landing:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const call = harness.generateThreadTitle.mock.calls[0]?.[0];
        assert.equal(call?.previousTitle, "Seed title");
        assert.equal(call?.cwd, "/repo");
        assert.include(call?.message, "USER:\nInvestigate the flaky login test");
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Fresh title");
        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("files the chat into the tab its title reply names, once", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Bench the Sims", tab: "Black Hole" }),
      });
      yield* Effect.gen(function* () {
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:tab:create",
          thread: "thread:title:tab",
        });
        yield* dispatchUserMessage({
          command: "command:title:tab:message",
          threadId,
          text: "Benchmark the black hole simulations",
        });
        const first = yield* armRegeneration({ command: "command:title:tab:1", threadId });
        yield* titleRegeneration.execute({
          threadId,
          requestId: first,
          kind: { type: "regenerate" },
        });
        assert.deepEqual(harness.generateThreadTitle.mock.calls[0]?.[0]?.tabs, []);
        assert.deepEqual(harness.chatTabs.get(threadId), {
          name: "Black Hole",
          position: 0,
          manual: false,
        });

        const second = yield* armRegeneration({ command: "command:title:tab:2", threadId });
        yield* titleRegeneration.execute({
          threadId,
          requestId: second,
          kind: { type: "regenerate" },
        });
        assert.isUndefined(harness.generateThreadTitle.mock.calls[1]?.[0]?.tabs);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the current title when generation returns the fallback", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "New thread" }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:fallback:create",
          thread: "thread:title:fallback",
        });
        yield* dispatchUserMessage({
          command: "command:title:fallback:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:fallback:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "accepts one look with a changed title, preserving edits and ignoring later repeats",
    () =>
      Effect.gen(function* () {
        const replies = [
          { title: "Ship the phone app", icon: "mobile-2/TW" },
          { title: "Ship the phone app ", icon: "mobile/RE" },
          { title: "Check the server", icon: "server/FG" },
          { title: "Read the logs", icon: "server/no-such-look" },
        ];
        const harness = makeHarness({ generateTitle: () => Effect.succeed(replies.shift()!) });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const generator = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const threadId = yield* createThread({ command: "look:create", thread: "thread:look" });
          yield* dispatchUserMessage({
            command: "look:message",
            threadId,
            text: "Build the iOS app",
          });
          const generate = (id: string) =>
            Effect.gen(function* () {
              const requestId = yield* armRegeneration({ command: id, threadId });
              yield* generator.execute({ threadId, requestId, kind: { type: "regenerate" } });
              return (yield* threads.getThreadProjection(threadId)).thread;
            });
          const manual = { color: "#804321", effect: "none" } as const;
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("look:owner"),
            threadId,
            appearancePatch: { background: manual },
          });
          assert.deepEqual((yield* generate("look:first")).appearance, {
            background: manual,
            titleLook: "TW",
          });
          assert.deepEqual((yield* generate("look:again")).appearance, {
            background: manual,
            titleLook: "TW",
          });
          assert.deepEqual((yield* generate("look:new")).appearance, {
            background: manual,
            titleLook: "FG",
          });
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("look:auto"),
            threadId,
            appearancePatch: { background: null },
          });
          const final = yield* generate("look:bad");
          assert.equal(final.title, "Read the logs");
          assert.deepEqual(final.appearance, { titleLook: "FG" });
          assert.equal(harness.generateThreadTitle.mock.calls.length, 4);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("keeps the current title when regeneration reproduces it", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Seed title", icon: "mobile/TW" }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:unchanged:create",
          thread: "thread:title:unchanged",
        });
        yield* dispatchUserMessage({
          command: "command:title:unchanged:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:unchanged:1",
          threadId,
        });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isUndefined(projection.thread.appearance?.titleLook);
        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("clears the marker and keeps the title when generation fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.die(new Error("model unavailable")),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:failure:create",
          thread: "thread:title:failure",
        });
        yield* dispatchUserMessage({
          command: "command:title:failure:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:failure:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepEqual((yield* threads.getThreadShell(threadId))?.titleRegenerationFailure, {
          requestId,
          message: "The title model failed. Try again.",
        });
        yield* armRegeneration({ command: "command:title:failure:2", threadId });
        assert.isNotOk((yield* threads.getThreadShell(threadId))?.titleRegenerationFailure);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("tells the requester when the title model reached its usage limit", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              reason: "usage_limit",
              detail: "Private provider diagnostic",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:limit:create",
          thread: "thread:title:limit",
        });
        yield* dispatchUserMessage({
          command: "command:title:limit:message",
          threadId,
          text: "Fix the title",
        });
        const requestId = yield* armRegeneration({ command: "command:title:limit", threadId });
        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });
        assert.deepEqual((yield* threads.getThreadShell(threadId))?.titleRegenerationFailure, {
          requestId,
          message: "The title model reached its usage limit. Try again later.",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("tries a first title that failed or was a guess again once a turn has ended", () =>
    Effect.gen(function* () {
      const late = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const harness = makeHarness({
        generateTitle: ({ previousTitle, message }) =>
          previousTitle === "Older request"
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(late)),
                Effect.as({ title: "Outdated title" }),
              )
            : previousTitle !== undefined
              ? Effect.succeed({ title: "Speed up search" })
              : message === "Guess"
                ? Effect.succeed({ title: "Fix an issue", needsRefinement: true })
                : message === "Clear"
                  ? Effect.succeed({ title: "Clear request" })
                  : Effect.fail(
                      new TextGenerationError({
                        operation: "generateThreadTitle",
                        detail: "Limit reached",
                        reason: "usage_limit",
                      }),
                    ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const events = yield* EventSink.EventSinkV2;
        for (const { key, text, first, last, rename } of [
          { key: "failed", text: "Limit", first: "Seed title", last: "Speed up search" },
          { key: "late", text: "Guess", first: "Fix an issue", last: "Speed up search" },
          { key: "replayed", text: "Limit", first: "Seed title", last: "Speed up search" },
          { key: "guess", text: "Guess", first: "Fix an issue", last: "Speed up search" },
          { key: "clear", text: "Clear", first: "Clear request", last: "Clear request" },
          {
            key: "renamed",
            text: "Limit",
            first: "Seed title",
            rename: "My own name",
            last: "My own name",
          },
        ] as const) {
          const threadId = yield* createThread({
            command: `command:title:again:${key}:create`,
            thread: `thread:title:again:${key}`,
            ...(key === "late" ? { title: "Older request" } : {}),
          });
          const messageCommand = `command:title:again:${key}:message`;
          yield* dispatchUserMessage({ command: messageCommand, threadId, text });
          const older =
            key === "late"
              ? yield* service
                  .execute({
                    threadId,
                    requestId: yield* armRegeneration({ command: "command:title:older", threadId }),
                    kind: { type: "regenerate" },
                  })
                  .pipe(Effect.forkChild)
              : undefined;
          if (older) yield* Deferred.await(started);
          const request = {
            threadId,
            requestId: yield* armRegeneration({ command: `command:title:again:${key}`, threadId }),
            kind: {
              type: "initial" as const,
              messageId: MessageId.make(`${messageCommand}:message`),
            },
          };
          yield* service.execute(request);
          // A redelivered outbox effect no longer owns the title marker.
          if (key === "replayed") yield* service.execute(request);
          if (older) {
            yield* Deferred.succeed(late, undefined);
            yield* Fiber.join(older);
          }
          const titled = yield* threads.getThreadProjection(threadId);
          assert.equal(titled.thread.title, first, key);
          assert.isNotOk(titled.thread.titleRegenerationFailure, key);
          if (rename !== undefined)
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`command:title:again:${key}:rename`),
              threadId,
              title: rename,
            });

          const run = titled.runs[0]!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make(`event:title:again:${key}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* Effect.yieldNow;
          const requestId = CommandId.make(`title-again:${run.id}`);
          const again = (yield* outbox.listByCommandId(requestId)).map(({ request }) => request);
          assert.deepEqual(
            again,
            first === last || rename !== undefined
              ? []
              : [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
            key,
          );
          if (again.length > 0)
            yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });
          assert.equal((yield* threads.getThreadProjection(threadId)).thread.title, last, key);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stops waiting for a title a provider never returns", () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const harness = makeHarness({
        generateTitle: () =>
          Deferred.succeed(attempted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:hung:create",
          thread: "thread:title:hung",
        });
        const messageCommand = "command:title:hung:message";
        yield* dispatchUserMessage({ command: messageCommand, threadId, text: "Fix the title" });
        const requestId = yield* armRegeneration({ command: "command:title:hung:1", threadId });
        const fiber = yield* titleRegeneration
          .execute({
            threadId,
            requestId,
            kind: { type: "initial", messageId: MessageId.make(`${messageCommand}:message`) },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(attempted);
        yield* TestClock.adjust(ThreadTitleRegeneration.TITLE_GENERATION_LIMIT);
        yield* Fiber.join(fiber);

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("completes without generating when the initial message is unavailable", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:missing:create",
          thread: "thread:title:missing",
        });
        const requestId = yield* armRegeneration({ command: "command:title:missing:1", threadId });

        yield* titleRegeneration.execute({
          threadId,
          requestId,
          kind: { type: "initial", messageId: MessageId.make("message:title:missing") },
        });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 0);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

it.effect.each(["success", "exhausted", "stale", "interrupted", "rate-limited"] as const)(
  "initial title retry: %s",
  (outcome) =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      let attempts = 0;
      const harness = makeHarness({
        generateTitle: () =>
          Effect.gen(function* () {
            attempts += 1;
            yield* Deferred.succeed(attempted, undefined);
            if (outcome === "success" && attempts === 3) return { title: "Recovered title" };
            return yield* new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Temporary failure",
              ...(outcome === "rate-limited" ? { reason: "usage_limit" as const } : {}),
            });
          }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: `create:${outcome}`,
          thread: `thread:${outcome}`,
        });
        const messageCommand = `message:${outcome}`;
        yield* dispatchUserMessage({ command: messageCommand, threadId, text: "Fix the title" });
        const requestId = yield* armRegeneration({ command: `title:${outcome}`, threadId });
        const fiber = yield* service
          .execute({
            threadId,
            requestId,
            kind: { type: "initial", messageId: MessageId.make(`${messageCommand}:message`) },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(attempted);
        if (outcome === "interrupted") {
          yield* Fiber.interrupt(fiber);
        } else {
          if (outcome === "stale")
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("manual-title"),
              threadId,
              title: "Manual title",
            });
          yield* TestClock.adjust("2 seconds");
          if (outcome !== "stale") yield* TestClock.adjust("4 seconds");
          yield* Fiber.join(fiber);
        }
        assert.equal(attempts, outcome === "success" || outcome === "exhausted" ? 3 : 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(
          projection.thread.title,
          outcome === "success"
            ? "Recovered title"
            : outcome === "stale"
              ? "Manual title"
              : "Seed title",
        );
        if (outcome === "interrupted")
          assert.equal(projection.thread.titleRegeneration?.requestId, requestId);
        else assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
);
