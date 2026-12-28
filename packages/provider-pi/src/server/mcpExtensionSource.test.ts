// @effect-diagnostics nodeBuiltinImport:off -- Pi extensions run outside Effect; these tests exercise their native filesystem boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, expect, it } from "@effect/vitest";

import {
  PI_T3_COMPACTION_EXTENSION_SOURCE,
  PI_T3_COMPACTION_POINT_COMMAND,
  PI_T3_COMPACTION_POINT_STATUS,
  PI_T3_MCP_EXTENSION_SOURCE,
  PI_T3_PREPARED_COMPACTION_COMMAND,
} from "./mcpExtensionSource.ts";
import {
  orchestrationInstructionsFor,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT,
  withAgentBehaviorLevels,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { DEFAULT_AGENT_BEHAVIOR } from "@t3tools/contracts";
import { buildPiRpcLaunch } from "./mcpInjection.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";

type RequestHook = (
  event: { payload: unknown },
  ctx: { model: { provider: string; contextWindow?: number; maxTokens?: number } },
) => Record<string, unknown> | undefined;

interface SkillCommand {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo: { readonly path: string };
}

type InputHook = (
  event: { text: string; images?: ReadonlyArray<unknown> },
  ctx: { ui: { notify: (message: string, level: string) => void } },
) => Promise<{ action: string; text: string; images?: ReadonlyArray<unknown> } | undefined>;

async function loadHooks(commands: ReadonlyArray<SkillCommand> = []) {
  const handlers = new Map<string, unknown>();
  // Execute the shipped extension with MCP disabled; this path needs no Typebox.
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {} },
    NodeFSP,
    NodePath,
    // Frontmatter parsing belongs to Pi. These fixtures contain only skill bodies.
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      getCommands: () => commands,
      registerCommand: (name: string, options: { handler: unknown }) =>
        handlers.set(name, options.handler),
    },
  });
  return handlers;
}

describe("Pi MCP tool results", () => {
  it("returns mixed screenshot blocks and typed script output without repeating structured text", async () => {
    const content = [
      { type: "text", text: "Browser screenshot" },
      { type: "image", data: "AAAA", mimeType: "image/png", _meta: { private: true } },
      { type: "text", text: "Screenshot captured" },
    ] as const;
    const result = { content, structuredContent: { count: 2 }, _meta: { private: true } };
    const bridge = await loadMcpBridge({ modern: true, result });
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
    const output = await tool.execute("snapshot", {});
    assert.deepEqual(output.content, [
      content[0],
      { type: "image", data: "AAAA", mimeType: "image/png" },
      content[2],
    ]);
    assert.deepEqual(output.structuredContent, { content, structuredContent: { count: 2 } });
    assert.deepEqual(tool.outputSchema, {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        structuredContent: { type: "object", properties: { count: { type: "number" } } },
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
      required: ["content"],
    });
  });

  it.each([false, true])(
    "preserves image-only results and error status, isError=%s",
    async (isError) => {
      const image = { type: "image", data: "AAAA", mimeType: "image/png" };
      const result = { content: [image], isError };
      const bridge = await loadMcpBridge({ result });
      const output = await bridge.tools[0]!.execute("image", {});
      assert.deepEqual(output.content[0], image);
      assert.equal(output.content.length, isError ? 2 : 1);
      if (isError) assert.include(output.content[1]?.text ?? "", "returned an error");
      assert.equal(output.isError, isError ? true : undefined);
      assert.deepEqual(output.structuredContent, result);
    },
  );

  it("uses structured output as model text when content is empty", async () => {
    const result = { content: [], structuredContent: { count: 2 } };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("structured", {});
    assert.deepEqual(output.content, [{ type: "text", text: '{"count":2}' }]);
    assert.deepEqual(output.structuredContent, result);
  });

  it("propagates cancellation without returning a successful result", async () => {
    const bridge = await loadMcpBridge();
    const controller = new AbortController();
    controller.abort();
    await expect(bridge.tools[0]!.execute("cancelled", {}, controller.signal)).rejects.toThrow(
      "aborted",
    );
  });
});

