import { expect, it } from "@effect/vitest";
import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ApiKeyError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestratorMcpRequestSecretInput,
  type ProjectKeyAccess,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ProjectService from "../project/ProjectService.ts";
import type { Project } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";
import * as ServerConfig from "../config.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as ApiKeyVault from "../secrets/ApiKeyVault.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as MonitorMcpService from "./MonitorMcpService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { testThreadLink, liveThreadShell, liveThreadsLayer } from "./McpToolAccess.testkit.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as Handlers from "./toolkits/orchestrator/handlers.ts";

const threadId = ThreadId.make("api-key-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("api-key-env"),
  requestNamespace: "fake-api-key-session",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  client: undefined,
  thread: {
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "fake-api-key-session",
  },
};
const client = McpSchema.McpServerClient.of({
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
  "API key tools share private request plumbing, list metadata, and bind shell access to the authenticated thread",
  () =>
    Effect.gen(function* () {
      const requested: OrchestratorMcpRequestSecretInput[] = [];
      const prepared: Array<{ name: string; threadId: ThreadId }> = [];
      const listed: Array<ThreadId | undefined> = [];
      const layerToolkit = McpHttpServer.toolkitRegistration(
        OrchestratorToolkit,
        Handlers.layer,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              requestSecret: (_scope, input) =>
                Effect.sync(() => {
                  requested.push(input);
                  return { status: "api_key_saved", note: "Saved privately; use prepare_api_key." };
                }),
            }),
            Layer.mock(ApiKeyStore.ApiKeyStore)({
              projectCommands: undefined,
              list: (thread) =>
                Effect.sync(() => {
                  listed.push(thread);
                  return [
                    {
                      id: "fake-key-id",
                      name: "FAKE_API_KEY",
                      label: "Fake service",
                      scope: "chat",
                      threadId,
                      createdAt: 0,
                      expiresAt: 123_000,
                    },
                  ];
                }),
              prepare: (name, threadId) =>
                Effect.sync(() => {
                  prepared.push({ name, threadId });
                  return `fake-ticket-${name}`;
                }),
              secretRunCommand: Effect.succeed("sshcode secret run"),
            }),
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const invoke = (name: string, args: Record<string, unknown>, caller = scope) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const request = yield* invoke("request_api_key", {
          name: "FAKE_API_KEY",
          label: "Fake service",
          reason: "Call the platform",
          suggestedScope: "all",
        });
        expect(request.isError).toBe(false);
        expect(requested).toEqual([
          {
            label: "Fake service",
            reason: "Call the platform",
            apiKey: { name: "FAKE_API_KEY", suggestedScope: "all" },
          },
        ]);
        const list = yield* invoke("list_api_keys", {});
        expect(list.isError).toBe(false);
        expect(listed).toEqual([threadId, threadId]);
        expect(list.structuredContent).toEqual({
          keys: [{ name: "FAKE_API_KEY", scope: "chat", expiresAt: 123_000 }],
        });
        const prepare = yield* invoke("prepare_api_key", { name: "FAKE_API_KEY" });
        expect(prepare.isError).toBe(false);
        expect(prepared).toEqual([{ name: "FAKE_API_KEY", threadId }]);
        expect(prepare.structuredContent).toMatchObject({
          command: expect.stringMatching(
            /^sshcode secret run --endpoint 'http:\/\/127\.0\.0\.1:\d+\/mcp\/api-key' --ticket 'fake-ticket-FAKE_API_KEY' --env FAKE_API_KEY --/,
          ),
        });
        // One call prepares several keys, each with its own ticket for this thread.
        const batch = yield* invoke("prepare_api_key", {
          names: ["FAKE_API_KEY", "OTHER_API_KEY"],
        });
        expect(batch.isError).toBe(false);
        expect(prepared).toEqual([
          { name: "FAKE_API_KEY", threadId },
          { name: "FAKE_API_KEY", threadId },
          { name: "OTHER_API_KEY", threadId },
        ]);
        expect(batch.structuredContent).toMatchObject({
          commands: [
            {
              name: "FAKE_API_KEY",
              command: expect.stringContaining("--ticket 'fake-ticket-FAKE_API_KEY'"),
            },
            {
              name: "OTHER_API_KEY",
              command: expect.stringContaining("--ticket 'fake-ticket-OTHER_API_KEY'"),
            },
          ],
        });
        const neither = yield* invoke("prepare_api_key", {});
        expect(neither.isError).toBe(true);
        const both = yield* invoke("prepare_api_key", {
          name: "FAKE_API_KEY",
          names: ["OTHER_API_KEY"],
        });
        expect(both.isError).toBe(true);
        expect(prepared).toHaveLength(3);
        const outside = yield* invoke(
          "prepare_api_key",
          { name: "FAKE_API_KEY" },
          {
            ...scope,
            thread: undefined,
            client: { sessionId: "external", label: "external", access: "full-access" },
          },
        );
        expect(outside.isError).toBe(true);
        expect(prepared).toHaveLength(3);
        expect(JSON.stringify([request, list, prepare, batch, outside])).not.toContain(
          "obviously-fake-secret-value",
        );
      }).pipe(Effect.provide(layerToolkit));
    }).pipe(
      Effect.provide(Layer.mergeAll(McpServer.McpServer.layer, NodeHttpServer.layerTest)),
      Effect.scoped,
    ),
);

