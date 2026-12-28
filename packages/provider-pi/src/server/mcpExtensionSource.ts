/**
 * Source for the T3-owned Pi extension that consumes T3's HTTP MCP server.
 *
 * Pi 0.99+ discovers HTTP bridge tool schemas on demand, including for
 * OpenAI-compatible gateways. Older versions keep tools directly available.
 * Pi loads this TypeScript via `--extension`; the
 * server writes it to a cache so packaged builds need no sibling .ts file.
 *
 * Do not import t3code modules from the string body. The Pi process resolves
 * `@earendil-works/pi-coding-agent` and `typebox` from the user's pi install.
 */
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS_SOLO,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

export const PI_T3_MCP_EXTENSION_FILENAME = "pi-t3-mcp-extension.ts";

export const T3_PI_USER_MCP_ENV = "SSHC_APP_SESSION_MCP_FILE";
export const T3_MCP_URL_ENV = "T3_MCP_URL";
export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";
export const T3_PI_RUNTIME_MODE_ENV = "T3_PI_RUNTIME_MODE";
export const T3_PI_SUBAGENT_ENV = "T3_PI_SUBAGENT";
export const T3_PI_MCP_EXTENSION_PATH_ENV = "T3_PI_MCP_EXTENSION_PATH";
export const PI_T3_PREPARED_COMPACTION_COMMAND = "t3-prepared-compaction";
// Pi reports no compaction settings over RPC, so the extension reports its model's compaction
// point as this status whenever a turn starts or the model changes.
export const PI_T3_COMPACTION_POINT_STATUS = "t3-compaction-point";
// Turns that status on; T3 sends it before each turn while background compaction is on.
export const PI_T3_COMPACTION_POINT_COMMAND = "t3-compaction-point";
export const PI_T3_SKILL_RANGE_COMMAND = "t3-skill-range";
// Pi's built-in compaction.reserveTokens.
const PI_DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
/** Set to `1` when this chat has subagents off. Unset keeps the full rules. */
export const T3_SUBAGENTS_OFF_ENV = "T3_SUBAGENTS_OFF";
/** The rules at this chat's Settings > Agents levels; unset keeps the baked rules. */
export const T3_PI_INSTRUCTIONS_ENV = "T3_PI_INSTRUCTIONS";
/** Set to `1` at Token use Low, where `t3_tool` already carries the tool index. */
export const T3_PI_TOKENS_LOW_ENV = "T3_PI_TOKENS_LOW";

/**
 * Pi tools whose confirmations the bridge raises as file-change approvals.
 * Auto-accept edits skips them; the adapter keys the approval kind off them.
 */
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

// Pi serializes the first 2,000 characters of a tool result. Keep that prefix intact
// and show a bounded continuation only to the summarizer on the copy.
export const PI_T3_COMPACTION_EXTENSION_SOURCE = `\
import * as Pi from "@earendil-works/pi-coding-agent";

function preserveToolOutput(preparation) {
  const withTail = (message) => {
    if (message.role !== "toolResult" || !Array.isArray(message.content) ||
        !message.content.every((part) => part?.type === "text" && typeof part.text === "string")) return [message];
    const output = message.content.map((part) => part.text).join("");
    if (output.length <= 2000 || Pi.serializeConversation?.([message])?.includes(output)) return [message];
    const tail = output.slice(Math.max(2000, output.length - 750)).toWellFormed();
    const text = "[end of preceding tool result]\\n" + tail;
    return [message, { ...message, content: [{ type: "text", text }] }];
  };
  preparation.messagesToSummarize = preparation.messagesToSummarize.flatMap(withTail);
  preparation.turnPrefixMessages = preparation.turnPrefixMessages.flatMap(withTail);
}

export default function t3Compaction(pi: Pi.ExtensionAPI) {
  pi.on("session_before_compact", ({ preparation }) => {
    const { messagesToSummarize, turnPrefixMessages, settings, tokensBefore } = preparation;
    const messages = [...messagesToSummarize, ...turnPrefixMessages];
    // With a large new prompt Pi may only be summarizing a tiny preceding turn.
    // Wait until the cut advances past enough history to leave space for another step.
    const minimum = Math.min(settings?.keepRecentTokens ?? 0, tokensBefore / 10);
    if (Pi.estimateTokens && messages.reduce((sum, message) => sum + Pi.estimateTokens(message), 0) < minimum) {
      return { cancel: true };
    }
    preserveToolOutput(preparation);
  });
}
`;

