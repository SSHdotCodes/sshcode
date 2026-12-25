// Kimi Code 2.11, MiniMax Code 0.8 or Mistral Vibe 3.2 (named on the command line) starting
// subagents of its own: one it waits for, one that fails and one in the background, the only kind
// Vibe has. Recorded from the real programs.
import * as NodeReadline from "node:readline";

const agent = process.argv[2];
const sessionId = "subagent-calls";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const content = (text) => [{ type: "content", content: { type: "text", text } }];

const kimi = (id, input, launch, output) => {
  const call = { sessionUpdate: "tool_call_update", toolCallId: `0:${id}` };
  const written = JSON.stringify(input);
  const start = { ...call, sessionUpdate: "tool_call", title: "Agent", kind: "other" };
  update({ ...start, status: "pending", content: content(written.slice(0, 20)) });
  update({ ...call, title: "Agent", status: "pending", content: content(written) });
  update({
    ...call,
    title: `${launch} explore agent: ${input.description}`,
    kind: "other",
    status: "in_progress",
    rawInput: input,
    content: content(written),
  });
  if (output !== undefined)
    update({ ...call, ...output, content: content(output.rawOutput), rawOutput: output.rawOutput });
};

const miniMax = (id, input, status, text, details) => {
  const call = { sessionUpdate: "tool_call_update", toolCallId: id };
  update({ ...call, sessionUpdate: "tool_call", title: "task", name: "task", kind: "other" });
  update(call);
  update({ ...call, status: "in_progress", rawInput: input });
  const rawOutput = { content: [{ type: "text", text }], details };
  update({ ...call, status, rawInput: input, rawOutput });
};

const work = {
  "mistral-vibe": () => {
    const toolCallId = "effect-1";
    const rawInput = { task: "Count.", agent: "explore" };
    const call = { toolCallId, title: "Starting counter", kind: "think", rawInput };
    const _meta = { tool_name: "agents.spawn", effect_kind: "subagent", ...rawInput };
    update({ sessionUpdate: "tool_call", ...call, status: "in_progress", _meta });
    update({
      sessionUpdate: "tool_call_update",
      ...call,
      status: "completed",
      content: content("Started counter"),
      _meta: { ..._meta, child_session_id: "child-1" },
    });
  },
  kimi: () => {
    const input = (description) => ({ prompt: "Count.", description, subagent_type: "explore" });
    const head = (status) =>
      `agent_id: agent-0\nactual_subagent_type: explore\nstatus: ${status}\nstop_reason: ${status}\n\n`;
    kimi("call_1", input("count things"), "Launching", {
      status: "completed",
      rawOutput: `${head("completed")}[summary]\nThere are 42.\n\nresume_hint: Continue with Agent(resume="agent-0", prompt="...").`,
    });
    kimi("call_2", { ...input("later"), run_in_background: true }, "Launching background");
    kimi("call_3", input("break"), "Launching", {
      status: "failed",
      rawOutput: `${head("failed")}subagent error: The model is gone.\n\n(no partial output)\n`,
    });
  },
  "minimax-code": () => {
    const input = (description, more) => ({
      prompt: "Count.",
      description,
      agent_name: "explore",
      ...more,
    });
    miniMax(
      "call_1",
      input("count things", { run_in_background: false }),
      "completed",
      '<task_result session_id="mvs_1">\nThere are 42.\n</task_result>',
      { agent_name: "explore", status: "succeeded", final_text: "There are 42." },
    );
    miniMax(
      "call_2",
      input("later"),
      "completed",
      '<task_background task_id="bg_1">\nStarted background task bg_1.\n</task_background>',
      { agent_name: "explore", status: "started", task_id: "bg_1" },
    );
    miniMax("call_3", input("break"), "failed", "<task_error>The model is gone.</task_error>", {
      agent_name: "explore",
      status: "failed",
      is_error: true,
    });
  },
}[agent];

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") {
    const models = [{ modelId: "default", name: "Default" }];
    send({
      id,
      result: { sessionId, models: { currentModelId: "default", availableModels: models } },
    });
  } else if (method === "session/prompt") {
    work();
    send({ id, result: { stopReason: "end_turn" } });
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