it.effect(
  "prepares one project command for two approved defaults and never lets a relay use it",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "approved-command-",
      });
      const sharing = () => false;
      const index = { isLive: () => true, isLinked: sharing, lineageOf: () => undefined };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          registerThreadLinkAndLineageCheck(index);
        }),
        () =>
          Effect.sync(() => {
            unregisterThreadLinkAndLineageCheck(index);
          }),
      );
      const cards: ProjectKeyAccess[] = [];
      const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              keyCaller: () =>
                Effect.succeed({
                  thread: threadId,
                  project: { id: "id", name: "Sample" },
                  chat: { id: threadId, device: "Mac" as const, title: "Sample" },
                  privateNow: () => true,
                  current: async () => true,
                }),
              requestSecret: (_, input) =>
                Effect.sync(() => {
                  if (input.apiKey?.access) cards.push(input.apiKey.access);
                  return { status: "asked", clientRequestId: "sample", note: "Awaiting approval." };
                }),
            }),
            ApiKeyStore.layerForDevice("Mac").pipe(
              Layer.provide(
                Layer.mergeAll(
                  ApiKeyVault.layerMemory,
                  ServerConfig.layerTest(directory, directory),
                ),
              ),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const store = yield* ApiKeyStore.ApiKeyStore;
        const names = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        for (const provider of names) {
          const saved = yield* store.save({
            threadId,
            label: "Sample",
            name: "MY_" + provider,
            scope: "all",
            expiresAt: null,
            value: Redacted.make("fixture-private-only"),
          });
          yield* store.manage({
            action: "assign",
            id: saved.id,
            previous: null,
            replaceId: null,
            projectKey: { provider },
          });
        }
        const use = (proxy = false) =>
          server
            .callTool({ name: "prepare_api_key", arguments: { names } })
            .pipe(
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                proxy ? { ...scope, arrivedThroughProxy: true } : scope,
              ),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        expect((yield* use(true)).isError).toBe(true);
        expect(cards.length).toBe(0);
        const result = yield* use();
        expect(result.structuredContent).toMatchObject({ status: "asked" });
        expect(cards).toHaveLength(1);
        expect(cards[0]?.keys.map((k) => k.variable)).toEqual(names);
        const approval = yield* store.projectCommands!.approve(threadId, cards[0]!);
        const command = yield* use();
        expect(command.structuredContent).toMatchObject({
          command: expect.stringContaining("secret project --ticket"),
        });
        expect((yield* use()).isError).toBe(false);
        expect(cards).toHaveLength(1);
        expect((yield* use(true)).isError).toBe(true);
        expect(JSON.stringify([command, cards])).not.toContain("fixture-private-only");
        yield* store.manage({ action: "revoke-project", approvalId: approval });
        expect((yield* use()).structuredContent).toMatchObject({ status: "asked" });
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpServer.McpServer.layer,
          NodeHttpServer.layerTest,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Effect.scoped,
    ),
);

it.effect("tells a subagent its access card closes with its task and approves nothing", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "subagent-access-note-",
    });
    const sharing = () => false;
    const index = { isLive: () => true, isLinked: sharing, lineageOf: () => undefined };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        registerThreadLinkAndLineageCheck(index);
      }),
      () =>
        Effect.sync(() => {
          unregisterThreadLinkAndLineageCheck(index);
        }),
    );
    let ancestors: ThreadId[] = [];
    let cards = 0;
    const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          liveThreadsLayer,
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(MonitorMcpService.MonitorMcpService)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            keyCaller: () =>
              Effect.sync(() => ({
                thread: threadId,
                project: { id: "id", name: "Sample" },
                chat: { id: threadId, device: "Remote" as const, title: "Sample" },
                ancestors,
                privateNow: () => true,
                current: async () => true,
              })),
            requestSecret: () =>
              Effect.sync(() => {
                cards++;
                return { status: "asked", clientRequestId: "sample", note: "Awaiting approval." };
              }),
          }),
          ApiKeyStore.layerForDevice("Remote").pipe(
            Layer.provide(
              Layer.mergeAll(ApiKeyVault.layerMemory, ServerConfig.layerTest(directory, directory)),
            ),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const store = yield* ApiKeyStore.ApiKeyStore;
      const saved = yield* store.save({
        threadId,
        label: "Sample",
        name: "MY_OPENAI_API_KEY",
        scope: "all",
        expiresAt: null,
        value: Redacted.make("fixture-private-only"),
      });
      yield* store.manage({
        action: "assign",
        id: saved.id,
        previous: null,
        replaceId: null,
        projectKey: { provider: "OPENAI_API_KEY" },
      });
      const prepare = server
        .callTool({ name: "prepare_api_key", arguments: { name: "OPENAI_API_KEY" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => result.structuredContent as { status: string; note: string }),
        );
      // A chat's card outlives its turn, so it can wait.
      const chat = yield* prepare;
      expect(chat).toMatchObject({ status: "asked" });
      expect(chat.note).toContain("Wait for their reply");
      // A subagent's card closes when its task finishes. Its lead's approval covers it.
      ancestors = [ThreadId.make("api-key-lead")];
      const subagent = yield* prepare;
      expect(subagent).toMatchObject({ status: "asked" });
      expect(subagent.note).toContain("closes if this task finishes");
      expect(subagent.note).toContain("tell your lead");
      expect(subagent.note).not.toContain("Wait for their reply");
      expect(cards).toBe(2);
      expect((yield* store.list()).flatMap((key) => key.projectPermissions ?? [])).toEqual([]);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpServer.McpServer.layer,
        NodeHttpServer.layerTest,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    Effect.scoped,
  ),
);

