// Lightweight ACP JSON-RPC stdio agent for the subagent streaming load & soak tests.
// Zero external dependencies so 60-200 processes use minimal CPU/RAM and isolate server load.
//
// `--log FILE` appends one JSON line per start step (process up, handshake, session, prompt,
// first update, end), for the start and restart timelines. A prompt holding `delegate=N` makes
// this agent the lead: it calls `delegate_task` N times at once over the server's own MCP.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { parseFeedDirective, runFeed } from "./streaming-feed.mjs";

const manifestDir = process.env.SSHCODE_AGENT_MANIFEST_DIR || "";
const logIndex = process.argv.indexOf("--log");
const logPath = logIndex === -1 ? undefined : process.argv[logIndex + 1];
const mark = (step, fields = {}) => {
  if (logPath === undefined) return;
  NodeFS.appendFileSync(
    logPath,
    `${JSON.stringify({ step, ts: Date.now(), pid: process.pid, ...fields })}\n`,
  );
};
mark("process", { startedAt: Math.round(performance.timeOrigin) });

const sessionId = `load-session-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
let nextPermissionId = 90000;
// More model names can follow on the command line, for chats that already chose one.
const extraModels = process.argv
  .slice(2)
  .filter((_, index) => logIndex === -1 || (index + 2 !== logIndex && index + 2 !== logIndex + 1));
const MODELS = [
  { id: "load-fast", name: "Load Fast" },
  ...extraModels.map((id) => ({ id, name: id })),
];
let currentModel = MODELS[0].id;

const configOptions = () => [
  {
    id: "model",
    name: "Model",
    type: "select",
    category: "model",
    currentValue: currentModel,
    options: MODELS.map(({ id, name }) => ({ value: id, name })),
  },
];

const send = (payload) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

const notify = (method, params) => {
  send({ jsonrpc: "2.0", method, params });
};

const reply = (id, result) => {
  send({ jsonrpc: "2.0", id, result });
};

const parseDirective = (prompt) => {
  const text = Array.isArray(prompt)
    ? prompt
        .filter((part) => part && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
    : "";
  const num = (name, fallback) => {
    const match = new RegExp(`\\b${name}=(\\d+)`).exec(text);
    return match ? Number(match[1]) : fallback;
  };
  const str = (name, fallback) => {
    const match = new RegExp(`\\b${name}=([A-Za-z0-9._:-]+)`).exec(text);
    return match ? match[1] : fallback;
  };
  return {
    mode: str("mode", "default"),
    profile: str("profile", "default"),
    thread: str("thread", ""),
    turn: num("turn", 1),
    durationMs: num("durationMs", 35_000),
    intervalMs: num("intervalMs", 120),
    agent: num("agent", 0),
    toolEvery: num("toolEvery", 12),
    thoughtEvery: num("thoughtEvery", 6),
    toolOutputBytes: num("toolOutputBytes", 1500),
    bigCmdBytes: num("bigCmdBytes", 0),
    bigCmdEvery: num("bigCmdEvery", 0),
    toolBurst: num("toolBurst", 0),
    approvalEvery: num("approvalEvery", 0),
    longChunkBytes: num("longChunkBytes", 480),
    // "text=markdown" writes an answer the way a model does, for what the window has to draw.
    markdown: /text=markdown/.test(text),
    chunkChars: num("chunkChars", 24),
    delegate: num("delegate", 0),
    childMs: num("childMs", 20_000),
    isolation: /isolation=(\w+)/.exec(text)?.[1] ?? "shared",
  };
};

const MARKDOWN = `## What changed in the sidebar

The list now reads \`src/sidebar/rows.ts\` once per update instead of once per row, so **opening a chat** no longer waits for the other rows. The [old path](https://example.com/rows) is gone.

- **Rows** keep their object while nothing in them changed
- The unread count comes from one pass over the list
- \`readRows()\` no longer copies the whole array

\`\`\`ts
export function readRows(rows: ReadonlyArray<Row>, now: number) {
  const open = rows.filter((row) => row.archivedAt === null);
  for (const row of open) {
    if (row.updatedAt > now) throw new Error(\`Row \${row.id} is from the future\`);
  }
  return open.toSorted((left, right) => right.updatedAt - left.updatedAt);
}
\`\`\`

| Action | Before | After |
| --- | --- | --- |
| Open a chat | 180 ms | 60 ms |
| Type a letter | 24 ms | 9 ms |

1. Next I would look at the composer, which still measures its height on every key.
2. After that the timeline, where a finished answer is parsed again when its row comes back.

`;

const TOOL_LINE = "src/orchestration-v2/EventSink.ts:412: streaming check ok (0 warnings)\n";
const makeToolOutput = (bytes) => {
  const repeats = Math.max(1, Math.ceil(bytes / TOOL_LINE.length));
  return TOOL_LINE.repeat(repeats).slice(0, bytes);
};

