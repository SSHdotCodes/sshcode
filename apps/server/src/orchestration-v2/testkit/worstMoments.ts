// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Fake programs are files, and OpenCode is asked over HTTP.
/**
 * Every agent program at its worst moment, through the whole orchestrator: the real driver of
 * the program starts a fake one (`fixtures/worst_moments`), which then dies, goes quiet or
 * writes garbage. `playMoment` tells what the person sees in the chat, and what a lead that
 * waits for the same work as a subagent is told.
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as FileSystem from "effect/FileSystem";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as InternetReach from "../../provider/internetReach.ts";
import * as ProviderInstanceRegistryHydration from "../../provider/ProviderInstanceRegistryHydration.ts";
import * as ResetCreditCoordinator from "../../provider/resetCreditCoordinator.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as EffectWorker from "../EffectWorker.ts";
import { taskReference } from "../taskReference.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
import * as ProviderRetryWorker from "../ProviderRetryWorker.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import * as ProviderTurnStartServiceTestkit from "../ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";

const fixtures = NodeURL.fileURLToPath(new URL("./fixtures/worst_moments", import.meta.url));

export const MOMENTS = [
  "killed-answering",
  "killed-asking",
  "silent",
  "garbage",
  "broken-message",
  "huge-line",
  "exit-zero",
  "ends-twice",
  "answer-after-stop",
  "signed-out",
  "disk-full",
] as const;
export type Moment = (typeof MOMENTS)[number];

/** One program: the driver that starts it and the fake that speaks its protocol. */
interface Program {
  readonly driver: string;
  readonly fake: string;
  readonly model: string;
  /** Its settings, given the path of an executable that is the fake. */
  readonly config: (executable: string, home: string) => Record<string, unknown>;
  readonly environment?: (home: string) => Record<string, string>;
  /** Makes what starts `executable`, for a program SSHCode reads the launcher of. */
  readonly launcher?: (executable: string, home: string) => string;
}

const registryAgent = (agentId: string): Program => ({
  driver: "acpRegistry",
  fake: "acp.mjs",
  model: "default",
  config: (executable) => ({
    source: "local",
    agentId,
    copyOfRegistryAgent: true,
    commandPath: executable,
    commandArgs: [],
  }),
});

const piLike = (driver: string): Program => ({
  driver,
  fake: "pi.mjs",
  model: "fake/fake-model",
  config: (executable) => ({ binaryPath: executable }),
});

export const PROGRAMS = {
  Claude: {
    driver: "claudeAgent",
    fake: "claude.mjs",
    model: "claude-sonnet-5-6",
    config: (executable, home) => ({
      binaryPath: executable,
      homePath: NodePath.join(home, ".claude"),
    }),
  },
  Codex: {
    driver: "codex",
    fake: "codex.mjs",
    model: "gpt-5.6",
    config: (executable, home) => ({
      binaryPath: executable,
      homePath: NodePath.join(home, ".codex"),
    }),
  },
  "OpenCode 2": {
    driver: "opencode",
    fake: "opencode2.mjs",
    model: "fake/fake-model",
    config: (executable) => ({ binaryPath: executable }),
  },
  "OpenCode 1": {
    driver: "opencode",
    fake: "opencode1.mjs",
    model: "fake/fake-model",
    config: (executable) => ({ binaryPath: executable }),
  },
  /** A library in the server's own process; the test puts its fake in the place of the SDK. */
  Cursor: {
    driver: "cursor",
    fake: "cursor.mjs",
    model: "composer-2.5",
    environment: (home) => ({ CURSOR_API_KEY: home }),
    config: (executable) => ({ binaryPath: executable }),
  },
  Muse: {
    driver: "muse",
    fake: "muse.mjs",
    model: "muse-spark-1.3",
    config: (executable) => ({ binaryPath: executable }),
  },
  Pi: piLike("pi"),
  "Step Code": piLike("stepCode"),
  Kimi: registryAgent("kimi"),
  Copilot: registryAgent("github-copilot-cli"),
  Qwen: registryAgent("qwen-code"),
  Hermes: {
    ...registryAgent("hermes"),
    config: (executable) => ({ source: "local", commandPath: executable, commandArgs: ["acp"] }),
  },
  MiniMax: {
    ...registryAgent("minimax-code"),
    environment: (home) => ({ MINIMAX_DATA_DIR: NodePath.join(home, "data") }),
  },
  Vibe: {
    ...registryAgent("mistral-vibe"),
    launcher: (executable, home) => {
      const python = NodePath.join(home, "venv/bin/python");
      NodeFS.mkdirSync(NodePath.dirname(python), { recursive: true });
      NodeFS.renameSync(executable, python);
      return `#!/bin/sh\nexec "${python}" -m vibe.acp.entrypoint "$@"\n`;
    },
  },
  Devin: registryAgent("devin"),
  Kiro: registryAgent("kiro"),
  Grok: {
    driver: "grok",
    fake: "acp.mjs",
    model: "default",
    config: (executable, home) => ({
      binaryPath: executable,
      homePath: NodePath.join(home, ".grok"),
    }),
  },
  Gemini: {
    driver: "antigravity",
    fake: "acp.mjs",
    model: "gemini-3.8-flash-medium",
    environment: () => ({ WORST_MODEL_SETTING: "yes" }),
    config: (executable, home) => {
      // An Antigravity release is a folder with a second program in it.
      NodeFS.copyFileSync(executable, NodePath.join(home, "localharness_external"));
      return { binaryPath: executable, authMethod: "gemini-api-key", apiKey: "made-up" };
    },
  },
} satisfies Record<string, Program> as Record<string, Program>;

