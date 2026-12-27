// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Qwen Code 0.31.1: a command and a subagent run on after the reply. Qwen reports their end, then
// answers it in a turn of its own. The subagent is started through `tool_call`, and its answer is
// only in the file named at launch (on the command line here). Shapes recorded from the real program.
import * as NodeReadline from "node:readline";

const sessionId = "qwen-background";
const [, , answerFile, end] = process.argv;
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (text, _meta) =>
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    ...(_meta === undefined ? {} : { _meta: { qwenDiscreteMessage: true, ..._meta } }),
  });
const tool = (toolCallId, toolName, kind, rawInput, text, rawOutput) => {
  const _meta = { toolName, provenance: "builtin" };
  const call = { toolCallId, kind, title: toolName, _meta };
  update({
    sessionUpdate: "tool_call",
    ...call,
    ...(toolName === "agent"
      ? { title: "ToolCall", _meta: { ..._meta, toolName: "tool_call", phase: "preparing" } }
      : {}),
    status: "pending",
    rawInput: {},
  });
  update({ sessionUpdate: "tool_call_update", ...call, status: "in_progress", rawInput });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId,
    _meta,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
    ...(rawOutput === undefined ? {} : { rawOutput }),
  });
};
const shell = { taskId: "bg_1", status: "completed", kind: "shell", toolUseId: "call_shell" };
const agent = { taskId: "agent_1", status: "completed", kind: "agent", toolUseId: "call_agent" };
let waiting = false;

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    if (waiting) {
      say("Background work completed.", {
        source: "background_task_completed",
        backgroundTask: shell,
      });
      say("The build passed.");
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    const command = "pnpm build";
    tool(
      "call_shell",
      "run_shell_command",
      "execute",
      { command, is_background: true },
      "Background shell started.\nid: bg_1\npid: 1",
    );
    if (answerFile === "two-chats") {
      waiting = true;
      say("Building.");
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    tool(
      "call_agent",
      "agent",
      "other",
      { description: "look", prompt: "Look around.", subagent_type: "general-purpose" },
      `Background agent launched successfully.\ntask_id: agent_1\noutput_file: ${answerFile} (for review after the completion notification, not for polling)`,
      { type: "task_execution", executionMode: "background", status: "background" },
    );
    say("Both are running.");
    send({ id, result: { stopReason: "end_turn" } });
    for (const backgroundTask of [shell, agent])
      say("Background work completed.", { source: "background_task_completed", backgroundTask });
    send({
      id: "own-turn",
      method: "_qwencode/start_turn",
      params: { sessionId, source: "background_notification", turnId: "own", taskId: "bg_1" },
    });
  } else if (method === undefined && id === "own-turn") {
    say("Background work completed.", { source: "background_notification", backgroundTask: shell });
    if (end === "fails") say("[notification error] 500 The server had an error");
    else
      say("The build passed.", {
        source: "background_notification_response",
        backgroundTask: shell,
      });
    say("", { source: "background_notification_response", backgroundTask: shell });
    send({
      method: "_qwencode/end_turn",
      params: { sessionId, source: "background_notification", reason: "end_turn", turnId: "own" },
    });
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
