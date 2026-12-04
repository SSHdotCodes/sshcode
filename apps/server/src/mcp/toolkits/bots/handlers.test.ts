import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { registerBotTools, setBotThreads } from "../../../bots/botsRuntime.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { testThreadLink, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layer } from "./handlers.ts";
import { BotToolkit } from "./tools.ts";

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

describe("bot toolkit access", () => {
  it.effect.each([
    ["approval-required", "default", false],
    ["auto-accept-edits", "default", false],
    ["full-access", "plan", false],
    ["full-access", "default", true],
  ] as const)(
    "enforces full-access/default for message_bot (%s/%s -> allowed=%s)",
    ([runtimeMode, interactionMode, allowed]) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:bot-caller");
        let delivered = 0;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            setBotThreads({ active: true, threads: new Map() });
            registerBotTools({
              memory: () => Effect.succeed([]),
              watch: () => Effect.succeed([]),
              unwatch: () => Effect.succeed([]),
              messageBot: () => {
                delivered += 1;
                return Effect.succeed({ bot: "helper", delivery: "now" as const });
              },
            });
          }),
          () =>
            Effect.sync(() => {
              registerBotTools(null);
              setBotThreads({ active: false, threads: new Map() });
            }),
        );
        const scope = {
          environmentId: EnvironmentId.make("environment:bot-access"),
          thread: {
            threadId,
            providerSessionId: "bot-access",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          requestNamespace: "bot-access",
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const registration = McpHttpServer.toolkitRegistration(BotToolkit, layer).pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed(liveThreadShell(threadId, { runtimeMode, interactionMode })),
            }),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        );
        const result = yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          return yield* server.callTool({
            name: "message_bot",
            arguments: { text: "status check", urgent: true },
          });
        }).pipe(
          Effect.provide(registration),
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.scoped,
        );
        if (allowed) {
          expect(result.isError).toBe(false);
          expect(delivered).toBe(1);
        } else {
          expect(result.isError).toBe(true);
          expect(delivered).toBe(0);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("refuses message_bot in linked chats and allows it in ordinary chats", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:bot-caller");
      let delivered = 0;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          setBotThreads({ active: true, threads: new Map() });
          registerBotTools({
            memory: () => Effect.succeed([]),
            watch: () => Effect.succeed([]),
            unwatch: () => Effect.succeed([]),
            messageBot: () => {
              delivered += 1;
              return Effect.succeed({ bot: "helper", delivery: "now" as const });
            },
          });
        }),
        () =>
          Effect.sync(() => {
            registerBotTools(null);
            setBotThreads({ active: false, threads: new Map() });
          }),
      );
      const state = {
        linked: false,
      };
      const scope = {
        environmentId: EnvironmentId.make("environment:bot-access"),
        thread: {
          threadId,
          providerSessionId: "bot-access",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        requestNamespace: "bot-access",
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      };
      const registration = McpHttpServer.toolkitRegistration(BotToolkit, layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id, {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  }),
                  ...(state.linked && id === threadId
                    ? { threadLink: testThreadLink(threadId) }
                    : {}),
                }),
              mayHaveThreadLink: () => Effect.sync(() => state.linked),
            }),
          ),
        ),
        Layer.provideMerge(McpServer.McpServer.layer),
      );
      const call = Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        return yield* server.callTool({
          name: "message_bot",
          arguments: { text: "ping" },
        });
      }).pipe(
        Effect.provide(registration),
        Effect.provideService(McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.scoped,
      );

      expect((yield* call).isError).toBe(false);
      expect(delivered).toBe(1);
      state.linked = true;
      expect((yield* call).isError).toBe(true);
      expect(delivered).toBe(1);
    }).pipe(Effect.scoped),
  );
});
