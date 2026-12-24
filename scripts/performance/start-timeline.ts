// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalFetch:off globalTimers:off preferSchemaOverJson:off - Repeatable timing of agent starts and server restarts.
//
// The `--mode start` and `--mode restart` halves of subagent-stream-load.ts. One line per start:
// when the server accepted it, stored the run, picked it up, had a process, shook hands, opened
// the session and handed the prompt over, all measured from the moment of sending.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { RpcClient, RpcClientError, RpcGroup } from "effect/rpc";

import {
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type ProjectId,
  type ProviderInstanceId,
  ThreadId,
  type WsRpcGroup,
} from "../../packages/contracts/src/index.ts";

export interface AgentMark {
  readonly step: string;
  readonly ts: number;
  readonly pid: number;
  readonly startedAt?: number;
  readonly agent?: number;
  readonly threadId?: string;
  readonly ok?: boolean;
  readonly answer?: string;
  readonly error?: string;
}

export type LoadClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof WsRpcGroup>,
  RpcClientError.RpcClientError
>;

export interface TimelineContext {
  readonly dbPath: string;
  readonly tracePath: string;
  readonly agentLogPath: string;
  readonly client: LoadClient;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const readMarks = (path: string): ReadonlyArray<AgentMark> =>
  NodeFS.existsSync(path)
    ? NodeFS.readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AgentMark)
    : [];

export async function waitForMarks(
  path: string,
  done: (marks: ReadonlyArray<AgentMark>) => boolean,
  timeoutMs: number,
  what: string,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const marks = readMarks(path);
    if (done(marks)) return marks;
    await sleep(50);
  }
  const marks = readMarks(path);
  const counts = new Map<string, number>();
  for (const { step } of marks) counts.set(step, (counts.get(step) ?? 0) + 1);
  console.log(
    `[timeline] gave up waiting for ${what}: ${JSON.stringify(Object.fromEntries(counts))}`,
  );
  return marks;
}

const percentile = (values: ReadonlyArray<number>, p: number) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!);
};

/** The steps in the order they happen; each value is milliseconds after the send. */
const STEPS = [
  "runStored",
  "accepted",
  "ready",
  "picked",
  "processStart",
  "processUp",
  "handshake",
  "session",
  "running",
  "prompt",
  "firstUpdate",
] as const;
type StepName = (typeof STEPS)[number];
export type Timeline = Partial<Record<StepName, number>> & { readonly label: string };

export function summarize(timelines: ReadonlyArray<Timeline>) {
  return Object.fromEntries(
    STEPS.map((step) => {
      const values = timelines.flatMap((entry) => entry[step] ?? []);
      return [
        step,
        {
          n: values.length,
          p50: percentile(values, 0.5),
          p95: percentile(values, 0.95),
          max: percentile(values, 1),
        },
      ];
    }),
  );
}

export function printSummary(title: string, timelines: ReadonlyArray<Timeline>) {
  const summary = summarize(timelines);
  console.log(`\n[timeline] ${title} (${timelines.length} starts, ms after the send)`);
  console.log("  step            n    p50    p95    max");
  for (const step of STEPS) {
    const { n, p50, p95, max } = summary[step]!;
    if (n === 0) continue;
    console.log(
      `  ${step.padEnd(14)} ${String(n).padStart(3)} ${String(p50).padStart(6)} ${String(p95).padStart(6)} ${String(max).padStart(6)}`,
    );
  }
  return summary;
}

interface TraceSpan {
  readonly name: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly attributes: Record<string, unknown>;
}

/** Spans whose name is asked for, oldest first. The server writes them about once a second. */
export function readSpans(tracePath: string, names: ReadonlySet<string>): Array<TraceSpan> {
  const spans: Array<TraceSpan> = [];
  for (const suffix of [".5", ".4", ".3", ".2", ".1", ""]) {
    const path = `${tracePath}${suffix}`;
    if (!NodeFS.existsSync(path)) continue;
    for (const line of NodeFS.readFileSync(path, "utf8").split("\n")) {
      if (line === "") continue;
      const span = JSON.parse(line) as {
        name: string;
        startTimeUnixNano: string;
        durationMs: number;
        attributes?: Record<string, unknown>;
      };
      if (!names.has(span.name)) continue;
      spans.push({
        name: span.name,
        startMs: Number(BigInt(span.startTimeUnixNano) / 1_000n) / 1_000,
        durationMs: span.durationMs,
        attributes: span.attributes ?? {},
      });
    }
  }
  return spans.sort((left, right) => left.startMs - right.startMs);
}

