// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Copilot reports a model for a new session, and still picks its own at the first prompt unless
// the client chose one.
import * as NodeReadline from "node:readline";

const sessionId = "copilot-model";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
let model = "claude-sonnet-5.5";
let chosen = false;
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: ["claude-sonnet-5.5", "gpt-5.6-luna"].map((value) => ({ value, name: value })),
  },
];
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const event = (type) =>
  send({ method: "github.com/copilot/sessionEvent", params: { sessionId, type } });

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new")
    send({ id, result: { sessionId, configOptions: configOptions() } });
  else if (method === "session/set_config_option") {
    model = params.value;
    chosen = true;
    send({ id, result: { configOptions: configOptions() } });
  } else if (method === "session/prompt") {
    event("assistant.turn_start");
    if (!chosen) {
      model = "gpt-5.6-luna";
      update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
    }
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `This is ${model}.` },
    });
    event("assistant.idle");
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) send({ id, result: {} });
}
