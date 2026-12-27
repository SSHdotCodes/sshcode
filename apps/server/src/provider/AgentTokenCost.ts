/**
 * Settings > Agents' token cost line: how much text SSHCode puts in front of each harness's
 * model on every request, next to how big a request in this user's own chats usually is.
 *
 * The fixed text is built by the same functions the adapters and `tools/list` use, so it moves
 * with them (`AgentContextBudget.test.ts` pins it to the committed budget). Request sizes come
 * from provider turns' reported context size, read lazily and cached for an hour.
 */
import {
  AGENT_TOKEN_LEVELS,
  type AgentBehaviorLevels,
  type AgentTokenCost as AgentTokenCostReport,
  type AgentTokenCostHarness,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  UsageReadError,
} from "@t3tools/contracts";
import {
  orchestrationInstructionsFor,
  SubagentsEnabled,
  t3AcpInstructionState,
  t3AcpPromptWithInstructions,
  t3OrchestrationPromptForFirstRun,
  t3OrchestrationSystemPrompt,
  withAgentBehaviorLevels,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { grokMcpDiscoveryInstructions } from "@t3tools/provider-grok/server";
import { openCodeMcpDiscoveryInstructions } from "@t3tools/provider-opencode/server/v2/adapter";
import { agentTokenHarness, type AgentTokenHarness } from "@t3tools/shared/agentTokenEstimates";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import { parseSemver } from "@t3tools/shared/semver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as AgentToolPolicy from "../mcp/AgentToolPolicy.ts";
import { agentToolDiscoveryCatalog, agentToolListForScope } from "../mcp/AgentToolCatalog.ts";
import { resolveMcpProviderInstance } from "../mcp/EagerAgentToolCatalog.ts";
import { listedAgentTools } from "../mcp/listedAgentTools.ts";
import type { McpCapability, McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { agentToolsListRewrite } from "../mcp/McpHttpServer.ts";
import { buildCodexTurnStartParams } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ServerSettings from "../serverSettings.ts";
import { antigravityMcpDiscoveryInstructions } from "./acp/AntigravityAcpSupport.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

type PolicyState = Pick<
  Effect.Success<typeof AgentToolPolicy.currentAgentToolPolicyState>,
  "policy" | "agentBehavior" | "providerInstances" | "grading" | "teamBoardHandOffs"
>;

export interface FixedText {
  /** Rules plus any tool index sent with them. */
  readonly rulesBytes: number;
  /** Tool names or declarations the harness shows its model before any lookup. */
  readonly toolBytes: number;
  readonly toolsLoadOnLookup: boolean;
  /** What the measurement means when a harness's version or boundary changes it. */
  readonly detail?: string;
}

/** Probe facts that decide which payload a versioned harness really sends. */
export interface AgentTokenRuntimeFacts {
  readonly antigravityToolExposure?: "deferred" | "direct";
  readonly openCodeGeneration?: "v1" | "v2";
  readonly piToolExposure?: "deferred" | "direct";
}

/** `agy` 1.5.26 switched ACP session MCP tools from eager prompt schemas to lazy `call_mcp_tool` loading. */
export const antigravityToolExposureForVersion = (
  version: string | null | undefined,
): "deferred" | "direct" | undefined => {
  if (version == null) return undefined;
  const parts = parseSemver(version);
  if (parts === null) return undefined;
  return parts.major > 1 ||
    (parts.major === 1 && (parts.minor > 5 || (parts.minor === 5 && parts.patch >= 26)))
    ? "deferred"
    : "direct";
};

/** OpenCode's adapter choice follows the installed major version (2.x is the v2 protocol). */
export const openCodeGenerationForVersion = (
  version: string | null | undefined,
): "v1" | "v2" | undefined => {
  if (version == null) return undefined;
  const parts = parseSemver(version);
  if (parts === null) return undefined;
  return parts.major >= 2 ? "v2" : "v1";
};

/** Pi 0.99 added the extension exposure API used to defer T3 tools behind `tool_search`. */
export const piToolExposureForVersion = (
  version: string | null | undefined,
): "deferred" | "direct" | undefined => {
  if (version == null) return undefined;
  const parts = parseSemver(version);
  if (parts === null) return undefined;
  return parts.major >= 1 || (parts.major === 0 && parts.minor >= 99) ? "deferred" : "direct";
};

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");
const PROMPT = "Continue.";
/** Harnesses that namespace MCP tools use this full server prefix before the tool name. */
const T3_MCP_PREFIX = "mcp__t3-code__";

/** What a model reads of one listed tool: the fields every harness renders. */
const toolJsonBytes = (tools: ReadonlyArray<Record<string, unknown>>) =>
  utf8Bytes(
    JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    ),
  );

const alwaysLoaded = (tool: Record<string, unknown>) => {
  const meta = tool._meta;
  return typeof meta === "object" && meta !== null && "anthropic/alwaysLoad" in meta;
};

/** The ACP first prompt's added text: SSHCode's wrapper and blocks around the user's words. */
const acpAddedBytes = (runtimeHarness: string | undefined, discovery: string | undefined) =>
  utf8Bytes(
    t3AcpPromptWithInstructions({
      prompt: PROMPT,
      state: t3AcpInstructionState({
        ...(runtimeHarness === undefined ? {} : { runtimeHarness }),
        interactionMode: "default",
        hasT3Mcp: true,
        toolDiscoveryInstructions: discovery,
      }),
    }),
  ) - utf8Bytes(PROMPT);

/**
 * SSHCode's text in front of one harness's model on each request at the levels given: rules,
 * then the tool list or tool index the model reads before it looks anything up. Null for a
 * harness whose model-visible size is not known from its installed version.
 * Synchronous on purpose: see `withAgentBehaviorLevels`.
 */
export function agentFixedText(input: {
  readonly harness: AgentTokenHarness;
  readonly instanceId: string;
  readonly current: PolicyState;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly tools: ReadonlyArray<Record<string, unknown>>;
  readonly runtime?: AgentTokenRuntimeFacts;
}): FixedText | null {
  return withAgentBehaviorLevels(input.current.agentBehavior, () => fixedTextNow(input));
}

/** Pi's extension indexes the tools it defers exactly as it renders them into the system prompt. */
const piDiscoveryCatalog = (tools: ReadonlyArray<Record<string, unknown>>) =>
  tools
    .map((tool) => {
      const description = typeof tool.description === "string" ? tool.description : "";
      const purpose = description.split(/(?<=[.!?])\s|\n/u, 1)[0]?.trim();
      const annotations = tool.annotations as { readonly title?: unknown } | undefined;
      const title = typeof annotations?.title === "string" ? annotations.title : undefined;
      return `${String(tool.name)} — ${purpose && purpose.length <= 120 ? purpose : (title ?? String(tool.name))}`;
    })
    .join("\n");

/** Hermes names a session's server with a tag and cuts each tool's first sentence at 79 characters. */
const hermesToolListing = (tools: ReadonlyArray<Record<string, unknown>>) =>
  tools
    .map((tool) => {
      const sentence = String(tool.description ?? "").split(/(?<=[.!?])\s|\n/u, 1)[0] ?? "";
      const purpose = sentence.length > 80 ? `${sentence.slice(0, 79)}…` : sentence;
      return `- mcp__editor_t3_code_00000000__${String(tool.name)}: ${purpose}\n`;
    })
    .join("");

const runtimeLine = (harness: string) => buildRuntimeInstructions({ harness });

const withToolNamePrefix = (tools: ReadonlyArray<Record<string, unknown>>, prefix: string) =>
  tools.map((tool) => ({ ...tool, name: `${prefix}${String(tool.name)}` }));

function fixedTextNow(input: Parameters<typeof agentFixedText>[0]): FixedText | null {
  const behavior = input.current.agentBehavior;
  const subagentsAllowed = behavior.subagents !== "none";
  const chatControls = { subagentsEnabled: () => subagentsAllowed };
  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("agent-token-cost"),
    requestNamespace: "agent-token-cost",
    issuedAt: 0,
    capabilities: input.capabilities,
    client: undefined,
    thread: {
      threadId: ThreadId.make("agent-token-cost"),
      providerSessionId: "agent-token-cost",
      providerInstanceId: ProviderInstanceId.make(input.instanceId),
    },
  };
  // A lead chat with no siblings: the team board is not listed.
  const { visible, transform, catalogTransform } = agentToolsListRewrite(
    input.current,
    scope,
    chatControls,
  );
  const transformed = input.tools
    .filter((tool) => typeof tool.name === "string" && visible(tool.name))
    .map((tool) => (transform ? transform(tool) : tool));
  const listed = (catalogTransform?.(transformed) ?? transformed) as ReadonlyArray<
    Record<string, unknown>
  >;
  const sshcodeDefers = catalogTransform !== undefined;
  // As `AgentToolPolicy.layerDiscovery` builds it for native tool search.
  const discovery =
    behavior.tokens === "low"
      ? ""
      : agentToolDiscoveryCatalog(
          agentToolListForScope(input.current, scope, chatControls, () => false).visible,
        );
  switch (input.harness) {
    case "claudeCode": {
      const { systemPrompt } = makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
          model: "claude-opus-5-5",
        },
        nativeThreadId: "agent-token-cost",
        resume: false,
        cwd: null,
        mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
        subagentsEnabled: () => subagentsAllowed,
      });
      const rules =
        typeof systemPrompt === "object" && "append" in systemPrompt
          ? (systemPrompt.append ?? "")
          : "";
      // Claude Code's tool search shows deferred tools by name; `alwaysLoad` ones in full.
      const names = listed
        .filter((tool) => !alwaysLoaded(tool))
        .map((tool) => `${T3_MCP_PREFIX}${String(tool.name)}\n`)
        .join("");
      return {
        rulesBytes: utf8Bytes(rules),
        toolBytes: utf8Bytes(names) + toolJsonBytes(listed.filter(alwaysLoaded)),
        toolsLoadOnLookup: true,
      };
    }
    case "codex": {
      const turn = Effect.runSync(
        buildCodexTurnStartParams({
          nativeThreadId: "agent-token-cost",
          codexInput: [{ type: "text", text: PROMPT, text_elements: [] }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" },
          hasT3Mcp: true,
          browserToolsAvailable: input.capabilities.has("preview"),
          deviceToolsAvailable: input.capabilities.has("device"),
          toolDiscoveryCatalog: discovery,
        }).pipe(Effect.provideService(SubagentsEnabled, () => subagentsAllowed)),
      );
      // Codex defers MCP tools behind its own tool search; the catalog entry is their index.
      return {
        // The access line stands in for a longer text of Codex's own, so it adds nothing.
        rulesBytes: Object.entries(turn.additionalContext ?? {}).reduce(
          (sum, [key, entry]) => (key === "t3_code_access" ? sum : sum + utf8Bytes(entry.value)),
          0,
        ),
        toolBytes: 0,
        toolsLoadOnLookup: true,
      };
    }
    case "antigravity": {
      const exposure = input.runtime?.antigravityToolExposure;
      const rulesBytes = acpAddedBytes(
        "Antigravity",
        discovery ? antigravityMcpDiscoveryInstructions(discovery) : undefined,
      );
      if (exposure === "deferred") {
        // agy 1.5.26+ lists only lazy tool names under `<mcp_servers>` until `call_mcp_tool` loads one.
        const lazyNames =
          listed.length === 0
            ? ""
            : `# t3-code\nLazy:\n${listed.map((tool) => `${String(tool.name)}\n`).join("")}`;
        return {
          rulesBytes,
          toolBytes: utf8Bytes(lazyNames),
          toolsLoadOnLookup: true,
          detail: "tools looked up when needed",
        };
      }
      // Older Antigravity builds declare every listed tool schema up front.
      return {
        rulesBytes,
        toolBytes: toolJsonBytes(listed),
        toolsLoadOnLookup: sshcodeDefers,
        ...(exposure === "direct" ? { detail: "older Antigravity: tools listed in full" } : {}),
      };
    }
    case "grok":
      // Grok defers every MCP tool behind search_tool; live probes saw no per-tool cost.
      return {
        rulesBytes: acpAddedBytes(
          "Grok",
          discovery ? grokMcpDiscoveryInstructions(discovery) : undefined,
        ),
        toolBytes: 0,
        toolsLoadOnLookup: true,
      };
    case "devin":
      // SSHCode's own short catalog (a few tools plus t3_tool), declared up front.
      return {
        rulesBytes: acpAddedBytes(undefined, undefined),
        toolBytes: toolJsonBytes(listed),
        toolsLoadOnLookup: sshcodeDefers,
      };
    case "opencode": {
      const generation = input.runtime?.openCodeGeneration;
      if (generation === undefined) return null;
      if (generation === "v1") {
        // OpenCode 1.x has a per-prompt system field and declares the listed tools up front.
        const system = [
          t3OrchestrationSystemPrompt(true, undefined, () => subagentsAllowed, false),
          runtimeLine("OpenCode"),
        ]
          .filter((part) => part !== undefined && part.length > 0)
          .join("\n\n");
        return {
          rulesBytes: utf8Bytes(system),
          toolBytes: toolJsonBytes(listed),
          toolsLoadOnLookup: sshcodeDefers,
          detail: "OpenCode 1: tools listed in full",
        };
      }
      // OpenCode 2 has no per-prompt system field: these are its session instructions entry.
      // Its Code Mode search loads deferred MCP schemas, so the catalog text is the upfront cost.
      const instructions = [
        runtimeLine("OpenCode"),
        t3OrchestrationSystemPrompt(true, undefined, () => subagentsAllowed, false),
        // The adapter names the thread's own server, whose id is this long.
        discovery && openCodeMcpDiscoveryInstructions(`t3-code-${"0".repeat(36)}`, discovery),
      ]
        .filter((part) => part !== undefined && part.length > 0)
        .join("\n\n");
      return {
        rulesBytes: utf8Bytes(instructions),
        toolBytes: 0,
        toolsLoadOnLookup: true,
        detail: "OpenCode 2: tools looked up when needed",
      };
    }
    case "muse": {
      // Muse joins text parts without separators, so the adapter sends this exact part.
      const rules = t3OrchestrationSystemPrompt(true, undefined, () => subagentsAllowed, false);
      const text = `${
        rules === undefined
          ? ""
          : `<t3_code_orchestration_instructions>${rules.trim()}</t3_code_orchestration_instructions>\n\n`
      }${runtimeLine("Muse Code")}\n\n`;
      return {
        rulesBytes: utf8Bytes(text),
        toolBytes: toolJsonBytes(listed),
        toolsLoadOnLookup: sshcodeDefers,
      };
    }
    case "pi":
    case "stepCode": {
      const stepCode = input.harness === "stepCode";
      // Step Code uses the direct Pi extension API with SSHCode's compact MCP catalog.
      const exposure = stepCode ? "direct" : input.runtime?.piToolExposure;
      if (exposure === undefined) return null;
      const instructions = `${orchestrationInstructionsFor(undefined, () => subagentsAllowed, false).trim()}\n\n${runtimeLine(stepCode ? "Step Code" : "Pi")}`;
      const index =
        exposure === "deferred" && behavior.tokens !== "low" && listed.length > 0
          ? `\n\nAvailable t3-code MCP tools. For a tool absent from your current definitions, use tool_search with its exact name and limit 1, then call it.\n${piDiscoveryCatalog(listed)}`
          : "";
      return {
        rulesBytes: utf8Bytes(`${index}\n\n${instructions}`),
        toolBytes:
          exposure === "direct" ? toolJsonBytes(withToolNamePrefix(listed, T3_MCP_PREFIX)) : 0,
        toolsLoadOnLookup: exposure === "deferred" ? true : sshcodeDefers,
        detail: stepCode
          ? "what SSHCode sends; Step Code adds its own"
          : exposure === "deferred"
            ? "tools looked up when needed"
            : "older Pi: tools listed in full",
      };
    }
    case "cursor": {
      const first = t3OrchestrationPromptForFirstRun({
        prompt: PROMPT,
        runOrdinal: 1,
        hasT3Mcp: true,
        subagentsEnabled: () => subagentsAllowed,
        isSubagent: false,
      });
      // Cursor's prompt assembly after the SDK boundary is proprietary; this is exactly what
      // SSHCode's driver sends it, including the declarations its MCP client requests.
      return {
        rulesBytes: utf8Bytes(`${first}\n\n${runtimeLine("Cursor")}`) - utf8Bytes(PROMPT),
        toolBytes: toolJsonBytes(listed),
        toolsLoadOnLookup: sshcodeDefers,
        detail: "what SSHCode sends; Cursor adds its own",
      };
    }
    case "mistralVibe":
      // Vibe 3.2+ places MCP tools in a programmatic connector group searched via `search_tool_functions`.
      return {
        rulesBytes: acpAddedBytes(undefined, undefined),
        toolBytes: 0,
        toolsLoadOnLookup: true,
        detail: "tools looked up when needed",
      };
    case "hermes":
      // Hermes 1.1+ defers MCP tools itself: `tool_search` lists each by name and purpose.
      return {
        rulesBytes: acpAddedBytes(undefined, undefined),
        toolBytes: utf8Bytes(hermesToolListing(listed)),
        toolsLoadOnLookup: true,
        detail: "tools looked up when needed",
      };
    case "qwenCode":
      // Qwen Code 0.31+ defers every MCP tool behind its own `tool_search` and lists the names.
      return {
        rulesBytes: acpAddedBytes(undefined, undefined),
        toolBytes: utf8Bytes(
          listed.map((tool) => `- "${T3_MCP_PREFIX}${String(tool.name)}"\n`).join(""),
        ),
        toolsLoadOnLookup: true,
        detail: "tools looked up when needed",
      };
  }
}

