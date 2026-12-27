// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** OpenCode 2's server. Shapes recorded from 2.0.18 (`opencode2_simple`, `opencode2_permission`). */
import * as NodeHttp from "node:http";
import { playTurn, unique, waitForSummary } from "./moments.mjs";

const version = "2.5.1";
if (process.argv.includes("--version")) {
  process.stdout.write(`opencode v${version}\n`, () => process.exit(0));
  await new Promise(() => {});
}
const port = Number(
  /^--port=(\d+)$/u.exec(process.argv.find((arg) => arg.startsWith("--port=")))[1],
);
const location = { directory: process.cwd() };
const model = { id: "fake-model", providerID: "fake" };
const listeners = new Set();
let events = 0;
let count = 0;
const write = (text) =>
  Promise.all(
    [...listeners].map((listener) => new Promise((resolve) => listener.write(text, resolve))),
  );
const emitTo = (sessionID) => (type, data) => {
  const id = `evt_${String(++events).padStart(26, "0")}`;
  const version = /^session\.tool\.(?:success|failed)$/u.test(type) ? 2 : 1;
  const durable = { aggregateID: sessionID, seq: events, version };
  const created = 1790656585859;
  const event = { id, created, type, location, data: { sessionID, ...data }, durable };
  return write(`data: ${JSON.stringify(event)}\n\n`);
};
const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
const session = (id) => ({
  id,
  projectID: "global",
  model,
  cost: 0,
  tokens,
  time: { created: 1790656585859, updated: 1790656585859 },
  title: "Worst moment",
  location,
  permissions: [],
});
const errors = {
  "signed-out": {
    type: "provider.auth",
    message: "401 Unauthorized: Invalid API key provided",
  },
  offline: {
    type: "provider.transport",
    message: "Unable to connect. Is the computer able to access the url?",
  },
  "disk-full": { type: "unknown", message: "ENOSPC: no space left on device, write" },
};

const waiting = new Map();
const active = new Map();
const stops = new Map();