const TOOL_PREVIEW_LENGTH = 4_000;

// The confirmation travels over Pi's string-only UI channel. Keep the digest
// in the session approval key and show only the exact target or preview.
export function piApprovalPrompt(title: string, message: string | undefined): string {
  if (message === undefined) return title;
  if (/^Allow (?:bash|powershell|edit|write)\?$/u.test(title)) {
    const marker = /^\[t3:sha256:[0-9a-f]{64}\]\n/u.exec(message);
    if (marker) return message.slice(marker[0].length);
  }
  if (
    /^Allow \S+\?$/.test(title) &&
    /^\n\[t3:sha256:[0-9a-f]{64}\]$/.test(message.slice(TOOL_PREVIEW_LENGTH))
  ) {
    return message.slice(0, TOOL_PREVIEW_LENGTH);
  }
  return message;
}

export const PI_T3_MCP_EXTENSION_SOURCE = `\
import { stripFrontmatter, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { Type } from "typebox";

const URL_ENV = ${JSON.stringify(T3_MCP_URL_ENV)};
const TOKEN_ENV = ${JSON.stringify(T3_MCP_BEARER_ENV)};
const RUNTIME_MODE_ENV = ${JSON.stringify(T3_PI_RUNTIME_MODE_ENV)};
const EXTENSION_PATH_ENV = ${JSON.stringify(T3_PI_MCP_EXTENSION_PATH_ENV)};
const SUBAGENTS_OFF_ENV = ${JSON.stringify(T3_SUBAGENTS_OFF_ENV)};
const SUBAGENT_ENV = ${JSON.stringify(T3_PI_SUBAGENT_ENV)};
const INSTRUCTIONS_ENV = ${JSON.stringify(T3_PI_INSTRUCTIONS_ENV)};
const TOKENS_LOW_ENV = ${JSON.stringify(T3_PI_TOKENS_LOW_ENV)};
const SUBAGENT_INSTRUCTIONS = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT.trim())};
const ORCHESTRATION_INSTRUCTIONS = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim())};
const ORCHESTRATION_INSTRUCTIONS_SOLO = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS_SOLO.trim())};
const PREPARED_COMPACTION_COMMAND = ${JSON.stringify(PI_T3_PREPARED_COMPACTION_COMMAND)};
const COMPACTION_POINT_STATUS = ${JSON.stringify(PI_T3_COMPACTION_POINT_STATUS)};
const COMPACTION_POINT_COMMAND = ${JSON.stringify(PI_T3_COMPACTION_POINT_COMMAND)};
const DEFAULT_COMPACTION_RESERVE_TOKENS = ${PI_DEFAULT_COMPACTION_RESERVE_TOKENS};
const TOOL_PREVIEW_LENGTH = ${TOOL_PREVIEW_LENGTH};
const SKILL_MENTION = new RegExp(${JSON.stringify(SKILL_MENTION_PATTERN.source)}, "u");
const PROTOCOL = "2025-06-18";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set(${JSON.stringify(PI_FILE_CHANGE_TOOLS)});

type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcResponse = {
  readonly id?: number | string;
  readonly result?: JsonValue;
  readonly error?: { readonly message?: string };
};

type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly title?: string };
  readonly outputSchema?: Record<string, unknown>;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function runtimeMode(): RuntimeMode {
  const value = env(RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function toolInputSummary(name: string, input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  const fields = typeof input === "object" && input !== null ? input as Record<string, unknown> : undefined;
  const target = name === "bash" || name === "powershell" ? fields?.command
    : FILE_CHANGE_TOOLS.has(name) ? fields?.path ?? fields?.file_path : undefined;
  const exact = typeof target === "string" && target.length > 0;
  if (!exact && text.length <= TOOL_PREVIEW_LENGTH) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  if (exact) return "[t3:sha256:" + hash + "]\\n" + target;
  return text.slice(0, TOOL_PREVIEW_LENGTH) + "\\n[t3:sha256:" + hash + "]";
}

function parseSseOrJson(body: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\\n")) {
      const trimmed = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed) as JsonRpcResponse;
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function jsonSchemaToTypebox(schema: Record<string, unknown> | undefined) {
  const unsafe = (Type as { Unsafe?: (value: unknown) => unknown }).Unsafe;
  if (typeof unsafe === "function" && schema !== undefined) {
    return unsafe(schema);
  }
  return Type.Object({}, { additionalProperties: true });
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function mcpModelContent(result: unknown): ModelContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const record = result as {
    readonly content?: ReadonlyArray<{
      readonly type?: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
  };
  const content: ModelContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts. Only use it as model text when
  // the server supplied no model-facing blocks, matching Pi's native MCP tools.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(record.structuredContent ?? result) });
  }
  return content;
}

function mcpScriptResult(result: JsonValue | undefined) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const { _meta: _ignored, ...scriptResult } = result;
  return scriptResult;
}

function mcpOutputSchema(tool: McpTool) {
  return jsonSchemaToTypebox({
    type: "object",
    properties: {
      content: { type: "array", items: { type: "object" } },
      ...(tool.outputSchema === undefined ? {} : { structuredContent: tool.outputSchema }),
      isError: { type: "boolean" },
      _meta: { type: "object" },
    },
    required: ["content"],
  });
}

function isMcpToolError(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

function createMcpClient(endpoint: string, token: string) {
  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      authorization: token.startsWith("Bearer ") ? token : \`Bearer \${token}\`,
      "content-type": "application/json",
      // Effect's HTTP MCP rejects post-initialize requests without this
      // (400). The worktree client in McpHttpServer tests sends the same
      // header; initialize itself does not require it.
      "mcp-protocol-version": PROTOCOL,
    };
    if (sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error(\`MCP \${method} failed (\${response.status}): \${body.slice(0, 400)}\`);
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? \`MCP \${method} returned an error\`);
    }
    return parsed.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    });
  };

  return {
    async connect(signal?: AbortSignal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "t3-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal?: AbortSignal) {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const result = (await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

export default async function t3McpExtension(pi: ExtensionAPI) {
  // Remove the transport envelope from child process environments. Retain it on this
  // Pi process so reloading extensions can register the same session configuration.
  const envName = ${JSON.stringify(T3_PI_USER_MCP_ENV)};
  const cache = Symbol.for("sshcode.sessionMcpServers");
  const path = process.env[envName];
  delete process.env[envName];
  if (path) {
    try {
      Reflect.set(process, cache, JSON.parse(await NodeFSP.readFile(path, "utf8")));
    } catch {
      throw new Error("Could not read SSHCode's session MCP configuration.");
    } finally {
      await NodeFSP.unlink(path);
    }
  }
  if (typeof pi.registerMcpServer === "function") {
    const servers = Reflect.get(process, cache) as Record<string, Parameters<typeof pi.registerMcpServer>[1]> | undefined;
    for (const [name, server] of Object.entries(servers ?? {})) {
      if (name !== "t3-code" && name !== "t3-code-direct") pi.registerMcpServer(name, server);
    }
  }
  let skillRange: { start: number; end: number; length: number } | undefined;
  if (typeof pi.registerCommand === "function") {
  pi.registerCommand(${JSON.stringify(PI_T3_SKILL_RANGE_COMMAND)}, {
    description: "Identify the current request in SSHCode's next prompt",
    handler: async (args) => {
      const [start, end, length] = args.trim().split(" ").map(Number);
      skillRange = { start, end, length };
    },
  });
  // Off until SSHCode asks, so the status exists only while background compaction is on.
  let reportsCompactionPoint = false;
  const reportCompactionPoint = (model, ctx, cleared = false) => {
    if (!reportsCompactionPoint) return;
    const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
    const compaction = settings?.compaction ?? {};
    const key = model === undefined ? undefined : model.provider + "/" + model.id;
    const reserve = settings === undefined || key === undefined || compaction.enabled === false
      ? undefined
      : compaction.modelOverrides?.[key]?.reserveTokens ??
        compaction.reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
    const tokens = reserve === undefined ? 0 : (model.contextWindow ?? 0) - reserve;
    ctx.ui.setStatus(
      COMPACTION_POINT_STATUS,
      tokens > 0 || cleared ? JSON.stringify({ model: key, tokens, cleared: cleared || undefined }) : undefined,
    );
  };
  pi.on("agent_start", (_event, ctx) => reportCompactionPoint(ctx.model, ctx));
  const invalidateCompaction = (model, ctx) => {
    const cleared = preparedCompaction !== undefined;
    preparedCompaction = undefined;
    reportCompactionPoint(model, ctx, cleared);
  };
  pi.on("model_select", (event, ctx) => invalidateCompaction(event.model, ctx));
  pi.on("session_shutdown", (event, ctx) => {
    // A reload replaces the extension but keeps the same session and model.
    if (event.reason === "reload") invalidateCompaction(undefined, ctx);
  });
  pi.registerCommand(COMPACTION_POINT_COMMAND, {
    description: "Report where Pi compacts, for SSHCode's background compaction",
    handler: async (args, ctx) => {
      reportsCompactionPoint = args.trim() !== "off";
      if (reportsCompactionPoint) reportCompactionPoint(ctx.model, ctx);
      else ctx.ui.setStatus(COMPACTION_POINT_STATUS, undefined);
    },
  });

  // A compaction SSHCode ran on a copy of this session while it worked. Pi keeps every entry from
  // firstKeptEntryId on, so it is used only while the copy's cut and last entry are still on the
  // branch. A later context edit can replace or remove a message the summary already covers.
  type PreparedCompaction = {
    sessionFile: string;
    model: string;
    leafId: string;
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    estimatedTokensAfter: number;
    usage?: unknown;
    details?: unknown;
  };
  let preparedCompaction: PreparedCompaction | undefined;
  pi.registerCommand(PREPARED_COMPACTION_COMMAND, {
    description: "Hand Pi a compaction SSHCode prepared on a copy of this session",
    handler: async (args) => {
      const encoded = args.trim();
      preparedCompaction = encoded
        ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
        : undefined;
    },
  });
  pi.on("session_compact", () => {
    preparedCompaction = undefined;
  });
  pi.on("session_before_compact", (event, ctx) => {
    if (event.customInstructions) return;
    const prepared = preparedCompaction;
    if (prepared === undefined) return;
    if (ctx.model?.provider + "/" + ctx.model?.id !== prepared.model) return;
    if (ctx.sessionManager.getSessionFile() !== prepared.sessionFile) return;
    const entries = event.branchEntries;
    const leaf = entries.findIndex((entry) => entry.id === prepared.leafId);
    const kept = entries.findIndex((entry) => entry.id === prepared.firstKeptEntryId);
    if (leaf === -1 || kept === -1 || kept > leaf) return;
    if (entries.slice(leaf + 1).some((entry) =>
      entry.type === "compaction" || entry.type === "context_edit"
    )) return;
    // Everything since the cut stays, so skip a copy that would leave Pi over its compaction point.
    const after =
      prepared.estimatedTokensAfter +
      Math.max(0, event.preparation.tokensBefore - prepared.tokensBefore);
    const contextWindow = ctx.model?.contextWindow;
    const reserve = event.preparation.settings?.reserveTokens;
    if (!Number.isFinite(reserve) || reserve < 0) return;
    // Written so a missing or non-numeric value never counts as fitting.
    const point = (contextWindow ?? Number.NaN) - reserve;
    const room = event.reason === "threshold"
      ? Math.min(event.preparation.settings.keepRecentTokens ?? 0, point / 10)
      : 0;
    if (!(after < point - room)) return;
    return {
      compaction: {
        summary: prepared.summary,
        firstKeptEntryId: prepared.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: prepared.usage,
        details: prepared.details,
      },
    };
  });

  }
  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    // Consume once, even if another extension has changed the text.
    const range = skillRange;
    skillRange = undefined;
    const request = range?.length === event.text.length ? event.text.slice(range.start, range.end) : event.text;
    if (!/\\p{Sc}/u.test(request)) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    // Keep prompt order. A literal Pi name wins if punctuation could name a second skill.
    const findSkill = (name: string) => commands.find((candidate) => candidate.name === "skill:" + name);
    for (const [token, sigil, raw] of request.matchAll(/(?:^|\\s)(\\p{Sc})(\\S+)/gu)) {
      const literal = sigil === "$" ? findSkill(raw) : undefined;
      const name = literal ? raw : SKILL_MENTION.exec(token)?.[2];
      if (name === undefined || seen.has(name)) continue;
      const command = literal ?? findSkill(name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
        blocks.push(
          \`<skill name="\${name}" location="\${path}">\\nReferences are relative to \${NodePath.dirname(path)}.\\n\\n\${body}\\n</skill>\`,
        );
      } catch {
        ctx.ui.notify(\`Could not load skill \${name} from \${path}.\`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\\n\\n" + blocks.join("\\n\\n"),
      images: event.images,
    };
  });

  // Pi 1.5.1+ budgets for the current prefix and OpenRouter's tokenizer
  // margin (pi-ai/api/simple-options, earendil-works/pi#10497). Let Pi use
  // the model limit and reduce it as the conversation fills the window.
  // Older builds can reserve practically the whole window on a fork.
  const [major, minor, patch] = (typeof VERSION === "string" ? VERSION : "").split(".").map(Number);
  const budgetsOpenRouter = major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 1)));
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== "openrouter") return;
    if (budgetsOpenRouter && ctx.model.contextWindow > 0 && ctx.model.maxTokens > 0) return;
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
    let changed = false;
    for (const key of ["max_tokens", "max_completion_tokens"]) {
      const limit = replacement[key];
      if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
        replacement[key] = 32_768;
        changed = true;
      }
    }
    if (changed) return replacement;
  });

  // Pi deliberately leaves permission policy to extensions. T3's injected
  // bridge uses Pi's public blocking tool hook so the shared runtime modes
  // keep their normal meaning without replacing or shadowing Pi's runtime.
  // Only Pi's own search is known to be read-only. An extension that replaces
  // it keeps the name, and cannot discover deferred tools either.
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi.getAllTools().some((tool) => tool.name === "tool_search" && tool.sourceInfo?.path === "builtin:tool-search");

  const readOnlyMcpTools = new Set<string>();
  const extensionPath = env(EXTENSION_PATH_ENV);
  const isBridgeTool = (tool: { sourceInfo?: { path?: string } }) =>
    extensionPath !== undefined && typeof tool.sourceInfo?.path === "string" &&
    NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath);
  // A same-named tool from a user extension cannot inherit bridge annotations.
  const isReadOnlyMcpTool = (name: string) =>
    readOnlyMcpTools.has(name) && typeof pi.getAllTools === "function" &&
    pi.getAllTools().some((tool) => tool.name === name && isBridgeTool(tool));

  pi.on("tool_call", async (event, ctx) => {
    const mode = runtimeMode();
    if (mode === "full-access") return;
    if ((event.toolName === "tool_search" ? hasBuiltinToolSearch() : READ_ONLY_TOOLS.has(event.toolName)) || isReadOnlyMcpTool(event.toolName)) {
      return;
    }
    if (mode === "auto-accept-edits" && FILE_CHANGE_TOOLS.has(event.toolName)) {
      return;
    }
    const approved = await ctx.ui.confirm(
      \`Allow \${event.toolName}?\`,
      toolInputSummary(event.toolName, event.input),
      { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: \`\${event.toolName} was declined in SSHCode.\` };
    }
  });

  const endpoint = env(URL_ENV);
  const token = env(TOKEN_ENV);
  if (endpoint === undefined || token === undefined) {
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(
        "t3-code MCP unavailable: T3_MCP_URL or T3_MCP_BEARER_TOKEN is missing.",
        "warning",
      );
    });
    return;
  }

  // Tool exposure arrived with registerMcpServer in Pi 0.99. Keep the HTTP
  // bridge as the credential owner: mcp.json overrides native registrations.
  const supportsExposure = "registerMcpServer" in pi && typeof pi.registerMcpServer === "function";
  let deferTools = supportsExposure;
  let catalog: ReadonlyArray<McpTool> = [];

  const client = createMcpClient(endpoint, token);
  let started: Promise<void> | undefined;

  const registerTools = () => {
    // Preserve public names for saved loadouts and tool selectors. Hidden
    // canonical names reserve ownership against Pi's configured MCP servers.
    const prefixes = supportsExposure ? ["mcp__t3-code__", "mcp__t3_code__"] : ["mcp__t3-code__"];
    readOnlyMcpTools.clear();
    for (const tool of catalog) {
      const name = tool.name;
      for (const prefix of prefixes) {
        if (tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(\`\${prefix}\${name}\`);
        const exposure = prefix === "mcp__t3_code__" ? "hidden" :
          deferTools ? "deferred" : "direct";
        pi.registerTool({
          name: \`\${prefix}\${name}\`,
          label: name,
          description: tool.description ?? name,
          parameters: jsonSchemaToTypebox(tool.inputSchema),
          ...(supportsExposure ? { outputSchema: mcpOutputSchema(tool) } : {}),
          ...(supportsExposure ? { exposure } : {}),
          async execute(_toolCallId, params, signal) {
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            const content = mcpModelContent(result);
            if (isMcpToolError(result) && !content.some((part) => part.type === "text" && part.text.length > 0)) {
              content.push({ type: "text", text: "MCP tool t3-code/" + name + " returned an error" });
            }
            return {
              content,
              structuredContent: mcpScriptResult(result),
              details: { server: "t3-code", tool: name },
              ...(isMcpToolError(result) ? { isError: true } : {}),
            };
          },
        });
      }
    }
  };

  const ensureStarted = () => {
    if (started !== undefined) return started;
    const attempt = (async () => {
      const signal = AbortSignal.timeout(10_000);
      await client.connect(signal);
      catalog = await client.listTools(signal);
      registerTools();
    })();
    started = attempt;
    void attempt.catch(() => {
      if (started === attempt) started = undefined;
    });
    return attempt;
  };

  // CLI extensions load before builtins, and Pi keeps the first registration
  // of a tool name. Register now so the bridge owns the T3 namespace even when
  // mcp.json configures it; retry a failed connection at session_start.
  await ensureStarted().catch(() => undefined);

  const reconcileDiscovery = () => {
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferTools !== hasToolSearch;
    deferTools = hasToolSearch;
    if (exposureChanged) registerTools();
    const active = pi.getActiveTools();
    // Pi's search activates matched schemas before the next model request,
    // including on completion gateways that reject undeclared calls. Keep
    // restored loadouts and --tools/--exclude-tools under Pi's control.
    const required = hasToolSearch ? ["tool_search"] : [];
    const missing = required.filter((name) => !active.includes(name));
    if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
  };

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", () => reconcileDiscovery());
  pi.on("model_select", () => reconcileDiscovery());
  pi.on("session_start", async (_event, ctx) => {
    reconcileDiscovery();
    try {
      await ensureStarted();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(\`t3-code MCP unavailable: \${message}\`, "warning");
    }
  });

  // Deliver orchestration guidance through pi's real system-prompt channel.
  // Wrapping the first user message instead would stop it from starting
  // with "/" and silently break slash-command expansion.
  pi.on("before_agent_start", (event) => {
    reconcileDiscovery();
    const toolNames = deferTools && process.env[TOKENS_LOW_ENV] !== "1"
      ? new Set(pi.getAllTools().filter(isBridgeTool).map((tool) => tool.name))
      : undefined;
    const entries = toolNames === undefined ? [] : catalog.flatMap((tool) => {
      const name = "mcp__t3-code__" + tool.name;
      if (!toolNames.has(name)) return [];
      const purpose = tool.description?.split(/(?<=[.!?])\\s|\\n/u, 1)[0]?.trim();
      return [tool.name + " — " + (purpose && purpose.length <= 120 ? purpose : (tool.annotations?.title ?? tool.name))];
    });
    const discovery = entries.length > 0
      ? "\\n\\nAvailable t3-code MCP tools. For a tool absent from your current definitions, use tool_search with its exact name and limit 1, then call it.\\n" + entries.join("\\n")
      : "";
    const instructions = process.env[INSTRUCTIONS_ENV] || (process.env[SUBAGENT_ENV] === "1" ? SUBAGENT_INSTRUCTIONS :
      process.env[SUBAGENTS_OFF_ENV] === "1"
        ? ORCHESTRATION_INSTRUCTIONS_SOLO
        : ORCHESTRATION_INSTRUCTIONS);
    return { systemPrompt: event.systemPrompt + discovery + "\\n\\n" + instructions };
  });
}
`;
