// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Fake programs are files, and OpenCode is asked over HTTP.
/**
 * Every agent program at its worst moment, through the whole orchestrator: the real driver of
 * the program starts a fake one (`fixtures/worst_moments`), which then dies, goes quiet or
 * writes garbage. `playMoment` tells what the person sees in the chat, and what a lead that
 * waits for the same work as a subagent is told.
 */
import * as NodeFS from "node:fs";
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
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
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
import * as ProviderInstanceRegistryHydration from "../../provider/ProviderInstanceRegistryHydration.ts";
import * as ResetCreditCoordinator from "../../provider/resetCreditCoordinator.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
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
    environment: () => ({ CURSOR_API_KEY: "made-up" }),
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
      environment: Object.entries({ HOME: home, ...program.environment?.(home) }).map(
        ([variable, value]) => ({ name: variable, value, sensitive: false }),
      ),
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
  return ProviderContinuationService.layer.pipe(
    Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
    Layer.provideMerge(RuntimeLayer.layer),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(SqlitePersistence.layerFromPath(NodePath.join(folder, "worst.sqlite"))),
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
    open: [
      ...chat.runs.flatMap((entry) =>
        OPEN.has(entry.status) ? [`run ${entry.ordinal} ${entry.status}`] : [],
      ),
      ...chat.turnItems.flatMap((item) =>
        OPEN.has(item.status) ? [`${item.type} ${item.status}`] : [],
      ),
      ...chat.runtimeRequests.flatMap((request) =>
        request.status === "pending" ? [`request ${request.status}`] : [],
      ),
      ...chat.nodes.flatMap((node) => (OPEN.has(node.status) ? [`node ${node.kind}`] : [])),
    ],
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
  const skip = Effect.fnUntraced(function* (duration: Duration.Input) {
    for (let left = Duration.toMillis(duration); left > 0; left -= 5_000) {
      ahead += Math.min(left, 5_000);
      const due = skipped;
      skipped = Deferred.makeUnsafe();
      yield* Deferred.succeed(due, undefined);
      // What a timer set off reaches the chat before the next step.
      yield* real.sleep(Duration.millis(20));
    }
  });
  return { clock, skip };
};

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
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const modelSelection: ModelSelection = {
    instanceId: instanceIdOf(program, moment),
    model: PROGRAMS[program]!.model,
  };
  const leadSelection: ModelSelection = { instanceId: instanceIdOf(...LEAD), model: "default" };
  const runtimeMode = moment === "killed-asking" ? "approval-required" : "full-access";
  const stopped = moment === "silent" || moment === "answer-after-stop";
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
  const create = (threadId: ThreadId, modelSelection: ModelSelection) =>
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
  const say = (threadId: ThreadId, modelSelection: ModelSelection, text: string) =>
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
  yield* create(chat, modelSelection);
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
  yield* say(chat, modelSelection, `Do it. MOMENT:${moment}`);
  let waiting: Seen | undefined;
  if (moment === "silent") {
    yield* until(chat, spoke);
    yield* silence;
    waiting = look(yield* chatOf(chat), 1);
  }
  if (moment === "killed-asking") yield* killAsking(chat);
  if (stopped) yield* pressStop(chat);
  yield* until(chat, ended(1));
  yield* say(chat, modelSelection, "Go on. MOMENT:fine");
  // Read once the next turn is over, so that whatever came late counts as well.
  const after = yield* until(
    chat,
    (candidate) => ended(2)(candidate) && candidate.runs.every((run) => !OPEN.has(run.status)),
  );
  const person = look(after, 1);
  const next = look(after, 2);

  const lead = threadIdOf(program, moment, "lead");
  yield* create(lead, leadSelection);
  yield* say(lead, leadSelection, "Wait for it. MOMENT:silent");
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
    task: `Do it. MOMENT:${moment}`,
    title: "Worst",
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    completionWake: "always",
  });
  const child = (yield* chatOf(lead)).subagents[0]?.childThreadId;
  if (moment === "killed-asking" && child != null) yield* killAsking(child);
  if (stopped && child != null) yield* pressStop(child);
  const task = (yield* until(lead, (candidate) =>
    candidate.subagents.some((entry) => !OPEN.has(entry.status)),
  )).subagents[0];
  return {
    ...(waiting === undefined ? {} : { waiting }),
    person,
    banner: [...banner],
    next,
    lead: `${task?.status ?? "none"}: ${task?.result ?? "nothing"}`,
  } satisfies Outcome;
});
