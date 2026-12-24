#!/usr/bin/env node
// Stand-in for the Claude CLI in the streaming load tests: answers the Agent SDK's stream-json
// control requests, then streams invented work. Frame shapes follow the recorded fixture
// `testkit/fixtures/command_output_streaming/claude_transcript.ndjson`.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

import { parseFeedDirective, runFeed } from "./streaming-feed.mjs";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("2.1.282 (Claude Code)");
  process.exit(0);
}
const argument = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const sessionId = argument("--session-id") ?? argument("--resume") ?? NodeCrypto.randomUUID();
const model = argument("--model") ?? "claude-sonnet-4-6";

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const frame = (fields) => send({ ...fields, session_id: sessionId, uuid: NodeCrypto.randomUUID() });
const usage = (outputTokens) => ({
  input_tokens: 3,
  cache_creation_input_tokens: 13_590,
  cache_read_input_tokens: 121_265,
  output_tokens: outputTokens,
  service_tier: "standard",
});

let stopTurn;

const runTurn = (prompt, promptUuid) => {
  const cfg = parseFeedDirective(prompt);
  const echo = promptUuid === undefined ? {} : { user_message_uuid: promptUuid };
  const lifecycle = (state) => {
    if (promptUuid !== undefined)
      frame({ type: "command_lifecycle", command_uuid: promptUuid, state });
  };
  const stream = (event, extra = {}) =>
    frame({ type: "stream_event", event, parent_tool_use_id: null, ...extra });
  let messageCount = 0;
  let toolCount = 0;
  let outputTokens = 0;
  let lastText = "";
  /** The open message: its id, its next block index and the block now streaming. */
  let message;

  const openMessage = () => {
    if (message !== undefined) return;
    messageCount += 1;
    message = { id: `msg_load_${cfg.agent}_${messageCount}`, blocks: 0, block: undefined };
    stream(
      {
        type: "message_start",
        message: {
          model,
          id: message.id,
          type: "message",
          role: "assistant",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usage(1),
        },
      },
      { ttft_ms: 900, ...echo },
    );
  };
  const snapshot = (content) =>
    frame({
      type: "assistant",
      message: {
        model,
        id: message.id,
        type: "message",
        role: "assistant",
        content: [content],
        stop_reason: null,
        stop_sequence: null,
        usage: usage(1),
      },
      parent_tool_use_id: null,
    });
  const closeBlock = () => {
    const block = message?.block;
    if (block === undefined) return;
    message.block = undefined;
    if (block.type === "text") lastText = block.text;
    snapshot(
      block.type === "text"
        ? { type: "text", text: block.text }
        : { type: "thinking", thinking: block.text, signature: "load" },
    );
    stream({ type: "content_block_stop", index: block.index });
  };
  const writeText = (type, delta) => {
    openMessage();
    if (message.block !== undefined && message.block.type !== type) closeBlock();
    if (message.block === undefined) {
      message.block = { type, index: message.blocks, text: "" };
      message.blocks += 1;
      stream({
        type: "content_block_start",
        index: message.block.index,
        content_block:
          type === "text"
            ? { type: "text", text: "" }
            : { type: "thinking", thinking: "", signature: "" },
      });
    }
    message.block.text += delta;
    outputTokens += 1;
    stream({
      type: "content_block_delta",
      index: message.block.index,
      delta:
        type === "text"
          ? { type: "text_delta", text: delta }
          : { type: "thinking_delta", thinking: delta, estimated_tokens: null },
    });
  };
  const closeMessage = (stopReason) => {
    if (message === undefined) return;
    closeBlock();
    stream({
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: usage(outputTokens),
    });
    stream({ type: "message_stop" });
    message = undefined;
  };

  lifecycle("queued");
  frame({
    type: "system",
    subtype: "init",
    agents: [],
    apiKeySource: "none",
    claude_code_version: "2.1.282",
    cwd: process.cwd(),
    tools: [],
    mcp_servers: [],
    model,
    permissionMode: "bypassPermissions",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
  });
  lifecycle("started");
  frame({ type: "system", subtype: "status", status: "requesting" });

  stopTurn = runFeed(
    cfg,
    (step) => {
      switch (step.kind) {
        case "text":
          return writeText("text", step.delta);
        case "thought":
          return writeText("thinking", step.delta);
        case "tool-start": {
          openMessage();
          closeBlock();
          toolCount += 1;
          const index = message.blocks;
          const tool = { type: "tool_use", id: `toolu_${step.id}`, name: "Bash" };
          const input = { command: step.command };
          stream({ type: "content_block_start", index, content_block: { ...tool, input: {} } });
          stream({
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
          });
          snapshot({ ...tool, input });
          stream({ type: "content_block_stop", index });
          return closeMessage("tool_use");
        }
        case "tool-output":
          return;
        case "tool-end":
          return frame({
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  tool_use_id: `toolu_${step.id}`,
                  type: "tool_result",
                  content: step.output,
                  is_error: false,
                },
              ],
            },
            parent_tool_use_id: null,
            tool_use_result: {
              stdout: step.output,
              stderr: "",
              interrupted: false,
              isImage: false,
            },
          });
      }
    },
    (reason) => {
      stopTurn = undefined;
      writeText("text", `[done agent=${cfg.agent}]`);
      closeMessage("end_turn");
      frame({
        type: "result",
        subtype: reason === "stopped" ? "error_during_execution" : "success",
        is_error: reason === "stopped",
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: toolCount + 1,
        ...(reason === "stopped" ? { errors: [] } : { result: lastText }),
        stop_reason: "end_turn",
        total_cost_usd: 0,
        usage: usage(outputTokens),
        modelUsage: {},
        permission_denials: [],
        ...echo,
      });
      lifecycle("completed");
    },
  );
};

const controlAnswers = {
  initialize: () => ({
    commands: [],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [],
    account: {},
  }),
  mcp_status: () => ({ mcpServers: [] }),
  mcp_set_servers: () => ({ added: [], removed: [], errors: {} }),
};

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    if (message.request.subtype === "interrupt") stopTurn?.();
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response: controlAnswers[message.request.subtype]?.() ?? {},
      },
    });
  } else if (message.type === "user") {
    const content = message.message.content;
    const text =
      typeof content === "string"
        ? content
        : content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    runTurn(text, message.uuid);
  }
}
process.exit(0);