const driverKinds = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "stepCode",
  "acpRegistry",
];

/** An executable that runs the fake of a program, whatever arguments and environment it gets. */
function writeExecutable(home: string, name: string, program: Program): string {
  const path = NodePath.join(home, slug(name));
  const write = (script: string) => {
    NodeFS.writeFileSync(path, script);
    NodeFS.chmodSync(path, 0o755);
  };
  write(`#!/bin/sh\nexec '${process.execPath}' '${NodePath.join(fixtures, program.fake)}' "$@"\n`);
  if (program.launcher !== undefined) write(program.launcher(path, home));
  return path;
}

const slug = (name: string) => name.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
const instanceIdOf = (program: string, moment: string) =>
  ProviderInstanceId.make(`${slug(program)}-${moment}`);
const threadIdOf = (program: string, moment: string, role: string) =>
  ThreadId.make(`thread:${slug(program)}:${moment}:${role}`);

/** A subagent's lead runs on a program of its own, so that only the subagent has the moment. */
const LEAD = ["Kimi", "lead"] as const;

/** Fakes answer on this computer; nothing else is asked, such as what the newest version is. */
const layerLocalFetch = Layer.provideMerge(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.Fetch, (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost"
      ? globalThis.fetch(input, init)
      : Promise.reject(new TypeError("fetch failed"));
  }),
);

/** The whole server, with an account of its own per program and moment. */
export function layerWorstMoments(
  folder: string,
  programs: ReadonlyArray<string>,
  moments: ReadonlyArray<string> = MOMENTS,
  database = NodePath.join(folder, "worst.sqlite"),
) {
  const work = NodePath.join(folder, "work");
  const base = NodePath.join(folder, "base");
  const providerInstances: Record<string, unknown> = {};
  for (const directory of [work, base]) NodeFS.mkdirSync(directory, { recursive: true });
  const played = programs.flatMap((name) => moments.map((moment) => [name, moment] as const));
  for (const [name, moment] of [LEAD, ...played]) {
    const program = PROGRAMS[name]!;
    const home = NodePath.join(folder, slug(name), moment);
    NodeFS.mkdirSync(home, { recursive: true });
    providerInstances[instanceIdOf(name, moment)] = {
      driver: ProviderDriverKind.make(program.driver),
      displayName: name,
      enabled: true,
      environment: Object.entries({
        HOME: home,
        // After a long outage the idle program has closed. Pi needs its real session file.
        ...(moment === "restart" || moment === "offline" ? { WORST_RESTART_HOME: home } : {}),
        ...program.environment?.(home),
      }).map(([variable, value]) => ({ name: variable, value, sensitive: false })),
      config: program.config(writeExecutable(home, name, program), home),
    };
  }
  const layerPlatform = Layer.merge(
    NodeServices.layer,
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused title link"),
    }),
  );
  const layerConfig = ServerConfig.layerTest(work, base).pipe(Layer.provide(layerPlatform));
  const layerSettings = ServerSettings.layerTest({
    providers: Object.fromEntries(driverKinds.map((kind) => [kind, { enabled: false }])),
    providerInstances,
  } as never);
  const layerBackground = BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    Layer.provide(layerSettings),
  );
  const layerRegistry = ProviderInstanceRegistryHydration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        layerSettings,
        ServerSecretStore.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerPlatform)),
        NodeServices.layer,
        layerLocalFetch,
        OpenCodeRuntime.layer.pipe(
          Layer.provide(OpenCodeServerLedger.layerTest),
          Layer.provide(layerPlatform),
        ),
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
        ProviderLatestVersions.layer,
        ModelManifest.layerTest,
        AntigravityInstallation.AntigravityInstallation.layer.pipe(
          Layer.provide(layerConfig),
          Layer.provide(layerLocalFetch),
          Layer.provide(layerPlatform),
        ),
        Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "unused" }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
          ),
        }),
      ),
    ),
  );
  return Layer.merge(
    ProviderContinuationService.layer,
    ProviderRetryWorker.layer.pipe(Layer.provide(InternetReach.layer)),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(Scheduler.layer, ProviderContinuationRequests.layer, IdAllocator.layer),
    ),
    Layer.provideMerge(Layer.merge(RuntimeLayer.layer, ProjectionStore.layer)),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(database)),
    Layer.provide(
      Layer.mock(CheckpointStore.CheckpointStore)({
        isGitRepository: () => Effect.succeed(false),
        fromAnotherFolder: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerRegistry),
    Layer.provide(ResetCreditCoordinator.layer),
    Layer.provide(layerBackground),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(layerPlatform),
    Layer.provide(McpProviderSessions.layer),
  );
}

