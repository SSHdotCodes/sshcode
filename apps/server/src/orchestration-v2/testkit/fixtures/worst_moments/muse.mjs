// @effect-diagnostics nodeBuiltinImport:off - A plain program, started by the code under test.
/** Muse's host (`muse serve`). Shapes recorded from Muse 1.4 (`simple`, `muse_permission`). */
import * as NodeReadline from "node:readline";
import { playTurn, unique } from "./moments.mjs";

let sessionId = "";
let cursor = 0;
const write = (text) => new Promise((resolve) => process.stdout.write(text, () => resolve()));
const send = (body) => write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
const notify = (method, params) =>
  send({
    method,
    params: { sessionId, viewCursor: `v:${sessionId}:${++cursor}`, ...params },
    emittedAtMs: 1791444565612,
  });
const session = () => ({
  sessionId,
  path: `${process.cwd()}/session.jsonl`,
  status: "idle",
  activeTurnId: null,
  createdAt: "2026-10-08T07:29:25.018803Z",
  updatedAt: "2026-10-08T07:29:25.018807Z",
  workspaceRoot: process.cwd(),
  providerId: "meta",
  modelId: "muse-spark-1.3",
  turnCount: 0,
  forkedFrom: null,
  approvalMode: { mode: "allowAll", source: "startup", lastCommandId: null },
  createdByClient: { name: "t3_code", version: "1" },
  kind: "root",
});
const errors = {
  "signed-out": { kind: "authRequired", message: "401 Unauthorized: sign in to Muse again" },
  offline: { kind: "transport", message: "Connection error." },
  "disk-full": { kind: "internal", message: "No space left on device (os error 28)" },
};

const waiting = new Map();
let asked = 0;
let stop;
let count = 0;

function run(turnId, text) {
  const item = (method, body) => notify(method, { item: { turnId, revision: 1, ...body } });
  const command = (itemId, status, more = {}) => ({
    itemId,
    kind: "commandExecution",
    status,
    command: "pnpm build",
    toolCallId: `call_${itemId}`,
    ...more,
  });
  const end = async (terminal, more = {}) => {
    await notify("session/statusChanged", { status: "idle" });
    await notify("turn/completed", { turnId, terminal, durationMs: 10, ...more });
  };
  void notify("session/statusChanged", { status: "running" });
  void notify("turn/started", { turnId, commandId: turnId });
  return playTurn(text, {
    session: sessionId,
    say: async (words) => {
      const itemId = `item-${unique}-${++count}`;
      const message = { itemId, kind: "agentMessage" };
      await item("item/started", { ...message, status: "inProgress", text: "" });
      await notify("item/delta", { itemId, field: "text", delta: words });
      await item("item/completed", { ...message, revision: 2, status: "completed", text: words });
    },
    command: () => item("item/started", command(`item-${unique}-${++count}`, "inProgress")),
    output: async (output) => {
      const itemId = `item-${unique}-${++count}`;
      await item("item/started", command(itemId, "inProgress"));
      await item(
        "item/completed",
        command(itemId, "completed", { revision: 2, output, exitCode: 0 }),
      );
    },
    ask: () => {
      const id = 1000 + ++asked;
      const approvalId = `${unique}-${asked}`;
      const requirementId = { approvalId, sourceIndex: 0 };
      const approval = {
        sessionId,
        approvalId,
        turnId,
        taskId: approvalId,
        itemId: approvalId,
        toolCallId: "call_ask",
        toolName: "bash",
        rawArgs: '{"command":"pnpm build"}',
        viewCursor: `v:${sessionId}:${++cursor}`,
        subject: {
          kind: "shell",
          command: "pnpm build",
          workspaceRoot: process.cwd(),
          stages: [
            {
              requirementId,
              position: 1,
              totalStages: 1,
              argv: ["pnpm", "build"],
              argvComplete: true,
              resolution: { kind: "unresolved" },
            },
          ],
        },
        currentRequirementId: requirementId,
        availableChoices: [
          { choiceId: "allow_once", label: "Allow once", decision: "approved", scope: "once" },
          { choiceId: "abort", label: "Reject", decision: "abort", scope: "once" },
        ],
        protectedWrite: false,
        judgeEscalated: false,
      };
      // The request wants an answer; the notification is what shows the question.
      void send({ id, method: "approval/request", params: approval });
      void notify("approval/requested", approval);
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    raw: write,
    fail: (kind) => end("failed", { error: errors[kind] }),
    end: () => end("completed"),
    stopped: new Promise((resolve) => {
      stop = () => {
        void end("cancelled");
        resolve();
      };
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
        serverInfo: { name: "muse", version: "1.5.0" },
        userAgent: "muse-build/1.5.0",
        museHome: process.cwd(),
        platformFamily: "unix",
        platformOs: "linux",
        schema: { version: 1, fingerprint: "sha256:fake" },
        grantedCapabilities: ["sessionMcp"],
        experimentalApi: false,
        sessionDurability: "durable",
      },
    });
  else if (method === "session/start" || method === "session/resume") {
    sessionId = params.sessionId;
    void send({ id, result: { session: session(), viewCursor: `v:${sessionId}:${++cursor}` } });
  } else if (method === "turn/start") {
    const { commandId } = params;
    void send({
      id,
      result: {
        commandId,
        status: "accepted",
        turnId: commandId,
        startedNewTurn: true,
        disposition: "started",
      },
    });
    void run(commandId, params.input.map((block) => block.text ?? "").join("\n"));
  } else if (method === "turn/interrupt" || method === "turn/cancel") {
    void send({ id, result: { commandId: params.commandId, status: "accepted" } });
    stop?.();
  } else if (id !== undefined)
    void send({ id, result: { commandId: params?.commandId, status: "accepted" } });
}
