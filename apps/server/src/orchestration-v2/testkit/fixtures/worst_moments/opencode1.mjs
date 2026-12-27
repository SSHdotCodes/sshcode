// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** OpenCode 1's server. Shapes recorded from 1.14.39 (`simple`, `opencode_child_approval`). */
import * as NodeHttp from "node:http";
import { playTurn, unique, waitForSummary } from "./moments.mjs";

const version = "1.14.39";
if (process.argv.includes("--version")) {
  process.stdout.write(`${version}\n`, () => process.exit(0));
  await new Promise(() => {});
}
const port = Number(
  /^--port=(\d+)$/u.exec(process.argv.find((arg) => arg.startsWith("--port=")))[1],
);
const directory = process.cwd();
const model = { providerID: "fake", modelID: "fake-model" };
const at = 1781817126354;
const listeners = new Set();
let count = 0;
const id = (kind) => `${kind}_${String(++count).padStart(6, "0")}${unique}`;
const write = (text) =>
  Promise.all(
    [...listeners].map((listener) => new Promise((resolve) => listener.write(text, resolve))),
  );
const emit = (type, properties) =>
  write(`data: ${JSON.stringify({ id: id("evt"), type, properties })}\n\n`);
const session = (sessionID) => ({
  id: sessionID,
  slug: "worst-moment",
  version,
  projectID: "global",
  directory,
  title: "Worst moment",
  time: { created: at, updated: at },
});
const errors = {
  "signed-out": {
    name: "ProviderAuthError",
    data: { providerID: "fake", message: "401 Unauthorized: Invalid API key provided" },
  },
  offline: {
    name: "APIError",
    data: {
      message: "Unable to connect. Is the computer able to access the url?",
      isRetryable: true,
    },
  },
  "disk-full": {
    name: "UnknownError",
    data: { message: "ENOSPC: no space left on device, write" },
  },
  stopped: { name: "MessageAbortedError", data: { message: "The operation was aborted." } },
};

const waiting = new Map();
const busy = new Map();
const stops = new Map();
/** What `GET /session/:id/message` lists. */
const messages = new Map();

async function run(sessionID, userID, text) {
  const messageID = id("msg");
  const stored = (info, parts = []) => {
    const list = messages.get(sessionID) ?? [];
    messages.set(sessionID, list);
    const entry = { info, parts };
    list.push(entry);
    return entry;
  };
  const user = {
    id: userID,
    sessionID,
    role: "user",
    time: { created: at },
    agent: "build",
    model,
  };
  stored(user);
  const info = {
    id: messageID,
    parentID: userID,
    sessionID,
    role: "assistant",
    mode: "build",
    agent: "build",
    path: { cwd: directory, root: "/" },
    cost: 0,
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    ...model,
    time: { created: at },
  };
  const reply = stored(info);
  const part = async (body) => {
    const whole = { messageID, sessionID, ...body };
    reply.parts = [...reply.parts.filter((entry) => entry.id !== whole.id), whole];
    await emit("message.part.updated", { sessionID, part: whole, time: at });
  };
  const status = (type) => {
    if (type === "idle") busy.delete(sessionID);
    else busy.set(sessionID, { type });
    return emit("session.status", { sessionID, status: { type } });
  };
  const tool = async () => {
    const call = { id: id("prt"), type: "tool", tool: "bash", callID: id("call") };
    const input = { command: "pnpm build" };
    await part({ ...call, state: { status: "running", input, time: { start: at } } });
    return { call, input };
  };
  await emit("message.updated", { sessionID, info: user });
  await status("busy");
  await emit("message.updated", { sessionID, info });
  await part({ id: id("prt"), type: "step-start" });
  return playTurn(text, {
    session: sessionID,
    say: async (words) => {
      const spoken = { id: id("prt"), type: "text" };
      await part({ ...spoken, text: "", time: { start: at } });
      await part({ ...spoken, text: words, time: { start: at, end: at + 1 } });
    },
    command: tool,
    output: async (output) => {
      const { call, input } = await tool();
      await part({
        ...call,
        state: {
          status: "completed",
          input,
          output,
          title: "pnpm build",
          metadata: { exit: 0 },
          time: { start: at, end: at + 1 },
        },
      });
    },
    ask: async () => {
      const { call } = await tool();
      const request = id("per");
      await emit("permission.asked", {
        id: request,
        sessionID,
        permission: "bash",
        patterns: ["pnpm build"],
        metadata: {},
        always: ["pnpm *"],
        tool: { messageID, callID: call.callID },
      });
      return new Promise((resolve) => waiting.set(request, resolve));
    },
    raw: async (bytes) => {
      await new Promise((resolve) => process.stdout.write(bytes, resolve));
      await write(typeof bytes === "string" ? `${bytes}\n\ndata: ${bytes}\n\n` : bytes);
      await write("\n\n");
    },
    fail: async (kind) => {
      await emit("session.error", { sessionID, error: errors[kind] });
      await emit("message.updated", { sessionID, info: { ...info, error: errors[kind] } });
      await status("idle");
    },
    end: async () => {
      const done = { ...info, finish: "stop", time: { created: at, completed: at + 1 } };
      reply.info = done;
      const { tokens } = info;
      await part({ id: id("prt"), type: "step-finish", reason: "stop", tokens, cost: 0 });
      await emit("message.updated", { sessionID, info: done });
      await status("idle");
    },
    stopped: new Promise((resolve) => {
      stops.set(sessionID, () => {
        void emit("session.error", { sessionID, error: errors.stopped }).then(() => status("idle"));
        resolve();
      });
    }),
  });
}