it.effect(
  "a custom-named key saved from its card is ready for prepare_api_key without another card",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "custom-key-provider-",
      });
      const sharing = () => false;
      const index = { isLive: () => true, isLinked: sharing, lineageOf: () => undefined };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          registerThreadLinkAndLineageCheck(index);
        }),
        () =>
          Effect.sync(() => {
            unregisterThreadLinkAndLineageCheck(index);
          }),
      );
      let current = threadId;
      const cards: OrchestratorMcpRequestSecretInput[] = [];
      const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              keyCaller: () =>
                Effect.sync(() => ({
                  thread: current,
                  project: { id: "id", name: "Sample" },
                  chat: { id: current, device: "Remote" as const, title: "Sample" },
                  privateNow: () => true,
                  current: async () => true,
                })),
              requestSecret: (_, input) =>
                Effect.sync(() => {
                  cards.push(input);
                  return { status: "asked", clientRequestId: "sample", note: "Awaiting owner." };
                }),
            }),
            ApiKeyStore.layerForDevice("Remote").pipe(
              Layer.provide(
                Layer.mergeAll(
                  ApiKeyVault.layerMemory,
                  ServerConfig.layerTest(directory, directory),
                ),
              ),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const store = yield* ApiKeyStore.ApiKeyStore;
        const call = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const name = "ASIDE_OPENROUTER_API_KEY";
        const ask = (args: Record<string, unknown>) =>
          call("request_api_key", { label: "Aside key", reason: "Budget routing", ...args });
        expect((yield* ask({ name, suggestedScope: "chat" })).isError).toBe(false);
        // The provider defaults from the name and is shown on the owner's card.
        expect(cards[0]?.apiKey).toMatchObject({
          name,
          provider: "OPENROUTER_API_KEY",
          suggestedScope: "chat",
        });
        expect((yield* ask({ name, provider: "ANTHROPIC_API_KEY" })).isError).toBe(true);
        expect(cards).toHaveLength(1);
        // What the owner's save stores from that card.
        yield* store.save({
          name,
          provider: cards[0]!.apiKey!.provider,
          label: "Aside key",
          scope: "chat",
          threadId,
          expiresAt: null,
          value: Redacted.make("fixture-private-only"),
        });
        const prepare = call("prepare_api_key", { names: [name] });
        yield* prepare;
        const ready = yield* prepare;
        expect(ready.structuredContent).toMatchObject({
          command: expect.stringContaining("secret project --ticket"),
        });
        expect(cards).toHaveLength(1);
        expect(JSON.stringify([ready, cards])).not.toContain("fixture-private-only");
        current = ThreadId.make("api-key-other-chat");
        const elsewhere = yield* prepare;
        expect(elsewhere.isError).toBe(true);
        // The agent reads what to do next, not only a code.
        expect(JSON.stringify(elsewhere)).toContain("Use request_api_key");
        current = threadId;
        // A key saved without a provider works as it is. Naming one still asks the owner to
        // confirm that very key instead of pasting it again.
        const side = yield* store.save({
          name: "SIDE_KEY",
          label: "Side key",
          scope: "chat",
          threadId,
          expiresAt: null,
          value: Redacted.make("fixture-private-only"),
        });
        expect((yield* call("prepare_api_key", { name: "SIDE_KEY" })).structuredContent).toEqual({
          command: expect.stringContaining("It gets SIDE_KEY."),
        });
        const routed = { name: "SIDE_KEY", provider: "OPENROUTER_API_KEY" };
        expect((yield* ask(routed)).isError).toBe(false);
        expect(cards.at(-1)?.apiKey).toMatchObject({ ...routed, savedId: side.id });
        const confirmed = yield* store.allowSaved({
          id: side.id,
          thread: { id: threadId, title: "Sample" },
          ...routed,
          fits: () => true,
        });
        expect(confirmed.use).toBe("SIDE_KEY");
        const asked = cards.length;
        expect((yield* ask(routed)).structuredContent).toMatchObject({ status: "api_key_saved" });
        expect((yield* call("prepare_api_key", { name: "SIDE_KEY" })).isError).toBe(false);
        // A standard provider variable saved before cards named providers still needs its
        // destination confirmed. The next call must find the same key without another paste.
        const legacy = yield* store.save({
          name: "GITHUB_TOKEN",
          label: "GitHub",
          scope: "all",
          threadId,
          expiresAt: null,
          value: Redacted.make("fixture-private-only"),
        });
        const unconfirmed = yield* call("prepare_api_key", { name: legacy.name });
        expect(unconfirmed.isError).toBe(true);
        expect(JSON.stringify(unconfirmed)).toContain("request_api_key");
        for (const options of [{}, { provider: "OTHER_KEY" }]) {
          yield* ask({ name: legacy.name, ...options });
          expect(cards.pop()?.apiKey).toMatchObject({
            name: legacy.name,
            savedId: legacy.id,
            provider: legacy.name,
          });
        }
        yield* store.allowSaved({
          id: legacy.id,
          thread: { id: threadId, title: "Sample" },
          name: legacy.name,
          provider: legacy.name,
          fits: () => true,
        });
        expect((yield* call("prepare_api_key", { name: legacy.name })).structuredContent).toEqual({
          command: expect.stringContaining("SDK variables"),
        });
        for (const part of ["MODAL_TOKEN_SECRET", "MODAL_TOKEN_ID"]) {
          const result = yield* ask({ name: part });
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result)).toContain("Modal");
        }
        // A name the owner answered with another saved key works like any approved key.
        const main = yield* store.save({
          name: "MY_CLAUDE",
          provider: "ANTHROPIC_API_KEY",
          label: "My Claude",
          scope: "all",
          threadId,
          expiresAt: null,
          value: Redacted.make("fixture-private-only"),
        });
        const pi = { name: "PI_ANTHROPIC_API_KEY" };
        yield* store.allowSaved({
          id: main.id,
          thread: { id: threadId, title: "Sample" },
          ...pi,
          fits: () => true,
        });
        expect((yield* ask(pi)).structuredContent).toMatchObject({ status: "api_key_saved" });
        expect((yield* call("prepare_api_key", pi)).structuredContent).toMatchObject({
          command: expect.stringContaining("secret project --ticket"),
        });
        expect(cards).toHaveLength(asked);
        current = ThreadId.make("api-key-other-chat");
        yield* ask(pi);
        expect(cards).toHaveLength(asked + 1);
        expect(cards.at(-1)?.apiKey?.savedId).toBeUndefined();
        expect(cards.at(-1)?.apiKey?.access).toBeUndefined();
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpServer.McpServer.layer,
          NodeHttpServer.layerTest,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Effect.scoped,
    ),
);

