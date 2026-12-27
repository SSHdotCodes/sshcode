// Kimi Code 2.11 or Qwen Code 0.31 (named on the command line) in plan mode: it hands in its plan as
// a permission request in every mode, full access included, and carries it out once approved. A
// refused Kimi has left plan mode, a refused Qwen has not. Shapes recorded from the real programs.
import * as NodeReadline from "node:readline";

const kimi = process.argv[2] === "kimi";
const sessionId = "plan-review";
const plan = "# Plan\n\n1. Write a.txt";
const toolCallId = "call_plan";
const text = (value) => [{ type: "content", content: { type: "text", text: value } }];
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (value) =>
  update({
    sessionUpdate: "agent_message_chunk",
    messageId: `msg_${prompts}`,
    content: { type: "text", text: value },
  });
const modes = {
  currentModeId: "default",
  availableModes: ["plan", "default", "yolo"].map((id) => ({ id, name: id })),
};
const review = kimi
  ? {
      options: [
        { optionId: "plan_approve", name: "Approve", kind: "allow_once" },
        { optionId: "plan_revise", name: "Revise", kind: "reject_once" },
        { optionId: "plan_reject_and_exit", name: "Reject and Exit", kind: "reject_once" },
      ],
      toolCall: {
        toolCallId,
        title: "ExitPlanMode",
        content: [
          ...text(`Plan saved to: /home/me/.kimi-code/plans/storm.md\n\n${plan}`),
          ...text("Requesting approval to Presenting plan and exiting plan mode"),
        ],
      },
    }
  : {
      options: [
        { optionId: "proceed_always", name: "Yes, and auto-accept edits", kind: "allow_always" },
        { optionId: "proceed_once", name: "Yes, and manually approve edits", kind: "allow_once" },
        { optionId: "cancel", name: "No, keep planning (esc)", kind: "reject_once" },
      ],
      toolCall: {
        toolCallId,
        title: "Plan:",
        kind: "switch_mode",
        status: "pending",
        content: text(plan),
        rawInput: { plan },
        _meta: { toolName: "exit_plan_mode" },
      },
    };
let prompts = 0;
let prompt;

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId, modes } });
  else if (method === "session/set_mode") {
    modes.currentModeId = params.modeId;
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    prompts += 1;
    prompt = id;
    if (prompts === 2) {
      if (process.argv[3] === "reuse") {
        update({
          sessionUpdate: "tool_call",
          toolCallId,
          kind: "other",
          title: "Search",
          status: "pending",
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "failed",
          content: text("Search failed."),
        });
      }
      say(`Mode ${modes.currentModeId}.`);
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (modes.currentModeId !== "plan") {
      modes.currentModeId = "plan";
      update({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
    }
    update({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "ExitPlanMode",
      kind: "other",
      status: "pending",
    });
    send({ id: "review", method: "session/request_permission", params: { sessionId, ...review } });
  } else if (id === "review") {
    const { optionId } = result.outcome;
    const refused = optionId === (kimi ? "plan_reject_and_exit" : "cancel");
    if (refused && kimi) {
      modes.currentModeId = "default";
      update({ sessionUpdate: "current_mode_update", currentModeId: "default" });
    }
    update({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: refused ? "failed" : "completed",
      content: text(refused ? "Plan rejected by user." : "User approved."),
    });
    if (!refused) say(`Carrying it out after ${optionId}.`);
    send({ id: prompt, result: { stopReason: "end_turn" } });
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