/** Starts what a server starts: recovery, then the worker that runs provider turns. */
export const startWorstMoments = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
  yield* recovery.recover;
  yield* orchestrator.recoverDelegatedTasks;
  yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
});

const OPEN = new Set(["queued", "preparing", "pending", "starting", "running", "waiting"]);

/** What stands in a chat after its moment. */
interface Seen {
  readonly run: string;
  /** The words of the failed row, if there is one. */
  readonly failure: string | null;
  readonly failureClass: string | null;
  readonly retryable: boolean | null;
  /** What the agent said, in one text. */
  readonly said: string;
  /** Rows, requests and runs that still look alive. */
  readonly open: ReadonlyArray<string>;
}

/** The run that answers the person's message `which`, not one the program started by itself. */
const runOf = (chat: OrchestrationV2ThreadProjection, which: number) => {
  const message = chat.messages.filter(
    (candidate) => candidate.role === "user" && candidate.createdBy === "user",
  )[which - 1];
  return chat.runs.find((candidate) => candidate.id === message?.runId);
};

/** What still looks alive in a chat. */
const openIn = (chat: OrchestrationV2ThreadProjection): ReadonlyArray<string> => [
  ...chat.runs.flatMap((run) => (OPEN.has(run.status) ? [`run ${run.ordinal} ${run.status}`] : [])),
  ...chat.turnItems.flatMap((item) =>
    OPEN.has(item.status) ? [`${item.type} ${item.status}`] : [],
  ),
  ...chat.runtimeRequests.flatMap((request) =>
    request.status === "pending" ? [`request ${request.status}`] : [],
  ),
  ...chat.nodes.flatMap((node) => (OPEN.has(node.status) ? [`node ${node.kind}`] : [])),
];

const look = (chat: OrchestrationV2ThreadProjection, which: number): Seen => {
  const run = runOf(chat, which);
  const items = chat.turnItems.filter((item) => item.runId === run?.id);
  const error = items.findLast((item) => item.type === "error");
  const failure = error?.type === "error" ? error.failure : undefined;
  return {
    run: run?.status ?? "none",
    failure: failure?.message ?? null,
    failureClass: failure?.class ?? null,
    retryable: failure?.retryable ?? null,
    said: items
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
      .join(" | "),
    open: openIn(chat),
  };
};

export interface Outcome {
  /** While the program is silent, before the person presses Stop. */
  readonly waiting?: Seen;
  readonly person: Seen;
  /** Every reason the session gave meanwhile, which the chat's banner and the lists show. */
  readonly banner: ReadonlyArray<string>;
  /** The same chat after the next message, which the program answers as it should. */
  readonly next: Seen;
  /** What a lead reads when a subagent on this program had the same moment. */
  readonly lead: string;
}

/**
 * The real clock, which can also run ahead: ten silent minutes then pass in seconds, for timers
 * that already wait as well. Small steps, since a long one reads as a computer that was asleep.
 */