describe("Pi MCP tool exposure", () => {
  const discoveryContext = {
    model: { api: "anthropic-messages" },
    ui: { notify: () => undefined },
  };

  it.each(["session_start", "session_tree", "model_select", "before_agent_start"])(
    "keeps T3 schemas deferred for OpenAI-compatible gateways at %s",
    async (hookName) => {
      const bridge = await loadMcpBridge({ modern: true, toolSearchAvailable: true });
      const hook = bridge.handlers.get(hookName);
      assert.isDefined(hook);
      await hook!(
        { systemPrompt: "Pi system prompt" },
        { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
      );
      assert.isFalse(
        bridge.tools
          .filter((tool) => tool.exposure === "deferred")
          .some((tool) => bridge.getActiveTools().includes(tool.name)),
      );
      assert.include(bridge.getActiveTools(), "tool_search");
      const result = await bridge.tools
        .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
        .execute("gateway-call", {});
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.equal(bridge.tools.filter((tool) => tool.exposure === "hidden").length, 4);
    },
  );

  it("sends delegated Pi chats their subagent instructions and tool catalog", async () => {
    const bridge = await loadMcpBridge({ modern: true, toolSearchAvailable: true, subagent: true });
    const prompt = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "Pi system prompt" },
      discoveryContext,
    );
    assert.isTrue(prompt.systemPrompt.endsWith(T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT.trim()));
    assert.include(prompt.systemPrompt, "delegate_task — Delegate work to another agent.");
  });

  it.each(["low", "high"] as const)(
    "follows Settings > Agents Token use %s from the launch environment",
    async (tokens) => {
      const levels = { ...DEFAULT_AGENT_BEHAVIOR, tokens, subagents: "high" as const };
      const instructions = withAgentBehaviorLevels(levels, () =>
        orchestrationInstructionsFor("thread-pi").trim(),
      );
      const launch = buildPiRpcLaunch({
        launchArgs: [],
        environment: {},
        mcpSession: {
          endpoint: "http://fixture.invalid/mcp",
          authorizationHeader: "Bearer fixture-token",
        } as never,
        extensionPath: "/fixture/pi-t3-extension.ts",
        instructions,
        lowTokens: tokens === "low",
      });
      const bridge = await loadMcpBridge({
        modern: true,
        toolSearchAvailable: true,
        env: launch.env,
      });
      await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
      const prompt = await bridge.handlers.get("before_agent_start")!(
        { systemPrompt: "Pi system prompt" },
        discoveryContext,
      );
      assert.isTrue(prompt.systemPrompt.endsWith(instructions));
      assert.notEqual(instructions, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      // At Low, t3_tool carries the index, so the system prompt lists no tools of its own.
      if (tokens === "low") assert.notInclude(prompt.systemPrompt, "Available t3-code MCP tools");
      else assert.include(prompt.systemPrompt, "Available t3-code MCP tools");
    },
  );

  it("registers chat servers beside the built-in tools and skips reserved names", async () => {
    const local = { command: "fixture-mcp", args: ["daily"] };
    const remote = { url: "https://fixture.invalid/mcp" };
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "fixture-mcp-"));
    const path = NodePath.join(folder, "servers.json");
    const bridge = await (async () => {
      try {
        await NodeFSP.writeFile(
          path,
          JSON.stringify({ local, remote, "t3-code": remote, "t3-code-direct": local }),
          { mode: 0o600 },
        );
        const loaded = await loadMcpBridge({
          modern: true,
          env: { SSHC_APP_SESSION_MCP_FILE: path },
        });
        await expect(NodeFSP.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
        return loaded;
      } finally {
        await NodeFSP.rm(folder, { recursive: true, force: true });
      }
    })();
    assert.deepEqual(bridge.servers, [
      { name: "local", config: local },
      { name: "remote", config: remote },
    ]);
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    assert.isTrue(bridge.tools.some((tool) => tool.name.startsWith("mcp__t3-code__")));
  });

  it("lists every tool's purpose before Pi loads any T3 schemas", async () => {
    const bridge = await loadMcpBridge({ modern: true, toolSearchAvailable: true });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    const start = bridge.handlers.get("before_agent_start");
    assert.isDefined(start);
    const prompt = await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
    assert.include(
      prompt.systemPrompt,
      "orchestrator_capabilities — Discover available providers and models.",
    );
    assert.include(prompt.systemPrompt, "delegate_task — Delegate work to another agent.");
    assert.include(prompt.systemPrompt, "task_status — Check delegated work.");
    assert.include(prompt.systemPrompt, "preview_snapshot — Inspect the collaborative browser.");
    assert.include(prompt.systemPrompt, "use tool_search");
    assert.equal(bridge.servers.length, 0);
    assert.equal(bridge.tools.length, 8);
    assert.deepEqual(bridge.getActiveTools(), ["read", "tool_search"]);
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.exposure !== "hidden")
        .map((tool) => [tool.name, tool.exposure]),
      [
        ["mcp__t3-code__orchestrator_capabilities", "deferred"],
        ["mcp__t3-code__delegate_task", "deferred"],
        ["mcp__t3-code__task_status", "deferred"],
        ["mcp__t3-code__preview_snapshot", "deferred"],
      ],
    );
    assert.deepEqual(
      bridge.tools.filter((tool) => tool.exposure === "hidden").map((tool) => tool.name),
      [
        "mcp__t3_code__orchestrator_capabilities",
        "mcp__t3_code__delegate_task",
        "mcp__t3_code__task_status",
        "mcp__t3_code__preview_snapshot",
      ],
    );
    const result = await bridge.tools
      .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
      .execute("call-1", { depth: 2 });
    assert.equal(result.content[0]?.text, "browser snapshot");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");
  });

  it("preserves loaded schemas across model switches and tree restores without loading the rest", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) => name !== "mcp__t3-code__delegate_task",
    });
    const event = { systemPrompt: "" };
    await bridge.handlers.get("session_start")!(event, discoveryContext);
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("model_select")!(event, gatewayContext);
    bridge.restoreActiveTools(["read", "mcp__t3-code__preview_snapshot"]);
    await bridge.handlers.get("session_tree")!(event, gatewayContext);
    assert.deepEqual(bridge.getActiveTools(), [
      "read",
      "mcp__t3-code__preview_snapshot",
      "tool_search",
    ]);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")?.exposure,
      "deferred",
    );
    assert.include(bridge.getActiveTools(), "mcp__t3-code__preview_snapshot");
    assert.notInclude(bridge.getActiveTools(), "mcp__t3-code__delegate_task");
    const prompt = await bridge.handlers.get("before_agent_start")!(event, discoveryContext);
    assert.notInclude(prompt.systemPrompt, "delegate_task —");
  });

  it.each(["legacy Pi", "disabled tool search", "replaced tool search"])(
    "keeps tool execution available with %s",
    async (mode) => {
      const bridge = await loadMcpBridge({
        modern: mode !== "legacy Pi",
        toolSearchAvailable: mode !== "legacy Pi",
        toolSearchDisabled: mode === "disabled tool search",
        ...(mode === "replaced tool search"
          ? { toolSearchSourcePath: "/fixture/replacement-search.ts" }
          : {}),
      });
      if (mode !== "legacy Pi") {
        const start = bridge.handlers.get("session_start");
        await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
      }
      assert.equal(bridge.tools.filter((tool) => tool.exposure !== "hidden").length, 4);
      assert.isTrue(
        bridge.tools
          .filter((tool) => tool.exposure !== "hidden")
          .every((tool) => tool.exposure === undefined || tool.exposure === "direct"),
      );
      const prompt = await bridge.handlers.get("before_agent_start")!(
        { systemPrompt: "Pi system prompt" },
        discoveryContext,
      );
      assert.notInclude(prompt.systemPrompt, "use tool_search");
      const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
      assert.isDefined(tool);
      const controller = new AbortController();
      const result = await tool!.execute("call-1", { depth: 2 }, controller.signal);
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.strictEqual(bridge.transports.at(-1)?.signal, controller.signal);
      assert.equal(bridge.transports.at(-1)?.url, "http://fixture.invalid/mcp");
      assert.equal(bridge.transports.at(-1)?.authorization, "Bearer fixture-token");
      assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))), {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "preview_snapshot", arguments: { depth: 2 } },
      });
      assert.isUndefined(tool?.promptSnippet);
      assert.isUndefined(tool?.promptGuidelines);
    },
  );

  it("preserves legacy wildcard tool selection", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) =>
        name === "read" || name === "tool_search" || name.startsWith("mcp__t3-code__"),
    });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    assert.equal(bridge.tools.length, 4);
    assert.equal(bridge.tools.filter((tool) => tool.exposure === "deferred").length, 4);
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
    assert.isDefined(tool);
    assert.equal((await tool!.execute("selected", {})).content[0]?.text, "browser snapshot");
  });

  it.each([false, true])(
    "reconciles tree loadouts while honoring search exclusion: %s",
    async (excludeSearch) => {
      const bridge = await loadMcpBridge({
        modern: true,
        toolSearchAvailable: true,
        allowsTool: (name) =>
          name !== "mcp__t3-code__delegate_task" && (!excludeSearch || name !== "tool_search"),
      });
      await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
      bridge.restoreActiveTools([
        "read",
        "mcp__t3-code__task_status",
        "mcp__t3-code__preview_snapshot",
      ]);
      const tree = bridge.handlers.get("session_tree");
      assert.isDefined(tree);
      await tree!({ systemPrompt: "" }, discoveryContext);
      assert.deepEqual(bridge.getActiveTools(), [
        "read",
        "mcp__t3-code__task_status",
        "mcp__t3-code__preview_snapshot",
        ...(!excludeSearch ? ["tool_search"] : []),
      ]);
      assert.isFalse(
        bridge.tools.some(
          (tool) => tool.exposure !== "hidden" && tool.name.endsWith("__delegate_task"),
        ),
      );
    },
  );
});

