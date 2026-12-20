import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_BEHAVIOR,
  DEFAULT_AGENT_TOOL_POLICY,
  MODELSCOPE_QWEN_INSTANCE_ID,
  type AgentBehaviorLevels,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  orchestrationInstructionsFor,
  t3OrchestrationPromptForFirstRun,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { deferMcpCatalog } from "../mcp/DeferredMcpCatalog.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentTokenCost from "./AgentTokenCost.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

// Shaped like real projection rows: Claude and Codex report the last request's context in
// `usedTokens`; Antigravity's `inputTokens` is cumulative; Grok reports no size at all.
const turns = [
  [
    "claudeAgent",
    "claudeAgent_work",
    "2026-11-27T10:00:00.000Z",
    { usedTokens: 313_946, inputTokens: 313_938 },
  ],
  [
    "claudeAgent",
    "claudeAgent_work",
    "2026-11-27T11:00:00.000Z",
    { usedTokens: 120_000, inputTokens: 119_000 },
  ],
  [
    "claudeAgent",
    "claudeAgent",
    "2026-11-27T12:00:00.000Z",
    { usedTokens: 200_000, inputTokens: 199_000 },
  ],
  [
    "antigravity",
    "antigravity",
    "2026-11-28T05:00:00.000Z",
    { usedTokens: 127_108, inputTokens: 9_297_614 },
  ],
  ["grok", "grok_second", "2026-11-28T06:00:00.000Z", undefined],
  ["stepCode", "stepCode", "2026-11-28T07:00:00.000Z", { usedTokens: 40_000 }],
  [
    "acpRegistry",
    "acpRegistry_devin",
    "2026-11-27T08:00:00.000Z",
    { usedTokens: 91_623, inputTokens: 36_119_844 },
  ],
  ["acpRegistry", "acpRegistry_kimi_open", "2026-11-27T09:00:00.000Z", { usedTokens: 50_000 }],
  ["acpRegistry", "acpRegistry_mistral_vibe", "2026-11-28T08:00:00.000Z", { usedTokens: 84_000 }],
  ["acpRegistry", "acpRegistry_hermes", "2026-11-28T09:00:00.000Z", { usedTokens: 72_000 }],
  ["acpRegistry", MODELSCOPE_QWEN_INSTANCE_ID, "2026-11-28T10:00:00.000Z", { usedTokens: 64_000 }],
  // Older than a week: left out.
  ["codex", "codex", "2026-11-10T09:00:00.000Z", { usedTokens: 158_606 }],
] as const;

const provider = (instanceId: string, driver: string, version: string | null = null) =>
  ({ instanceId, driver, enabled: true, version }) as unknown as ServerProvider;

const layer = AgentTokenCost.layer.pipe(
  Layer.provideMerge(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        provider("claudeAgent_work", "claudeAgent"),
        provider("antigravity", "antigravity", "1.5.30"),
        provider("codex", "codex"),
        provider("cursor", "cursor"),
        provider("opencode", "opencode", "2.0.18"),
        provider("muse", "muse"),
        provider("pi", "pi", "1.0.0"),
        provider("stepCode", "stepCode", "0.3.6"),
      ]),
    }),
  ),
  Layer.provideMerge(
    ServerSettings.layerTest({
      providerInstances: {
        acpRegistry_devin: { driver: "acpRegistry", config: { agentId: "devin" } },
        acpRegistry_kimi_open: { driver: "acpRegistry", config: { agentId: "kimi" } },
        acpRegistry_mistral_vibe: { driver: "acpRegistry", config: { agentId: "mistral-vibe" } },
        acpRegistry_hermes: { driver: "acpRegistry", config: { agentId: "hermes" } },
        stepCode: { driver: "stepCode" },
      },
    } as never),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const representativeTool = {
  name: "delegate_task",
  description: "Start an owned subagent with a self-contained brief. More detail follows.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Start subagent" },
};

const measurementInput = (
  driver: "opencode" | "muse" | "pi" | "stepCode" | "cursor",
  runtime?: Parameters<typeof AgentTokenCost.agentFixedText>[0]["runtime"],
  tokens: AgentBehaviorLevels["tokens"] = "default",
) =>
  ({
    harness: driver,
    instanceId: driver,
    current: {
      policy: DEFAULT_AGENT_TOOL_POLICY,
      agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, tokens },
      providerInstances: { [driver]: { driver } },
      grading: true,
      teamBoardHandOffs: false,
    },
    capabilities: new Set(["orchestration"] as const),
    tools: [representativeTool],
    ...(runtime === undefined ? {} : { runtime }),
  }) as Parameters<typeof AgentTokenCost.agentFixedText>[0];