export const makeSkippingClock = () => {
  const real = Clock.Clock.defaultValue();
  let ahead = 0;
  let skipped = Deferred.makeUnsafe<void>();
  const nanos = () => BigInt(ahead) * 1_000_000n;
  const now = () => real.currentTimeMillisUnsafe() + ahead;
  const sleepUntil = (due: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const left = due - now();
      return left <= 0
        ? Effect.yieldNow
        : Effect.raceFirst(real.sleep(Duration.millis(left)), Deferred.await(skipped)).pipe(
            Effect.andThen(sleepUntil(due)),
          );
    });
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() + nanos(),
    currentTimeNanos: Effect.sync(() => real.currentTimeNanosUnsafe() + nanos()),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe() + nanos(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe() + nanos()),
    sleep: (duration) => Effect.suspend(() => sleepUntil(now() + Duration.toMillis(duration))),
  };
  const jump = (duration: Duration.Input) =>
    Effect.suspend(() => {
      ahead += Duration.toMillis(duration);
      const due = skipped;
      skipped = Deferred.makeUnsafe();
      return Deferred.succeed(due, undefined).pipe(Effect.asVoid);
    });
  const skip = Effect.fnUntraced(function* (duration: Duration.Input) {
    for (let left = Duration.toMillis(duration); left > 0; left -= 5_000) {
      yield* jump(Math.min(left, 5_000));
      // What a timer set off reaches the chat before the next step.
      yield* real.sleep(Duration.millis(20));
    }
  });
  return { clock, skip, jump };
};

/** What a person and a lead do with the chats of one account. */
const makeHands = Effect.fnUntraced(function* (folder: string, program: string, moment: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const own: ModelSelection = {
    instanceId: instanceIdOf(program, moment),
    model: PROGRAMS[program]!.model,
  };
  const leadSelection: ModelSelection = { instanceId: instanceIdOf(...LEAD), model: "default" };
  const runtimeMode = moment === "killed-asking" ? "approval-required" : "full-access";
  let sent = 0;
  const id = (role: string) => `${slug(program)}:${moment}:${role}:${sent++}`;
  const chatOf = (threadId: ThreadId) => orchestrator.getThreadProjection(threadId);
  /** The chat as soon as an event of it makes it `ready`. */
  const until = (threadId: ThreadId, ready: (chat: OrchestrationV2ThreadProjection) => boolean) =>
    orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
      Stream.mapEffect(() => chatOf(threadId)),
      Stream.filter(ready),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const create = (threadId: ThreadId, modelSelection = own) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(id("create")),
      threadId,
      projectId: ProjectId.make("project:worst"),
      title: "Worst moment",
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: NodePath.join(folder, "work"),
    });
  const say = (threadId: ThreadId, text: string, modelSelection = own) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(id("send")),
      threadId,
      messageId: MessageId.make(id("message")),
      text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
    });
  /** A lead that waits for this task of a subagent on the account, and the subagent's chat. */
  const delegate = Effect.fnUntraced(function* (task: string, sameAccount = false) {
    const lead = threadIdOf(program, moment, "lead");
    const account = sameAccount ? own : leadSelection;
    yield* create(lead, account);
    yield* say(
      lead,
      sameAccount ? "Start a task. MOMENT:leader" : "Wait for it. MOMENT:silent",
      account,
    );
    const leading = (yield* until(lead, (candidate) =>
      candidate.runs.some((run) => run.status === "running" && run.rootNodeId !== null),
    )).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(id("delegate")),
      parentThreadId: lead,
      parentRunId: leading.id,
      parentNodeId: leading.rootNodeId!,
      task,
      title: "Worst",
      modelSelection: own,
      runtimeMode,
      interactionMode: "default",
      completionWake: "always",
    });
    return { lead, child: (yield* chatOf(lead)).subagents[0]?.childThreadId };
  });
  /** What the lead reads once the subagent ended. */
  const told = (lead: ThreadId) =>
    until(lead, (candidate) => candidate.subagents.some((entry) => !OPEN.has(entry.status))).pipe(
      Effect.map(({ subagents: [task] }) => `${task?.status}: ${task?.result ?? "nothing"}`),
    );
  const followUps = Effect.fnUntraced(function* (
    threadId: ThreadId,
    sends: ReadonlyArray<"auto" | "queue" | "steer">,
  ) {
    const sent = sends.map((_, i) => `dayword${i}`);
    for (const [i, mode] of sends.entries()) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id("send")),
        threadId,
        messageId: MessageId.make(id("message")),
        text: sent[i]!,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        ...(mode === "queue"
          ? { dispatchMode: { type: "queue_after_active" as const } }
          : { dispatchMode: { type: "start_immediately" as const }, deliveryIntent: mode }),
      });
    }
    return sent;
  });
  return { orchestrator, id, chatOf, until, create, say, delegate, told, followUps };
});

/**
 * Plays one moment in a chat of its own, and in a subagent of a lead. `silence` is what passes
 * while the silent program is watched, before the person presses Stop.
 */