/** When each run of a chat was stored and when it changed state. */
function runTimes(dbPath: string, threadId: string, sinceMs: number) {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT event_type AS type, occurred_at AS at,
                json_extract(payload_json, '$.status') AS status
         FROM orchestration_events
         WHERE aggregate_kind = 'thread' AND stream_id = ? AND event_type IN ('run.created', 'run.updated')
         ORDER BY sequence`,
      )
      .all(threadId) as Array<{ type: string; at: string; status: string | null }>;
    const times: { stored?: number; ready?: number; running?: number } = {};
    for (const row of rows) {
      const at = Date.parse(row.at);
      if (at < sinceMs) continue;
      if (row.type === "run.created" && times.stored === undefined) times.stored = at;
      if (row.status === "starting" && times.ready === undefined) times.ready = at;
      if (row.status === "running" && times.running === undefined) times.running = at;
    }
    return times;
  } finally {
    db.close();
  }
}

function threadsByTitle(dbPath: string, prefix: string): ReadonlyMap<string, string> {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT thread_id AS id, json_extract(payload_json, '$.title') AS title
         FROM orchestration_v2_projection_threads
         WHERE substr(json_extract(payload_json, '$.title'), 1, ?) = ?`,
      )
      .all(prefix.length, prefix) as Array<{ id: string; title: string }>;
    return new Map(rows.map((row) => [row.title, row.id]));
  } finally {
    db.close();
  }
}

interface SentStart {
  readonly label: string;
  readonly threadId: string;
  /** What the prompt carries, to find the process that got it. */
  readonly agent: number;
  readonly sentAt: number;
  readonly acceptedAt?: number;
}

const TURN_START_SPAN = "orchestrationV2.providerTurnStart.start";

/** Joins the server's stored events, its trace and the agents' own log into one line per start. */
export function buildTimelines(
  ctx: Pick<TimelineContext, "dbPath" | "tracePath" | "agentLogPath">,
  starts: ReadonlyArray<SentStart>,
): Array<Timeline> {
  const marks = readMarks(ctx.agentLogPath);
  const picks = readSpans(ctx.tracePath, new Set([TURN_START_SPAN]));
  return starts.map((start) => {
    const at = (ts: number | undefined) => (ts === undefined ? undefined : ts - start.sentAt);
    const prompt = marks.find(
      (mark) => mark.step === "prompt" && mark.agent === start.agent && mark.ts >= start.sentAt,
    );
    const own = (step: string) =>
      marks.find(
        (mark) => mark.step === step && mark.pid === prompt?.pid && mark.ts >= start.sentAt,
      );
    const times = runTimes(ctx.dbPath, start.threadId, start.sentAt);
    const pick = picks.find(
      (span) =>
        span.attributes["orchestration_v2.thread_id"] === start.threadId &&
        span.startMs >= start.sentAt,
    );
    const steps: Partial<Record<StepName, number | undefined>> = {
      runStored: at(times.stored),
      accepted: at(start.acceptedAt),
      ready: at(times.ready),
      picked: at(pick?.startMs),
      processStart: at(own("process")?.startedAt),
      processUp: at(own("process")?.ts),
      handshake: at(own("initialize")?.ts),
      session: at((own("session/new") ?? own("session/load") ?? own("session/resume"))?.ts),
      running: at(times.running),
      prompt: at(prompt?.ts),
      firstUpdate: at(own("first-update")?.ts),
    };
    return {
      label: start.label,
      ...Object.fromEntries(Object.entries(steps).filter(([, value]) => value !== undefined)),
    };
  });
}

const uuid = () => NodeCrypto.randomUUID();

export const promptText = (input: {
  readonly agent: number;
  readonly durationMs: number;
  readonly intervalMs: number;
  readonly extra?: string;
}) =>
  `Stream: durationMs=${input.durationMs} intervalMs=${input.intervalMs} agent=${input.agent} ${input.extra ?? ""}`;