it.effect("a key for a provider SSHCode does not know works in the chat that got it", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "unknown-provider-key-",
    });
    const index = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
    yield* Effect.acquireRelease(
      Effect.sync(() => registerThreadLinkAndLineageCheck(index)),
      () => Effect.sync(() => unregisterThreadLinkAndLineageCheck(index)),
    );
    const cards: OrchestratorMcpRequestSecretInput[] = [];
    const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          liveThreadsLayer,
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(MonitorMcpService.MonitorMcpService)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            keyCaller: ({ thread }) =>
              Effect.succeed({
                thread: thread!.threadId,
                project: { id: "id", name: "Sample" },
                chat: { id: thread!.threadId, device: "Remote" as const, title: "Sample" },
                privateNow: () => true,
                current: async () => true,
              }),
            // No chat here was allowed a program on a card of its own.
            connectRequests: () => Effect.succeed({ mine: [], asked: [] }),
            requestSecret: (_, input) =>
              Effect.sync(() => {
                cards.push(input);
                return { status: "asked", clientRequestId: "sample", note: "Awaiting owner." };
              }),
          }),
          ApiKeyStore.layerForDevice("Remote").pipe(
            Layer.provide(
              Layer.mergeAll(ApiKeyVault.layerMemory, ServerConfig.layerTest(directory, directory)),
            ),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const store = yield* ApiKeyStore.ApiKeyStore;
      const name = "PARALLEL_API_KEY";
      const seen: unknown[] = [];
      const callIn = (thread: ThreadId) => (tool: string, args: Record<string, unknown>) =>
        server.callTool({ name: tool, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread!, threadId: thread },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.tap((result) => Effect.sync(() => seen.push(result))),
        );
      const about = { label: "Parallel", reason: "Search the web" };
      const script = ["/opt/probe env/run_probe.py", "it's"];
      const program = {
        device: "Remote",
        kind: "command",
        tool: "python",
        variable: name,
        target: "/opt/probe/bin/python",
        args: script,
        delivery: "env",
      };
      const route = {
        device: "Remote",
        kind: "api",
        tool: "parallel",
        variable: name,
        target: "https://api.example.invalid/v1beta/search",
        delivery: "env",
      };
      const ready = (command: string) => ({
        command: expect.stringMatching(
          new RegExp(
            `secret project --ticket '[0-9a-f:]+' -- ${command}  # Works with any command`,
          ),
        ),
      });
      /** Every call the agents made that night, in its order. */
      const recorded = (call: ReturnType<typeof callIn>) =>
        Effect.gen(function* () {
          const open = ready("<command> \\[args\\.\\.\\.\\]");
          expect((yield* call("prepare_api_key", { name })).structuredContent).toEqual(open);
          expect(
            (yield* call("prepare_api_key", { name, connect: route })).structuredContent,
          ).toEqual(open);
          for (const provider of [name, "PARALLEL_AI_KEY"])
            expect(
              (yield* call("request_api_key", { name, provider, ...about })).structuredContent,
            ).toMatchObject({ status: "api_key_saved" });
          expect(
            (yield* call("prepare_api_key", { name, connect: program })).structuredContent,
          ).toEqual(ready("/opt/probe/bin/python '/opt/probe env/run_probe\\.py' 'it'\\\\''s'"));
          // The script may read another variable than the key is saved under.
          expect(
            (yield* call("prepare_api_key", {
              name,
              connect: { ...program, variable: "SEARCH_KEY" },
            })).structuredContent,
          ).toEqual(
            ready(`sh -c 'SEARCH_KEY="\\$${name}" exec "\\$@"' sh /opt/probe/bin/python .*`),
          );
          // SSHCode writes no command that sets a loader or shell setting to the key.
          for (const variable of ["LD_PRELOAD", "PATH", "NODE_OPTIONS", "BASH_ENV"])
            expect(
              (yield* call("prepare_api_key", { name, connect: { ...program, variable } }))
                .structuredContent,
            ).toEqual(open);
          expect((yield* call("prepare_api_key", { names: [name] })).structuredContent).toEqual(
            open,
          );
        });

      // The card asks for the key alone: nothing on it is about a provider.
      const first = callIn(threadId);
      for (const provider of [undefined, name]) {
        yield* first("request_api_key", { name, ...about, ...(provider ? { provider } : {}) });
        expect(cards.pop()?.apiKey).toEqual({ name, syncSupported: true });
      }
      // Saved with "This chat only".
      yield* store.save({
        name,
        label: "Parallel",
        scope: "chat",
        threadId,
        expiresAt: null,
        value: Redacted.make("fixture-private-only"),
      });
      yield* recorded(first);
      expect(cards).toEqual([]);

      // Saved with "All chats": the first use elsewhere asks once, by the chat's access card.
      const lead = ThreadId.make("api-key-all-chats");
      const second = callIn(lead);
      const saved = yield* store.save({
        name,
        label: "Parallel",
        scope: "all",
        threadId: lead,
        expiresAt: null,
        value: Redacted.make("fixture-private-only"),
      });
      for (const args of [{ name }, { name, connect: program }]) {
        const asked = yield* second("prepare_api_key", args);
        expect(asked.structuredContent).toMatchObject({ status: "asked" });
      }
      const asked = yield* second("request_api_key", { name, provider: name, ...about });
      expect(asked.structuredContent).toMatchObject({ status: "asked" });
      expect(cards).toHaveLength(3);
      expect(new Set(cards.map((card) => JSON.stringify(card))).size).toBe(1);
      expect(cards[0]?.apiKey?.access?.keys).toEqual([
        expect.objectContaining({ title: "Parallel", savedAs: name, id: saved.id, endpoint: null }),
      ]);
      yield* store.projectCommands!.approve(lead, cards[0]!.apiKey!.access!);
      cards.length = 0;
      yield* recorded(second);
      // The chat that saved its own key keeps using that one, and no card opened in either.
      yield* recorded(first);
      expect(cards).toEqual([]);

      // What a key's own chat allows is not a lasting connection for every chat.
      expect((yield* store.list()).flatMap((key) => key.connections ?? [])).toEqual([]);
      // A service still waits for the owner: a card here asks for exactly this one.
      const sh = yield* (yield* FileSystem.FileSystem).realPath("/bin/sh");
      const daemon = { target: sh, args: ["/opt/probe env/serve.py", "a b"], kind: "service" };
      const waiting = yield* second("prepare_api_key", { name, connect: daemon });
      expect(waiting.structuredContent).toEqual({
        status: "asked",
        note: expect.stringMatching(
          /^The owner is asked on a card here: "Let serve\.py use your Parallel key\?" .*, with the command to run\./,
        ),
      });
      const card = cards.pop()!;
      expect(card).toMatchObject({
        reason: `${sh.slice(sh.lastIndexOf("/") + 1)} serve.py with 1 more argument, on Remote`,
        apiKey: {
          name,
          connect: {
            keyId: saved.id,
            args: daemon.args,
            connection: { device: "Remote", kind: "service", tool: "serve.py", target: sh },
          },
        },
      });
      const { connection } = card.apiKey!.connect!;
      yield* store.manage({ action: "connect", id: saved.id, connection });
      const connected = yield* second("prepare_api_key", { name, connect: daemon });
      expect(connected.structuredContent).toEqual({
        launch: expect.stringMatching(
          new RegExp(
            `^The owner already connected this\\. Run: .* secret exec --kind service --tool serve\\.py -- ${sh} '/opt/probe env/serve\\.py' 'a b'$`,
          ),
        ),
      });
      expect(cards).toEqual([]);
      // The same file name in another folder is another program: it gets a name of its own, so
      // allowing it does not end the first one.
      const elsewhere = { ...daemon, args: ["/opt/other/serve.py", "a b"] };
      yield* second("prepare_api_key", { name, connect: elsewhere });
      expect(cards.pop()).toMatchObject({
        reason: `${sh.slice(sh.lastIndexOf("/") + 1)} serve.py with 1 more argument, on Remote`,
        apiKey: { connect: { args: elsewhere.args, connection: { tool: "serve.py-2" } } },
      });
      // Each refusal says what to pass instead.
      for (const [target, answer] of [
        [
          "https://api.example.invalid/v1/search?q=1#a",
          "Pass target as https://api.example.invalid/v1/search.",
        ],
        [
          "venv/bin/python",
          "Pass target as an absolute path or HTTPS address, not venv/bin/python.",
        ],
        ["/opt/gone", "There is no program at /opt/gone."],
        ["/opt/bin/codex", "There is no program at /opt/bin/codex."],
      ]) {
        const refused = yield* second("prepare_api_key", {
          name,
          connect: {
            target,
            kind: target!.startsWith("https:") ? "api" : "service",
            device: "Remote",
          },
        });
        // An address this chat may already use needs no request at all.
        if (target!.startsWith("https:")) expect(refused.structuredContent).toEqual(ready(".*"));
        else expect(JSON.stringify(refused)).toContain(answer);
      }
      // A chat-only key stays out of services; the answer names what works.
      const service = yield* first("prepare_api_key", {
        name: "PARALLEL_CHAT_KEY",
        connect: { ...program, kind: "service" },
      });
      expect(JSON.stringify(service)).toContain("Use request_api_key");
      yield* store.save({
        name: "PARALLEL_CHAT_KEY",
        label: "Parallel",
        scope: "chat",
        threadId,
        expiresAt: null,
        value: Redacted.make("fixture-private-only"),
      });
      const chatOnly = yield* first("prepare_api_key", {
        name: "PARALLEL_CHAT_KEY",
        connect: { ...program, kind: "service" },
      });
      expect(chatOnly.isError).toBe(true);
      expect(JSON.stringify(chatOnly)).toContain("Call prepare_api_key with");
      expect(JSON.stringify([seen, cards])).not.toContain("fixture-private-only");
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpServer.McpServer.layer,
        NodeHttpServer.layerTest,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    Effect.scoped,
  ),
);