describe("Pi tool discovery permissions", () => {
  it.each(["approval-required", "auto-accept-edits", "auto"])(
    "allows annotated T3 reads in %s while gating mutations and replacements",
    async (runtimeMode) => {
      const bridge = await loadMcpBridge({ modern: true, runtimeMode });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };
      for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
        assert.isUndefined(
          await hook({ toolName: prefix + "orchestrator_capabilities", input: {} }, ctx),
        );
        assert.equal(
          (await hook({ toolName: prefix + "delegate_task", input: {} }, ctx))?.block,
          true,
        );
        // task_status acknowledges result delivery, and is intentionally not read-only.
        assert.equal(
          (await hook({ toolName: prefix + "task_status", input: {} }, ctx))?.block,
          true,
        );
      }
      assert.equal(confirmations.length, 4);
      bridge.setBridgeSourcePath("/user/extensions/replacement.ts");
      assert.equal(
        (await hook({ toolName: "mcp__t3-code__orchestrator_capabilities", input: {} }, ctx))
          ?.block,
        true,
      );
      assert.equal(
        (await hook({ toolName: "mcp__other__orchestrator_capabilities", input: {} }, ctx))?.block,
        true,
      );
      assert.equal(confirmations.length, 6);
    },
  );

  it("allows discovery without confirmation and still gates the discovered tool", async () => {
    type ToolCallHook = (
      event: { toolName: string; input: unknown },
      ctx: {
        signal: AbortSignal;
        ui: {
          confirm: (
            title: string,
            detail: string,
            options: { signal: AbortSignal },
          ) => Promise<boolean>;
        };
      },
    ) => Promise<{ block: true; reason: string } | undefined>;
    let toolCall: ToolCallHook | undefined;
    let searchPath = "builtin:tool-search";
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: { T3_PI_RUNTIME_MODE: "approval-required" } },
      pi: {
        on: (name: string, handler: ToolCallHook) => {
          if (name === "tool_call") toolCall = handler;
        },
        getAllTools: () => [{ name: "tool_search", sourceInfo: { path: searchPath } }],
      },
    });
    assert.isDefined(toolCall);
    const confirmations: string[] = [];
    const controller = new AbortController();
    const ctx = {
      signal: controller.signal,
      ui: {
        confirm: async (title: string, _detail: string, options: { signal: AbortSignal }) => {
          assert.strictEqual(options.signal, controller.signal);
          confirmations.push(title);
          return false;
        },
      },
    };
    assert.isUndefined(
      await toolCall!({ toolName: "tool_search", input: { query: "preview_snapshot" } }, ctx),
    );
    assert.equal(confirmations.length, 0);
    const result = await toolCall!({ toolName: "mcp__t3-code__preview_snapshot", input: {} }, ctx);
    assert.equal(result?.block, true);
    assert.deepEqual(confirmations, ["Allow mcp__t3-code__preview_snapshot?"]);

    // An extension that replaces the search builtin is not known to be read-only.
    searchPath = "/extensions/custom-search.ts";
    const replaced = await toolCall!({ toolName: "tool_search", input: {} }, ctx);
    assert.equal(replaced?.block, true);
    assert.equal(confirmations.at(-1), "Allow tool_search?");
  });
});