/** The known registry agent behind a command the user typed by hand. */
export const localAcpCommandAgentId = (config: unknown): string | null => {
  if (typeof config !== "object" || config === null || !("commandPath" in config)) return null;
  if (typeof config.commandPath !== "string") return null;
  const command = config.commandPath.trim();
  if (/(?:^|[/\\])devin(?:\.exe|\.cmd)?$/iu.test(command)) return "devin";
  if (/(?:^|[/\\])hermes(?:-acp)?(?:\.exe)?$/iu.test(command)) return "hermes";
  if (/(?:^|[/\\])qwen(?:-code)?(?:\.exe|\.cmd)?$/iu.test(command)) return "qwen-code";
  if (/(?:^|[/\\])vibe(?:-(?:acp|steer))?(?:\.exe)?$/iu.test(command)) return "mistral-vibe";
  return null;
};

export interface TurnSizeRow {
  readonly driver: string | null;
  readonly instanceId: string | null;
  readonly usedTokens: number | null;
}

export interface HarnessTurns {
  readonly turns: number;
  readonly typicalRequestTokens: number | undefined;
  /** The instance with the most turns, whose settings the fixed text is measured with. */
  readonly instanceId: string;
}

const median = (values: number[]) => {
  if (values.length === 0) return undefined;
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
};