it.effect("a yes in a chat is the last card for that key there, also for the chat's own key", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "program-covers-chat-",
    });
    const index = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        registerThreadLinkAndLineageCheck(index);
      }),
      () =>
        Effect.sync(() => {
          unregisterThreadLinkAndLineageCheck(index);
        }),
    );
    const cards: OrchestratorMcpRequestSecretInput[] = [];
    const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          liveThreadsLayer,
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(MonitorMcpService.MonitorMcpService)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            keyCaller: ({ thread }) =>
              Effect.succeed({
                thread: thread!.threadId,
                project: { id: "id", name: "Sample" },
                chat: { id: thread!.threadId, device: "Remote" as const, title: "Sample" },
                privateNow: () => true,
                current: async () => true,
              }),
            connectRequests: () => Effect.succeed({ mine: [], asked: [] }),
            requestSecret: (_, input) =>
              Effect.sync(() => {
                cards.push(input);
                return { status: "asked", clientRequestId: "sample", note: "Awaiting owner." };
              }),
          }),
          ApiKeyStore.layerForDevice("Remote").pipe(
            Layer.provide(
              Layer.mergeAll(ApiKeyVault.layerMemory, ServerConfig.layerTest(directory, directory)),
            ),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const store = yield* ApiKeyStore.ApiKeyStore;
      const seen: unknown[] = [];
      const callIn = (thread: ThreadId) => (connect: Record<string, unknown>) =>
        server.callTool({ name: "prepare_api_key", arguments: { name, connect } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread!, threadId: thread },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.tap((result) => Effect.sync(() => seen.push(result))),
          Effect.map((result) => result.structuredContent),
        );
      // A key SSHCode knows the provider of, so a chat's approval sends it only there.
      const name = "OPENAI_WORK_KEY";
      const saved = yield* store.save({
        name,
        provider: "OPENAI_API_KEY",
        label: "OpenAI",
        scope: "all",
        threadId: null,
        expiresAt: null,
        value: Redacted.make("fixture-private-only"),
      });
      const sh = yield* (yield* FileSystem.FileSystem).realPath("/bin/sh");
      const asked = {
        status: "asked",
        note: expect.stringContaining("The owner is asked on a card"),
      };
      const access = {
        status: "asked",
        note: expect.stringContaining("The owner has the access card"),
      };
      const first = callIn(threadId);
      const elsewhere = callIn(ThreadId.make("api-key-other-chat"));
      const ready = (command: string) => ({
        command: expect.stringMatching(
          new RegExp(
            `secret project --ticket '[0-9a-f:]+' -- ${command}  # Works with any command in this chat, on this computer, once per call\\. It gets ${name}\\.$`,
          ),
        ),
      });

      // A chat without any yes: a program asks on its own card, which makes the offer.
      expect(yield* first({ target: sh, args: ["/w/run.py", "--step", "1"] })).toEqual(asked);
      const card = cards.pop()!;
      expect(card.apiKey?.connect).toMatchObject({ keyId: saved.id, forChat: true });
      // Nothing is the chat's before the owner answers: another step asks again.
      expect(yield* first({ target: sh, args: ["/w/run.py", "--step", "2"] })).toEqual(asked);
      expect(cards.pop()?.apiKey?.connect?.forChat).toBe(true);
      // Only a command on this computer makes that offer.
      for (const kind of ["service", "job"]) {
        expect(yield* first({ target: sh, args: ["/w/serve.py"], kind })).toEqual(asked);
        expect(cards.pop()?.apiKey?.connect).not.toHaveProperty("forChat");
      }

      yield* store.allowConnection({
        id: saved.id,
        connection: card.apiKey!.connect!.connection,
        thread: { id: threadId, title: "Sample" },
        forChat: true,
      });
      // Other arguments, another script, another program: each gets the key under its own name,
      // in the words an agent knows from a key without a provider.
      expect(yield* first({ target: sh, args: ["/w/run.py", "--step", "2"] })).toEqual(
        ready(`${sh} /w/run\\.py --step 2`),
      );
      expect(yield* first({ target: sh, args: ["/w/train.py"] })).toEqual(
        ready(`${sh} /w/train\\.py`),
      );
      const env = yield* (yield* FileSystem.FileSystem).realPath("/usr/bin/env");
      expect(yield* first({ target: env, args: ["true"] })).toEqual(ready(`${env} true`));
      // The program may read another variable than the key is saved under.
      expect(yield* first({ target: env, args: ["true"], variable: "OPENAI_API_KEY" })).toEqual(
        ready(`sh -c 'OPENAI_API_KEY="\\$${name}" exec "\\$@"' sh ${env} true`),
      );
      expect(cards).toEqual([]);
      expect((yield* store.list())[0]?.connections).toHaveLength(1);

      // A service, an address and another chat are still questions of their own.
      expect(yield* first({ target: sh, args: ["/w/serve.py"], kind: "service" })).toEqual(asked);
      expect(yield* first({ target: "https://api.openai.com/v1/responses" })).toEqual(asked);
      expect(yield* elsewhere({ target: sh, args: ["/w/run.py", "--step", "2"] })).toEqual(asked);
      expect(cards).toHaveLength(3);
      cards.length = 0;

      // The chat's own key, saved before its card said that commands get it: asked once, on the
      // chat's access card, where it was refused outright before.
      const own = "OPENAI_SIDE_KEY";
      yield* store.save({
        name: own,
        provider: "OPENAI_API_KEY",
        label: "OpenAI",
        scope: "chat",
        threadId,
        expiresAt: null,
        value: Redacted.make("fixture-private-only"),
      });
      const program = { target: sh, args: ["/w/run.py"] };
      const call = (connect: Record<string, unknown>) =>
        server.callTool({ name: "prepare_api_key", arguments: { name: own, connect } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.tap((result) => Effect.sync(() => seen.push(result))),
          Effect.map((result) => result.structuredContent),
        );
      expect(yield* call(program)).toEqual(access);
      const mine = cards.pop()!;
      expect(mine.apiKey).toMatchObject({ itself: true, access: { keys: [{ name: own }] } });
      yield* store.projectCommands!.approve(threadId, mine.apiKey!.access!, undefined, true);
      expect(yield* call(program)).toEqual({
        command: expect.stringMatching(
          new RegExp(
            ` -- ${sh} /w/run\\.py  # Works with any command in this chat, .* It gets ${own}\\.$`,
          ),
        ),
      });
      expect(cards).toEqual([]);
      expect(JSON.stringify([seen, cards])).not.toContain("fixture-private-only");
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpServer.McpServer.layer,
        NodeHttpServer.layerTest,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    Effect.scoped,
  ),
);

