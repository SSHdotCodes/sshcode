// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// Qwen Code 0.32.0: `/goal` is answered at once. Qwen then works on the goal in turns of its own,
// one right after the other, and tells its state with empty reply chunks. The goal here ends as the
// command line says: "complete", "blocked", or "active" for a second turn that runs until Stop. With
// "gone" Qwen itself ends in the second turn.
// Shapes and order recorded from the real program.
import * as NodeReadline from "node:readline";

const sessionId = "qwen-goal";
const end = process.argv[2];
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const say = (text, _meta) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, _meta },
    },
  });
let goalSet = false;
let turnCount = 0;
const goal = (status, activity, kind, lastReason) =>
  say("", {
    goalState: {
      v: 2,
      goal: {
        goalId: "goal",
        revision: 1,
        objective: "Make the tests pass",
        status,
        turnCount,
        activeTimeMs: turnCount * 1500,
        tokensUsed: turnCount * 1020,
        tokenBudget: 30_000_000,
        ...(lastReason === undefined ? {} : { lastReason }),
      },
      activity,
    },
    ...(kind === undefined ? {} : { goalStatus: { kind, condition: "Make the tests pass" } }),
  });
const turn = (edge, reason) =>
  send({
    method: `_qwencode/${edge}_turn`,
    params: { sessionId, source: "goal", turnId: `turn-${turnCount}`, reason },
  });

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt" && goalSet) {
    goal(end, "idle");
    send({ id, result: { stopReason: "end_turn" } });
  } else if (method === "session/prompt") {
    goalSet = true;
    goal("active", "idle", "set");
    goal("active", "running");
    turn("start");
    send({ id, result: { stopReason: "end_turn" } });
    say("Round 1.");
    turnCount = 1;
    goal("active", "idle", "checking");
    goal("active", "running");
    turn("end", "end_turn");
    turn("start");
    say("Round 2.");
    if (end === "gone") process.exit(1);
    if (end === "active") continue;
    turnCount = 2;
    goal("active", "verifying", "checking");
    goal(end, "idle", end, "The tests need a key. Add it and run /goal resume.");
    turn("end", "end_turn");
  } else if (method === "session/cancel") {
    turnCount = 2;
    say(" Stopping.");
    goal("paused", "idle", "paused", "Interrupted by the user. Run /goal resume to continue.");
    turn("end", "cancelled");
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