export const playMoment = Effect.fn("playMoment")(function* (
  folder: string,
  program: string,
  moment: string,
  silence: Effect.Effect<void> = Effect.void,
) {
  const hands = yield* makeHands(folder, program, moment);
  const { orchestrator, id, chatOf, until, say } = hands;
  const stopped = moment === "silent" || moment === "answer-after-stop";
  const ended = (which: number) => (chat: OrchestrationV2ThreadProjection) => {
    const run = runOf(chat, which);
    return run !== undefined && !OPEN.has(run.status);
  };
  const asked = (chat: OrchestrationV2ThreadProjection) =>
    chat.runtimeRequests.some((request) => request.status === "pending");
  /** Ends the program that waits for an answer in this chat. */
  const killAsking = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* until(threadId, asked);
    const pid = NodePath.join(folder, slug(program), moment, "asking.pid");
    process.kill(Number(NodeFS.readFileSync(pid, "utf8")), "SIGKILL");
  });
  const spoke = (chat: OrchestrationV2ThreadProjection) =>
    chat.messages.some((message) => message.role === "assistant" && message.text.length > 0);
  const pressStop = Effect.fnUntraced(function* (threadId: ThreadId) {
    const run = (yield* until(threadId, spoke)).runs.find((candidate) =>
      OPEN.has(candidate.status),
    );
    if (run !== undefined)
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(id("stop")),
        threadId,
        runId: run.id,
      });
  });

  const chat = threadIdOf(program, moment, "chat");
  yield* hands.create(chat);
  const banner = new Set<string>();
  yield* orchestrator
    .streamStoredEventsFrom({
      threadId: chat,
      afterSequence: 0,
      eventType: "provider-session.updated",
    })
    .pipe(
      Stream.runForEach(({ event }) =>
        Effect.sync(() => {
          if (event.type === "provider-session.updated" && event.payload.lastError !== null)
            banner.add(event.payload.lastError);
        }),
      ),
      Effect.forkChild,
    );
  yield* say(chat, `Do it. MOMENT:${moment}`);
  let waiting: Seen | undefined;
  if (moment === "silent") {
    yield* until(chat, spoke);
    yield* silence;
    waiting = look(yield* chatOf(chat), 1);
  }
  if (moment === "killed-asking") yield* killAsking(chat);
  if (stopped) yield* pressStop(chat);
  yield* until(chat, ended(1));
  yield* say(chat, "Go on. MOMENT:fine");
  // Read once the next turn is over, so that whatever came late counts as well.
  const after = yield* until(
    chat,
    (candidate) => ended(2)(candidate) && candidate.runs.every((run) => !OPEN.has(run.status)),
  );
  const person = look(after, 1);
  const next = look(after, 2);

  const { lead, child } = yield* hands.delegate(`Do it. MOMENT:${moment}`);
  if (moment === "killed-asking" && child != null) yield* killAsking(child);
  if (stopped && child != null) yield* pressStop(child);
  return {
    ...(waiting === undefined ? {} : { waiting }),
    person,
    banner: [...banner],
    next,
    lead: yield* hands.told(lead),
  } satisfies Outcome;
});

/** The chats that lose their network: at once, after the first words, and one that is stopped. */
const OUTAGE_CHATS = { atOnce: "offline", midway: "cut-off", stopped: "offline" };

export interface OutageOutcome {
  readonly completedCommands: number;
  /** The turns of each chat: how each ended, whether it is tried again, and its words. */
  readonly chats: Record<
    string,
    { readonly waiting: ReadonlyArray<string>; readonly after: ReadonlyArray<string> }
  >;
  /** The reason a chat gives while it waits. */
  readonly failure: string | null;
  /** What still looks alive in any chat once all is over. */
  readonly open: ReadonlyArray<string>;
  /** Every prompt the program got, in which of its conversations, and whether it met a network. */
  readonly heard: ReadonlyArray<{
    readonly text: string;
    readonly offline: boolean;
    readonly session: string;
  }>;
  readonly lead: string;
}

/**
 * Four minutes offline with the lid open, then another 66 asleep, then back online.
 * `network` is what the server finds when it looks, and `skip` passes the time.
 */