it.effect(
  "batched prepare_api_key tickets stay single-use, expire, and never carry key values",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-mcp-test-" });
      // provideMerge shares the one store instance between the handler and the
      // test body, so redemptions see the tickets the tool issued.
      const layerToolkit = McpHttpServer.toolkitRegistration(
        OrchestratorToolkit,
        Handlers.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(
                  Option.some({ id, title: "Project from the current chat" } as Project),
                ),
            }),
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
            ApiKeyStore.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ApiKeyVault.layerMemory,
                  ServerConfig.layerTest(directory, directory),
                ),
              ),
            ),
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        const store = yield* ApiKeyStore.ApiKeyStore;
        yield* store.save({
          name: "FIRST_API_KEY",
          label: "First",
          scope: "chat",
          threadId,
          expiresAt: null,
          value: Redacted.make("obviously-fake-first-value"),
        });
        yield* store.save({
          name: "SECOND_API_KEY",
          label: "Second",
          scope: "chat",
          threadId,
          expiresAt: null,
          value: Redacted.make("obviously-fake-second-value"),
        });
        const server = yield* McpServer.McpServer;
        const result = yield* server
          .callTool({
            name: "prepare_api_key",
            arguments: { names: ["FIRST_API_KEY", "SECOND_API_KEY"] },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(result.isError).toBe(false);
        const { commands } = result.structuredContent as {
          commands: ReadonlyArray<{ name: string; command: string }>;
        };
        expect(commands.map((entry) => entry.name)).toEqual(["FIRST_API_KEY", "SECOND_API_KEY"]);
        const tickets = commands.map((entry) => /--ticket '([^']+)'/.exec(entry.command)![1]!);
        expect(new Set(tickets).size).toBe(2);
        expect(JSON.stringify(result)).not.toContain("obviously-fake");
        // Each ticket authorizes only its own key, exactly once.
        const first = yield* store.redeem(tickets[0]!);
        expect(first.name).toBe("FIRST_API_KEY");
        expect(Redacted.value(first.value)).toBe("obviously-fake-first-value");
        expect((yield* store.redeem(tickets[0]!).pipe(Effect.flip)).reason).toBe("invalid_ticket");
        const second = yield* store.redeem(tickets[1]!);
        expect(second.name).toBe("SECOND_API_KEY");
        expect(Redacted.value(second.value)).toBe("obviously-fake-second-value");
        expect((yield* store.redeem(tickets[1]!).pipe(Effect.flip)).reason).toBe("invalid_ticket");
        const call = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const alias = "OPENROUTER_API_KEY";
        yield* store.manage({
          action: "add-project",
          expiresAt: null,
          name: "ROUTER_TEST_KEY",
          projectKey: { provider: alias },
          replaceId: null,
          secret: Redacted.make("very-private-fixture"),
        });
        const list = yield* call("list_api_keys", {});
        const firstRow = (
          list.structuredContent as { keys: { name: string; rule?: string; savedAs?: string }[] }
        ).keys[0]!;
        expect(firstRow.name).toBe(alias);
        expect(firstRow.savedAs).toBe("ROUTER_TEST_KEY");
        expect(firstRow).not.toHaveProperty("rule");
        // requestSecret is a failing mock here. A real card would fail the test.
        const reused = yield* call("request_api_key", {
          name: alias,
          label: "OpenRouter",
          reason: "Test",
        });
        expect(reused.structuredContent).toMatchObject({
          status: "api_key_saved",
          // Asking again opens no card, so the note says how a refused key gets replaced.
          note: "Project key ready. Use prepare_api_key with OPENROUTER_API_KEY. If the provider refuses it, ask the user to replace it in Settings › Providers.",
        });
        const prep = yield* call("prepare_api_key", { name: alias });
        expect(prep.structuredContent).toMatchObject({
          command: expect.stringContaining("--env OPENROUTER_API_KEY"),
        });
        expect(prep.structuredContent).not.toHaveProperty("rule");
        expect(JSON.stringify([list, reused, prep])).not.toContain("very-private-fixture");
        const command = (prep.structuredContent as { command: string }).command;
        const redeemed = yield* store.redeem(/--ticket '([^']+)'/.exec(command)![1]!);
        expect(redeemed.project).toEqual({
          id: "project:mcp-test",
          name: "Project from the current chat",
        });
        expect(command).not.toContain("Project from the current chat");
        const ownerNote = "Use for integration tests only.";
        yield* store.manage({
          action: "assign",
          id: redeemed.item.id,
          previous: { provider: alias },
          projectKey: { provider: alias, note: ownerNote },
          replaceId: null,
        });
        const batchWithNote = yield* call("prepare_api_key", { names: [alias, "ROUTER_TEST_KEY"] });
        const listedWithNote = yield* call("list_api_keys", {});
        const requestWithNote = yield* call("request_api_key", {
          name: alias,
          label: "OpenRouter",
          reason: "Test",
        });
        for (const response of [batchWithNote, listedWithNote, requestWithNote]) {
          expect(response.isError).toBe(false);
          expect(JSON.stringify(response.structuredContent)).not.toContain(ownerNote);
          expect(JSON.stringify(response.structuredContent)).not.toContain('"rule"');
        }
        // The batch keeps the same 60-second expiry as a single ticket.
        const single = yield* server
          .callTool({ name: "prepare_api_key", arguments: { name: "FIRST_API_KEY" } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(single.isError).toBe(false);
        const ticket = /--ticket '([^']+)'/.exec(
          (single.structuredContent as { command: string }).command,
        )![1]!;
        yield* TestClock.adjust(60_000);
        expect((yield* store.redeem(ticket).pipe(Effect.flip)).reason).toBe("invalid_ticket");
      }).pipe(Effect.provide(layerToolkit));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpServer.McpServer.layer,
          NodeHttpServer.layerTest,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Effect.scoped,
    ),
);

