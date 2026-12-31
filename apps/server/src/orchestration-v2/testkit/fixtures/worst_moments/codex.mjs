// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** Codex's app server. Shapes recorded from Codex 0.156 to 0.178 (`simple`, `subagent_v2_approval`). */
import * as NodeReadline from "node:readline";
import { playTurn, unique, waitForSummary } from "./moments.mjs";

const write = (text) => new Promise((resolve) => process.stdout.write(text, () => resolve()));
const send = (body) => write(`${JSON.stringify(body)}\n`);
const cwd = process.cwd();
const at = 1790295404;

const thread = (threadId) => ({
  id: threadId,
  extra: null,
  sessionId: threadId,
  projectId: null,
  forkedFromId: null,
  parentThreadId: null,
  preview: "",
  ephemeral: false,
  modelProvider: "openai",
  model: "gpt-5.6",
  createdAt: at,
  updatedAt: at,
  recencyAt: at,
  status: { type: "idle" },
  path: null,
  cwd,
  cliVersion: "0.178.0",
  source: "vscode",
  gitInfo: null,
  name: null,
  turns: [],
});
/** One app server holds the threads of all chats. */
const opened = (threadId) => ({
  thread: thread(threadId),
  model: "gpt-5.6",
  modelProvider: "openai",
  serviceTier: null,
  cwd,
  instructionSources: [],
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
  reasoningEffort: null,
});
const errors = {
  "signed-out": {
    message:
      "unexpected status 401 Unauthorized: Your authentication token has been invalidated. Please try signing in again.",
    codexErrorInfo: "unauthorized",
    additionalDetails: null,
  },
  offline: {
    message:
      "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
    additionalDetails: null,
  },
  "disk-full": {
    message: "failed to write the session: No space left on device (os error 28)",
    codexErrorInfo: "other",
    additionalDetails: null,
  },
};

const waiting = new Map();
let asked = 0;
let turns = 0;
const stops = new Map();
let threads = 0;
let late;

function run(id, threadId, text) {
  const notify = (method, params) => send({ method, params: { threadId, ...params } });
  // Several chats can be waiting for the same outage to end in this process.
  const sequence = ++turns;
  const turnId = `turn-${unique}-${sequence}`;
  const shape = (status, error = null) => ({
    id: turnId,
    items: [],
    itemsView: "notLoaded",
    status,
    error,
    startedAt: at,
    completedAt: status === "inProgress" ? null : at + 1,
    durationMs: status === "inProgress" ? null : 1000,
  });
  let count = 0;
  const item = (method, body) =>
    notify(method, {
      turnId,
      item: body,
      ...(method === "item/started" ? { startedAtMs: at * 1000 } : { completedAtMs: at * 1000 }),
    });
  const command = (status, aggregatedOutput) => ({
    type: "commandExecution",
    id: `exec-${unique}-${sequence}-${count}`,
    command: "pnpm build",
    cwd,
    processId: "1",
    source: "agent",
    status,
    commandActions: [],
    aggregatedOutput,
    exitCode: status === "completed" ? 0 : null,
    durationMs: null,
  });
  if (text === "/compact") {
    void send({ id, result: {} });
    void notify("turn/started", { turn: shape("inProgress") });
    return waitForSummary().then(async () => {
      await item("item/completed", { type: "contextCompaction", id: `compact-${turnId}` });
      await notify("turn/completed", { turn: shape("completed") });
    });
  }
  void send({ id, result: { turn: shape("inProgress") } });
  void notify("turn/started", { turn: shape("inProgress") });
  // Reuse a call id across two commands and across turns. The process handle
  // sometimes arrives only when the command exits. The process never runs.
  if (text.includes("MOMENT:calls-")) {
    const event = (number, finished, handle = true) =>
      notify(finished ? "item/completed" : "item/started", {
        turnId,
        item: {
          ...command(finished ? "completed" : "inProgress", finished ? `result ${number}` : null),
          id: "shared",
          command: `echo ${number}`,
          processId: handle && !text.includes("absent") ? `handle-${number}` : null,
        },
        ...(finished
          ? { completedAtMs: at * 1000 + 100 + number }
          : { startedAtMs: at * 1000 + number }),
      });
    if (text.includes("MOMENT:calls-stop")) {
      stops.set(threadId, () => notify("turn/completed", { turn: shape("interrupted") }));
      late = () => event(0, true);
      return event(0, false);
    }
    return (async () => {
      const first = () => event(1, true, !text.includes("first-end-omitted"));
      const second = () => event(2, true);
      const startFirst = () =>
        event(1, false, !text.includes("first-late") && !text.includes("both-late"));
      if (!text.includes("start-last")) await startFirst();
      if (text.includes("serial")) await first();
      await event(2, false, !text.includes("second-late") && !text.includes("both-late"));
      await late?.();
      if (text.includes("reverse")) await second();
      if (!text.includes("serial")) await first();
      if (text.includes("replay")) await first();
      if (!text.includes("reverse")) await second();
      if (text.includes("start-last")) await startFirst();
      await notify("turn/completed", { turn: shape("completed") });
    })();
  }
  return playTurn(text, {
    session: threadId,
    say: async (words) => {
      const message = {
        type: "agentMessage",
        id: `msg-${unique}-${sequence}-${++count}`,
        phase: "commentary",
      };
      await item("item/started", { ...message, text: "" });
      await notify("item/agentMessage/delta", { turnId, itemId: message.id, delta: words });
      await item("item/completed", { ...message, text: words });
    },
    command: () => (++count, item("item/started", command("inProgress", null))),
    output: async (output) => {
      ++count;
      await item("item/started", command("inProgress", null));
      await item("item/completed", command("completed", output));
    },
    ask: () => {
      const request = `ask-${++asked}`;
      ++count;
      void item("item/started", command("inProgress", null));
      void send({
        id: request,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId,
          turnId,
          itemId: `exec-${unique}-${sequence}-${count}`,
          startedAtMs: at * 1000,
          command: "pnpm build",
          cwd,
          commandActions: [],
          availableDecisions: ["accept", "cancel"],
        },
      });
      return new Promise((resolve) => waiting.set(request, resolve));
    },
    raw: write,
    fail: async (kind) => {
      await notify("error", { turnId, error: errors[kind], willRetry: false });
      await notify("turn/completed", { turn: shape("failed", errors[kind]) });
    },
    end: () => notify("turn/completed", { turn: shape("completed") }),
    stopped: new Promise((resolve) => {
      stops.set(threadId, () => {
        void notify("turn/completed", { turn: shape("interrupted") });
        resolve();
      });
    }),
  });
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) waiting.get(id)?.(result);
  else if (method === "initialize")
    void send({
      id,
      result: {
        userAgent: "t3code_desktop/0.178.0 (Debian 13.0.0; x86_64) unknown",
        codexHome: cwd,
        platformFamily: "unix",
        platformOs: "linux",
      },
    });
  else if (method === "config/read") void send({ id, result: { config: {}, origins: {} } });
  else if (method === "thread/start") void send({ id, result: opened(`${unique}-${++threads}`) });
  else if (method === "thread/resume") void send({ id, result: opened(params.threadId) });
  else if (method === "thread/compact/start") void run(id, params.threadId, "/compact");
  else if (method === "turn/start")
    void run(id, params.threadId, params.input.map((block) => block.text ?? "").join("\n"));
  else if (method === "turn/interrupt") {
    void send({ id, result: {} });
    stops.get(params.threadId)?.();
  } else if (id !== undefined) void send({ id, result: {} });
}