export const playOutage = Effect.fn("playOutage")(function* (
  folder: string,
  program: string,
  network: { up: boolean },
  { skip, jump }: Pick<ReturnType<typeof makeSkippingClock>, "skip" | "jump">,
) {
  const hands = yield* makeHands(folder, program, "offline");
  const home = NodePath.join(folder, slug(program), "offline");
  const command = program === "Gemini" ? yield* holdProgram(home, "command") : undefined;
  const gone = NodePath.join(home, "offline");
  NodeFS.writeFileSync(gone, "");
  network.up = false;
  const chats = new Map<string, ThreadId>();
  for (const [role, moment] of Object.entries(OUTAGE_CHATS)) {
    const chat = threadIdOf(program, "offline", role);
    chats.set(role, chat);
    yield* hands.create(chat);
    yield* hands.say(chat, `Do it (${role}). MOMENT:${moment}`);
  }
  const { lead, child } = yield* hands.delegate("Do it (subagent). MOMENT:offline");
  chats.set("subagent", child!);
  const turns = (chat: OrchestrationV2ThreadProjection) =>
    chat.runs.map((run) =>
      [
        run.status,
        run.automaticProviderRetry?.status,
        ...chat.turnItems.flatMap((item) => {
          if (item.runId !== run.id) return [];
          if (item.type === "assistant_message") return [item.text.trim()];
          if (
            item.type === "error" &&
            (run.providerRetryContinuationOfRunId !== undefined ||
              run.automaticProviderRetry === undefined)
          )
            return [item.failure.message];
          return [];
        }),
      ]
        .filter(Boolean)
        .join(" "),
    );
  const lookAtAll = Effect.map(
    Effect.forEach(chats, ([role, chat]) =>
      Effect.map(hands.chatOf(chat), (seen) => [role, seen] as const),
    ),
    (entries) => new Map(entries),
  );
  for (const chat of chats.values())
    yield* hands.until(chat, (candidate) => candidate.runs[0]?.status === "failed");
  const stopped = chats.get("stopped")!;
  yield* hands.orchestrator.dispatch({
    type: "run.interrupt",
    commandId: CommandId.make(hands.id("stop")),
    threadId: stopped,
    runId: (yield* hands.chatOf(stopped)).runs[0]!.id,
    holdQueue: true,
  });
  if (command) {
    command.release();
    yield* hands.until(chats.get("midway")!, (chat) =>
      chat.turnItems.some(
        (item) => item.type === "command_execution" && item.status === "completed",
      ),
    );
  }
  yield* skip("4 minutes");
  yield* jump("66 minutes");
  yield* skip("5 seconds");
  const waiting = yield* lookAtAll;
  NodeFS.rmSync(gone);
  network.up = true;
  const idle = (chat: OrchestrationV2ThreadProjection) =>
    chat.runs.every((run) => !OPEN.has(run.status));
  const scheduled = (chat: OrchestrationV2ThreadProjection) =>
    chat.runs.some((run) => run.automaticProviderRetry?.status === "scheduled");
  // A retry can start while another chat still waits. Jumping the shared clock then
  // can expire the running program's stream between its prompt and the first reply.
  for (let jumps = 0; jumps < 60;) {
    const seen = [...(yield* lookAtAll).values()];
    if (!seen.some(scheduled)) break;
    const busy = seen.find((chat) => !idle(chat));
    if (busy) {
      yield* hands.until(busy.thread.id, idle);
      continue;
    }
    jumps += 1;
    yield* skip("5 seconds");
  }
  const over = (candidate: OrchestrationV2ThreadProjection) =>
    !scheduled(candidate) && idle(candidate);
  for (const chat of chats.values()) yield* hands.until(chat, over);
  const told = yield* hands.told(lead);
  // Nothing begins again later.
  yield* skip("2 minutes");
  const after = yield* lookAtAll;
  return {
    chats: Object.fromEntries(
      [...waiting].map(([role, seen]) => [
        role,
        { waiting: turns(seen), after: turns(after.get(role)!) },
      ]),
    ),
    failure: look(waiting.get("atOnce")!, 1).failure,
    open: [...after.values()].flatMap(openIn),
    completedCommands: after
      .get("midway")!
      .turnItems.filter((item) => item.type === "command_execution" && item.status === "completed")
      .length,
    heard: NodeFS.readFileSync(NodePath.join(home, "heard.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    lead: told,
  } satisfies OutageOutcome;
});

// A directory watch can miss the file created just after it starts on macOS.
// The program connects when it reaches the gate and continues on EOF, even
// when the day opened the gate before the program (re)started.
const holdProgram = Effect.fnUntraced(function* (home: string, gate: string) {
  const reached = Deferred.makeUnsafe<void>();
  const waiting = new Set<NodeNet.Socket>();
  let open = false;
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const listener = NodeNet.createServer((socket) => {
        socket.on("error", () => socket.destroy());
        socket.once("close", () => waiting.delete(socket));
        if (open) socket.end();
        else waiting.add(socket);
        Deferred.doneUnsafe(reached, Effect.void);
      });
      listener.once("error", (error) => resume(Effect.die(error)));
      listener.listen(0, "127.0.0.1", () => resume(Effect.succeed(listener)));
    }),
    (listener) =>
      Effect.sync(() => {
        listener.close();
        for (const socket of waiting) socket.destroy();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") return yield* Effect.die("Expected a TCP port.");
  NodeFS.mkdirSync(home, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, "gate-" + gate), String(address.port));
  return {
    reached: Deferred.await(reached),
    release() {
      open = true;
      for (const socket of waiting) socket.end();
    },
  };
});

/** Play a manual /compact through the actual adapter. The program holds its
 * reply until the following messages have arrived, even on a very slow server. */
export const playCompactDay = Effect.fn("playCompactDay")(
  function* (program: string, sends: ReadonlyArray<"auto" | "queue" | "steer">) {
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "compact-day-",
    });
    const home = NodePath.join(folder, slug(program), "compact");
    const summary = yield* holdProgram(home, "summary");
    return yield* Effect.gen(function* () {
      yield* startWorstMoments;
      const { orchestrator, create, until, say, followUps } = yield* makeHands(
        folder,
        program,
        "compact",
      );
      const threadId = threadIdOf(program, "compact", "chat");
      yield* create(threadId);
      yield* say(threadId, "Get ready.");
      const ready = yield* until(threadId, (chat) =>
        chat.runs.some((run) => !OPEN.has(run.status)),
      );
      if (runOf(ready, 1)?.status !== "completed") return ["the first message failed"];
      yield* say(threadId, "/compact");
      const compacting = yield* until(
        threadId,
        (chat) =>
          runOf(chat, 2)?.status === "running" || chat.runs.some((run) => run.status === "failed"),
      );
      if (runOf(compacting, 2)?.status !== "running") return ["did not start compacting"];
      const sent = yield* followUps(threadId, sends);
      const queued = yield* orchestrator.getThreadProjection(threadId);
      const issues: string[] = [];
      if (queued.runs.filter((r) => r.status === "queued").length !== sent.length)
        issues.push("messages did not wait for /compact");
      summary.release();
      const after = yield* until(
        threadId,
        (chat) =>
          chat.runs.some((r) => r.status === "failed") ||
          chat.runs.every((r) => !OPEN.has(r.status)),
      );
      if (
        after.runs.some((r) => r.status !== "completed") ||
        after.turnItems.filter((i) => i.type === "compaction" && i.status === "completed")
          .length !== 1
      )
        issues.push("the summary or a later turn failed");
      const heard =
        NodeFS.readFileSync(NodePath.join(home, "heard.log"), "utf8").match(/dayword\d+/gu) ?? [];
      if (sent.join() !== heard.join()) issues.push(`sent ${sent.join()}, heard ${heard.join()}`);
      return issues;
    }).pipe(Effect.scoped, Effect.provide(layerWorstMoments(folder, [program], ["compact"])));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

/** The first power cut catches a summary with a working subagent and two follow-ups.
 * The next catches recovery itself, before the effect worker can send the queue. */
export const playRestartDay = Effect.fn("playRestartDay")(
  function* (program: string, steerFirst: boolean, afterTasks: boolean) {
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "restart-day-",
    });
    const moment = "restart";
    const home = NodePath.join(folder, slug(program), moment);
    const leader = yield* holdProgram(home, "leader");
    const worker = yield* holdProgram(home, "worker");
    const summary = yield* holdProgram(home, "summary");
    const thread = threadIdOf(program, moment, "lead");
    const boot = (n: number) =>
      layerWorstMoments(folder, [program], [moment], NodePath.join(folder, n + ".sqlite"));
    const snapshot = (n: number) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Take the copy before the old runtime can end its turns during shutdown.
        yield* sql`VACUUM INTO ${NodePath.join(folder, n + ".sqlite")}`;
      });
    const words = yield* Effect.gen(function* () {
      yield* startWorstMoments;
      const { orchestrator, followUps, delegate, say, until } = yield* makeHands(
        folder,
        program,
        moment,
      );
      const { child } = yield* delegate("Report back. MOMENT:worker", true);
      if (!child) return yield* Effect.die("no child thread");
      yield* until(child, (chat) => chat.messages.some((m) => m.role === "assistant"));
      leader.release();
      yield* until(thread, (chat) => runOf(chat, 1)?.status === "completed");
      yield* say(thread, "/compact");
      yield* until(thread, (chat) => runOf(chat, 2)?.status === "running");
      // The projection can show "running" before the driver has received the command.
      yield* summary.reached;
      const words = yield* followUps(thread, steerFirst ? ["steer", "queue"] : ["queue", "steer"]);
      const queued = yield* orchestrator.getThreadProjection(thread);
      if (queued.runs.filter((r) => r.status === "queued").length !== 2)
        return yield* Effect.die("follow-ups did not wait for compaction");
      yield* snapshot(1);
      return words;
    }).pipe(Effect.scoped, Effect.provide(boot(0)));
    yield* Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).recover;
      if (afterTasks) yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
      yield* snapshot(2);
    }).pipe(Effect.scoped, Effect.provide(boot(1)));
    summary.release();
    worker.release();
    return yield* Effect.gen(function* () {
      yield* startWorstMoments;
      const { until } = yield* makeHands(folder, program, moment);
      const done = yield* until(
        thread,
        (chat) =>
          // The worker may have claimed the report but not started its delivery turn yet.
          chat.subagents.every(
            (task) =>
              !OPEN.has(task.status) &&
              task.completionDelivery?.state !== "pending" &&
              task.completionDelivery?.state !== "claimed",
          ) && chat.runs.every((r) => !OPEN.has(r.status)),
      );
      const issues: string[] = [];
      const log = NodeFS.readFileSync(NodePath.join(home, "heard.log"), "utf8");
      const heard = log.match(/dayword\d+/gu) ?? [];
      if (words.join() !== heard.join()) issues.push(`sent ${words.join()}, heard ${heard.join()}`);
      const task = done.subagents[0];
      if (done.subagents.length !== 1 || task?.status !== "completed" || !task.result)
        issues.push("expected one finished subagent with a result");
      else {
        const reference = taskReference(task.id);
        const result = task.result;
        const reports = log
          .split("\n")
          .filter((line) => line.includes(reference) && line.includes(result));
        if (reports.length !== 1) issues.push(`lead got ${reports.length} reports`);
      }
      for (const word of words) {
        const matches = done.messages.filter((m) => m.role === "user" && m.text === word);
        if (
          matches.length !== 1 ||
          done.runs.find((r) => r.id === matches[0]?.runId)?.status !== "completed"
        )
          issues.push("missing or incomplete " + word);
      }
      return issues;
    }).pipe(Effect.scoped, Effect.provide(boot(2)));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