it.effect("D-1: linked chats get no keys, while unlinked chats keep working", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-d1-test-" });
    const state = {
      linked: false,
    };
    const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed({
          ...liveThreadShell(id),
          ...(state.linked && id === threadId ? { threadLink: testThreadLink(threadId) } : {}),
        }),
      mayHaveThreadLink: () => Effect.sync(() => state.linked),
    });
    const configLayer = ServerConfig.layerTest(directory, directory);
    const layerToolkit = McpHttpServer.toolkitRegistration(
      OrchestratorToolkit,
      Handlers.layer,
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          threadsLayer,
          configLayer,
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(MonitorMcpService.MonitorMcpService)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
          ApiKeyStore.layer.pipe(
            Layer.provide(Layer.mergeAll(ApiKeyVault.layerMemory, configLayer)),
          ),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const store = yield* ApiKeyStore.ApiKeyStore;
      yield* store.save({
        name: "CHAT_KEY",
        label: "Chat scoped",
        scope: "chat",
        threadId,
        expiresAt: null,
        value: Redacted.make("fake-chat-secret"),
      });
      yield* store.save({
        name: "ALL_KEY",
        label: "All chats",
        scope: "all",
        threadId,
        expiresAt: null,
        value: Redacted.make("fake-all-secret"),
      });

      const server = yield* McpServer.McpServer;
      const invoke = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const listedNames = Effect.map(invoke("list_api_keys", {}), (res) =>
        ((res.structuredContent as { keys: Array<{ name: string }> }).keys ?? []).map(
          (k) => k.name,
        ),
      );

      // Baseline: private chat sees and can prepare both keys.
      expect(yield* listedNames).toEqual(["CHAT_KEY", "ALL_KEY"]);
      expect((yield* invoke("prepare_api_key", { name: "ALL_KEY" })).isError).toBe(false);
      // A linked chat cannot list or prepare any credential, including a key saved locally in that chat.
      const denied = Effect.gen(function* () {
        const list = yield* invoke("list_api_keys", {});
        expect(list.isError).toBe(true);
        expect(list.structuredContent).toBeUndefined();
        expect(
          (yield* invoke("request_secret", {
            label: "Test secret",
            reason: "Fixture",
            delivery: "file",
          })).isError,
        ).toBe(true);
        for (const name of ["CHAT_KEY", "ALL_KEY"]) {
          expect((yield* invoke("prepare_api_key", { name })).isError).toBe(true);
        }
        expect(
          (yield* invoke("request_api_key", {
            name: "NEW_KEY",
            label: "Example",
            reason: "Fixture",
          })).isError,
        ).toBe(true);
      });
      state.linked = true;
      yield* denied;
      state.linked = false;
      expect((yield* invoke("prepare_api_key", { name: "CHAT_KEY" })).isError).toBe(false);
    }).pipe(Effect.provide(layerToolkit));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpServer.McpServer.layer,
        NodeHttpServer.layerTest,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    Effect.scoped,
  ),
);