/** Turns and median request size per harness; rows without a reported size count as turns only. */
export function summarizeTurnSizes(
  rows: ReadonlyArray<TurnSizeRow>,
  harnessOf: (driver: string | null, instanceId: string | null) => AgentTokenHarness | null,
): Map<AgentTokenHarness, HarnessTurns> {
  const byHarness = new Map<
    AgentTokenHarness,
    { turns: number; sizes: number[]; instances: Map<string, number> }
  >();
  for (const row of rows) {
    const harness = harnessOf(row.driver, row.instanceId);
    if (harness === null || row.instanceId === null) continue;
    const entry = byHarness.get(harness) ?? {
      turns: 0,
      sizes: [],
      instances: new Map<string, number>(),
    };
    entry.turns += 1;
    entry.instances.set(row.instanceId, (entry.instances.get(row.instanceId) ?? 0) + 1);
    if (typeof row.usedTokens === "number" && row.usedTokens > 0) entry.sizes.push(row.usedTokens);
    byHarness.set(harness, entry);
  }
  return new Map(
    [...byHarness].map(([harness, entry]) => {
      let instanceId = "";
      let most = 0;
      for (const [id, count] of entry.instances) {
        if (count > most) {
          instanceId = id;
          most = count;
        }
      }
      return [
        harness,
        { turns: entry.turns, typicalRequestTokens: median(entry.sizes), instanceId },
      ] as const;
    }),
  );
}

