// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** An ACP agent: Copilot, Qwen, Kimi, Hermes, MiniMax, Vibe, Devin, Kiro, Grok and Antigravity. */
import * as NodeReadline from "node:readline";
import { playTurn, unique, waitForSummary } from "./moments.mjs";

let sessionId = `session-${unique}`;
const write = (text) => new Promise((resolve) => process.stdout.write(text, () => resolve()));
const send = (body) => write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });

const models = {
  currentModelId: "default",
  availableModels: [{ modelId: "default", name: "Default" }],
};
/** Antigravity lists its models as a setting of the session. */
const setting = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "gemini-3.8-flash-medium",
  options: [{ value: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash" }],
};
const session = process.env.WORST_MODEL_SETTING ? { configOptions: [setting] } : { models };
const waiting = new Map();
let asked = 0;
let stop;
let turns = 0;

const errors = {
  "signed-out": { code: -32000, message: "Authentication required" },
  offline: { code: -32603, message: "Internal error: Connection error." },
  "disk-full": {
    code: -32603,
    message: "Internal error",
    data: { details: "ENOSPC: no space left on device, write" },
  },
};

function prompt(id, text) {
  const turn = ++turns;
  if (text.trim() === "/compact") {
    const base = { sessionUpdate: "compaction_update", compactionId: "compact-" + turn };
    void update({ ...base, status: "in_progress" });
    return waitForSummary().then(async () => {
      await update({ ...base, status: "completed", summary: [{ type: "text", text: "Checked." }] });
      await send({ id, result: { stopReason: "end_turn" } });
    });
  }
  let calls = 0;
  const command = async (title, status, rawOutput) => {
    const toolCallId = `call-${unique}-${turn}-${++calls}`;
    await update({
      sessionUpdate: "tool_call",
      toolCallId,
      kind: "execute",
      title,
      status: "in_progress",
      rawInput: { command: title },
    });
    if (status === "completed")
      await update({ sessionUpdate: "tool_call_update", toolCallId, status, rawOutput });
    else if (process.env.WORST_MODEL_SETTING && text.includes("MOMENT:cut-off")) {
      // Antigravity can keep a local command running after the prompt has failed.
      void waitForSummary("command").then(() =>
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          rawOutput: "Built.",
        }),
      );
    }
  };
  void update({
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "compact", description: "Summarize this chat" }],
  });
  return playTurn(text, {
    session: sessionId,
    say: (words) =>
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } }),
    command: (title) => command(title, "in_progress"),
    output: (output) => command("cat big.txt", "completed", output),
    ask: () => {
      const request = `ask-${++asked}`;
      void send({
        id: request,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: `call-${unique}-${turn}-${++calls}`,
            kind: "execute",
            title: "rm -rf build",
            status: "pending",
            rawInput: { command: "rm -rf build" },
          },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return new Promise((resolve) => waiting.set(request, resolve));
    },
    raw: write,
    fail: (kind) => send({ id, error: errors[kind] }),
    end: () => send({ id, result: { stopReason: "end_turn" } }),
    stopped: new Promise((resolve) => {
      stop = () => {
        void send({ id, result: { stopReason: "cancelled" } });
        resolve();
      };
    }),
  });
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) waiting.get(id)?.(result);
  else if (method === "initialize")
    void send({
      id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] },
    });
  else if (method === "session/new") void send({ id, result: { sessionId, ...session } });
  else if (method === "session/load" || method === "session/resume") {
    sessionId = params.sessionId;
    void send({ id, result: session });
  } else if (method === "session/prompt")
    void prompt(id, params.prompt.map((block) => block.text ?? "").join("\n"));
  else if (method === "session/cancel") stop?.();
  else if (method === "session/set_config_option")
    void send({ id, result: { configOptions: [setting] } });
  else if (id !== undefined) void send({ id, result: {} });
}
