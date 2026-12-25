// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Hermes 1.1 starting subagents of its own, which always run in the background. It answers their end
// in a turn of its own, after the prompt, and never says when that turn is over: usage and title come
// before the text. Shapes recorded from the real program. The turn starts once the file named on the
// command line appears.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const signal = process.argv[2];
const sessionId = "hermes-own-turn";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const text = (value) => ({ type: "text", text: value });
const say = (messageId, value) =>
  update({ sessionUpdate: "agent_message_chunk", messageId, content: text(value) });
const usage = () => update({ sessionUpdate: "usage_update", used: 1020, size: 200000 });
const delegate = (toolCallId, title, start, status, end) => {
  const call = (value) => ({
    toolCallId,
    kind: "execute",
    content: [{ type: "content", content: text(value) }],
  });
  update({ sessionUpdate: "tool_call", ...call(start), title, locations: [] });
  update({ sessionUpdate: "tool_call_update", ...call(end), status });
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    delegate(
      "call_1",
      "delegate_task: 2 tasks: Count. | Sort.",
      "Delegating 2 tasks\n\n1. Count.\n2. Sort.",
      "completed",
      JSON.stringify({
        status: "dispatched",
        mode: "background",
        count: 2,
        delegation_id: "deleg_1",
        goals: ["Count.", "Sort."],
        subagent_ids: ["sa-0-1", "sa-1-1"],
      }),
    );
    delegate(
      "call_2",
      "delegate_task: Break.",
      "Delegating task:\nBreak.",
      "failed",
      "Delegation failed: No model.",
    );
    say("0d1", "They run.");
    usage();
    send({ id, result: { stopReason: "end_turn" } });
    const waiting = setInterval(() => {
      if (!NodeFS.existsSync(signal)) return;
      clearInterval(waiting);
      usage();
      update({ sessionUpdate: "session_info_update", title: "Counting" });
      say("0d2", "There are 42.");
    }, 20);
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