const WINDOW = Duration.days(7);
/** A week is ~2,500 turns here; the cap bounds an unusually busy one. */
const MAX_TURN_ROWS = 10_000;

export class AgentTokenCost extends Context.Service<
  AgentTokenCost,
  { readonly read: Effect.Effect<AgentTokenCostReport, UsageReadError> }
>()("t3/provider/AgentTokenCost") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const policyState = AgentToolPolicy.currentAgentToolPolicyState.pipe(
    Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
  );
  const scanFailed = (cause: unknown) =>
    new UsageReadError({
      reason: "scanFailed",
      detail: "Could not read recent request sizes.",
      cause,
    });
  const recentTurns = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const since = DateTime.formatIso(DateTime.subtractDuration(now, WINDOW));
    return yield* sql<TurnSizeRow>`
      SELECT t.driver AS driver, t.provider_instance_id AS instanceId,
        json_extract(p.payload_json, '$.tokenUsage.usedTokens') AS usedTokens
      FROM orchestration_v2_projection_provider_turns p
      JOIN orchestration_v2_projection_provider_threads t
        ON t.provider_thread_id = p.provider_thread_id
      WHERE p.started_at >= ${since}
      ORDER BY p.started_at DESC
      LIMIT ${MAX_TURN_ROWS}
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(scanFailed));
  });
  // Request sizes move slowly; the page asks on open and the scan stays off every hot path.
  const turnsCache = yield* Cache.make({
    capacity: 1,
    timeToLive: "1 hour",
    lookup: () => recentTurns,
  });
  const read = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.mapError(scanFailed));
    const current = yield* policyState;
    const providers = yield* registry.getProviders;
    const harnessOf = (driver: string | null, instanceId: string | null) => {
      const resolved =
        instanceId === null
          ? undefined
          : resolveMcpProviderInstance(settings.providerInstances, instanceId);
      const effectiveDriver = resolved?.driver ?? driver;
      return agentTokenHarness(
        effectiveDriver,
        harnessMascotAgentId(effectiveDriver, resolved?.config) ??
          localAcpCommandAgentId(resolved?.config),
      );
    };
    const turns = summarizeTurnSizes(yield* Cache.get(turnsCache, "recent"), harnessOf);
    // Harnesses used this week, then enabled ones not used yet, measured on their busiest instance.
    const instances = new Map<AgentTokenHarness, string>(
      [...turns].map(([harness, entry]) => [harness, entry.instanceId]),
    );
    for (const provider of providers) {
      const harness = provider.enabled ? harnessOf(provider.driver, provider.instanceId) : null;
      if (harness !== null && !instances.has(harness)) instances.set(harness, provider.instanceId);
    }
    const capabilities = new Set<McpCapability>(["orchestration", "worktree", "pull-requests"]);
    if (settings.enableAgentBrowserAccess) capabilities.add("preview");
    if (
      current.hostPlatform === "darwin" &&
      settings.enableDeviceSupport &&
      settings.enableAgentDeviceAccess
    )
      capabilities.add("device");
    const tools = listedAgentTools();
    const providerByInstance = new Map(
      providers.map((provider) => [provider.instanceId, provider]),
    );
    const runtimeFacts = (harness: AgentTokenHarness, instanceId: string) => {
      const version =
        providerByInstance.get(ProviderInstanceId.make(instanceId))?.version ??
        (harness === "antigravity"
          ? providers.find((provider) => provider.driver === "antigravity" && provider.version)
              ?.version
          : undefined);
      if (harness === "antigravity") {
        const antigravityToolExposure = antigravityToolExposureForVersion(version);
        return antigravityToolExposure === undefined ? {} : { antigravityToolExposure };
      }
      if (harness === "opencode") {
        const openCodeGeneration = openCodeGenerationForVersion(version);
        return openCodeGeneration === undefined ? {} : { openCodeGeneration };
      }
      if (harness === "pi") {
        const piToolExposure = piToolExposureForVersion(version);
        return piToolExposure === undefined ? {} : { piToolExposure };
      }
      return {};
    };
    const harnesses = [...instances].flatMap(([harness, instanceId]): AgentTokenCostHarness[] => {
      let detail: string | undefined;
      const at = (tokens: AgentBehaviorLevels["tokens"]) => {
        const text = agentFixedText({
          harness,
          instanceId,
          current: { ...current, agentBehavior: { ...current.agentBehavior, tokens } },
          capabilities,
          tools,
          runtime: runtimeFacts(harness, instanceId),
        });
        if (tokens === "default") detail = text?.detail;
        return text === null
          ? null
          : {
              fixedTextBytes: text.rulesBytes + text.toolBytes,
              toolsLoadOnLookup: text.toolsLoadOnLookup,
            };
      };
      const [low, standard, high] = AGENT_TOKEN_LEVELS.map(at);
      if (low == null || standard == null || high == null) return [];
      const used = turns.get(harness);
      return [
        {
          harness,
          low,
          default: standard,
          high,
          turns: used?.turns ?? 0,
          ...(used?.typicalRequestTokens === undefined
            ? {}
            : { typicalRequestTokens: used.typicalRequestTokens }),
          ...(detail === undefined ? {} : { detail }),
        },
      ];
    });
    const readAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    return { readAt, harnesses };
  });
  return AgentTokenCost.of({ read });
});

export const layer = Layer.effect(AgentTokenCost, make);
