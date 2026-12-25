// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Kimi Code 2.11: a background command ends after the reply, and Kimi answers that in a turn of its
// own. It announces only the end, with `usage_update`, and refuses prompts until then. Shapes
// recorded from the real program. The turn stays quiet until it refused two prompts, or until the
// file named on the command line appears.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const signal = process.argv[2];
const sessionId = "kimi-own-turn";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (messageId, text) =>
  update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const usage = () => update({ sessionUpdate: "usage_update", used: 1020, size: 200000 });
let refusals = 0;
let ownTurn = false;
const endOwnTurn = () => {
  say("msg_1_1", "The build passed.");
  usage();
  ownTurn = false;
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt" && ownTurn) {
    send({
      id,
      error: {
        code: -32600,
        message: "another turn is already in progress",
        data: { code: "turn.agent_busy" },
      },
    });
    if (++refusals === 2) endOwnTurn();
  } else if (method === "session/prompt" && refusals > 0) {
    say("msg_2_1", "Here is the answer.");
    send({ id, result: { stopReason: "end_turn" } });
    usage();
  } else if (method === "session/prompt") {
    const rawInput = { command: "pnpm build", run_in_background: true, description: "build" };
    const call = { toolCallId: "0:call_build", kind: "execute" };
    update({ sessionUpdate: "tool_call", ...call, title: "Bash", status: "pending" });
    const title = "Starting background: pnpm build";
    update({ sessionUpdate: "tool_call_update", ...call, title, status: "in_progress", rawInput });
    say("msg_0_2", "The build runs.");
    send({ id, result: { stopReason: "end_turn" } });
    usage();
    ownTurn = true;
    if (signal !== undefined) {
      const waiting = setInterval(() => {
        if (!NodeFS.existsSync(signal)) return;
        clearInterval(waiting);
        endOwnTurn();
      }, 20);
    }
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
