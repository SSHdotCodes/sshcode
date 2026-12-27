// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Mistral Vibe 3.2: a prompt it scheduled runs after the reply, in a turn of its own that nothing
// announces. Its permission request names only the call. Every step sends counts, sometimes the
// same ones as before, and the end of the turn repeats the last ones at once. Shapes recorded from
// the real program. The turn starts when the file named on the command line appears.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const [, , signal, end, when] = process.argv;
const sessionId = "vibe-own-turn";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (messageId, text) =>
  update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const usage = (steps, used) =>
  update({ sessionUpdate: "usage_update", used, size: 160000, _meta: { steps } });
const finish = () => {
  // The model gives no answer at first, and each retry repeats the counts.
  for (let retry = 0; retry < 2; retry += 1) {
    send({
      method: "_session/retrying",
      params: { sessionId, category: "server_error", detail: "HTTP 500" },
    });
    usage(2, 2040);
  }
  if (end === "fails") {
    usage(2, 2040);
    return;
  }
  say("assistant-2", "The build passed.");
  usage(3, 2040);
  usage(3, 3060);
  usage(3, 3060);
};
const call = { toolCallId: "effect-1", kind: "execute" };

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    say("assistant-1", "Scheduled.");
    usage(1, 1020);
    usage(1, 1020);
    send({ id, result: { stopReason: "end_turn" } });
    const waiting = setInterval(() => {
      if (!NodeFS.existsSync(signal)) return;
      clearInterval(waiting);
      if (when === "on its first call") return finish();
      const rawInput = { command: "pnpm build" };
      const title = "bash: pnpm build";
      update({ sessionUpdate: "tool_call", ...call, title, status: "in_progress", rawInput });
      usage(2, 2040);
      send({
        id: "permission",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: call.toolCallId },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    }, 20);
  } else if (id === "permission") {
    const allowed = result.outcome.optionId === "allow_once";
    update({
      sessionUpdate: "tool_call_update",
      ...call,
      status: allowed ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
    });
    usage(2, 2040);
    finish();
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