const provider = {
  id: "fake",
  name: "Fake",
  source: "config",
  env: [],
  options: {},
  models: {
    "fake-model": {
      id: "fake-model",
      name: "Fake",
      limit: { context: 200000, output: 4096 },
      capabilities: { toolcall: true, input: { text: true }, output: { text: true } },
    },
  },
};
const routes = [
  ["GET", /^\/global\/health$/u, () => ({ healthy: true, version })],
  [
    "GET",
    /^\/provider$/u,
    () => ({ all: [provider], default: { fake: "fake-model" }, connected: ["fake"] }),
  ],
  [
    "GET",
    /^\/agent$/u,
    () => [{ name: "build", mode: "primary", permission: [], options: {}, native: true }],
  ],
  ["GET", /^\/(?:config|mcp)$/u, () => ({})],
  ["GET", /^\/path$/u, () => ({ directory, worktree: "/", home: directory })],
  ["POST", /^\/session$/u, () => session(id("ses"))],
  ["GET", /^\/session\/status$/u, () => Object.fromEntries(busy)],
  [
    "POST",
    /^\/session\/([^/]+)\/prompt_async$/u,
    (body, sessionID) => {
      const text = body.parts.map((part) => part.text ?? "").join("\n");
      setImmediate(() => void run(sessionID, body.messageID ?? id("msg"), text));
    },
  ],
  [
    "POST",
    /^\/session\/([^/]+)\/summarize$/u,
    async () => {
      await waitForSummary();
      return true;
    },
  ],
  ["POST", /^\/session\/([^/]+)\/abort$/u, (_, sessionID) => (stops.get(sessionID)?.(), true)],
  ["GET", /^\/session\/([^/]+)\/message$/u, (_, sessionID) => messages.get(sessionID) ?? []],
  ["GET", /^\/session\/([^/]+)$/u, (_, sessionID) => session(sessionID)],
  ["PATCH", /^\/session\/([^/]+)$/u, (_, sessionID) => session(sessionID)],
  [
    "POST",
    /^\/permission\/([^/]+)\/reply$/u,
    (body, request) => (waiting.get(request)?.(body), true),
  ],
  ["GET", /^\//u, () => []],
];

NodeHttp.createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  let text = "";
  for await (const chunk of request) text += chunk;
  if (pathname === "/event") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    listeners.add(response);
    response.on("close", () => listeners.delete(response));
    response.write(
      `data: ${JSON.stringify({ id: id("evt"), type: "server.connected", properties: {} })}\n\n`,
    );
    return;
  }
  const route = routes.find(([method, path]) => method === request.method && path.test(pathname));
  const answer = await route?.[2](text === "" ? {} : JSON.parse(text), route[1].exec(pathname)[1]);
  if (answer === undefined) return void response.writeHead(204).end();
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(answer));
}).listen(port, "127.0.0.1", () => {
  process.stdout.write(`opencode server listening on http://127.0.0.1:${port}\n`);
});