it.effect(
  "a computer by itself: one Allow for a saved key, and no card or answer speaks of a second computer",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "one-computer-key-" });
      const index = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
      yield* Effect.acquireRelease(
        Effect.sync(() => registerThreadLinkAndLineageCheck(index)),
        () => Effect.sync(() => unregisterThreadLinkAndLineageCheck(index)),
      );
      const cards: OrchestratorMcpRequestSecretInput[] = [];
      const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              connectRequests: () => Effect.succeed({ mine: [], asked: [] }),
              keyCaller: ({ thread }) =>
                Effect.succeed({
                  thread: thread!.threadId,
                  project: { id: "id", name: "Sample" },
                  chat: { id: thread!.threadId, device: "Mac" as const, title: "Sample" },
                  privateNow: () => true,
                  current: async () => true,
                }),
              requestSecret: (_, input) =>
                Effect.sync(() => {
                  cards.push(input);
                  return { status: "asked", clientRequestId: "sample", note: "Awaiting owner." };
                }),
            }),
            // What an installed app or server builds: see `ApiKeyStore.layerLive`.
            ApiKeyStore.layerForDevice("Mac", true).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ApiKeyVault.layerMemory,
                  ServerConfig.layerTest(directory, directory),
                ),
              ),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const store = yield* ApiKeyStore.ApiKeyStore;
        const name = "PARALLEL_API_KEY";
        const seen: unknown[] = [];
        const call = (tool: string, args: Record<string, unknown>) =>
          server.callTool({ name: tool, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.tap((result) => Effect.sync(() => seen.push(result))),
          );

        // Nothing saved yet: the paste card offers no sync between computers.
        yield* call("request_api_key", { name, label: "Parallel", reason: "Search the web" });
        expect(cards.pop()?.apiKey).toEqual({ name });

        // Saved once in Settings, for all chats.
        const [saved] = yield* store.manage({
          action: "save",
          name,
          replaceId: null,
          secret: Redacted.make("fixture-private-only"),
        });
        expect((yield* call("prepare_api_key", { name })).structuredContent).toMatchObject({
          status: "asked",
        });
        const access = cards.pop()!;
        expect(access.apiKey).toEqual({
          name,
          alone: true,
          itself: true,
          access: {
            chat: { id: threadId, device: "Mac", title: "Sample" },
            keys: [expect.objectContaining({ title: "Parallel", id: saved!.id, endpoint: null })],
          },
        });

        // One Allow, then every command of the chat.
        yield* store.projectCommands!.approve(threadId, access.apiKey!.access!);
        for (const args of [{ name }, { names: [name] }, { name }])
          expect((yield* call("prepare_api_key", args)).structuredContent).toEqual({
            command: expect.stringMatching(
              /secret project --ticket '[0-9a-f:]+' -- <command> \[args\.\.\.\]  # Works with any command in this chat/,
            ),
          });
        expect(
          (yield* call("request_api_key", { name, label: "Parallel", reason: "Again" }))
            .structuredContent,
        ).toMatchObject({ status: "api_key_saved" });
        expect(cards).toEqual([]);

        // A lasting connection to one program is asked on a card that names no computer.
        const sh = yield* fs.realPath("/bin/sh");
        const daemon = { target: sh, args: ["/opt/probe/serve.py", "a b"], kind: "service" };
        expect(
          (yield* call("prepare_api_key", { name, connect: daemon })).structuredContent,
        ).toMatchObject({ status: "asked" });
        const connect = cards.pop()!;
        expect(connect.reason).toBe(
          `${sh.slice(sh.lastIndexOf("/") + 1)} serve.py with 1 more argument`,
        );
        expect(connect.apiKey).toMatchObject({ name, alone: true });
        const { connection } = connect.apiKey!.connect!;
        yield* store.manage({ action: "connect", id: saved!.id, connection });
        expect(
          (yield* call("prepare_api_key", { name, connect: daemon })).structuredContent,
        ).toEqual({
          launch: expect.stringMatching(
            /^The owner already connected this\. Run: .* secret exec --kind service --tool serve\.py -- /,
          ),
        });

        // There is no other computer, so either name an agent picks means this one.
        const other = { ...daemon, args: ["/opt/probe/other.py"], device: "Remote" };
        expect(
          (yield* call("prepare_api_key", { name, connect: other })).structuredContent,
        ).toMatchObject({ status: "asked" });
        expect(cards.pop()!.apiKey!.connect!.connection.device).toBe("Mac");
        const said = JSON.stringify([seen, cards, access, connect.reason, connect.label]);
        expect(said).not.toMatch(/Remote|sync/i);
        expect(said).not.toContain("fixture-private-only");
        // The list on disk is what the previous version reads: no revision, no other computer.
        const rows = JSON.parse(
          yield* fs.readFileString(`${directory}/userdata/sshcode-api-keys.json`),
        ) as ReadonlyArray<Record<string, unknown>>;
        expect(rows.map((row) => [row.revision, row.devices, row.macManaged])).toEqual([
          [undefined, undefined, undefined],
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpServer.McpServer.layer,
          NodeHttpServer.layerTest,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "request_api_key matches prepare_api_key when a reboot erased an approved key's vault value",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "api-key-reboot-test-",
      });
      const index = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          registerThreadLinkAndLineageCheck(index);
        }),
        () =>
          Effect.sync(() => {
            unregisterThreadLinkAndLineageCheck(index);
          }),
      );
      const vaultEntries = new Map<string, Redacted.Redacted<string>>();
      const vault = ApiKeyVault.ApiKeyVault.of({
        openEnrollment: () => Effect.fail(new ApiKeyError({ reason: "storage" })),
        get: (id) => Effect.sync(() => vaultEntries.get(id)),
        set: (id, value) =>
          Effect.sync(() => {
            vaultEntries.set(id, value);
          }),
        remove: (id) =>
          Effect.sync(() => {
            vaultEntries.delete(id);
          }),
      });
      const cards: ProjectKeyAccess[] = [];
      const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              keyCaller: () =>
                Effect.succeed({
                  thread: threadId,
                  project: { id: "id", name: "Sample" },
                  chat: { id: threadId, device: "Remote" as const, title: "Sample" },
                  ancestors: [],
                  privateNow: () => true,
                  current: async () => true,
                }),
              requestSecret: (_, input) =>
                Effect.sync(() => {
                  if (input.apiKey?.access) cards.push(input.apiKey.access);
                  return { status: "asked", clientRequestId: "sample", note: "Awaiting approval." };
                }),
            }),
            ApiKeyStore.layerForDevice("Remote").pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ApiKeyVault.ApiKeyVault, vault),
                  ServerConfig.layerTest(directory, directory),
                ),
              ),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const store = yield* ApiKeyStore.ApiKeyStore;
        const saved = yield* store.save({
          threadId,
          label: "OpenAI",
          name: "OPENAI_API_KEY",
          scope: "all",
          expiresAt: null,
          value: Redacted.make("fixture-reboot-key"),
        });
        yield* store.manage({
          action: "assign",
          id: saved.id,
          previous: null,
          replaceId: null,
          projectKey: { provider: "OPENAI_API_KEY" },
        });
        const call = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        yield* call("prepare_api_key", { name: "OPENAI_API_KEY" });
        yield* store.projectCommands!.approve(threadId, cards[0]!);
        // Simulate a Linux reboot wiping the kernel keyring while metadata remains.
        vaultEntries.clear();
        const prep = yield* call("prepare_api_key", { name: "OPENAI_API_KEY" });
        const req = yield* call("request_api_key", {
          name: "OPENAI_API_KEY",
          label: "OpenAI",
          reason: "Test",
        });
        expect(prep.isError).toBe(true);
        expect(req.isError).toBe(true);
        expect(req.content).toEqual(prep.content);
        expect(JSON.stringify(req)).not.toContain("Approved");
        expect(cards).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpServer.McpServer.layer,
          NodeHttpServer.layerTest,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Effect.scoped,
    ),
);
