// MiniMax Code 0.9 in plan mode: it asks whether to carry out its plan, and sends the plan itself
// only to a client that says it shows plans. The plan is gone again once answered. Shapes recorded
// from the real program.
import * as NodeReadline from "node:readline";

const sessionId = "minimax-plan";
const planId = "ask_1";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const modes = {
  currentModeId: "default",
  availableModes: ["default", "plan"].map((id) => ({ id, name: id })),
};
let showsPlans = false;
let prompt;

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") {
    showsPlans = Boolean(params.clientCapabilities.plan);
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === "session/new") send({ id, result: { sessionId, modes } });
  else if (method === "session/prompt") {
    prompt = id;
    send({
      id: "review",
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId,
        message: "Review implementation plan",
        requestedSchema: {
          type: "object",
          properties: {
            "plan-review": {
              type: "string",
              title: "Approve this plan and start implementation?",
              oneOf: [{ const: "approve", title: "Approve" }],
            },
          },
        },
      },
    });
    if (showsPlans)
      update({
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId, content: "# Plan\n\n1. Write a.txt" },
      });
  } else if (id === "review") {
    if (showsPlans) update({ sessionUpdate: "plan_removed", planId });
    update({
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_1",
      content: { type: "text", text: `Answer: ${JSON.stringify(result.content)}` },
    });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