export const sendMessage = (
  ctx: Pick<TimelineContext, "client">,
  threadId: ThreadId,
  text: string,
) =>
  ctx.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`timeline-send-${uuid()}`),
    threadId,
    messageId: MessageId.make(`timeline-message-${uuid()}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

const traceFlushMs = 1_600;

export interface StartOptions {
  readonly storm: number;
  readonly isolation: "shared" | "worktree";
  readonly singles: number;
  /** Chats that stream while the starts are timed. */
  readonly busy: ReadonlyArray<ThreadId>;
  readonly controlThreadId: ThreadId;
  readonly leadThreadId: ThreadId;
  readonly intervalMs: number;
  readonly onStormStart?: () => void;
}

/** Times a warm chat, a cold chat, a new chat, then many `delegate_task` calls at once. */
export async function runStartTimeline(ctx: TimelineContext, options: StartOptions) {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  let nextAgent = 10_000;
  const waitFor = (step: string, agent: number, since: number) =>
    waitForMarks(
      ctx.agentLogPath,
      (marks) =>
        marks.some((mark) => mark.step === step && mark.agent === agent && mark.ts >= since),
      30_000,
      `${step} of ${agent}`,
    );

  if (options.busy.length > 0) {
    const startedAt = Date.now();
    await run(
      Effect.forEach(
        options.busy,
        (threadId, index) =>
          sendMessage(
            ctx,
            threadId,
            promptText({
              agent: 20_000 + index,
              durationMs: 600_000,
              intervalMs: options.intervalMs,
            }),
          ),
        { concurrency: 10, discard: true },
      ),
    );
    await waitForMarks(
      ctx.agentLogPath,
      (marks) =>
        marks.filter((mark) => mark.step === "first-update" && (mark.agent ?? 0) >= 20_000)
          .length >= options.busy.length,
      45_000,
      "the busy chats",
    );
    console.log(
      `[timeline] ${options.busy.length} busy chats up after ${Date.now() - startedAt} ms`,
    );
  }

  // One chat, sent to again and again: the first start is cold, the rest have a live process.
  const inChat: Array<SentStart> = [];
  for (let index = 0; index <= options.singles; index += 1) {
    const agent = nextAgent++;
    const sentAt = Date.now();
    await run(
      sendMessage(
        ctx,
        options.controlThreadId,
        promptText({ agent, durationMs: 300, intervalMs: 50 }),
      ),
    );
    inChat.push({
      label: index === 0 ? "cold" : "warm",
      threadId: options.controlThreadId,
      agent,
      sentAt,
      acceptedAt: Date.now(),
    });
    await waitFor("end", agent, sentAt);
    await sleep(700);
  }

  const launched: Array<SentStart> = [];
  for (let index = 0; index < options.singles; index += 1) {
    const agent = nextAgent++;
    const threadId = ThreadId.make(`timeline-new-${uuid()}`);
    const sentAt = Date.now();
    await run(
      ctx.client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
        commandId: CommandId.make(`timeline-launch-${uuid()}`),
        threadId,
        projectId: ctx.projectId,
        title: `Timeline ${index}`,
        modelSelection: { instanceId: ctx.instanceId, model: ctx.model },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          text: promptText({ agent, durationMs: 300, intervalMs: 50 }),
          attachments: [],
        },
      }),
    );
    launched.push({ label: "new", threadId, agent, sentAt, acceptedAt: Date.now() });
    await waitFor("end", agent, sentAt);
    await sleep(700);
  }

  // The lead delegates everything in one go, through the server's own MCP.
  const leadAgent = 30_000;
  const childMs = 20_000;
  options.onStormStart?.();
  await run(
    sendMessage(
      ctx,
      options.leadThreadId,
      promptText({
        agent: leadAgent,
        durationMs: 60_000,
        intervalMs: options.intervalMs,
        extra: `delegate=${options.storm} childMs=${childMs} isolation=${options.isolation} `,
      }),
    ),
  );
  const isStormChild = (mark: AgentMark) => mark.agent !== undefined && mark.agent < options.storm;
  const marks = await waitForMarks(
    ctx.agentLogPath,
    (all) =>
      all.filter((mark) => mark.step === "first-update" && isStormChild(mark)).length >=
        options.storm || all.some((mark) => mark.step === "delegate-failed"),
    45_000,
    "the storm's first updates",
  );
  await sleep(traceFlushMs);
  const delegated = marks.filter((mark) => mark.step === "delegated");
  const refused = delegated.filter((mark) => mark.ok !== true);
  if (refused.length > 0) console.log(`[timeline] refused delegations: ${refused[0]!.answer}`);
  for (const mark of marks.filter((entry) => entry.step === "delegate-failed"))
    console.log(`[timeline] delegate failed: ${mark.error}`);
  const firstSend = Math.min(...delegated.map((mark) => mark.startedAt ?? Infinity));
  const children = threadsByTitle(ctx.dbPath, "Storm ");
  const storm = delegated.flatMap((mark) => {
    const threadId = children.get(`Storm ${mark.agent}`);
    if (mark.ok !== true || threadId === undefined) return [];
    return [
      { label: "delegated", threadId, agent: mark.agent!, sentAt: firstSend, acceptedAt: mark.ts },
    ];
  });
  const chat = buildTimelines(ctx, inChat);
  return {
    warm: printSummary("message in a chat with a live process", chat.slice(1)),
    cold: printSummary("message in a chat without a process", chat.slice(0, 1)),
    new: printSummary("new chat", buildTimelines(ctx, launched)),
    storm: printSummary(
      `${options.storm} delegate_task calls at once, ${options.isolation}`,
      buildTimelines(ctx, storm),
    ),
  };
}

export interface RestartOptions {
  readonly chats: ReadonlyArray<ThreadId>;
  readonly intervalMs: number;
  readonly signal: "SIGTERM" | "SIGKILL";
  readonly stop: (signal: "SIGTERM" | "SIGKILL") => Promise<number>;
  readonly start: () => NodeChildProcess.ChildProcess;
  readonly origin: string;
  /** Opens a client on the new server and resolves once it holds the chat list. */
  readonly connect: () => Promise<void>;
}

/** Fills the server with running agents, before `restartUnderLoad` cuts them. */
export async function startRunningChats(ctx: TimelineContext, options: RestartOptions) {
  await Effect.runPromise(
    Effect.forEach(
      options.chats,
      (threadId, index) =>
        sendMessage(
          ctx,
          threadId,
          promptText({ agent: index, durationMs: 600_000, intervalMs: options.intervalMs }),
        ),
      { concurrency: 10, discard: true },
    ),
  );
  await waitForMarks(
    ctx.agentLogPath,
    (marks) => marks.filter((mark) => mark.step === "first-update").length >= options.chats.length,
    45_000,
    "the running chats",
  );
  await sleep(3_000);
}

/** Stops the server under its running agents, starts it again and times everyone's way back. */
export async function restartUnderLoad(
  ctx: Pick<TimelineContext, "dbPath" | "tracePath" | "agentLogPath">,
  options: RestartOptions,
) {
  const stopMs = await options.stop(options.signal);
  const before = readMarks(ctx.agentLogPath).length;
  const startedAt = Date.now();
  const server = options.start();
  let httpMs = 0;
  let clientMs = 0;
  let slowestAnswerMs = 0;
  let probing = true;
  const probe = (async () => {
    while (probing) {
      const sentAt = Date.now();
      const ok = await fetch(`${options.origin}/api/auth/session`).then(
        async (response) => {
          await response.arrayBuffer();
          return response.status < 500;
        },
        () => false,
      );
      if (ok && httpMs === 0) {
        httpMs = Date.now() - startedAt;
        void options.connect().then(() => {
          clientMs = Date.now() - startedAt;
        });
      } else if (ok) slowestAnswerMs = Math.max(slowestAnswerMs, Date.now() - sentAt);
      await sleep(25);
    }
  })();
  const isResumed = (mark: AgentMark) => mark.step === "first-update";
  await waitForMarks(
    ctx.agentLogPath,
    (marks) =>
      marks.slice(before).filter(isResumed).length >= options.chats.length ||
      server.exitCode !== null,
    45_000,
    "the chats to continue",
  );
  probing = false;
  await probe;
  await sleep(traceFlushMs);
  const fresh = readMarks(ctx.agentLogPath).slice(before);
  const timesOf = (step: string) =>
    fresh.filter((mark) => mark.step === step).map((mark) => mark.ts - startedAt);
  const spread = (values: ReadonlyArray<number>) => ({
    n: values.length,
    first: values.length === 0 ? null : Math.min(...values),
    p50: percentile(values, 0.5),
    max: percentile(values, 1),
  });
  const db = new NodeSqlite.DatabaseSync(ctx.dbPath, { readOnly: true });
  const runsPerChat = db
    .prepare(
      `SELECT status, COUNT(*) AS count FROM orchestration_v2_projection_runs GROUP BY status`,
    )
    .all();
  db.close();
  const result = {
    signal: options.signal,
    stopMs,
    httpMs,
    clientMs,
    slowestAnswerMs,
    processStart: spread(
      fresh.filter((mark) => mark.step === "process").map((mark) => mark.startedAt! - startedAt),
    ),
    session: spread([...timesOf("session/load"), ...timesOf("session/new")]),
    prompt: spread(timesOf("prompt")),
    firstUpdate: spread(timesOf("first-update")),
    runs: runsPerChat,
  };
  console.log(
    `\n[timeline] restart with ${options.chats.length} running agents\n${JSON.stringify(result, null, 2)}`,
  );
  return result;
}

/** Subscribes to the chat list and resolves on its first frame. */
export const firstShellFrame = (client: LoadClient) =>
  client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.take(1), Stream.runDrain);

export const agentLogPathFor = (runDir: string) => NodePath.join(runDir, "agents.ndjson");