async function loadRequestHook(version?: string): Promise<RequestHook> {
  const handlers = new Map<string, RequestHook>();
  // Execute the shipped extension with MCP disabled; this path needs no Typebox.
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {} },
    VERSION: version,
    pi: { on: (name: string, handler: RequestHook) => handlers.set(name, handler) },
  });
  const hook = handlers.get("before_provider_request");
  assert.isDefined(hook);
  return hook!;
}

describe("Pi background compaction", () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  type CommandHandler = (args: string, ctx?: unknown) => Promise<void>;
  const load = async (settings?: Record<string, unknown>) => {
    const handlers = new Map<string, Handler>();
    const commands = new Map<string, CommandHandler>();
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: {} },
      Buffer,
      pi: {
        on: (name: string, handler: Handler) => handlers.set(name, handler),
        registerCommand: (name: string, options: { handler: CommandHandler }) =>
          commands.set(name, options.handler),
        ...(settings === undefined ? {} : { getSettings: () => settings }),
      },
    });
    return { handlers, commands };
  };

  it("reports where Pi compacts for the current model", async () => {
    const big = { provider: "openai", id: "big", contextWindow: 500_000 };
    const reported = async (settings: Record<string, unknown> | undefined) => {
      const { handlers, commands } = await load(settings);
      const statuses: Array<[string, string | undefined]> = [];
      const ctx = {
        model: big,
        ui: { setStatus: (key: string, text?: string) => statuses.push([key, text]) },
      };
      // Silent until T3 asks, so a session with background compaction off sees nothing new.
      handlers.get("agent_start")!({}, ctx);
      assert.deepEqual(statuses, []);
      await (
        commands.get(PI_T3_COMPACTION_POINT_COMMAND) as (args: string, ctx: unknown) => unknown
      )("", ctx);
      // A native /model or an extension switching models mid-session moves the point.
      handlers.get("model_select")!(
        { model: { provider: "openai", id: "small", contextWindow: 32_000 } },
        { ui: { setStatus: (key: string, text?: string) => statuses.push([key, text]) } },
      );
      assert.isTrue(statuses.every(([key]) => key === PI_T3_COMPACTION_POINT_STATUS));
      return statuses.map(([, text]) => (text === undefined ? undefined : JSON.parse(text)));
    };
    assert.deepEqual(await reported({}), [
      { model: "openai/big", tokens: 500_000 - 16_384 },
      { model: "openai/small", tokens: 32_000 - 16_384 },
    ]);
    assert.deepEqual(await reported({ compaction: { reserveTokens: 8_000 } }), [
      { model: "openai/big", tokens: 492_000 },
      { model: "openai/small", tokens: 24_000 },
    ]);
    assert.deepEqual(
      await reported({
        compaction: {
          reserveTokens: 8_000,
          modelOverrides: { "openai/big": { reserveTokens: 400_000 } },
        },
      }),
      [
        { model: "openai/big", tokens: 100_000 },
        { model: "openai/small", tokens: 24_000 },
      ],
    );
    assert.deepEqual(await reported({ compaction: { enabled: false } }), [undefined, undefined]);
    // Pi before getSettings cannot say where it compacts.
    assert.deepEqual(await reported(undefined), [undefined, undefined]);

    // Turned off again when the setting is: the status is cleared and stays silent.
    const { handlers, commands } = await load({});
    const statuses: Array<[string, string | undefined]> = [];
    const ctx = {
      model: big,
      ui: { setStatus: (key: string, text?: string) => statuses.push([key, text]) },
    };
    const command = commands.get(PI_T3_COMPACTION_POINT_COMMAND) as (
      args: string,
      ctx: unknown,
    ) => unknown;
    await command("", ctx);
    // A foreground fallback must leave the full tool output for other extensions.
    const text = "x".repeat(3000) + "last";
    const messagesToSummarize = [{ role: "toolResult", content: [{ type: "text", text }] }];
    const preparation = { messagesToSummarize, turnPrefixMessages: [] };
    handlers.get("session_before_compact")!({ preparation, reason: "threshold" }, ctx);
    assert.equal(preparation.messagesToSummarize[0]!.content[0]!.text, text);
    await command("off", ctx);
    handlers.get("agent_start")!({}, ctx);
    assert.deepEqual(statuses.at(-1), [PI_T3_COMPACTION_POINT_STATUS, undefined]);
    assert.equal(statuses.length, 2);
  });

  it("waits for a useful cut and shows both ends of long results to the summarizer", () => {
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_COMPACTION_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default function",
        "function",
      ),
    );
    const handlers = new Map<string, Handler>();
    NodeVM.runInNewContext(`${source}\nt3Compaction(pi)`, {
      pi: { on: (name: string, handler: Handler) => handlers.set(name, handler) },
      Pi: {
        estimateTokens: (message: { content: { text: string }[] }) =>
          message.content[0]!.text.length / 4,
      },
    });
    const hook = handlers.get("session_before_compact")!;
    const result = (text: string) => ({ role: "toolResult", content: [{ type: "text", text }] });
    const output = "start" + "x".repeat(1_500) + "required flag" + "y".repeat(11_000) + "done";
    const original = result(output);
    const preparation = {
      settings: { keepRecentTokens: 3000 },
      tokensBefore: 30_000,
      messagesToSummarize: [result("short")],
      turnPrefixMessages: [] as Array<typeof original>,
    };
    assert.deepEqual(hook({ preparation }, {}), { cancel: true });
    preparation.turnPrefixMessages.push(original);
    assert.isUndefined(hook({ preparation }, {}));
    // Pi serializes only the first 2,000 characters of each tool result.
    const visible = preparation.turnPrefixMessages
      .map((message) => message.content[0]!.text.slice(0, 2000))
      .join("\n");
    assert.match(visible, /^start.*required flag.*done$/s);
    assert.isAtMost(visible.length, 2800);
    assert.equal(original.content[0]!.text, output);
    assert.deepEqual(preparation.messagesToSummarize, [result("short")]);
  });

  it("uses a prepared compaction only while its cut is still current", async () => {
    const { handlers, commands } = await load({});
    const prepared = {
      sessionFile: "/s/live.jsonl",
      model: "openai/big",
      leafId: "e3",
      summary: "Earlier work",
      firstKeptEntryId: "e2",
      tokensBefore: 100_000,
      estimatedTokensAfter: 20_000,
      usage: { input: 90_000, output: 2_000, cost: { total: 0.4 } },
      details: { readFiles: [] },
    };
    const hand = (value?: unknown) =>
      commands.get(PI_T3_PREPARED_COMPACTION_COMMAND)!(
        value === undefined ? "" : Buffer.from(JSON.stringify(value)).toString("base64"),
      );
    const entry = (id: string, type = "message") => ({ id, type });
    const branch = [entry("e1"), entry("e2"), entry("e3"), entry("e4")];
    const compact = (
      overrides: {
        branchEntries?: ReadonlyArray<ReturnType<typeof entry>>;
        customInstructions?: string;
        sessionFile?: string;
        tokensBefore?: number;
        settings?: { reserveTokens?: number; keepRecentTokens?: number };
        modelId?: string;
      } = {},
    ) =>
      handlers.get("session_before_compact")!(
        {
          preparation: {
            firstKeptEntryId: "e4",
            tokensBefore: overrides.tokensBefore ?? 150_000,
            settings: overrides.settings ?? { reserveTokens: 16_384 },
          },
          branchEntries: overrides.branchEntries ?? branch,
          customInstructions: overrides.customInstructions,
          reason: "threshold",
        },
        {
          model: { provider: "openai", id: overrides.modelId ?? "big", contextWindow: 200_000 },
          sessionManager: { getSessionFile: () => overrides.sessionFile ?? prepared.sessionFile },
        },
      );

    assert.isUndefined(compact());
    await hand(prepared);
    for (const stale of [
      { sessionFile: "/s/other.jsonl" },
      { branchEntries: [entry("e1"), entry("e2"), entry("e5")] },
      { branchEntries: [...branch, entry("c1", "compaction")] },
      {
        branchEntries: [
          ...branch,
          { ...entry("edit", "context_edit"), targetId: "e1", replacement: null },
        ],
      },
      { customInstructions: "Focus on tests" },
      { modelId: "small" },
      // 20k after the copy's compaction plus 170k since its cut does not fit under 183,616.
      { tokensBefore: 270_000 },
      // It would fit once, but leave less than one retained step for the next tool call.
      { tokensBefore: 262_000, settings: { reserveTokens: 16_384, keepRecentTokens: 3000 } },
      // A size Pi could not compute never counts as fitting.
      { tokensBefore: Number.NaN },
      { settings: {} },
    ]) {
      assert.isUndefined(compact(stale), JSON.stringify(stale));
    }
    assert.deepEqual(compact(), {
      compaction: {
        summary: "Earlier work",
        firstKeptEntryId: "e2",
        tokensBefore: 150_000,
        // Pi records it on the compaction entry, so its session totals bill the copy's call.
        usage: prepared.usage,
        details: { readFiles: [] },
      },
    });
    handlers.get("session_compact")!({}, {});
    assert.isUndefined(compact());
    await hand(prepared);
    await hand();
    assert.isUndefined(compact());
    // A native /model drops it and tells the scheduler to allow a new preparation.
    let status: string | undefined;
    const ui = {
      setStatus: (_key: string, text?: string) => {
        status = text;
      },
    };
    await (commands.get(PI_T3_COMPACTION_POINT_COMMAND) as (args: string, ctx: unknown) => unknown)(
      "",
      { ui },
    );
    await hand(prepared);
    handlers.get("model_select")!(
      { model: { provider: "openai", id: "small", contextWindow: 32_000 } },
      { ui },
    );
    assert.isTrue(JSON.parse(status!).cleared);
    assert.isUndefined(compact());
    await hand(prepared);
    handlers.get("session_shutdown")!({ reason: "reload" }, { ui });
    assert.deepEqual(JSON.parse(status!), { tokens: 0, cleared: true });
    assert.isUndefined(compact());
  });
});