async function run(sessionID, inboxID, text) {
  const emit = emitTo(sessionID);
  const assistantMessageID = `msg_${unique}${++count}`;
  const step = { assistantMessageID };
  let words = 0;
  const tool = async () => {
    const id = `call_${unique}${++count}`;
    await emit("session.tool.input.started", { ...step, id, name: "shell" });
    const input = { command: "pnpm build" };
    await emit("session.tool.called", { ...step, id, input, executed: false });
    return id;
  };
  await emit("session.inbox.enqueued", {
    inboxID,
    item: { type: "user", payload: { text }, delivery: "steer" },
  });
  active.set(sessionID, { type: "running" });
  await emit("session.execution.started", {});
  await emit("session.inbox.delivered", { inboxID });
  await emit("session.step.started", { ...step, agent: "build", model, started: 1790656585925 });
  return playTurn(text, {
    session: sessionID,
    say: async (delta) => {
      const part = { ...step, ordinal: words++ };
      await emit("session.text.started", part);
      await emit("session.text.delta", { ...part, delta });
      await emit("session.text.ended", { ...part, text: delta });
    },
    command: tool,
    output: async (output) => {
      const id = await tool();
      await emit("session.tool.success", {
        ...step,
        id,
        content: [{ type: "text", text: output }],
        metadata: { status: "completed", truncated: false, exit: 0 },
        executed: false,
      });
    },
    ask: async () => {
      const id = `per_${unique}${++count}`;
      const source = { type: "tool", messageID: assistantMessageID, id: await tool() };
      await emit("permission.asked", {
        id,
        action: "shell",
        resources: ["pnpm build"],
        save: ["pnpm *"],
        source,
      });
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    raw: async (bytes) => {
      await new Promise((resolve) => process.stdout.write(bytes, resolve));
      await write(typeof bytes === "string" ? `${bytes}\n\ndata: ${bytes}\n\n` : bytes);
      await write("\n\n");
    },
    fail: async (kind) => {
      active.delete(sessionID);
      await emit("session.step.failed", { ...step, error: errors[kind] });
      await emit("session.execution.failed", { error: errors[kind] });
    },
    end: async () => {
      active.delete(sessionID);
      await emit("session.step.ended", { ...step, finish: "stop", cost: 0, tokens, files: [] });
      await emit("session.execution.succeeded", {});
    },
    stopped: new Promise((resolve) => {
      stops.set(sessionID, () => {
        active.delete(sessionID);
        void emit("session.execution.interrupted", { reason: "user" });
        resolve();
      });
    }),
  });
}

async function compact(sessionID, inputID) {
  const emit = emitTo(sessionID);
  active.set(sessionID, { type: "running" });
  await emit("session.execution.started", {});
  await emit("session.compaction.started", { reason: "manual", inputID });
  await waitForSummary();
  await emit("session.compaction.ended", { reason: "manual", model, text: "Checked." });
  active.delete(sessionID);
  await emit("session.execution.succeeded", {});
}

const routes = [
  [
    "POST",
    /^\/api\/session\/([^/]+)\/compact$/u,
    ({ id }, sessionID) => {
      setImmediate(() => void compact(sessionID, id));
      return {
        data: {
          id,
          sessionID,
          time: { created: 1790656585859 },
          type: "compaction",
          payload: {},
          delivery: "steer",
        },
      };
    },
  ],
  [
    "GET",
    /^\/api\/info$/u,
    () => ({ version, pid: process.pid, urls: [], paths: { tmp: "/tmp" } }),
  ],
  [
    "GET",
    /^\/api\/model$/u,
    () => ({
      location,
      data: [
        {
          ...model,
          modelID: model.id,
          name: "Fake",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          variants: [],
          time: { released: 0 },
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: 200000, output: 4096 },
        },
      ],
    }),
  ],
  [
    "GET",
    /^\/api\/agent$/u,
    () => ({
      location,
      data: [
        {
          id: "build",
          name: "Build",
          request: { settings: {}, headers: {}, body: {} },
          mode: "primary",
          hidden: false,
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        },
      ],
    }),
  ],
  ["POST", /^\/api\/session$/u, () => ({ data: session(`ses_${unique}${++count}`) })],
  [
    "POST",
    /^\/api\/session\/([^/]+)\/prompt$/u,
    (body, sessionID) => {
      const id = body.id ?? `msg_${unique}${++count}`;
      setImmediate(() => void run(sessionID, id, body.text ?? body.prompt?.text));
      return {
        data: {
          id,
          sessionID,
          time: { created: 1790656585859 },
          type: "user",
          payload: { text: "" },
          delivery: "steer",
        },
      };
    },
  ],
  [
    "POST",
    /^\/api\/session\/([^/]+)\/interrupt$/u,
    (_body, sessionID) => (stops.get(sessionID)?.(), { interrupted: true }),
  ],
  ["GET", /^\/api\/session\/active$/u, () => ({ data: Object.fromEntries(active) })],
  ["GET", /^\/api\/session\/([^/]+)$/u, (_body, sessionID) => ({ data: session(sessionID) })],
  ["GET", /^\/api\/session\/[^/]+\/message$/u, () => ({ data: [], cursor: {} })],
  ["GET", /^\/api\//u, () => ({ location, data: [] })],
];

NodeHttp.createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  let text = "";
  for await (const chunk of request) text += chunk;
  if (pathname === "/api/event") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    listeners.add(response);
    response.on("close", () => listeners.delete(response));
    response.write(
      `data: ${JSON.stringify({ id: "evt_0", type: "server.connected", data: {} })}\n\n`,
    );
    return;
  }
  const route = routes.find(([method, path]) => method === request.method && path.test(pathname));
  const answer = route?.[2](text === "" ? {} : JSON.parse(text), route[1].exec(pathname)[1]);
  if (answer === undefined) return void response.writeHead(204).end();
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(answer));
}).listen(port, "127.0.0.1", () => {
  process.stdout.write(`opencode server listening on http://127.0.0.1:${port}\n`);
});