const LONG_LINE =
  "Detailed soak response segment verifying ordered durable text streaming across concurrent subagents. ";
const makeLongBody = (bytes) => {
  const repeats = Math.max(1, Math.ceil(bytes / LONG_LINE.length));
  return LONG_LINE.repeat(repeats).slice(0, bytes);
};

const recordManifest = (entry) => {
  if (!manifestDir) return;
  try {
    const file = NodePath.join(manifestDir, `agent-${entry.agent}.ndjson`);
    NodeFS.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch {
    // ignore manifest write failure on shutdown
  }
};

/** The server's own MCP endpoint: every ACP session gets it in the env of a stdio bridge. */
const mcpUrl = process.env.T3_ACP_MCP_ENDPOINT;
const callMcp = async (method, params, id, sessionHeader) => {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: process.env.T3_ACP_MCP_AUTHORIZATION,
      ...(sessionHeader ? { "mcp-session-id": sessionHeader } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(id === undefined ? {} : { id }),
      method,
      params,
    }),
  });
  const body = await response.text();
  const data = body.startsWith("{")
    ? body
    : (body
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .at(-1)
        ?.slice(6) ?? "{}");
  return {
    status: response.status,
    session: response.headers.get("mcp-session-id") ?? sessionHeader,
    message: JSON.parse(data || "{}"),
  };
};

const delegateTasks = async (cfg) => {
  const opened = await callMcp(
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "sshcode-load-acp-agent", version: "1.0.0" },
    },
    1,
  );
  await callMcp("notifications/initialized", {}, undefined, opened.session);
  mark("delegate-ready");
  await Promise.all(
    Array.from({ length: cfg.delegate }, async (_, index) => {
      const startedAt = Date.now();
      const answer = await callMcp(
        "tools/call",
        {
          name: "delegate_task",
          arguments: {
            task: `Stream: durationMs=${cfg.childMs} intervalMs=${cfg.intervalMs} agent=${index} `,
            title: `Storm ${index}`,
            mode: "async",
            isolation: cfg.isolation,
            clientRequestId: `storm-${process.pid}-${index}`,
          },
        },
        index + 2,
        opened.session,
      );
      const ok = answer.message.error === undefined && answer.message.result?.isError !== true;
      mark("delegated", {
        agent: index,
        startedAt,
        ok,
        ...(ok ? {} : { answer: JSON.stringify(answer.message).slice(0, 400) }),
      });
    }),
  );
};

let activePrompt = null;

/** A prompt with `steps=` streams the shared feed, the same work the other fake agents do. */
const runFeedPrompt = (id, reqSessionId, text) => {
  const update = (fields) => notify("session/update", { sessionId: reqSessionId, update: fields });
  const cfg = parseFeedDirective(text);
  const message = (delta) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } });
  const state = { id, timer: null };
  activePrompt = state;
  const stop = runFeed(
    cfg,
    (step) => {
      switch (step.kind) {
        case "text":
          return message(step.delta);
        case "thought":
          return update({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: step.delta },
          });
        case "tool-start":
          state.toolOutput = "";
          return update({
            sessionUpdate: "tool_call",
            toolCallId: step.id,
            title: step.command,
            kind: "execute",
            status: "in_progress",
            rawInput: { command: step.command },
          });
        case "tool-output":
          // ACP agents repeat the whole output so far with every update.
          state.toolOutput += step.delta;
          return update({
            sessionUpdate: "tool_call_update",
            toolCallId: step.id,
            status: "in_progress",
            content: [{ type: "content", content: { type: "text", text: state.toolOutput } }],
          });
        case "tool-end":
          return update({
            sessionUpdate: "tool_call_update",
            toolCallId: step.id,
            status: "completed",
            rawOutput: { stdout: step.output, exitCode: 0 },
          });
      }
    },
    (reason) => {
      if (reason !== "done") return;
      message(`[done agent=${cfg.agent}]`);
      finishActivePrompt("end_turn");
    },
  );
  state.stop = stop;
};

const finishActivePrompt = (stopReason) => {
  if (!activePrompt) return;
  const current = activePrompt;
  activePrompt = null;
  if (current.timer) clearTimeout(current.timer);
  current.pendingPermissionId = null;
  current.resumeAfterPermission = null;
  if (current.onFinish) current.onFinish(stopReason);
  current.stop?.();
  reply(current.id, { stopReason });
};

const promptText = (prompt) =>
  Array.isArray(prompt)
    ? prompt.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
    : "";