const piIndex = (tools: ReadonlyArray<typeof representativeTool>) =>
  `\n\nAvailable t3-code MCP tools. For a tool absent from your current definitions, use tool_search with its exact name and limit 1, then call it.\n${tools
    .map((tool) => `${tool.name} — ${tool.description.split(/(?<=[.!?])\s|\n/u, 1)[0]?.trim()}`)
    .join("\n")}`;

describe("AgentTokenCost", () => {
  it("selects the versioned Antigravity, OpenCode, and Pi payload shape", () => {
    assert.strictEqual(AgentTokenCost.antigravityToolExposureForVersion("1.5.25"), "direct");
    assert.strictEqual(AgentTokenCost.antigravityToolExposureForVersion("1.5.26"), "deferred");
    assert.strictEqual(AgentTokenCost.antigravityToolExposureForVersion("1.5.30"), "deferred");
    assert.strictEqual(AgentTokenCost.antigravityToolExposureForVersion(null), undefined);
    assert.strictEqual(AgentTokenCost.openCodeGenerationForVersion("1.11.2"), "v1");
    assert.strictEqual(AgentTokenCost.openCodeGenerationForVersion("2.0.18"), "v2");
    assert.strictEqual(AgentTokenCost.openCodeGenerationForVersion(null), undefined);
    assert.strictEqual(AgentTokenCost.piToolExposureForVersion("0.98.4"), "direct");
    assert.strictEqual(AgentTokenCost.piToolExposureForVersion("0.99.0"), "deferred");
    assert.strictEqual(AgentTokenCost.piToolExposureForVersion("1.0.0"), "deferred");
  });

  it("measures Antigravity lazy MCP loading on agy >= 1.5.26 and eager schemas on older builds", () => {
    const base = {
      harness: "antigravity" as const,
      instanceId: "antigravity",
      current: {
        policy: DEFAULT_AGENT_TOOL_POLICY,
        agentBehavior: DEFAULT_AGENT_BEHAVIOR,
        providerInstances: { antigravity: { driver: "antigravity" } },
        grading: true,
        teamBoardHandOffs: false,
      },
      capabilities: new Set(["orchestration"] as const),
      tools: [representativeTool],
    };
    const eager = AgentTokenCost.agentFixedText({
      ...base,
      runtime: { antigravityToolExposure: "direct" },
    });
    const lazy = AgentTokenCost.agentFixedText({
      ...base,
      runtime: { antigravityToolExposure: "deferred" },
    });
    assert.strictEqual(eager?.toolsLoadOnLookup, false);
    assert.isTrue((eager?.toolBytes ?? 0) > bytes("# t3-code\nLazy:\ndelegate_task\n"));
    assert.strictEqual(lazy?.toolsLoadOnLookup, true);
    assert.strictEqual(lazy?.toolBytes, bytes("# t3-code\nLazy:\ndelegate_task\n"));
    assert.strictEqual(lazy?.rulesBytes, eager?.rulesBytes);
  });

  it("measures Mistral Vibe, Hermes, and Qwen Code ACP payloads", () => {
    const tool = { ...representativeTool, name: "t3_project_list" };
    const acpInput = (harness: "mistralVibe" | "hermes" | "qwenCode", instanceId: string) => ({
      harness,
      instanceId,
      current: {
        policy: DEFAULT_AGENT_TOOL_POLICY,
        agentBehavior: DEFAULT_AGENT_BEHAVIOR,
        providerInstances: {},
        grading: true,
        teamBoardHandOffs: false,
      },
      capabilities: new Set(["orchestration"] as const),
      tools: [tool],
    });
    const vibe = AgentTokenCost.agentFixedText(acpInput("mistralVibe", "acpRegistry_mistral_vibe"));
    assert.strictEqual(vibe?.toolBytes, 0);
    assert.strictEqual(vibe?.toolsLoadOnLookup, true);
    assert.strictEqual(vibe?.detail, "tools looked up when needed");

    const hermes = AgentTokenCost.agentFixedText(acpInput("hermes", "acpRegistry_hermes"));
    assert.strictEqual(hermes?.toolsLoadOnLookup, false);
    assert.strictEqual(hermes?.rulesBytes, vibe?.rulesBytes);
    assert.isTrue((hermes?.toolBytes ?? 0) > 0);

    // Qwen Code lists the core tools and looks the rest up through t3_tool.
    const qwen = AgentTokenCost.agentFixedText(acpInput("qwenCode", MODELSCOPE_QWEN_INSTANCE_ID));
    assert.strictEqual(qwen?.toolsLoadOnLookup, true);
    assert.strictEqual(qwen?.rulesBytes, vibe?.rulesBytes);
    assert.strictEqual(qwen?.toolBytes, bytes(JSON.stringify(deferMcpCatalog([tool] as never))));
  });

  it("measures OpenCode's exact v1 system field and v2 session instructions entry", () => {
    const orchestration = t3OrchestrationSystemPrompt(true, undefined, () => true, false)!;
    const runtime = buildRuntimeInstructions({ harness: "OpenCode" });
    const v1 = AgentTokenCost.agentFixedText(
      measurementInput("opencode", { openCodeGeneration: "v1" }),
    );
    assert.strictEqual(v1?.rulesBytes, bytes(`${orchestration}\n\n${runtime}`));

    const v2 = AgentTokenCost.agentFixedText(
      measurementInput("opencode", { openCodeGeneration: "v2" }),
    );
    assert.strictEqual(v2?.toolBytes, 0);
    assert.isTrue(v2?.detail?.includes("OpenCode 2"));
    assert.isTrue(
      v2 !== null &&
        v2.rulesBytes > bytes(`${runtime}\n\n${orchestration}\n\nAvailable t3-code MCP tools.`),
    );
  });

  it("measures Muse's exact instruction text part", () => {
    const rules = t3OrchestrationSystemPrompt(true, undefined, () => true, false)!;
    const expected = `<t3_code_orchestration_instructions>${rules.trim()}</t3_code_orchestration_instructions>\n\n${buildRuntimeInstructions({ harness: "Muse Code" })}\n\n`;
    const fixed = AgentTokenCost.agentFixedText(measurementInput("muse"));
    assert.strictEqual(fixed?.rulesBytes, bytes(expected));
    assert.strictEqual(fixed?.toolsLoadOnLookup, true);
  });

  it("measures Pi's exact extension system-prompt addition for direct and tool-search versions", () => {
    const instructions = `${orchestrationInstructionsFor(undefined, () => true, false).trim()}\n\n${buildRuntimeInstructions({ harness: "Pi" })}`;
    const direct = AgentTokenCost.agentFixedText(
      measurementInput("pi", { piToolExposure: "direct" }),
    );
    assert.strictEqual(direct?.rulesBytes, bytes(`\n\n${instructions}`));
    const directTool = {
      name: "mcp__t3-code__delegate_task",
      description: representativeTool.description,
      inputSchema: representativeTool.inputSchema,
    };
    assert.strictEqual(direct?.toolBytes, bytes(JSON.stringify([directTool])));

    const deferred = AgentTokenCost.agentFixedText(
      measurementInput("pi", { piToolExposure: "deferred" }),
    );
    assert.strictEqual(
      deferred?.rulesBytes,
      bytes(`${piIndex([representativeTool])}\n\n${instructions}`),
    );
    assert.strictEqual(deferred?.toolBytes, 0);
  });

  it("counts Step Code's extension prompt and the tools SSHCode actually sends it", () => {
    const tools = [{ ...representativeTool, name: "t3_project_list" }];
    const fixed = AgentTokenCost.agentFixedText({ ...measurementInput("stepCode"), tools });
    const rules = orchestrationInstructionsFor(undefined, () => true, false).trim();
    const runtime = buildRuntimeInstructions({ harness: "Step Code" });
    const wireTools = deferMcpCatalog(tools) as ReadonlyArray<typeof representativeTool>;
    assert.deepStrictEqual(fixed, {
      rulesBytes: bytes(`\n\n${rules}\n\n${runtime}`),
      toolBytes: bytes(
        JSON.stringify(
          wireTools.map(({ name, description, inputSchema }) => ({
            name: `mcp__t3-code__${name}`,
            description,
            inputSchema,
          })),
        ),
      ),
      toolsLoadOnLookup: true,
      detail: "what SSHCode sends; Step Code adds its own",
    });
  });

  it("measures Cursor's first-turn wrapper and runtime addition without the user's words", () => {
    const first = t3OrchestrationPromptForFirstRun({
      prompt: "Continue.",
      runOrdinal: 1,
      hasT3Mcp: true,
      subagentsEnabled: () => true,
      isSubagent: false,
    });
    const expected =
      bytes(`${first}\n\n${buildRuntimeInstructions({ harness: "Cursor" })}`) - bytes("Continue.");
    const fixed = AgentTokenCost.agentFixedText(measurementInput("cursor"));
    assert.strictEqual(fixed?.rulesBytes, expected);
    assert.strictEqual(fixed?.detail, "what SSHCode sends; Cursor adds its own");
  });

  it("summarizes turns per harness, with the median of reported sizes", () => {
    const summary = AgentTokenCost.summarizeTurnSizes(
      [
        { driver: "claudeAgent", instanceId: "a", usedTokens: 300 },
        { driver: "claudeAgent", instanceId: "b", usedTokens: 100 },
        { driver: "claudeAgent", instanceId: "b", usedTokens: null },
        { driver: "claudeAgent", instanceId: "b", usedTokens: 0 },
        { driver: "grok", instanceId: "g", usedTokens: null },
        { driver: "cursor", instanceId: "c", usedTokens: 500 },
      ],
      (driver) => (driver === "claudeAgent" ? "claudeCode" : driver === "grok" ? "grok" : null),
    );
    assert.deepStrictEqual(Object.fromEntries(summary), {
      claudeCode: { turns: 4, typicalRequestTokens: 200, instanceId: "b" },
      grok: { turns: 1, typicalRequestTokens: undefined, instanceId: "g" },
    });
  });

  it.effect("reads the last 7 days of turns and measures each harness used or enabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-28T12:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      for (const [index, [driver, instanceId, startedAt, tokenUsage]] of turns.entries()) {
        const thread = `pt-${index}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
          VALUES (${thread}, ${driver}, ${driver}, ${instanceId}, 'ready', ${startedAt}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, started_at, payload_json)
          VALUES (${`turn-${index}`}, ${`thread-${index}`}, ${thread}, 'node', 1, 'completed',
            ${startedAt}, ${JSON.stringify(tokenUsage === undefined ? {} : { tokenUsage })})`;
      }
      const report = yield* (yield* AgentTokenCost.AgentTokenCost).read;
      const byHarness = Object.fromEntries(
        report.harnesses.map((entry) => [
          entry.harness,
          { turns: entry.turns, typical: entry.typicalRequestTokens },
        ]),
      );
      assert.deepStrictEqual(byHarness, {
        claudeCode: { turns: 3, typical: 200_000 },
        antigravity: { turns: 1, typical: 127_108 },
        grok: { turns: 1, typical: undefined },
        stepCode: { turns: 1, typical: 40_000 },
        devin: { turns: 1, typical: 91_623 },
        mistralVibe: { turns: 1, typical: 84_000 },
        hermes: { turns: 1, typical: 72_000 },
        qwenCode: { turns: 1, typical: 64_000 },
        // Enabled but unused this week: measured, no turns.
        codex: { turns: 0, typical: undefined },
        cursor: { turns: 0, typical: undefined },
        opencode: { turns: 0, typical: undefined },
        muse: { turns: 0, typical: undefined },
        pi: { turns: 0, typical: undefined },
      });
      const agy = report.harnesses.find((entry) => entry.harness === "antigravity");
      assert.isTrue(agy?.default.toolsLoadOnLookup);
      assert.isBelow(agy?.default.fixedTextBytes ?? Infinity, 16_000);
      assert.strictEqual(
        report.harnesses.find((entry) => entry.harness === "opencode")?.detail,
        "OpenCode 2: tools looked up when needed",
      );
      assert.strictEqual(
        report.harnesses.find((entry) => entry.harness === "pi")?.detail,
        "tools looked up when needed",
      );
      const step = report.harnesses.find((entry) => entry.harness === "stepCode");
      assert.strictEqual(step?.detail, "what SSHCode sends; Step Code adds its own");
      assert.isTrue(step?.default.toolsLoadOnLookup);
      for (const entry of report.harnesses) {
        assert.isTrue(entry.low.fixedTextBytes > 0, entry.harness);
        assert.isTrue(entry.default.fixedTextBytes > entry.low.fixedTextBytes, entry.harness);
      }
    }).pipe(Effect.provide(layer)),
  );
});
