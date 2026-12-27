// An ACP agent that sends the session updates named on the command line in its first turn, and
// then asks the question that comes with them, if any.
import * as NodeReadline from "node:readline";

const { updates, question, nextUpdates } = JSON.parse(process.argv[2]);
const sessionId = "own-tools";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const endTurn = () => send({ id: prompt, result: { stopReason: "end_turn" } });
let prompt;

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
    const frames = prompt === undefined ? updates : (nextUpdates ?? updates);
    prompt = id;
    for (const update of frames) send({ method: "session/update", params: { sessionId, update } });
    if (question === undefined) endTurn();
    else
      send({
        id: "question",
        method: "elicitation/create",
        params: { sessionId, mode: "form", ...question },
      });
  } else if (id === "question") endTurn();
  else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