const runStreamingPrompt = (id, reqSessionId, params) => {
  const text = promptText(params?.prompt);
  if (/\bsteps=\d/.test(text)) return runFeedPrompt(id, reqSessionId, text);
  const cfg = parseDirective(params?.prompt);
  const startedAt = Date.now();
  const isMixed = cfg.mode === "mixed";
  const toolOutput = makeToolOutput(cfg.toolOutputBytes);
  const longBody = isMixed && cfg.profile === "long" ? makeLongBody(cfg.longChunkBytes) : "";
  let step = 0;
  let chunkSeq = 0;
  let toolIndex = 0;
  let bigCmds = 0;
  let approvalsSent = 0;
  let thoughts = 0;
  let openToolId = null;
  let emittedChars = 0;
  let finalized = false;
  const hash = isMixed ? NodeCrypto.createHash("sha256") : null;
  let written = 0;
  const nextMarkdown = (chars) => {
    const from = written % MARKDOWN.length;
    const chunk = MARKDOWN.slice(from, from + chars);
    written += chunk.length;
    return chunk;
  };

  const emitMessageChunk = (text) => {
    if (isMixed) {
      chunkSeq += 1;
      const marked = `[[A${cfg.agent}T${cfg.turn}#${chunkSeq}]]${text}`;
      emittedChars += marked.length;
      hash.update(marked);
      notify("session/update", {
        sessionId: reqSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: marked },
        },
      });
    } else {
      notify("session/update", {
        sessionId: reqSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
    }
  };

  const state = {
    id,
    timer: null,
    pendingPermissionId: null,
    resumeAfterPermission: null,
    onFinish: (stopReason) => {
      if (!isMixed || finalized) return;
      finalized = true;
      recordManifest({
        agent: cfg.agent,
        thread: cfg.thread,
        turn: cfg.turn,
        profile: cfg.profile,
        chunks: chunkSeq,
        chars: emittedChars,
        sha256: hash.digest("hex"),
        stopReason,
        approvalsSent,
        bigCmds,
        toolCalls: toolIndex,
        thoughts,
        finishedAt: Date.now(),
      });
    },
  };
  activePrompt = state;
  mark("prompt", { agent: cfg.agent, sessionId: reqSessionId });
  if (cfg.delegate > 0) {
    delegateTasks(cfg).catch((error) => mark("delegate-failed", { error: String(error) }));
  }

  const scheduleNext = (delayMs) => {
    if (activePrompt !== state) return;
    state.timer = setTimeout(tick, delayMs);
  };

  const emitBigTool = () => {
    toolIndex += 1;
    bigCmds += 1;
    const tid = `bigtool-${cfg.agent}-${cfg.turn}-${toolIndex}`;
    notify("session/update", {
      sessionId: reqSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: tid,
        title: `Large command output ${toolIndex}`,
        kind: "execute",
        status: "in_progress",
        rawInput: { command: `cat large-log-${toolIndex}.txt` },
      },
    });
    const bigOut = makeToolOutput(cfg.bigCmdBytes);
    notify("session/update", {
      sessionId: reqSessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: tid,
        status: "completed",
        rawOutput: { stdout: bigOut, exitCode: 0 },
      },
    });
  };

  const tick = () => {
    if (activePrompt !== state) return;
    const now = Date.now();
    if (now - startedAt >= cfg.durationMs) {
      if (openToolId !== null) {
        notify("session/update", {
          sessionId: reqSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: openToolId,
            status: "completed",
            rawOutput: { stdout: toolOutput, exitCode: 0 },
          },
        });
        openToolId = null;
      }
      if (isMixed) {
        emitMessageChunk(
          ` [done agent=${cfg.agent} turn=${cfg.turn} steps=${step} ts=${Date.now()}]\n`,
        );
      } else {
        emitMessageChunk(` [done agent=${cfg.agent} steps=${step} ts=${Date.now()}]`);
      }
      mark("end", { agent: cfg.agent });
      finishActivePrompt("end_turn");
      return;
    }

    step += 1;
    if (step === 1) mark("first-update", { agent: cfg.agent });

    if (openToolId !== null) {
      notify("session/update", {
        sessionId: reqSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: openToolId,
          status: "completed",
          rawOutput: { stdout: toolOutput, exitCode: 0 },
        },
      });
      openToolId = null;
    } else if (isMixed && cfg.approvalEvery > 0 && step % cfg.approvalEvery === 0) {
      approvalsSent += 1;
      const permId = ++nextPermissionId;
      const tid = `approval-tool-${cfg.agent}-${cfg.turn}-${approvalsSent}`;
      state.pendingPermissionId = permId;
      state.resumeAfterPermission = () => scheduleNext(cfg.intervalMs);
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: reqSessionId,
          toolCall: {
            toolCallId: tid,
            kind: "execute",
            title: `Approve soak check ${approvalsSent}`,
          },
          options: [
            { optionId: "allow-once", name: "Yes", kind: "allow_once" },
            { optionId: "reject-once", name: "No", kind: "reject_once" },
          ],
        },
      });
      return;
    } else if (
      isMixed &&
      cfg.bigCmdEvery > 0 &&
      cfg.bigCmdBytes > 0 &&
      step % cfg.bigCmdEvery === 0
    ) {
      emitBigTool();
    } else if (isMixed && cfg.toolBurst > 0 && step % Math.max(1, cfg.toolEvery) === 0) {
      for (let b = 0; b < cfg.toolBurst; b += 1) {
        toolIndex += 1;
        const tid = `burst-${cfg.agent}-${cfg.turn}-${toolIndex}`;
        notify("session/update", {
          sessionId: reqSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: tid,
            title: `Burst tool ${toolIndex}`,
            kind: "execute",
            status: "in_progress",
            rawInput: { command: `echo burst=${toolIndex}` },
          },
        });
        notify("session/update", {
          sessionId: reqSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: tid,
            status: "completed",
            rawOutput: { stdout: toolOutput, exitCode: 0 },
          },
        });
      }
    } else if (cfg.toolEvery > 0 && step % cfg.toolEvery === 0) {
      toolIndex += 1;
      openToolId = `tool-${cfg.agent}-${toolIndex}`;
      notify("session/update", {
        sessionId: reqSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: openToolId,
          title: `Check module ${toolIndex}`,
          kind: "execute",
          status: "in_progress",
          rawInput: { command: `rg -n "streaming" apps/server/src/ && echo step=${step}` },
        },
      });
    } else if (cfg.thoughtEvery > 0 && step % cfg.thoughtEvery === 1) {
      thoughts += 1;
      notify("session/update", {
        sessionId: reqSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: `Checking step ${step} on agent ${cfg.agent} for latency and ordering. `,
          },
        },
      });
    } else if (isMixed && cfg.profile === "long") {
      emitMessageChunk(` ts=${Date.now()} ${longBody}\n`);
    } else {
      emitMessageChunk(
        cfg.markdown
          ? nextMarkdown(cfg.chunkChars)
          : `agent=${cfg.agent} seq=${step} ts=${Date.now()} streaming update payload.\n`,
      );
    }

    scheduleNext(cfg.intervalMs);
  };

  // Start after a tiny jitter so all N agents don't fire on the exact same ms.
  const jitter = (cfg.agent * 7) % Math.max(1, cfg.intervalMs);
  state.timer = setTimeout(tick, jitter);
};

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    continue;
  }
  const { id, method, params } = message;
  if (method === undefined && id !== undefined) {
    if (activePrompt && activePrompt.pendingPermissionId === id) {
      const resume = activePrompt.resumeAfterPermission;
      activePrompt.pendingPermissionId = null;
      activePrompt.resumeAfterPermission = null;
      const outcome = params?.outcome ?? message.result?.outcome;
      if (outcome?.outcome === "cancelled") {
        finishActivePrompt("cancelled");
      } else if (resume) {
        resume();
      }
    }
    continue;
  }
  if (method === "session/cancel") {
    finishActivePrompt("cancelled");
    if (id !== undefined) reply(id, {});
    continue;
  }
  if (id === undefined) continue;
  if (method === "initialize") {
    mark("initialize");
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "sshcode-load-acp-agent", version: "1.0.0" },
      agentCapabilities: {
        // Off for the streaming load, whose agents never use the server's tools.
        ...(logPath === undefined
          ? {}
          : { loadSession: true, mcpCapabilities: { http: true, sse: false } }),
      },
      _meta: {
        modelState: {
          currentModelId: currentModel,
          availableModels: MODELS.map(({ id, name }) => ({ modelId: id, name })),
        },
      },
    });
  } else if (method === "session/new") {
    mark("session/new", { mcp: params?.mcpServers?.length ?? 0 });
    reply(id, {
      sessionId,
      models: {
        currentModelId: currentModel,
        availableModels: MODELS.map(({ id, name }) => ({ modelId: id, name })),
      },
      configOptions: configOptions(),
    });
  } else if (method === "session/load" || method === "session/resume") {
    mark(method, { sessionId: params?.sessionId, mcp: params?.mcpServers?.length ?? 0 });
    reply(id, {
      models: {
        currentModelId: currentModel,
        availableModels: MODELS.map(({ id, name }) => ({ modelId: id, name })),
      },
      configOptions: configOptions(),
    });
  } else if (method === "session/set_config_option") {
    if (params?.configId === "model" && typeof params.value === "string") {
      currentModel = params.value;
    }
    reply(id, { configOptions: configOptions() });
  } else if (method === "session/prompt") {
    runStreamingPrompt(id, params?.sessionId ?? sessionId, params);
  } else {
    reply(id, {});
  }
}
