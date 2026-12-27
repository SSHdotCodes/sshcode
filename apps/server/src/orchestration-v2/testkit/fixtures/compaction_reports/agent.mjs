// Kimi Code 2.11, Qwen Code 0.31 or Mistral Vibe 3.2 (named on the command line): how each writes
// about a compaction it starts by itself during a turn, and about one asked for. Kimi answers the
// request before it has compacted, and Qwen calls the command /compress. A second word makes Qwen
// refuse, as it does in a short chat. Recorded from the real programs.
import * as NodeReadline from "node:readline";

const agent = process.argv[2];
const sessionId = "compaction-reports";
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const text = (value) => ({ content: { type: "text", text: value } });
const own = (value, meta) =>
  update({
    sessionUpdate: "agent_message_chunk",
    ...text(value),
    ...(meta === undefined ? {} : { _meta: meta }),
  });
const reply = (messageId, value) =>
  update({ sessionUpdate: "agent_message_chunk", messageId, ...text(value) });
const command = agent === "qwen-code" ? "compress" : "compact";
const end = (id) => send({ id, result: { stopReason: "end_turn" } });

const byItself = {
  kimi: () => {
    own("Compacting conversation context…");
    own(
      "Compaction completed.\n- Messages compacted: 5\n- Tokens before: 190,020\n- Tokens after: 25,642",
    );
  },
  "qwen-code": () =>
    own(
      "IMPORTANT: This conversation approached the input token limit for qwen. A compressed context will be sent for future messages (compressed from: ~190020 to ~25642 tokens).",
    ),
  "mistral-vibe": () => {
    const checkpoint = {
      toolCallId: "checkpoint-compaction-1",
      kind: "think",
      _meta: { checkpoint_kind: "compaction" },
    };
    update({
      sessionUpdate: "tool_call",
      ...checkpoint,
      title: "Compacting context",
      status: "in_progress",
      rawInput: { trigger: "automatic", attempt: 1 },
    });
    update({
      sessionUpdate: "tool_call_update",
      ...checkpoint,
      title: "Context compacted",
      status: "completed",
      content: [{ type: "content", ...text("Context compacted") }],
    });
  },
}[agent];

const asked = {
  kimi: (id) => {
    own(
      "Context compaction started — it runs in the background and the compacted context applies once it finishes.",
    );
    end(id);
    setTimeout(() => {
      own(
        "Compaction completed.\n- Messages compacted: 3\n- Tokens before: 1,020\n- Tokens after: 251",
      );
    }, 200);
  },
  "qwen-code": (id) => {
    own("Compressing context...", {
      contextCompression: { phase: "progress" },
      source: "slash_command",
    });
    if (process.argv[3] !== undefined)
      return send({
        id,
        error: { code: -32603, message: "Compression was not beneficial for this history size." },
      });
    own("Context compressed (1020 -> 251).", {
      contextCompression: { phase: "done", originalTokenCount: 1020, newTokenCount: 251 },
      source: "slash_command",
    });
    end(id);
  },
  "mistral-vibe": (id) => {
    const call = { toolCallId: "fc7e21d2" };
    update({
      sessionUpdate: "tool_call",
      ...call,
      title: "Compacting conversation history...",
      kind: "other",
      status: "in_progress",
      content: [{ type: "content", ...text("Automatic context management, …") }],
    });
    update({
      sessionUpdate: "tool_call",
      toolCallId: "checkpoint-compaction-2",
      title: "Compacting context",
      kind: "think",
      status: "in_progress",
      rawInput: { trigger: "manual", attempt: 1 },
      _meta: { checkpoint_kind: "compaction" },
    });
    update({
      sessionUpdate: "tool_call_update",
      ...call,
      title: "Compacted conversation history",
      status: "completed",
      content: [{ type: "content", ...text("The user asked for a plan.") }],
    });
    end(id);
  },
}[agent];

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") {
    const models = [{ modelId: "default", name: "Default" }];
    send({
      id,
      result: { sessionId, models: { currentModelId: "default", availableModels: models } },
    });
    update({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: command, description: "Compact the context" }],
    });
  } else if (method === "session/prompt") {
    if (params.prompt.some((block) => block.text === `/${command}`)) asked(id);
    else {
      reply("msg_1", "Before.");
      if (agent !== "mistral-vibe")
        update({ sessionUpdate: "usage_update", used: 190020, size: 200000 });
      byItself();
      reply("msg_2", "After.");
      if (process.argv[3] === "usage-after")
        update({ sessionUpdate: "usage_update", used: 26400, size: 200000 });
      end(id);
    }
  } else if (method !== undefined && id !== undefined) send({ id, result: {} });
}
