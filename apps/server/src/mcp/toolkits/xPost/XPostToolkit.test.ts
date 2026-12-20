import * as NodeServices from "@effect/platform-node/NodeServices";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { makeGrokXSearch } from "@t3tools/provider-grok/testing";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ApiKeyStore from "../../../secrets/ApiKeyStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import fixture from "../../../xPost/fixtures/syndication-media.json" with { type: "json" };

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("test"),
  issuedAt: 0,
  requestNamespace: "readonly-client",
  thread: undefined,
  client: { sessionId: "client", label: "Test client", access: "read-only" },
  capabilities: new Set(),
};
const noSavedKey = Layer.mock(ApiKeyStore.ApiKeyStore)({
  shared: () => Effect.succeed(undefined),
});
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

it.effect("reads without a thread or approval, returning text first and opt-in MCP images", () =>
  Effect.gen(function* () {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).includes("pbs.twimg.com")
        ? new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } })
        : new Response(encodeJson(fixture)),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const tool = server.tools.find((entry) => entry.tool.name === "read_x_post")?.tool;
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
      const plain = yield* server.callTool({
        name: "read_x_post",
        arguments: { url: "1950583566947213444" },
      });
      expect(plain.isError).toBe(false);
      expect(plain.content).toHaveLength(1);
      expect(plain.content[0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("NASA JPL (@NASAJPL)"),
      });
      // The post reaches the model once, as text, under a schema of two strings.
      expect(plain.structuredContent).toEqual({
        url: "https://x.com/NASAJPL/status/1950583566947213444",
        post: (plain.content[0] as { readonly text: string }).text,
      });
      expect(plain.structuredContent).not.toHaveProperty("images");
      const images = yield* server.callTool({
        name: "read_x_post",
        arguments: { url: "1950583566947213444", includeImages: true },
      });
      expect(images.content.map((c) => c.type)).toEqual(["text", "image", "image"]);
      expect(images.content[1]).toMatchObject({
        mimeType: "image/jpeg",
        data: new Uint8Array([1, 2, 3]),
      });
      expect(images.structuredContent).not.toHaveProperty("images");
      const bad = yield* server.callTool({
        name: "read_x_post",
        arguments: { url: "https://x.com.evil.example/a/status/1" },
      });
      expect(bad.isError).toBe(true);
      expect(bad.content[0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("numeric post ID"),
      });
    }).pipe(
      Effect.provide(
        McpHttpServer.layerXPostToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(noSavedKey),
          Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  }),
);

it.effect("read-only history calls use Grok without a paid request even with a saved key", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-26T00:00:00.000Z"));
    const query = "from:xai grok until:2026-11-01";
    const queries: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(encodeJson({ meta: { result_count: 0 } })),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const tool = server.tools.find((entry) => entry.tool.name === "search_x")?.tool;
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      const found = yield* server.callTool({
        name: "search_x",
        arguments: { query: `  ${query}  `, deep: true },
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(found.isError).toBe(false);
      expect(found.content).toEqual([{ type: "text", text: "@xai · a post" }]);
      expect(found.structuredContent).toEqual({ posts: "@xai · a post" });
      expect(queries).toEqual([query]);
      const blank = yield* server.callTool({ name: "search_x", arguments: { query: "  " } });
      expect(blank.isError).toBe(true);
      expect(queries).toHaveLength(1);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerXPostToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ApiKeyStore.ApiKeyStore)({
              shared: () => Effect.succeed(Redacted.make("fixture")),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed([
                {
                  enabled: true,
                  xSearch: (query: string) =>
                    Effect.sync(() => {
                      queries.push(query);
                      return "@xai · a post";
                    }),
                } as unknown as ProviderInstance,
              ]),
            }),
          ),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  }),
);

// Grok 2.0.5 completed the MCP invocation with a billing problem inside the result.
const creditProblem = encodeJson({
  status: 402,
  title: "Payment Required",
  detail: "credits depleted",
});
it.live.each([
  {
    name: "connector billing result",
    tool: "X__search_posts_all",
    output: creditProblem,
    isError: true,
  },
  {
    name: "wrapped connector billing result",
    tool: "X__search_posts_all",
    output: encodeJson({ isError: true, content: [{ type: "text", text: creditProblem }] }),
    isError: true,
  },
  {
    name: "billing error from another tool",
    tool: "other__search_posts_all",
    output: creditProblem,
    isError: false,
  },
  {
    name: "post discussing exhausted credits",
    tool: "X__search_posts_all",
    output: encodeJson({ data: [{ text: creditProblem }] }),
    isError: false,
  },
  {
    name: "empty response with a formatted no-match answer and a paid key",
    tool: "X__search_posts_all",
    output: encodeJson({ data: [] }),
    answer: "**NO_MATCHES**",
    isError: false,
  },
])("search_x reports the $name through MCP", ({ tool, output, isError, answer }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const call = {
      toolCallId: "post-search",
      title: "MCP:search_posts_all",
      _meta: { "x.ai/tool": { name: "use_tool" } },
      rawInput: { variant: "MCPTool", tool_name: tool },
    };
    const frames = [
      { sessionUpdate: "tool_call", ...call },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: call.toolCallId,
        status: "completed",
        rawOutput: { type: "MCP", output: { OkayOutput: output } },
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: answer ?? "NO_MATCHES" },
      },
    ];
    const binaryPath = writeFakeCli({
      directory,
      name: "grok-fixture",
      source: `
      import { createInterface } from "node:readline";
      const send = (frame) => console.log(JSON.stringify({jsonrpc: "2.0", ...frame}));
      for await (const line of createInterface({ input: process.stdin })) {
        const {id, method} = JSON.parse(line);
        if (id === undefined) continue;
        if (method === "initialize") send({id, result: {protocolVersion: 1}});
        else if (method === "session/new") send({id, result: {sessionId: "search"}});
        else if (method === "session/prompt") {
          for (const update of ${JSON.stringify(frames)}) send({method: "session/update", params: {sessionId: "search", update}});
          send({id, result: {stopReason: "end_turn"}});
        } else send({id, error: {code: -32601, message: "Unknown method"}});
      }`,
    });
    const search = yield* makeGrokXSearch({
      grokSettings: {
        binaryPath,
        enabled: true,
        homePath: "",
        shareMainFolder: false,
        customModels: [],
      },
      environment: { ...process.env, GROK_HOME: directory },
      homeDirectory: directory,
      cwd: path.join(directory, "workspace"),
      usageLimits: Effect.succeed({ checkedAt: "2026-12-02T00:00:00Z", windows: [] }),
    });
    const registry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed([
        {
          enabled: true,
          displayName: "First account",
          xSearch: search,
        } as unknown as ProviderInstance,
      ]),
    });
    const shared = vi.fn(() => Effect.succeed(isError ? undefined : Redacted.make("fixture")));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error("Unexpected HTTP request");
    });
    const result = yield* Effect.flatMap(McpServer.McpServer, (server) =>
      server.callTool({ name: "search_x", arguments: { query: "from:xai" } }),
    ).pipe(
      Effect.provide(
        McpHttpServer.layerXPostToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ shared })),
          Layer.provide(registry),
          Layer.provide(ServerSettings.layerTest()),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(shared).toHaveBeenCalledTimes(isError ? 1 : 0);
    expect(result.isError).toBe(isError);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining(
        isError
          ? "First account: X search credits are used up on Grok's side (HTTP 402)."
          : "No matching posts on X.",
      ),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
