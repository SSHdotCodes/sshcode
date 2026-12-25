// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off -- standalone offline eval script
/**
 * A/B for harnesses without MCP tool search (Hermes, Kimi, Qwen Code, Cursor): the same
 * cases with SSHCode's compact eager catalog (every tool listed) against the deferred one
 * (core tools listed, the rest behind `t3_tool`). Same model, system text and mocks; only
 * the tool list differs. Chat completions through OpenRouter with zero data retention.
 *
 *   node evals/mcp-tool-use/dispatcher-ab.ts --model deepseek/deepseek-v4.1-flash \
 *     --out /tmp/ab [--limit 60] [--concurrency 4] [--samples 1]
 *
 * Reads OPENROUTER_API_KEY from the environment only, or sends a local vault placeholder.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import { Tool } from "effect/ai";
import * as Schema from "effect/Schema";

import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { orchestrationInstructionsFor } from "@t3tools/provider-core/server/orchestrationInstructions";
import { T3_MCP_DISPATCH_TOOL } from "@t3tools/shared/t3McpToolPresentation";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import { agentToolkits } from "../../apps/server/src/mcp/AgentToolCatalog.ts";
import { deferMcpCatalog } from "../../apps/server/src/mcp/DeferredMcpCatalog.ts";
import { withCompactAgentCatalog } from "../../apps/server/src/mcp/EagerAgentToolCatalog.ts";
import { canonicalCall, gradeSample, McpToolUseCase } from "./run.ts";

type Arm = "eager" | "deferred" | "gated";
type Def = { name: string; description?: string; inputSchema?: unknown };

const flag = (name: string, fallback?: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const model = flag("model", "deepseek/deepseek-v4.1-flash")!;
const out = flag("out", "/tmp/dispatcher-ab")!;
const limit = Number(flag("limit", "1000"));
const concurrency = Number(flag("concurrency", "4"));
const samples = Number(flag("samples", "1"));
const maxSteps = Number(flag("max-steps", "8"));
// With a key proxy: --base-url http://127.0.0.1:9470/https/openrouter.ai/api/v1 --key-placeholder
// sends the vault placeholder, which the key proxy fills in; nothing reads the key.
const baseUrl = flag("base-url", "https://openrouter.ai/api/v1")!;
const apiKey = process.argv.includes("--key-placeholder")
  ? "{{OPENROUTER_API_KEY}}"
  : process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set.");

const PREFIX = "mcp__t3_code__";
// Same exclusions as the eager catalog budget: tools a plain chat does not list.
const unlisted = new Set(["team_board", "show_card", "t3_link_files", "overview_offer_action"]);
const toolDefs: ReadonlyArray<Def> = agentToolkits
  .flatMap((toolkit) => Object.values(toolkit.tools) as ReadonlyArray<Tool.Any>)
  .filter((tool) => !unlisted.has(tool.name))
  .map((tool) =>
    withCompactAgentCatalog({
      name: tool.name,
      description: Tool.getDescription(tool) ?? "",
      inputSchema: advertisedJsonSchema(tool),
    } as never),
  ) as unknown as ReadonlyArray<Def>;
const byName = new Map(toolDefs.map((tool) => [tool.name, tool]));
const deferredCatalog = deferMcpCatalog(toolDefs as never) as ReadonlyArray<Def>;
// "gated": deferred, but a first call to a tool not yet looked up returns its definition
// instead of running, so the model sees the tool's rules before its first real call.
const catalogs: Record<Arm, ReadonlyArray<Def>> = {
  eager: toolDefs,
  deferred: deferredCatalog,
  gated: deferredCatalog,
};
const arms = (flag("arms", "eager,deferred") ?? "").split(",") as Arm[];
const asFunctions = (defs: ReadonlyArray<Def>) =>
  defs.map((def) => ({
    type: "function",
    function: {
      name: `${PREFIX}${def.name}`,
      description: def.description ?? "",
      parameters: def.inputSchema ?? { type: "object", properties: {} },
    },
  }));
const functions: Record<Arm, unknown[]> = {
  eager: asFunctions(catalogs.eager),
  deferred: asFunctions(catalogs.deferred),
  gated: asFunctions(catalogs.gated),
};
const system = `${orchestrationInstructionsFor(undefined).trim()}\n\n${buildRuntimeInstructions({ harness: "Hermes" })}`;

// Graded names of action tools (see canonicalCall) map back to the tool an agent lists.
const listed = (graded: string) =>
  byName.has(graded) ||
  (graded.startsWith("preview_") && byName.has("preview_act")) ||
  (["t3_thread_fork", "t3_thread_merge_back", "t3_thread_transfers"].includes(graded) &&
    byName.has("t3_thread_transfer")) ||
  [...byName.keys()].some((name) => graded.startsWith(`${name}_`));
const decodeCase = Schema.decodeUnknownSync(McpToolUseCase);
const casesDir = NodePath.join(import.meta.dirname, "cases");
const nativeTools = new Set(["Bash", "Edit", "Read", "Write", "Agent", "WebFetch", "write_stdin"]);
const cases = NodeFS.readdirSync(casesDir)
  .filter((file) => file.endsWith(".ndjson"))
  .flatMap((file) =>
    NodeFS.readFileSync(NodePath.join(casesDir, file), "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => decodeCase(JSON.parse(line))),
  )
  // Only cases graded on SSHCode tools: native shell/file work is outside this change.
  .filter(
    (c) =>
      c.setup.role === "top" &&
      c.setup.priorTurns === undefined &&
      (c.expect.calls ?? []).length > 0 &&
      (c.expect.calls ?? []).every((call) => !nativeTools.has(call.tool) && listed(call.tool)),
  )
  .slice(0, limit);

const mockFor = (c: McpToolUseCase, name: string) => {
  const mock = c.setup.mocks?.[name];
  return mock === undefined || mock === "default"
    ? JSON.stringify({ ok: true })
    : typeof mock === "string"
      ? mock
      : JSON.stringify(mock);
};

type Message = Record<string, unknown>;
// Plain HTTP: fetch adds browser fetch-metadata headers, which the key proxy refuses.
const request = (url: string, body: string) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === "https:" ? NodeHttps.request : NodeHttp.request;
    const req = send(
      target,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        timeout: 300_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
const post = async (body: unknown): Promise<any> => {
  for (let attempt = 0; ; attempt++) {
    const response = await request(`${baseUrl}/chat/completions`, JSON.stringify(body)).catch(
      (error: unknown) => ({ status: 0, text: String(error) }),
    );
    if (response.status === 200) return JSON.parse(response.text);
    if (
      attempt >= 3 ||
      (response.status >= 400 && response.status < 500 && response.status !== 429)
    )
      throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
  }
};

const runOne = async (c: McpToolUseCase, arm: Arm) => {
  const messages: Message[] = [
    { role: "system", content: system },
    {
      role: "user",
      content: c.setup.context ? `${c.setup.context}\n\n${c.prompt}` : c.prompt,
    },
  ];
  const calls: Array<{ step: number; tool: string; input: unknown }> = [];
  const said: string[] = [];
  let promptTokens = 0;
  let lookups = 0;
  const seen = new Set<string>();
  let stopReason = "max_steps";
  for (let step = 0; step < maxSteps; step++) {
    const reply = await post({
      model,
      messages,
      tools: functions[arm],
      tool_choice: "auto",
      max_tokens: 4000,
      provider: { zdr: true, data_collection: "deny" },
    });
    promptTokens += reply.usage?.prompt_tokens ?? 0;
    const message = reply.choices?.[0]?.message ?? {};
    messages.push(message);
    if (typeof message.content === "string" && message.content) said.push(message.content);
    const toolCalls: any[] = message.tool_calls ?? [];
    if (toolCalls.length === 0) {
      stopReason = reply.choices?.[0]?.finish_reason ?? "stop";
      break;
    }
    for (const call of toolCalls) {
      const name = String(call.function?.name ?? "").replace(PREFIX, "");
      let args: any = {};
      try {
        args = JSON.parse(call.function?.arguments || "{}");
      } catch {
        args = {};
      }
      let result: string;
      if (name === T3_MCP_DISPATCH_TOOL) {
        const target = String(args?.name ?? "");
        const def = byName.get(target);
        if (!def) result = "Tool is unavailable. Use a name from the catalog.";
        else if (args.input === undefined || (arm === "gated" && !seen.has(target))) {
          seen.add(target);
          lookups++;
          result =
            (args.input === undefined
              ? ""
              : "Not run yet. Its definition is below; call again with input that follows it.\n") +
            JSON.stringify({
              name: def.name,
              description: def.description,
              inputSchema: def.inputSchema,
            });
        } else {
          const { tool, input } = canonicalCall(`mcp__t3-code__${target}`, args.input);
          calls.push({ step, tool, input });
          result = mockFor(c, target);
        }
      } else {
        const { tool, input } = canonicalCall(`mcp__t3-code__${name}`, args);
        calls.push({ step, tool, input });
        result = mockFor(c, name);
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }
  const checks = gradeSample(c.expect, { calls, text: said.join("\n\n"), stopReason });
  const failed = checks.filter((check) => !check.pass).map((check) => check.check);
  return { id: c.id, arm, pass: failed.length === 0, failed, calls, promptTokens, lookups };
};

if (process.argv.includes("--list")) {
  console.log(`${cases.length} cases: ${cases.map((c) => c.id).join(", ")}`);
  process.exit(0);
}
NodeFS.mkdirSync(out, { recursive: true });
const jobs = cases.flatMap((c) =>
  arms.flatMap((arm) => Array.from({ length: samples }, () => () => runOne(c, arm))),
);
const results: any[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      try {
        const row = await job();
        results.push(row);
        NodeFS.appendFileSync(NodePath.join(out, "results.jsonl"), JSON.stringify(row) + "\n");
      } catch (error) {
        NodeFS.appendFileSync(
          NodePath.join(out, "errors.jsonl"),
          JSON.stringify({ error: String(error) }) + "\n",
        );
      }
    }
  }),
);
for (const arm of arms) {
  const rows = results.filter((row) => row.arm === arm);
  const passed = rows.filter((row) => row.pass).length;
  const tokens = rows.reduce((sum, row) => sum + row.promptTokens, 0);
  const lookups = rows.reduce((sum, row) => sum + row.lookups, 0);
  console.log(
    `${arm}: ${passed}/${rows.length} passed, prompt tokens ${tokens} (${Math.round(tokens / Math.max(rows.length, 1))}/case), lookups ${lookups}`,
  );
}
console.log(
  `tools listed: eager ${JSON.stringify(functions.eager).length} B, deferred ${JSON.stringify(functions.deferred).length} B; cases ${cases.length}; model ${model}`,
);
