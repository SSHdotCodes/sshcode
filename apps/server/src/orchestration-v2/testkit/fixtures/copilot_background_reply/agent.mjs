// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Copilot answers the prompt, then wakes itself once its background agent is done.
// With the argument "asks", the woken Copilot needs a permission before it replies. With
// "asks-first" the permission is all it sends, and with "form" it asks a question instead.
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

const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const push = { toolCallId: "push", title: "git push", kind: "execute", status: "pending" };

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    event("assistant.turn_start");
    say("Started a background agent.");
    event("assistant.idle");
    send({ id, result: { stopReason: "end_turn" } });
    event("assistant.turn_start");
    if (process.argv.includes("form")) {
      const requestedSchema = {
        type: "object",
        properties: { answer: { type: "string", title: "Which branch?" } },
        required: ["answer"],
      };
      const message = "Which branch?";
      send({
        id: "ask",
        method: "elicitation/create",
        params: { sessionId, mode: "form", message, requestedSchema },
      });
      continue;
    }
    const asks = process.argv.includes("asks");
    if (asks || process.argv.includes("asks-first")) {
      if (asks) update({ sessionUpdate: "tool_call", ...push });
      const options = ["allow_once", "reject_once"].map((kind) => ({
        optionId: kind,
        name: kind,
        kind,
      }));
      send({
        id: "ask",
        method: "session/request_permission",
        params: { sessionId, toolCall: push, options },
      });
      continue;
    }
    say("The background agent is done.");
    event("assistant.idle");
  } else if (id === "ask") {
    update({ sessionUpdate: "tool_call_update", toolCallId: "push", status: "completed" });
    say(`The answer was ${result?.outcome?.optionId ?? result?.content?.answer ?? "refused"}.`);
    event("assistant.idle");
  } else if (id !== undefined) send({ id, result: {} });
}