/** A command from a stopped turn answers during the next one. Two new calls
 * have the same native id, but their commands, handles and outputs differ. */
export const playCallDay = Effect.fn("playCallDay")(
  function* (order: string, late: string, replay: boolean, stop: boolean, delayedStart = false) {
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "call-day-",
    });
    return yield* Effect.gen(function* () {
      yield* startWorstMoments;
      const { orchestrator, create, until, say, id } = yield* makeHands(folder, "Codex", "calls");
      const threadId = threadIdOf("Codex", "calls", "chat");
      yield* create(threadId);
      if (stop) {
        yield* say(threadId, "MOMENT:calls-stop");
        const first = yield* until(threadId, (chat) =>
          chat.turnItems.some((item) => item.type === "command_execution"),
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          threadId,
          commandId: CommandId.make(id("stop")),
          runId: runOf(first, 1)!.id,
        });
        yield* until(threadId, (chat) => !OPEN.has(runOf(chat, 1)!.status));
      }
      yield* say(
        threadId,
        `MOMENT:calls-next ${order} ${late} ${replay ? "replay" : ""} ${delayedStart ? "start-last" : ""}`,
      );
      const position = stop ? 2 : 1;
      const after = yield* until(threadId, (chat) => {
        const current = runOf(chat, position);
        return current !== undefined && !OPEN.has(current.status);
      });
      const issues = [...openIn(after)];
      const run = runOf(after, position);
      if (run?.status !== "completed" || after.runs.length !== position)
        issues.push("the next turn failed or repeated");
      const commands = after.turnItems.filter((item) => item.type === "command_execution");
      if (commands.length !== position + 1) issues.push(`saw ${commands.length} commands`);
      for (const n of [1, 2]) {
        const matches = commands.filter((c) => c.input === `echo ${n}`);
        const c = matches[0];
        if (
          matches.length !== 1 ||
          c?.status !== "completed" ||
          c.runId !== run?.id ||
          c.output !== `result ${n}`
        )
          issues.push(`command ${n} has the wrong row or result`);
      }
      if (
        stop &&
        !commands.some(
          (c) =>
            c.runId === runOf(after, 1)?.id && c.input === "echo 0" && c.status === "interrupted",
        )
      )
        issues.push("lost or reopened the stopped command");
      if (issues.length)
        issues.push(commands.map((c) => `${c.input} ${c.status} ${c.output}`).join(", "));
      return issues;
    }).pipe(Effect.scoped, Effect.provide(layerWorstMoments(folder, ["Codex"], ["calls"])));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);