describe("Pi upstream output-budget workaround", () => {
  it.each(["1.5.1", "1.10.0"])(
    "keeps Pi %s's context-adjusted OpenRouter budget",
    async (version) => {
      const hook = await loadRequestHook(version);
      const model = { provider: "openrouter", contextWindow: 262_144, maxTokens: 131_072 };
      for (const payload of [{ max_tokens: 131_072 }, { max_completion_tokens: 51_000 }]) {
        assert.isUndefined(hook({ payload }, { model }));
      }
      const payload = { max_tokens: 231_969 };
      assert.equal(hook({ payload }, { model: { provider: "openrouter" } })?.max_tokens, 32_768);
    },
  );

  it.each(["max_tokens", "max_completion_tokens"])(
    "caps %s on older Pi without changing the conversation or tools",
    async (key) => {
      const hook = await loadRequestHook("1.5.0");
      const payload = {
        model: "moonshotai/kimi-k2.6",
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "function", function: { name: "read" } }],
        [key]: 231_969,
      };
      const result = hook(
        { payload },
        {
          model: { provider: "openrouter", contextWindow: 262_144, maxTokens: 262_144 },
        },
      );
      assert.equal(result?.[key], 32_768);
      assert.strictEqual(result?.messages, payload.messages);
      assert.strictEqual(result?.tools, payload.tools);
      assert.equal(result?.model, payload.model);
      assert.equal(payload[key], 231_969);
    },
  );

  it("preserves smaller budgets and other providers' payloads", async () => {
    const hook = await loadRequestHook();
    for (const payload of [{ max_tokens: 8192 }, { max_completion_tokens: 32_768 }, {}, null]) {
      assert.isUndefined(hook({ payload }, { model: { provider: "openrouter" } }));
    }
    assert.isUndefined(
      hook({ payload: { max_tokens: 231_969 } }, { model: { provider: "anthropic" } }),
    );
  });
});

