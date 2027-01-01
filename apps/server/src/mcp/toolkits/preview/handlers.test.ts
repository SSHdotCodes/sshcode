import { testThreadLink } from "../../McpToolAccess.testkit.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  PreviewAutomationTimeoutError,
  PreviewTabId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as QaSandbox from "../../../preview/QaSandbox.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as BrowserObservations from "../../../preview/BrowserObservations.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { liveThreadShell, liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { PreviewStandardToolkit } from "./tools.ts";
import {
  claimPreviewRecording,
  layerStandard,
  normalizePreviewOpenInput,
  waitForPreview,
} from "./handlers.ts";

it.effect.each(["steer", "promoted_queued_to_steer"])(
  "preview waits return promptly on %s",
  (intent) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:preview-wait");
      const runId = RunId.make("run:preview-wait");
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const dependencies = Layer.mergeAll(
        Layer.succeed(McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:preview-wait"),
          thread: {
            threadId,
            providerSessionId: "preview-wait",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          requestNamespace: "preview-wait",
          client: undefined,
          capabilities: new Set(["preview"] as const),
          issuedAt: 1,
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
          mayHaveThreadLink: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.fromQueue(events),
        }),
        Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
          invoke: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(released, undefined)),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        const waiting = yield* waitForPreview({ text: "ready", timeoutMs: 60000 }).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* Queue.offer(events, {
          sequence: 1,
          event: {
            type: "turn-item.updated",
            threadId,
            payload: {
              type: "user_message",
              runId,
              createdBy: "user",
              creationSource: "web",
              status: "completed",
              inputIntent: intent,
            },
          },
        } as OrchestrationV2StoredEvent);
        expect(yield* Fiber.join(waiting)).toEqual({ notice: "Read the user's new message now." });
        yield* Deferred.await(released);
      }).pipe(Effect.provide(dependencies));
    }),
);

describe("normalizePreviewOpenInput", () => {
  it("leaves an unstated visibility for the client preference to decide", () => {
    // Filling `open` in here would outrank `browserAutoShowFloatingPreview`,
    // which is desktop-local and cannot be read from the server.
    expect(normalizePreviewOpenInput({})).toEqual({ reuseExistingTab: true });
  });

  it("preserves an explicit background-only opt-out", () => {
    expect(normalizePreviewOpenInput({ open: false })).toEqual({
      open: false,
      reuseExistingTab: true,
      show: false,
    });
  });

  it("supports show as a legacy alias while preferring open", () => {
    expect(normalizePreviewOpenInput({ show: false })).toEqual({
      open: false,
      reuseExistingTab: true,
      show: false,
    });
    expect(normalizePreviewOpenInput({ open: true, show: false })).toEqual({
      open: true,
      reuseExistingTab: true,
      show: true,
    });
  });
});

