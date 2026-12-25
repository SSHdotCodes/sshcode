// Hermes 1.1 after it was killed in the middle of a turn, as in a power cut: it refuses every
// prompt until the lost turns are discarded. Words recorded from the real program.
import * as NodeReadline from "node:readline";

const sessionId = "hermes-lost-turn";
const lost = new Set(["a39d3d9c", "b17e0c42"]);
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const say = (text, more) => {
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...more };
  send({ method: "session/update", params: { sessionId, update } });
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    const discard = /^\/discard (\w+)$/.exec(params.prompt[0].text)?.[1];
    if (discard === undefined && lost.size > 0) {
      const commands = [...lost].map((turn) => `\`/discard ${turn}\``).join(" and ");
      const details =
        "unknown_execution: do not resend accepted input; a turn in this session was lost when the " +
        "gateway restarted and its outcome is unknown (nothing was submitted). Send " +
        `${commands} here (or \`hermes sessions discard ${sessionId}\` in a terminal), then continue.`;
      send({ id, error: { code: -32603, message: "Internal error", data: { details } } });
      continue;
    }
    if (lost.delete(discard)) say("Discarded the lost turn. Queued messages can continue.");
    else say("Here I am.", { messageId: "0d1" });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
