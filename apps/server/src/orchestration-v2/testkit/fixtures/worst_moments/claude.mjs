// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** Claude Code as the Agent SDK runs it: stream-json both ways. Shapes recorded in `simple`. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { playTurn, waitForSummary } from "./moments.mjs";

const version = "2.1.300";
if (process.argv.includes("--version")) {
  await new Promise((resolve) => process.stdout.write(`${version} (Claude Code)\n`, resolve));
  process.exit(0);
}

/** The SDK writes `--resume=<id>`. */
const option = (name) =>
  process.argv.find((argument) => argument.startsWith(`${name}=`))?.slice(name.length + 1);
const session_id = option("--resume") ?? option("--session-id") ?? NodeCrypto.randomUUID();
const model = "claude-sonnet-5-6";
const write = (text) => new Promise((resolve) => process.stdout.write(text, () => resolve()));
const send = (body) =>
  write(`${JSON.stringify({ ...body, session_id, uuid: NodeCrypto.randomUUID() })}\n`);
const usage = {
  input_tokens: 3,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1,
  service_tier: "standard",
};
const waiting = new Map();
let asked = 0;
let count = 0;
let stop;
let said = "";

const assistant = (content, more = {}, name = model) =>
  send({
    type: "assistant",
    message: {
      model: name,
      id: `msg_${process.pid}_${++count}`,
      type: "message",
      role: "assistant",
      content: [content],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
    parent_tool_use_id: null,
    ...more,
  });
const result = (more) =>
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    duration_ms: 10,
    duration_api_ms: 10,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage,
    modelUsage: {},
    permission_denials: [],
    ...more,
  });

const errors = {
  "signed-out": async () => {
    const text =
      'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}';
    await assistant({ type: "text", text }, { error: "authentication_failed" }, "<synthetic>");
    await result({ is_error: true, api_error_status: 401, result: text });
  },
  offline: async () => {
    const text = "API Error: Unable to connect to API (ENOTFOUND)";
    await assistant(
      { type: "text", text },
      { error: "server_error", is_api_error_message: true },
      "<synthetic>",
    );
    await result({ is_error: true, terminal_reason: "api_error", result: text });
  },
  "disk-full": () =>
    result({
      subtype: "error_during_execution",
      is_error: true,
      result: undefined,
      errors: ["ENOSPC: no space left on device, write"],
    }),
};

function run(text) {
  // On a restart the adapter looks for the local conversation before resuming.
  if (process.env.WORST_RESTART_HOME && /MOMENT:(?:worker|leader)/u.test(text)) {
    const project = NodePath.join(process.env.WORST_RESTART_HOME, ".claude", "projects", "fixture");
    NodeFS.mkdirSync(project, { recursive: true });
    const row = {
      type: "user",
      uuid: NodeCrypto.randomUUID(),
      sessionId: session_id,
      parentUuid: null,
      message: { role: "user", content: text },
    };
    NodeFS.appendFileSync(
      NodePath.join(project, session_id + ".jsonl"),
      JSON.stringify(row) + "\n",
    );
  }
  void send({
    type: "system",
    subtype: "init",
    agents: [],
    apiKeySource: "none",
    claude_code_version: version,
    cwd: process.cwd(),
    tools: ["Bash"],
    mcp_servers: [],
    model,
    permissionMode: "bypassPermissions",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
  });
  if (text.trim() === "/compact") {
    void send({ type: "system", subtype: "status", status: "compacting" });
    return waitForSummary().then(async () => {
      await send({ type: "system", subtype: "status", status: null, compact_result: "success" });
      await send({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 5000, post_tokens: 500 },
      });
      await result({ num_turns: 0, stop_reason: null });
    });
  }
  const tool = async () => {
    const id = `toolu_${process.pid}_${++count}`;
    await assistant({ type: "tool_use", id, name: "Bash", input: { command: "pnpm build" } });
    return id;
  };
  return playTurn(text, {
    session: session_id,
    say: (words) => {
      said = words;
      return assistant({ type: "text", text: words });
    },
    command: tool,
    output: async (output) => {
      const tool_use_id = await tool();
      await send({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id, content: output, is_error: false }],
        },
        parent_tool_use_id: null,
        tool_use_result: { stdout: output, stderr: "", interrupted: false },
      });
    },
    ask: async () => {
      const request_id = `ask-${++asked}`;
      const tool_use_id = await tool();
      await send({
        type: "control_request",
        request_id,
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "pnpm build" },
          tool_use_id,
        },
      });
      return new Promise((resolve) => waiting.set(request_id, resolve));
    },
    raw: write,
    fail: (kind) => errors[kind](),
    end: () => result({ result: said }),
    stopped: new Promise((resolve) => {
      stop = () => {
        void result({
          subtype: "error_during_execution",
          is_error: true,
          result: undefined,
          errors: ["Request was aborted."],
        });
        resolve();
      };
    }),
  });
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { type, request_id, request, response, message } = JSON.parse(line);
  if (type === "control_response") waiting.get(response.request_id)?.(response.response);
  else if (type === "control_request") {
    const answer = (more) =>
      void write(
        `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response: more } })}\n`,
      );
    if (request.subtype === "initialize")
      answer({
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: ["default"],
        models: [{ value: model, displayName: "Sonnet", description: "" }],
        account: {},
      });
    else if (request.subtype === "mcp_set_servers") answer({ added: [], removed: [], errors: {} });
    else if (request.subtype === "mcp_status") answer({ mcpServers: [] });
    else {
      answer({});
      if (request.subtype === "interrupt") stop?.();
    }
  } else if (type === "user") {
    const { content } = message;
    void run(
      typeof content === "string" ? content : content.map((block) => block.text ?? "").join("\n"),
    );
  }
}