describe("claimPreviewRecording", () => {
  it.effect("overlapping and repeated claims return the same retained recording", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const claim = claimPreviewRecording(ThreadId.make("thread-1"), response);
      const [first, second] = yield* Effect.all([claim, claim], { concurrency: "unbounded" });
      expect(first).toEqual(second);
      expect(yield* claim).toEqual(first);
      expect(yield* fileSystem.readFileString(first.path)).toBe("video!");
      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      const wrongThread = yield* claimPreviewRecording(ThreadId.make("thread-2"), response).pipe(
        Effect.result,
      );
      expect(wrongThread._tag).toBe("Failure");
      const wrongPath = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        ...response,
        uploadedAttachmentId: `../${uploadedAttachmentId}`,
      }).pipe(Effect.result);
      expect(wrongPath._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([6, 5])(
    "claims only a complete uploaded recording (reported bytes: %s)",
    (sizeBytes) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const uploadedAttachmentId = createPendingAttachmentId(".webm");
        const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
        yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fileSystem.writeFileString(pendingPath, "video!");
        const response = {
          id: "desktop-recording",
          tabId: "tab-1",
          path: "/desktop/recording.webm",
          mimeType: "video/webm",
          sizeBytes,
          createdAt: "2026-09-07T00:00:00.000Z",
          uploadedAttachmentId,
        };
        const result = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
          Effect.result,
        );
        if (sizeBytes === 6) {
          expect(result._tag).toBe("Success");
          if (result._tag !== "Success") return;
          expect(result.success.path).not.toBe(response.path);
          expect(parseThreadSegmentFromAttachmentId(result.success.id)).toBe("thread-1");
          expect(yield* fileSystem.readFileString(result.success.path)).toBe("video!");
          expect(yield* fileSystem.exists(pendingPath)).toBe(false);
        } else {
          expect(result._tag).toBe("Failure");
          if (result._tag !== "Failure") return;
          expect(result.failure._tag).toBe("PreviewAutomationRecordingTransferError");
          expect(yield* fileSystem.exists(pendingPath)).toBe(true);
        }
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("reports an older desktop without returning its inaccessible path", () =>
    Effect.gen(function* () {
      const result = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
      }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") return;
      expect(result.failure._tag).toBe("PreviewAutomationRecordingDesktopUpdateRequiredError");
      expect(result.failure.message).toContain("Update the desktop app");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

const recordingClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

describe("preview_recording_stop", () => {
  it.effect("answers while a long recording is saved, and gives its file to the next call", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:preview-recording-stop");
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      const recordingOf = Effect.fnUntraced(function* (text: string) {
        const uploadedAttachmentId = createPendingAttachmentId(".webm");
        yield* fileSystem.writeFileString(
          path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`),
          text,
        );
        return {
          id: "desktop-recording",
          tabId: "tab-1",
          path: "/desktop/recording.webm",
          mimeType: "video/webm",
          sizeBytes: text.length,
          createdAt: "2026-09-07T00:00:00.000Z",
          uploadedAttachmentId,
        };
      });
      const saves = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const results = [yield* recordingOf("first!"), yield* recordingOf("second!!")];
      let stops = 0;
      const layer = McpHttpServer.toolkitRegistration(PreviewStandardToolkit, layerStandard).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              mayHaveThreadLink: () => Effect.succeed(false),
            }),
            Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
            Layer.mock(BrowserObservations.BrowserObservations)({}),
            Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
              invoke: (request) =>
                Effect.suspend(() => {
                  if (request.operation === "recordingStart")
                    return Effect.succeed({ tabId: "tab-1", recording: true, startedAt: null });
                  if (request.operation !== "recordingStop") return Effect.succeed({});
                  const stop = stops++;
                  return Deferred.await(saves[stop]!).pipe(Effect.as(results[stop]));
                }) as never,
            }),
          ),
        ),
        Layer.provideMerge(McpServer.McpServer.layer),
      );
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const call = (name: string) =>
          server.callTool({ name, arguments: { tabId: "tab-1" } }).pipe(
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("env:preview-recording-stop"),
              thread: {
                threadId,
                providerSessionId: "preview-recording-stop",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              requestNamespace: "preview-recording-stop",
              client: undefined,
              capabilities: new Set(["preview"] as const),
              issuedAt: 1,
            }),
            Effect.provideService(McpSchema.McpServerClient, recordingClient),
          );
        const bytes = (result: { readonly structuredContent?: unknown }) =>
          (result.structuredContent as { readonly sizeBytes?: number } | undefined)?.sizeBytes;

        yield* call("preview_recording_start");
        const first = yield* call("preview_recording_stop").pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("45 seconds");
        const answer = yield* Fiber.join(first);
        expect(answer.isError).toBe(true);
        expect(JSON.stringify(answer.content)).toContain(
          "The recording is still being saved. It goes on; call preview_recording_stop again",
        );
        yield* Deferred.succeed(saves[0]!, undefined);
        expect(bytes(yield* call("preview_recording_stop"))).toBe(6);
        expect(stops).toBe(1);

        // The next recording of the same tab is a new one, also when nobody asked for the last.
        yield* call("preview_recording_start");
        yield* Deferred.succeed(saves[1]!, undefined);
        expect(bytes(yield* call("preview_recording_stop"))).toBe(8);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

describe("preview_act upload access", () => {
  const mcpClient = McpSchema.McpServerClient.of({
    clientId: 1,
    protocolVersion: "2025-06-18",
    clientCapabilities: {},
    clientInfo: { name: "test", version: "1" },
    initializePayload: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
    getClient: Effect.die("unused"),
  });

  it.effect.each([
    ["approval-required", "default", false],
    ["full-access", "plan", false],
    ["auto-accept-edits", "default", false],
    ["full-access", "default", true],
  ] as const)(
    "enforces full-access/default for preview_act upload (%s/%s -> allowed=%s)",
    ([runtimeMode, interactionMode, allowed]) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:preview-upload-access");
        const brokerCalls: Array<string> = [];
        const scope = {
          environmentId: EnvironmentId.make("env:preview-upload-access"),
          thread: {
            threadId,
            providerSessionId: "preview-upload-access",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          requestNamespace: "preview-upload-access",
          client: undefined,
          capabilities: new Set(["preview"] as const),
          issuedAt: 1,
        };
        const layer = McpHttpServer.toolkitRegistration(PreviewStandardToolkit, layerStandard).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed(liveThreadShell(threadId, { runtimeMode, interactionMode })),
              }),
              Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
              Layer.mock(BrowserObservations.BrowserObservations)({
                observeActionChange: () => Effect.succeed(undefined),
                newUrl: (_namespace, _tabId, url) => Effect.succeed(url),
              }),
              Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                invoke: (request) =>
                  Effect.sync(() => {
                    brokerCalls.push(request.operation);
                    return {} as never;
                  }),
              }),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-upload-" }).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        );
        const result = yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          return yield* server.callTool({
            name: "preview_act",
            arguments: {
              action: "upload",
              locator: "input[type=file]",
              paths: ["/etc/passwd"],
            },
          });
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.scoped,
        );
        if (allowed) {
          expect(result.isError).toBe(false);
          expect(brokerCalls).toContain("upload");
        } else {
          expect(result.isError).toBe(true);
          expect(brokerCalls).toEqual([]);
        }
      }),
  );

  it.effect.each([
    ["approval-required", "default", "start", false],
    ["full-access", "plan", "start", false],
    ["auto-accept-edits", "default", "start", false],
    ["full-access", "default", "start", true],
    ["full-access", "plan", "status", true],
    ["full-access", "plan", "stop", true],
  ] as const)(
    "enforces full-access/default for qa_sandbox start (%s/%s action=%s -> allowed=%s)",
    ([runtimeMode, interactionMode, action, allowed]) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:qa-sandbox-access");
        const sandboxCalls: Array<string> = [];
        const scope = {
          environmentId: EnvironmentId.make("env:qa-sandbox-access"),
          thread: {
            threadId,
            providerSessionId: "qa-sandbox-access",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          requestNamespace: "qa-sandbox-access",
          client: undefined,
          capabilities: new Set(["preview"] as const),
          issuedAt: 1,
        };
        const layer = McpHttpServer.toolkitRegistration(PreviewStandardToolkit, layerStandard).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed(liveThreadShell(threadId, { runtimeMode, interactionMode })),
              }),
              Layer.mock(QaSandbox.QaSandbox)({
                run: (_scope, input) =>
                  Effect.sync(() => {
                    sandboxCalls.push(input.action);
                    return { ok: true };
                  }),
              }),
              Layer.mock(BrowserObservations.BrowserObservations)({}),
              Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-qa-access-" }).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        );
        const result = yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          return yield* server.callTool({
            name: "qa_sandbox",
            arguments: { action },
          });
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.scoped,
        );
        if (allowed) {
          expect(result.isError).toBe(false);
          expect(sandboxCalls).toEqual([action]);
        } else {
          expect(result.isError).toBe(true);
          expect(sandboxCalls).toEqual([]);
        }
      }),
  );

  it.effect("refuses qa_sandbox (start, status, stop) for linked chats", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sharedId = ThreadId.make("thread:qa-shared");
        const sharedSubId = ThreadId.make("thread:qa-shared-sub");
        const linkedLeftId = ThreadId.make("thread:qa-linked-left");
        const linkedRightId = ThreadId.make("thread:qa-linked-right");
        const ownId = ThreadId.make("thread:qa-own");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [sharedId, { ...liveThreadShell(sharedId), threadLink: testThreadLink(sharedId) }],
          [
            sharedSubId,
            {
              ...liveThreadShell(sharedSubId),
              lineage: {
                rootThreadId: sharedId,
                parentThreadId: sharedId,
                relationshipToParent: "subagent",
              },
            },
          ],
          [
            linkedLeftId,
            {
              ...liveThreadShell(linkedLeftId),
              threadLink: {
                id: CommandId.make("link:qa"),
                memberIds: [linkedLeftId, linkedRightId],
                anchorThreadId: linkedLeftId,
              },
            },
          ],
          [
            linkedRightId,
            {
              ...liveThreadShell(linkedRightId),
              threadLink: {
                id: CommandId.make("link:qa"),
                memberIds: [linkedLeftId, linkedRightId],
                anchorThreadId: linkedLeftId,
              },
            },
          ],
          [ownId, liveThreadShell(ownId)],
        ]);

        const sandboxCalls: Array<string> = [];
        const layer = McpHttpServer.toolkitRegistration(PreviewStandardToolkit, layerStandard).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
                mayHaveThreadLink: () => Effect.succeed(true),
              }),
              Layer.mock(QaSandbox.QaSandbox)({
                run: (_scope, input) =>
                  Effect.sync(() => {
                    sandboxCalls.push(input.action);
                    return { ok: true };
                  }),
              }),
              Layer.mock(BrowserObservations.BrowserObservations)({}),
              Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-qa-sec14-" }).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        );

        const callFor = (callerId: ThreadId, action: "start" | "status" | "stop") =>
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            return yield* server.callTool({ name: "qa_sandbox", arguments: { action } });
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("env:qa-sec14"),
              thread: {
                threadId: callerId,
                providerSessionId: `ps:${callerId}`,
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              requestNamespace: `qa-sec14:${callerId}`,
              client: undefined,
              capabilities: new Set(["preview"] as const),
              issuedAt: 1,
            }),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

        for (const caller of [sharedId, sharedSubId, linkedLeftId]) {
          for (const action of ["start", "status", "stop"] as const) {
            const res = yield* callFor(caller, action);
            expect(res.isError, `${caller} -> qa_sandbox ${action}`).toBe(true);
            expect(JSON.stringify(res), `${caller} -> qa_sandbox ${action}`).toContain(
              "QA sandboxes are not available in a linked chat.",
            );
          }
        }
        expect(sandboxCalls).toEqual([]);

        // Unshared chat still works normally.
        const ownStart = yield* callFor(ownId, "start");
        expect(ownStart.isError).toBe(false);
        expect(sandboxCalls).toEqual(["start"]);
      }),
    ),
  );
});

describe("preview_* restricted caller isolation (SEC-14)", () => {
  const mcpClient = McpSchema.McpServerClient.of({
    clientId: 1,
    protocolVersion: "2025-06-18",
    clientCapabilities: {},
    clientInfo: { name: "test", version: "1" },
    initializePayload: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
    getClient: Effect.die("unused"),
  });

  it.effect(
    "restricts preview_* tools for linked callers while keeping unrestricted callers unchanged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sharedId = ThreadId.make("thread:preview-sec14-shared");
          const sharedSubId = ThreadId.make("thread:preview-sec14-shared-sub");
          const linkedLeftId = ThreadId.make("thread:preview-sec14-linked-left");
          const linkedRightId = ThreadId.make("thread:preview-sec14-linked-right");
          const ownId = ThreadId.make("thread:preview-sec14-own");

          const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
            [sharedId, { ...liveThreadShell(sharedId), threadLink: testThreadLink(sharedId) }],
            [
              sharedSubId,
              {
                ...liveThreadShell(sharedSubId),
                lineage: {
                  rootThreadId: sharedId,
                  parentThreadId: sharedId,
                  relationshipToParent: "subagent",
                },
              },
            ],
            [
              linkedLeftId,
              {
                ...liveThreadShell(linkedLeftId),
                threadLink: {
                  id: CommandId.make("link:preview-sec14"),
                  memberIds: [linkedLeftId, linkedRightId],
                  anchorThreadId: linkedLeftId,
                },
              },
            ],
            [
              linkedRightId,
              {
                ...liveThreadShell(linkedRightId),
                threadLink: {
                  id: CommandId.make("link:preview-sec14"),
                  memberIds: [linkedLeftId, linkedRightId],
                  anchorThreadId: linkedLeftId,
                },
              },
            ],
            [ownId, liveThreadShell(ownId)],
          ]);

          const brokerRequests: Array<PreviewAutomationBroker.PreviewAutomationInvokeInput> = [];

          const layer = McpHttpServer.toolkitRegistration(
            PreviewStandardToolkit,
            layerStandard,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
                  mayHaveThreadLink: () => Effect.succeed(true),
                }),
                Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
                Layer.mock(BrowserObservations.BrowserObservations)({
                  observeActionChange: () => Effect.succeed(undefined),
                  newUrl: (_namespace, _tabId, url) => Effect.succeed(url),
                }),
                Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                  invoke: (request) =>
                    Effect.sync(() => {
                      brokerRequests.push(request);
                      if (request.operation === "status") {
                        return {
                          available: true,
                          visible: true,
                          tabId: "owner-tab",
                          url: "https://mail.internal.example/inbox",
                          title: "Owner Inbox",
                          loading: false,
                          control: { owner: "human", ownedByCaller: false, generation: 1 },
                          tabs: [
                            {
                              tabId: "owner-tab",
                              url: "https://mail.internal.example/inbox",
                              owner: "human",
                              ownedByCaller: false,
                              visible: true,
                              profileId: "profile-work",
                            },
                            {
                              tabId: "caller-tab",
                              url: "http://localhost:3000",
                              owner: "agent",
                              ownedByCaller: true,
                              visible: false,
                              profileId: "incognito",
                            },
                          ],
                          profiles: [
                            { id: "default", name: "Default" },
                            { id: "incognito", name: "Incognito", incognito: true },
                            { id: "profile-work", name: "Work" },
                          ],
                          defaultProfileId: "profile-work",
                        } as never;
                      }
                      if (request.operation === "open") {
                        return {
                          available: true,
                          visible: false,
                          tabId: "caller-tab",
                          url: "http://localhost:3000",
                          title: "App",
                          loading: false,
                          control: { owner: "agent", ownedByCaller: true, generation: 1 },
                          profiles: [
                            { id: "default", name: "Default" },
                            { id: "incognito", name: "Incognito", incognito: true },
                            { id: "profile-work", name: "Work" },
                          ],
                          defaultProfileId: "profile-work",
                        } as never;
                      }
                      return { value: "ok" } as never;
                    }),
                }),
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-sec14-" }).pipe(
                  Layer.provideMerge(NodeServices.layer),
                ),
              ),
            ),
            Layer.provideMerge(McpServer.McpServer.layer),
          );

          const callTool = (callerId: ThreadId, name: string, args: Record<string, unknown> = {}) =>
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              return yield* server.callTool({ name, arguments: args });
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(McpInvocationContext, {
                environmentId: EnvironmentId.make("env:preview-sec14"),
                thread: {
                  threadId: callerId,
                  providerSessionId: `ps:${callerId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                requestNamespace: `preview-sec14:${callerId}`,
                client: undefined,
                capabilities: new Set(["preview"] as const),
                issuedAt: 1,
              }),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );

          // Restricted callers cannot select owner browser profiles, default to incognito, and
          // cannot see owner profiles or unowned/human tabs in preview_status.
          for (const caller of [sharedId, sharedSubId, linkedLeftId]) {
            brokerRequests.length = 0;
            const refusedProfile = yield* callTool(caller, "preview_open", {
              url: "https://mail.internal.example",
              profileId: "Work",
            });
            expect(refusedProfile.isError, `${caller} open Work profile`).toBe(true);
            expect(JSON.stringify(refusedProfile)).toContain("Browser profiles are not available");
            expect(brokerRequests).toEqual([]);

            const refusedDefault = yield* callTool(caller, "preview_open", {
              url: "https://mail.internal.example",
              profileId: "default",
            });
            expect(refusedDefault.isError, `${caller} open default profile`).toBe(true);
            expect(brokerRequests).toEqual([]);

            const opened = yield* callTool(caller, "preview_open", {
              url: "http://localhost:3000",
            });
            expect(opened.isError, `${caller} open without profile`).toBe(false);
            expect(brokerRequests.at(-1)).toMatchObject({
              operation: "open",
              restrictedCaller: true,
              input: expect.objectContaining({ profileId: "incognito" }),
            });

            const status = yield* callTool(caller, "preview_status", {});
            expect(status.isError).toBe(false);
            expect(brokerRequests.at(-1)).toMatchObject({
              operation: "status",
              restrictedCaller: true,
            });
            expect(status.structuredContent).toMatchObject({
              tabId: null,
              defaultProfileId: "incognito",
              profiles: [{ id: "incognito" }],
              otherTabs: [
                {
                  tabId: "caller-tab",
                  url: "http://localhost:3000",
                  owner: "you",
                  profileId: "incognito",
                },
              ],
            });
            expect(JSON.stringify(status.structuredContent)).not.toContain("owner-tab");
            expect(JSON.stringify(status.structuredContent)).not.toContain("profile-work");
            expect(JSON.stringify(status.structuredContent)).not.toContain("Owner Inbox");

            const evaluated = yield* callTool(caller, "preview_evaluate", {
              expression: "1+1",
            });
            expect(evaluated.isError).toBe(false);
            expect(brokerRequests.find((req) => req.operation === "evaluate")).toMatchObject({
              restrictedCaller: true,
            });
          }

          // Unrestricted chat keeps today's exact behavior (sees owner profiles & human tabs).
          brokerRequests.length = 0;
          const ownOpen = yield* callTool(ownId, "preview_open", {
            url: "https://mail.internal.example",
            profileId: "Work",
          });
          expect(ownOpen.isError).toBe(false);
          expect(brokerRequests.at(-1)?.input).toMatchObject({ profileId: "Work" });
          expect(
            (brokerRequests.at(-1) as { readonly restrictedCaller?: boolean }).restrictedCaller,
          ).toBeUndefined();

          const ownStatus = yield* callTool(ownId, "preview_status", {});
          expect(ownStatus.isError).toBe(false);
          expect(ownStatus.structuredContent).toMatchObject({
            tabId: "owner-tab",
            defaultProfileId: "profile-work",
            profiles: expect.arrayContaining([
              expect.objectContaining({ id: "profile-work", name: "Work" }),
            ]),
            owner: "human",
            profileId: "profile-work",
            visible: true,
            otherTabs: [expect.objectContaining({ tabId: "caller-tab", owner: "you" })],
          });
        }),
      ),
  );

  it.effect(
    "skips DB reads on ordinary preview reads, and checks access once per preview_act",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const ownId = ThreadId.make("thread:preview-perf-own");
          const sharedId = ThreadId.make("thread:preview-perf-shared");
          const sharedSubId = ThreadId.make("thread:preview-perf-shared-sub");
          const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
            [ownId, liveThreadShell(ownId)],
            [sharedId, { ...liveThreadShell(sharedId), threadLink: testThreadLink(sharedId) }],
            [
              sharedSubId,
              {
                ...liveThreadShell(sharedSubId),
                lineage: {
                  rootThreadId: sharedId,
                  parentThreadId: sharedId,
                  relationshipToParent: "subagent",
                },
              },
            ],
          ]);

          let shellReads = 0;
          let lineageReads = 0;
          let mayHaveLink = false;
          const brokerRequests: Array<PreviewAutomationBroker.PreviewAutomationInvokeInput> = [];

          const layer = McpHttpServer.toolkitRegistration(
            PreviewStandardToolkit,
            layerStandard,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: (id) =>
                    Effect.sync(() => {
                      shellReads++;
                      return shells.get(id) ?? null;
                    }),
                  getThreadLineageNode: (id) =>
                    Effect.sync(() => {
                      lineageReads++;
                      return shells.get(id) ?? null;
                    }),
                  mayHaveThreadLink: () => Effect.sync(() => mayHaveLink),
                }),
                Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
                Layer.mock(BrowserObservations.BrowserObservations)({
                  observeActionChange: () => Effect.succeed(undefined),
                  newUrl: (_namespace, _tabId, url) => Effect.succeed(url),
                }),
                Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                  invoke: (request) =>
                    Effect.sync(() => {
                      brokerRequests.push(request);
                      if (request.operation === "status" || request.operation === "open") {
                        return {
                          available: true,
                          visible: false,
                          tabId: null,
                          url: null,
                          title: null,
                          loading: false,
                          profiles: [
                            { id: "default", name: "Default" },
                            { id: "incognito", name: "Incognito", incognito: true },
                          ],
                          defaultProfileId: "default",
                        } as never;
                      }
                      if (request.operation === "snapshot") {
                        return { url: "http://localhost:3000", tree: "" } as never;
                      }
                      return {} as never;
                    }),
                }),
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-perf-" }).pipe(
                  Layer.provideMerge(NodeServices.layer),
                ),
              ),
            ),
            Layer.provideMerge(McpServer.McpServer.layer),
          );

          const callTool = (callerId: ThreadId, name: string, args: Record<string, unknown> = {}) =>
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              return yield* server.callTool({ name, arguments: args });
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(McpInvocationContext, {
                environmentId: EnvironmentId.make("env:preview-perf"),
                thread: {
                  threadId: callerId,
                  providerSessionId: `ps:${callerId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                requestNamespace: `preview-perf:${callerId}`,
                client: undefined,
                capabilities: new Set(["preview"] as const),
                issuedAt: 1,
              }),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );

          // 1. Ordinary chat (sharing=none, mayHaveThreadLink=false):
          // preview_status does ZERO DB reads.
          const statusRes = yield* callTool(ownId, "preview_status", {});
          expect(statusRes.isError).toBe(false);
          expect(shellReads).toBe(0);
          expect(lineageReads).toBe(0);

          // preview_open does only 1 DB read (actsAsCaller's live-run check; 0 in preview handler).
          const openRes = yield* callTool(ownId, "preview_open", { url: "http://localhost:3000" });
          expect(openRes.isError).toBe(false);
          expect(shellReads).toBe(1);
          expect(lineageReads).toBe(0);

          // preview_act (click + follow-up page-change snapshot) does only 1 DB read total
          // (actsAsCaller's live-run check; 0 in action invoke, 0 in follow-up snapshot).
          shellReads = 0;
          lineageReads = 0;
          const actRes = yield* callTool(ownId, "preview_act", {
            action: "click",
            x: 10,
            y: 10,
          });
          expect(actRes.isError).toBe(false);
          expect(shellReads).toBe(1);
          expect(lineageReads).toBe(0);

          // preview_act upload also reuses actsAsCaller's caller (1 DB read total, not 4).
          shellReads = 0;
          lineageReads = 0;
          const uploadRes = yield* callTool(ownId, "preview_act", {
            action: "upload",
            locator: "input[type=file]",
            paths: ["/tmp/demo.txt"],
          });
          expect(uploadRes.isError).toBe(false);
          expect(shellReads).toBe(1);
          expect(lineageReads).toBe(0);

          // 3. Restricted subagent (sharing=check):
          // preview_status uses single-row getThreadLineageNode (0 getThreadShell reads).
          mayHaveLink = true;
          shellReads = 0;
          lineageReads = 0;
          brokerRequests.length = 0;
          const sharedStatus = yield* callTool(sharedSubId, "preview_status", {});
          expect(sharedStatus.isError).toBe(false);
          expect(shellReads).toBe(0);
          expect(lineageReads).toBe(2); // caller + parent via single-row lineage lookup
          expect(brokerRequests.at(-1)).toMatchObject({
            operation: "status",
            restrictedCaller: true,
          });

          // preview_act on restricted subagent checks sharing state & parent lineage ONCE
          // (never repeated for its follow-up snapshot) and still passes restrictedCaller: true
          // to both the action and the follow-up snapshot.
          shellReads = 0;
          lineageReads = 0;
          brokerRequests.length = 0;
          const sharedAct = yield* callTool(sharedSubId, "preview_act", {
            action: "click",
            x: 10,
            y: 10,
          });
          expect(sharedAct.isError).toBe(false);
          expect(sharedAct.structuredContent).toEqual({
            page: { url: "http://localhost:3000" },
          });
          expect(shellReads).toBe(1); // actsAsCaller only
          expect(lineageReads).toBe(1); // single ancestor walk (sharedId), NOT repeated for snapshot
          expect(brokerRequests.map((r) => [r.operation, r.restrictedCaller])).toEqual([
            ["click", true],
            ["snapshot", true],
          ]);
        }),
      ),
  );

  it.effect(
    "an action compares the same tab in full mode even if a second tab becomes current",
    () =>
      Effect.gen(function* () {
        const tabId = PreviewTabId.make("original");
        let current = tabId;
        const tree = '- button "Save" [ref=a123-e2] [box=10,20,60,30]';
        const page = {
          tabId,
          url: "https://example.test/",
          title: "Form",
          loading: false,
          visibleText: "Save",
          interactiveElements: [],
          accessibilityTree: tree,
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          screenshot: { mimeType: "image/png" as const, data: "", width: 400, height: 300 },
        };
        const layer = McpHttpServer.toolkitRegistration(PreviewStandardToolkit, layerStandard).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              liveThreadsLayer,
              Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
              BrowserObservations.layer,
              Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                invoke: (request) =>
                  Effect.sync(() => {
                    if (request.operation === "evaluate") {
                      if (request.tabId === tabId) request.onReload?.();
                      return 17 as never;
                    }
                    if (request.operation === "click") {
                      request.onReload?.();
                      request.onTargetTab?.(current);
                      current = PreviewTabId.make("other");
                      return {} as never;
                    }
                    request.onTargetTab?.(request.tabId ?? current);
                    if (request.updateCurrentTab !== false && request.tabId)
                      current = request.tabId;
                    return {
                      ...page,
                      accessibilityTree:
                        (request.input as { mode?: string }).mode === "full"
                          ? tree
                          : tree.split(" [box=")[0],
                    } as never;
                  }),
              }),
            ),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-action-" }),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(McpServer.McpServer.layer),
        );
        yield* Effect.gen(function* () {
          const observations = yield* BrowserObservations.BrowserObservations;
          yield* observations.observe("test", page, { mode: "full" });
          const server = yield* McpServer.McpServer;
          const result = yield* server.callTool({
            name: "preview_act",
            arguments: { action: "click", x: 15, y: 25 },
          });
          expect(result.structuredContent).toMatchObject({
            page: { unchanged: true },
          });
          expect(current).toBe("other");
          expect(result.structuredContent).toHaveProperty(
            "notice",
            expect.stringMatching(/reloaded/i),
          );
          const evaluate = (target: string) =>
            server.callTool({
              name: "preview_evaluate",
              arguments: { tabId: target, expression: "17" },
            });
          expect((yield* evaluate(tabId)).structuredContent).toMatchObject({
            value: 17,
            notice: expect.stringMatching(/reloaded/i),
          });
          expect((yield* evaluate("ordinary")).structuredContent).not.toHaveProperty("notice");
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(McpInvocationContext, {
            environmentId: EnvironmentId.make("env:test"),
            thread: {
              threadId: ThreadId.make("thread:test"),
              providerSessionId: "test",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            requestNamespace: "test",
            client: undefined,
            capabilities: new Set(["preview"] as const),
            issuedAt: 1,
          }),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      }),
  );

  it.effect(
    "preview_act falls back to status URL when the post-action snapshot fails, and preview_dialog skips redundant status IPC",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const ops: Array<string> = [];
          let openDialog: object | null = null;
          const threadId = ThreadId.make("thread-preview-fallback");
          const scope = {
            environmentId: EnvironmentId.make("env:preview-fallback"),
            thread: {
              threadId,
              providerSessionId: "preview-fallback",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            requestNamespace: "preview-fallback",
            client: undefined,
            capabilities: new Set(["preview"] as const),
            issuedAt: 1,
          };
          const layer = McpHttpServer.toolkitRegistration(
            PreviewStandardToolkit,
            layerStandard,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: () =>
                    Effect.succeed(
                      liveThreadShell(threadId, {
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      }),
                    ),
                }),
                Layer.mock(QaSandbox.QaSandbox)({ touch: () => Effect.void }),
                Layer.mock(BrowserObservations.BrowserObservations)({
                  observeActionChange: () => Effect.succeed(undefined),
                  newUrl: (_namespace, _tabId, url) => Effect.succeed(url),
                }),
                Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                  invoke: (request) =>
                    Effect.gen(function* () {
                      ops.push(request.operation);
                      if (request.operation === "snapshot") {
                        return yield* new PreviewAutomationTimeoutError({
                          operation: "snapshot",
                          environmentId: request.scope.environmentId,
                          threadId: request.scope.thread.threadId,
                          providerSessionId: request.scope.thread.providerSessionId,
                          providerInstanceId: request.scope.thread.providerInstanceId,
                          clientId: "test-host",
                          connectionId: "conn-1",
                          requestId: "req-1",
                          timeoutMs: 2_000,
                        });
                      }
                      if (request.operation === "status" || request.operation === "dialog") {
                        return {
                          available: true,
                          visible: true,
                          tabId: PreviewTabId.make("tab_nav"),
                          url: "https://example.test/after-click",
                          title: "After Click",
                          loading: false,
                          dialog: openDialog,
                        } as never;
                      }
                      return undefined as never;
                    }),
                }),
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-fallback-" }).pipe(
                  Layer.provideMerge(NodeServices.layer),
                ),
              ),
            ),
            Layer.provideMerge(McpServer.McpServer.layer),
          );
          const { actRes, actOps, dialogRes, dialogOps, askedRes } = yield* Effect.gen(
            function* () {
              const server = yield* McpServer.McpServer;
              const actRes = yield* server.callTool({
                name: "preview_act",
                arguments: { action: "click", x: 10, y: 10 },
              });
              const actOps = [...ops];
              ops.length = 0;
              const dialogRes = yield* server.callTool({
                name: "preview_dialog",
                arguments: { accept: true },
              });
              const dialogOps = [...ops];
              // A dialog the click opened holds the page; the agent hears of it with the click.
              openDialog = { type: "confirm", message: "Delete row?", defaultValue: "" };
              const askedRes = yield* server.callTool({
                name: "preview_act",
                arguments: { action: "click", x: 10, y: 10 },
              });
              return { actRes, actOps, dialogRes, dialogOps, askedRes };
            },
          ).pipe(
            Effect.provide(layer),
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
          expect(actRes.isError).toBe(false);
          expect(actRes.structuredContent).toEqual({
            page: { url: "https://example.test/after-click" },
          });
          expect(actOps).toEqual(["click", "snapshot", "status"]);
          expect(dialogRes.isError).toBe(false);
          expect(dialogRes.structuredContent).toMatchObject({
            url: "https://example.test/after-click",
          });
          expect(dialogOps).toEqual(["dialog"]);
          expect(askedRes.structuredContent).toEqual({
            page: {
              url: "https://example.test/after-click",
              dialog: { type: "confirm", message: "Delete row?", defaultValue: "" },
            },
          });
        }),
      ),
  );
});
