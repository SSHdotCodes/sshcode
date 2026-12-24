// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Copilot answers the prompt, then wakes itself once its background agent is done.
import * as NodeReadline from "node:readline";

const sessionId = "copilot-background";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const event = (type) =>
  send({ method: "github.com/copilot/sessionEvent", params: { sessionId, type } });
const say = (text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    event("assistant.turn_start");
    say("Started a background agent.");
    event("assistant.idle");
    send({ id, result: { stopReason: "end_turn" } });
    event("assistant.turn_start");
    say("The background agent is done.");
    event("assistant.idle");
  } else if (id !== undefined) send({ id, result: {} });
}
