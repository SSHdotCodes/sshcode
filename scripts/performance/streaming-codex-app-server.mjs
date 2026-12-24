#!/usr/bin/env node
// Stand-in for `codex app-server` in the streaming load tests: answers the requests a chat needs,
// then streams invented work. Frame shapes follow the recorded fixture
// `testkit/fixtures/command_output_streaming/codex_transcript.ndjson`.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

import { parseFeedDirective, runFeed } from "./streaming-feed.mjs";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.157.0");
  process.exit(0);
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params, emittedAtMs: Date.now() });

const threads = new Map();
const makeThread = (cwd, model) => {
  const id = NodeCrypto.randomUUID();
  const thread = {
    id,
    sessionId: id,
    forkedFromId: null,
    parentThreadId: null,
    preview: "",
    ephemeral: false,
    projectId: null,
    modelProvider: "load",
    createdAt: 1_791_001_627,
    updatedAt: 1_791_001_627,
    status: { type: "idle" },
    path: null,
    cwd,
    cliVersion: "0.157.0",
    source: "vscode",
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  };
  threads.set(id, { thread, model });
  return thread;
};

const threadResult = (thread, model) => ({
  thread,
  model,
  modelProvider: "load",
  serviceTier: null,
  cwd: thread.cwd,
  instructionSources: [],
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
  reasoningEffort: null,
});

const activeTurns = new Map();

const runTurn = (threadId, turnId, prompt) => {
  const cfg = parseFeedDirective(prompt);
  const ids = { threadId, turnId };
  const turn = (status, items = []) => ({
    id: turnId,
    items,
    itemsView: "summary",
    status,
    error: null,
    startedAt: 1_791_001_627,
    completedAt: status === "inProgress" ? null : 1_791_001_642,
    durationMs: status === "inProgress" ? null : 15_546,
  });
  let itemCount = 0;
  let usedTokens = 17_000;
  /** The message or thought now streaming. */
  let open;

  const started = (item) => notify("item/started", { item, ...ids, startedAtMs: Date.now() });
  const completed = (item) => notify("item/completed", { item, ...ids, completedAtMs: Date.now() });
  const agentMessage = (id, text, phase) => ({
    type: "agentMessage",
    id,
    text,
    phase,
    memoryCitation: null,
  });
  const reasoning = (id, text) => ({
    type: "reasoning",
    id,
    summary: text === "" ? [] : [text],
    content: [],
  });
  const closeText = (phase = "commentary") => {
    if (open === undefined) return;
    completed(
      open.type === "text"
        ? agentMessage(open.id, open.text, phase)
        : reasoning(open.id, open.text),
    );
    open = undefined;
  };
  const writeText = (type, delta, phase = "commentary") => {
    if (open !== undefined && open.type !== type) closeText();
    if (open === undefined) {
      itemCount += 1;
      open = { type, id: `${type === "text" ? "msg" : "rs"}_${turnId}_${itemCount}`, text: "" };
      started(type === "text" ? agentMessage(open.id, "", phase) : reasoning(open.id, ""));
      if (type === "thought")
        notify("item/reasoning/summaryPartAdded", { ...ids, itemId: open.id, summaryIndex: 0 });
    }
    open.text += delta;
    if (type === "text") notify("item/agentMessage/delta", { ...ids, itemId: open.id, delta });
    else
      notify("item/reasoning/summaryTextDelta", {
        ...ids,
        itemId: open.id,
        delta,
        summaryIndex: 0,
      });
  };
  const command = (step, status) => ({
    type: "commandExecution",
    id: `exec-${turnId}-${step.id}`,
    command: step.command,
    cwd: process.cwd(),
    processId: "1",
    source: "unifiedExecStartup",
    status,
    commandActions: [],
    aggregatedOutput: status === "inProgress" ? null : step.output,
    exitCode: status === "inProgress" ? null : 0,
    durationMs: status === "inProgress" ? null : 12,
  });

  notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
  notify("turn/started", { threadId, turn: turn("inProgress") });
  const userMessage = {
    type: "userMessage",
    id: NodeCrypto.randomUUID(),
    clientId: null,
    content: [{ type: "text", text: prompt, text_elements: [] }],
  };
  started(userMessage);
  completed(userMessage);

  activeTurns.set(
    turnId,
    runFeed(
      cfg,
      (step) => {
        switch (step.kind) {
          case "text":
            return writeText("text", step.delta);
          case "thought":
            return writeText("thought", step.delta);
          case "tool-start":
            closeText();
            return started(command(step, "inProgress"));
          case "tool-output":
            return notify("item/commandExecution/outputDelta", {
              ...ids,
              itemId: `exec-${turnId}-${step.id}`,
              delta: step.delta,
            });
          case "tool-end": {
            completed(command(step, "completed"));
            usedTokens += 200;
            const breakdown = {
              totalTokens: usedTokens,
              inputTokens: usedTokens - 100,
              cachedInputTokens: 3840,
              outputTokens: 100,
              reasoningOutputTokens: 0,
            };
            return notify("thread/tokenUsage/updated", {
              ...ids,
              tokenUsage: { total: breakdown, last: breakdown, modelContextWindow: 258_400 },
            });
          }
        }
      },
      (reason) => {
        activeTurns.delete(turnId);
        closeText();
        const text = `[done agent=${cfg.agent}]`;
        writeText("text", text, "final_answer");
        const id = open.id;
        closeText("final_answer");
        notify("thread/status/changed", { threadId, status: { type: "idle" } });
        notify("turn/completed", {
          threadId,
          turn: turn(reason === "stopped" ? "interrupted" : "completed", [
            agentMessage(id, text, "final_answer"),
          ]),
        });
      },
    ),
  );
};

const handlers = {
  initialize: () => ({
    userAgent: "T3 Code/0.157.0 (load test)",
    codexHome: process.env.CODEX_HOME ?? process.cwd(),
    platformFamily: "unix",
    platformOs: "linux",
  }),
  "config/read": () => ({ config: {}, origins: {} }),
  "account/read": () => ({ account: null, requiresOpenaiAuth: false }),
  "model/list": () => ({ data: [], nextCursor: null }),
  "skills/list": () => ({ data: [] }),
  "thread/start": (params) => {
    const model = params.model ?? "gpt-6-luna";
    return threadResult(makeThread(params.cwd ?? process.cwd(), model), model);
  },
  "thread/resume": (params) => {
    const known = threads.get(params.threadId);
    const thread = known?.thread ?? {
      ...makeThread(params.cwd ?? process.cwd(), params.model),
      id: params.threadId,
    };
    return threadResult(thread, params.model ?? known?.model ?? "gpt-6-luna");
  },
  "thread/unsubscribe": () => ({ status: "unsubscribed" }),
  "thread/archive": () => ({}),
};

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) continue;
  if (method === "turn/start") {
    const turnId = NodeCrypto.randomUUID();
    send({
      id,
      result: {
        turn: {
          id: turnId,
          items: [],
          itemsView: "notLoaded",
          status: "inProgress",
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
      },
    });
    const prompt = params.input.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    runTurn(params.threadId, turnId, prompt);
  } else if (method === "turn/interrupt") {
    send({ id, result: {} });
    activeTurns.get(params.turnId)?.();
  } else if (handlers[method] !== undefined) {
    send({ id, result: handlers[method](params ?? {}) });
    if (method === "thread/start") {
      const thread = [...threads.values()].at(-1).thread;
      notify("thread/started", { thread });
    }
  } else {
    send({ id, error: { code: -32_601, message: `Method not found: ${method}` } });
  }
}
process.exit(0);