async function loadInputHook(commands: ReadonlyArray<SkillCommand>) {
  const handlers = await loadHooks(commands);
  const hook = handlers.get("input");
  assert.isDefined(hook);
  return hook as InputHook;
}

describe("Pi skill references", () => {
  it("scans just the current request for one prompt, keeping the original history", async () => {
    const handlers = await loadHooks([
      { name: "skill:old", source: "skill", sourceInfo: { path: "/unused/old" } },
      { name: "skill:new", source: "skill", sourceInfo: { path: "/unused/new" } },
    ]);
    const apply = handlers.get("t3-skill-range") as ((args: string) => Promise<void>) | undefined;
    const hook = handlers.get("input") as InputHook;
    const history = "Earlier $old\n";
    const request = "$new";
    const text = history + request + "\nPhoto $old";
    const notices: string[] = [];
    const ctx = { ui: { notify: (message: string) => notices.push(message) } };
    await apply?.([history.length, history.length + request.length, text.length].join(" "));
    await hook({ text }, ctx);
    assert.lengthOf(notices, 1);
    assert.include(notices[0]!, "skill new ");
    notices.length = 0;
    await hook({ text }, ctx);
    assert.lengthOf(notices, 2);
    await apply?.(`0 0 ${text.length}`);
    await hook({ text }, ctx);
    assert.lengthOf(notices, 2);
  });

  it("loads every selected skill once while preserving inline prose, whitespace, and images", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const alpha = NodePath.join(directory, "alpha.md");
      const beta = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(alpha, "ALPHA_INSTRUCTIONS");
      await NodeFSP.writeFile(beta, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:beta", source: "skill", sourceInfo: { path: beta } },
      ]);
      const text =
        "Please use the $alpha philosophy, then $beta, and $alpha\n```ts\n  const x = 1;\n```";
      const images = [{ type: "image", data: "fixture" }];
      const result = await hook({ text, images }, { ui: { notify: assert.fail } });
      assert.equal(result?.action, "transform");
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.equal(result?.text.split("ALPHA_INSTRUCTIONS").length, 2);
      assert.equal(result?.text.split("BETA_INSTRUCTIONS").length, 2);
      assert.include(result?.text ?? "", `References are relative to ${directory}.`);
      assert.strictEqual(result?.images, images);

      const mixed = await hook({ text: "$alpha, then $beta" }, { ui: { notify: assert.fail } });
      assert.match(mixed?.text ?? "", /ALPHA_INSTRUCTIONS[\s\S]+BETA_INSTRUCTIONS/);
      const yen = await hook({ text: "￥alpha。" }, { ui: { notify: assert.fail } });
      assert.include(yen?.text ?? "", "ALPHA_INSTRUCTIONS");
      const exact = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:alpha!", source: "skill", sourceInfo: { path: beta } },
      ]);
      const special = await exact({ text: "Run $alpha!" }, { ui: { notify: assert.fail } });
      assert.include(special?.text ?? "", "BETA_INSTRUCTIONS");
      assert.notInclude(special?.text ?? "", "ALPHA_INSTRUCTIONS");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("leaves unknown references and native skill commands for Pi", async () => {
    const hook = await loadInputHook([
      { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
    ]);
    for (const text of [
      "Explain $HOME",
      "/skill:alpha use $alpha",
      "Hello",
      "$missing",
      "Open $alpha.md",
      "Use ($alpha)",
    ]) {
      assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
    }
  });

  it("loads additional chips without duplicating a leading native skill", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const path = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(path, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
        { name: "skill:beta", source: "skill", sourceInfo: { path } },
      ]);
      const text = "/skill:alpha use $alpha and $beta";
      const result = await hook({ text }, { ui: { notify: assert.fail } });
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.notInclude(result?.text ?? "", '<skill name="alpha"');
      assert.include(result?.text ?? "", "BETA_INSTRUCTIONS");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("reports an unreadable skill without deleting its reference or other selected instructions", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const path = NodePath.join(directory, "readable.md");
      await NodeFSP.writeFile(path, "READABLE_INSTRUCTIONS");
      const hook = await loadInputHook([
        {
          name: "skill:missing",
          source: "skill",
          sourceInfo: { path: NodePath.join(directory, "missing.md") },
        },
        { name: "skill:readable", source: "skill", sourceInfo: { path } },
      ]);
      const notices: string[] = [];
      const text = "Use $missing and $readable";
      const result = await hook(
        { text },
        {
          ui: {
            notify: (message) => {
              notices.push(message);
            },
          },
        },
      );
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.include(result?.text ?? "", "READABLE_INSTRUCTIONS");
      assert.equal(notices.length, 1);
      assert.include(notices[0] ?? "", "Could not load skill missing");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });
});
