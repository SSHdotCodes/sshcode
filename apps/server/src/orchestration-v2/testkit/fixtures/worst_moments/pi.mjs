// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** Pi in RPC mode, and Step Code, which is made from it. Shapes recorded from Pi 1.0 (`simple`). */
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import { playTurn, unique, waitForSummary } from "./moments.mjs";

const write = (text) => new Promise((resolve) => process.stdout.write(text, () => resolve()));
const send = (body) => write(`${JSON.stringify(body)}\n`);
const usage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const model = {
  type: "chat",
  id: "fake-model",
  name: "Fake",
  api: "openai-completions",
  provider: "fake",
  reasoning: false,
  input: ["text"],
  contextWindow: 200000,
  maxTokens: 4096,
};
const entries = [
  { type: "model_change", id: "e0", parentId: null, provider: "fake", modelId: "fake-model" },
];
const addEntry = (message) => {
  const id = `e${entries.length}`;
  entries.push({ type: "message", id, parentId: entries.at(-1).id, message });
  if (recordSession) NodeFS.appendFileSync(sessionFile, JSON.stringify(entries.at(-1)) + "\n");
};
const errors = {
  "signed-out":
    '401 {"error":{"message":"Invalid API key provided","type":"invalid_request_error"}}',
  offline: "Connection error.",
  "disk-full": "ENOSPC: no space left on device, write",
};

const recordSession = process.env.WORST_RESTART_HOME;
const sessionArg = recordSession ? process.argv.indexOf("--session") : -1;
let sessionFile =
  sessionArg >= 0
    ? process.argv[sessionArg + 1]
    : `${recordSession ?? process.cwd()}/${unique}.jsonl`;
if (recordSession) {
  if (sessionArg >= 0) {
    const lines = NodeFS.readFileSync(sessionFile, "utf8").trim().split("\n");
    entries.push(...lines.slice(1).map((line) => JSON.parse(line)));
  } else {
    const header = { type: "session", id: unique, cwd: process.cwd(), version: 3 };
    NodeFS.writeFileSync(sessionFile, JSON.stringify(header) + "\n");
  }
}
const waiting = new Map();
let asked = 0;
let stop;
let calls = 0;
let streaming = false;

function run(text) {
  streaming = true;
  const asUser = { role: "user", content: [{ type: "text", text }] };
  void send({ type: "agent_start" });
  void send({ type: "turn_start" });
  void send({ type: "message_start", message: asUser });
  void send({ type: "message_end", message: asUser });
  addEntry(asUser);
  const assistant = (words, more) => ({
    role: "assistant",
    content: words === "" ? [] : [{ type: "text", text: words }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: 1767225600403,
    ...more,
  });
  const finish = async (last) => {
    await send({ type: "turn_end", message: last, toolResults: [] });
    await send({ type: "agent_end", messages: [last] });
    streaming = false;
    await send({ type: "agent_settled" });
  };
  let last = assistant("", { stopReason: "stop" });
  const start = async () => {
    const toolCallId = `call_${unique}_${++calls}`;
    const args = { command: "pnpm build" };
    await send({ type: "tool_execution_start", toolCallId, toolName: "bash", args });
    return toolCallId;
  };
  return playTurn(text, {
    session: sessionFile,
    say: async (words) => {
      const event = (assistantMessageEvent) =>
        send({ type: "message_update", usage, assistantMessageEvent });
      await send({ type: "message_start", message: assistant("", { stopReason: "pending" }) });
      await event({ type: "text_start", contentIndex: 0 });
      await event({ type: "text_delta", contentIndex: 0, delta: words });
      await event({ type: "text_end", contentIndex: 0, content: words });
      last = assistant(words, { stopReason: "stop" });
      await send({ type: "message_end", message: last });
      addEntry(last);
    },
    command: start,
    output: async (output) => {
      const toolCallId = await start();
      const result = { content: [{ type: "text", text: output }], details: {} };
      await send({
        type: "tool_execution_end",
        toolCallId,
        toolName: "bash",
        result,
        isError: false,
      });
    },
    ask: () => {
      const id = `ask-${unique}-${++asked}`;
      void send({
        type: "extension_ui_request",
        id,
        method: "confirm",
        title: "Run pnpm build?",
        message: "pnpm build",
      });
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    raw: write,
    fail: async (kind) => {
      const failed = assistant("", { stopReason: "error", errorMessage: errors[kind] });
      await send({ type: "message_start", message: failed });
      await send({ type: "message_end", message: failed });
      addEntry(failed);
      await finish(failed);
    },
    end: () => finish(last),
    stopped: new Promise((resolve) => {
      stop = () => {
        void finish(assistant("", { stopReason: "aborted" }));
        resolve();
      };
    }),
  });
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const record = JSON.parse(line);
  const { id, type: command } = record;
  const answer = (data) =>
    void send({ id, type: "response", command, success: true, ...(data ? { data } : {}) });
  if (command === "extension_ui_response") waiting.get(id)?.(record);
  else if (command === "get_state")
    answer({
      model,
      thinkingLevel: "off",
      isStreaming: streaming,
      isCompacting: false,
      sessionFile,
      sessionId: unique,
      messageCount: entries.length,
      pendingMessageCount: 0,
    });
  else if (command === "switch_session") {
    sessionFile = record.sessionPath;
    answer({ cancelled: false });
  } else if (command === "get_available_models") answer({ models: [model] });
  else if (command === "set_model") answer(model);
  else if (command === "get_entries") {
    const since = entries.findIndex((entry) => entry.id === record.since);
    answer({ entries: entries.slice(since + 1), leafId: entries.at(-1).id });
  } else if (command === "get_session_stats")
    answer({
      tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
      contextUsage: { tokens: 15, contextWindow: 200000, percent: 0 },
    });
  else if (command === "compact") {
    void send({ type: "compaction_start", reason: "manual" });
    void waitForSummary().then(async () => {
      const result = { summary: "Checked.", firstKeptEntryId: "e1", tokensBefore: 5000 };
      await send({ type: "compaction_end", reason: "manual", aborted: false, result });
      answer(result);
    });
  } else if (command === "prompt" && record.message.startsWith("/"))
    // A command of the extension SSHCode loads, which starts no turn.
    answer({ disposition: "handled" });
  else if (command === "prompt") {
    answer({ disposition: "started" });
    void run(record.message);
  } else if (command === "abort") {
    answer();
    stop?.();
  } else answer({});
}
