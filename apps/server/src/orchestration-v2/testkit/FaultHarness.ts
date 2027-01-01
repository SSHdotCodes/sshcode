// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Crash copies are plain files, and some waits must be real time under a test clock.
/**
 * Drives the real orchestration runtime with a scripted model, so a test can kill the
 * server at any database commit, start it again on exactly what was on disk, and check
 * that every piece of work continued once.
 *
 * The model outlives the server the way a provider's own transcript does: `FakeWorld`
 * records every prompt it read and how far each job got. A crash keeps the world as it
 * was at that commit and starts a new "boot" on a copy of the database.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  RuntimeRequestId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { isProviderStorageFailure } from "../../persistence/retrySqliteFull.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as InternetReach from "../../provider/internetReach.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerActivation from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { ClaudeProviderCapabilitiesV2 } from "../Adapters/ClaudeAdapterV2.ts";
import * as DelegatedTaskQuestionReactor from "../DelegatedTaskQuestionReactor.ts";
import * as DelegatedTaskReconcileWorker from "../DelegatedTaskReconcileWorker.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
import * as ProviderRetryWorker from "../ProviderRetryWorker.ts";
import * as UsageLimitRecoveryWorker from "../UsageLimitRecoveryWorker.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as ProviderTurnStartServiceTestkit from "../ProviderTurnStartService.testkit.ts";
import { QUIET_ACCOUNT_MOVE_PROMPT, RESTART_CONTINUE_PROMPT } from "../RestartBackgroundNote.ts";
import * as EventSink from "../EventSink.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import { ProviderTurnReportClock } from "../RunExecutionService.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import { type SqliteTap, tapSqlite } from "./SqliteFaultTap.ts";
import { LIMIT_RESET_PROMPT } from "../UsageLimitRecoveryWorker.ts";

const driver = ProviderDriverKind.make("claudeAgent");
export const fakeDriver = driver;
export const accountA: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "fake-model",
};
export const accountB: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent_2"),
  model: "fake-model",
};
export const faultProjectId = ProjectId.make("project:faults");

export const catalog = [accountA, accountB].map(({ instanceId, model }): ServerProvider => ({
  instanceId,
  driver: fakeDriver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: model, name: "Fake", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["approval-required", "full-access"],
}));

const questionFor = (name: string) => ({
  id: "q",
  header: "Pick",
  question: `Which one for ${name}?`,
  options: [
    { label: "Red", description: "Warm" },
    { label: "Blue", description: "Cold" },
  ],
});

/** One thing the scripted model does. A job runs its steps in order, once. */
export type Step =
  | { readonly say: string }
  /** A provider retries a streamed block, withdrawing it before the new answer begins. */
  | { readonly withdraw: "reply" | "thought" | "plan"; readonly draft: string }
  | { readonly goal: "active" | "complete" }
  | { readonly plan: string }
  | { readonly compacted: string }
  /** A command that runs and finishes. */
  | { readonly tool: string }
  /** A command that starts and is never heard of again. */
  | { readonly begin: string }
  /** Waits until the test opens this gate, or forever when it never does. */
  | { readonly gate: string }
  /** Goes back to the start of its conversation by itself, as Pi's own rewind does. */
  | { readonly forget: "everything before" | "session" }
  /** Works for this many seconds without a word. */
  | { readonly pause: number }
  /** Text and commands as fast as the model can write them. */
  | { readonly flood: number }
  /** Says it, and reports both the message and the end of its turn twice. */
  | { readonly twice: string }
  /** `delegate_task`: the child is asked to do the named job. */
  | { readonly delegate: string; readonly wake?: "always" | "settled_only" }
  /** The same with `machine`: the child works on the other computer (`FakeWorld.elsewhere`). */
  | { readonly send: string; readonly mode?: "wait" }
  /** `t3_thread_send` to its subagent, here or on the other computer, which then does this job too. */
  | { readonly tell: string; readonly job: string }
  /** `task_cancel` of its subagent, here or on the other computer. */
  | { readonly callOff: string }
  /** Blocks in `delegate_task`'s wait mode until the task ends, then reads its result. */
  | { readonly wait: string }
  /** An approval that blocks the native turn. */
  | { readonly approval: string }
  /** The model's own question tool, which blocks the native turn. A subagent's lead hears of it. */
  | { readonly question: string }
  /** `ask_user`: a card the user answers with a message, possibly after the turn. */
  | { readonly card: string }
  /** How the turn's process ends instead of completing. */
  | { readonly fail: "error" | "busy" | "stream-ends" | "stream-fails" }
  /** The account reached its usage limit, which resets this many minutes later. */
  | { readonly limit: number };

export interface Prompt {
  readonly account: ModelSelection["instanceId"];
  readonly model: string;
  readonly turnId: ProviderTurnId;
  readonly readAt: number;
  readonly boot: number;
  readonly kind: "turn" | "steer";
  readonly runtimeMode: ProviderAdapter.ProviderAdapterV2TurnInput["runtimePolicy"]["runtimeMode"];
  readonly threadId: ThreadId;
  readonly nativeThreadId: string;
  readonly cwd: string | null;
  readonly attachmentIds: readonly string[];
  readonly runId: RunId;
  readonly text: string;
  /** Unfinished work this turn took up from the same conversation. */
  readonly resumed?: ReadonlyArray<string>;
  /** Whether the model did anything after reading it. A prompt cut before that may be sent again. */
  acted: boolean;
  /** Its place in all that models read and finished, on every computer. */
  readonly moment: number;
}
let moments = 0;

/**
 * What an agent program does that cannot reach its provider. The `start` ones fail before they
 * report a turn: without the prompt, with it in their transcript, or after some work on it.
 */
export const outageWays = [
  "fails",
  "tries first",
  "cuts off",
  "hangs",
  "will not open",
  "start unsent",
  "start read",
  "start worked",
] as const;

export const testGateway = "https://provider.invalid:8443";

export interface Outage {
  /**
   * The whole internet is away, only the provider is, or both answer while every request
   * breaks. `check` is a network that blocks the hosts of the general check and nothing else.
   */
  readonly of: "internet" | "provider" | "gateway" | "requests" | "check";
  readonly way: (typeof outageWays)[number];
}

interface NativeThread {
  /** An interruption pauses the last job until the next prompt says whether to resume it. */
  interrupted?: boolean;
  /** Jobs this conversation was asked to do, and the next step of each. */
  readonly jobs: Map<string, number>;
  /** The jobs each of its turns was asked for, so an undo can take them back. */
  readonly turns: Array<{ readonly id: ProviderTurnId; readonly jobs: Array<string> }>;
  /** Its last scripted answer, which it repeats when asked to continue finished work.
   * Acknowledging news from a different job does not replace that answer. */
  said: string;
}

/** What the model knows. Plain data, so a crash can keep an exact copy of it. */
export interface FakeWorldState {
  readonly prompts: Array<Prompt>;
  readonly finished: Array<{
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly job: string;
    readonly moment: number;
  }>;
  readonly native: Map<string, NativeThread>;
  /** Results the model read from a blocking wait. */
  readonly waited: Array<{
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly text: string;
  }>;
  /** Jobs it handed to a subagent; `sure` once the tool call said so. */
  readonly delegated: Array<{
    readonly threadId: ThreadId;
    readonly job: string;
    readonly child: string;
    readonly sure: boolean;
    /** The short name notices call it by, for one on the other computer. */
    readonly task?: string;
  }>;
  /** Subagents on the other computer that a call about them said something went wrong with. */
  readonly turnedAway: Set<string>;
  /** Turns that ended at a usage limit, with the jobs open then. */
  readonly limited: Array<{ readonly runId: RunId; readonly jobs: ReadonlyArray<string> }>;
  /** When each account's usage limit resets. Until then it refuses every turn. */
  readonly resetAt: Map<string, DateTime.Utc>;
  /** Commands a client has sent, in order. It sends them again until it hears back. */
  readonly sent: Array<OrchestrationV2Command | OrchestrationV2ServerCommand>;
}

const emptyState = (): FakeWorldState => ({
  prompts: [],
  finished: [],
  native: new Map(),
  waited: [],
  delegated: [],
  turnedAway: new Set(),
  limited: [],
  resetAt: new Map(),
  sent: [],
});

const cloneState = (state: FakeWorldState): FakeWorldState => ({
  prompts: state.prompts.map((prompt) => ({ ...prompt })),
  finished: [...state.finished],
  native: new Map(
    [...state.native].map(
      ([id, native]) =>
        [
          id,
          {
            ...native,
            jobs: new Map(native.jobs),
            turns: native.turns.map((turn) => ({ ...turn, jobs: [...turn.jobs] })),
          },
        ] as const,
    ),
  ),
  waited: [...state.waited],
  delegated: [...state.delegated],
  turnedAway: new Set(state.turnedAway),
  limited: [...state.limited],
  resetAt: new Map(state.resetAt),
  sent: [...state.sent],
});

export type Jobs = Readonly<Record<string, ReadonlyArray<Step>>>;

/** `[[name]]` in a message asks the model to do that job. */
export const ask = (...jobs: ReadonlyArray<string>) => jobs.map((job) => `[[${job}]]`).join(" ");
/** A prompt without the chat's history, which a new conversation gets in front of it. */
const splitHistory = (text: string) => {
  const [history, request] = text.split("\nUser message:\n");
  return request === undefined || !history!.includes("[Historical ")
    ? { history: "", request: text }
    : { history: history!, request };
};
export const requestIn = (text: string) => splitHistory(text).request;
const GO_ON = /continue where you left off|continue the task|^(?:continue|go on)\b/iu;
/** `done` are jobs with an end in the chat, which going on with it does not ask for again. */
export const jobsIn = (text: string, done?: ReadonlySet<string>) => {
  const jobs = (part: string) => [...part.matchAll(/\[\[([^\]]+)\]\]/g)].map((match) => match[1]!);
  const { history, request: whole } = splitHistory(text);
  // What a notice quotes was asked of a subagent, not of this model.
  const request = whole.replace(
    /Send again if still needed: ".*"|\(started by the user, who asked: .*\)/gu,
    "",
  );
  const asked = jobs(request);
  // What the history asked for is asked again only by a request that says to go on with it.
  return asked.length > 0 || !GO_ON.test(request)
    ? asked
    : history
        .split("\n[Historical ")
        .flatMap((part) => (part.startsWith("user; user_message]") ? jobs(part) : []))
        .filter((job) => done?.has(job) !== true);
};
export const resultOf = (job: string) => `RESULT<${job}>`;

/** Asks a subagent on the other computer to do one more job, or cancels it. */
export type TalkElsewhere = (input: {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly child: string;
  readonly job: string | undefined;
}) => Effect.Effect<{ readonly task?: string }, OrchestratorMcpFailure>;

/** What `delegate_task` answers for a subagent on the other computer. */
export type DelegateElsewhere = (input: {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly job: string;
  readonly child: string;
  readonly mode: "wait" | undefined;
}) => Effect.Effect<
  { readonly task: string; readonly result?: string | undefined },
  OrchestratorMcpFailure
>;

export class FakeWorld {
  meter = false;
  state: FakeWorldState;
  readonly boot: number;
  readonly jobs: Jobs;
  readonly openGates: Set<string>;
  private readonly gates = new Map<string, Deferred.Deferred<void>>();
  orchestrator: Orchestrator.OrchestratorV2["Service"] | undefined;
  threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
  /** Starts a subagent on the other computer, when there is one. */
  elsewhere: DelegateElsewhere | undefined;
  workflowDelegate?: (
    command: Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>,
  ) => Effect.Effect<void, Error>;
  talkElsewhere: TalkElsewhere | undefined;
  /** The model's program sleeps when its computer does. */
  awake: Effect.Effect<void> = Effect.void;
  pause = (seconds: number) => Effect.sleep(seconds * 1_000);
  /** Runs whose native turn has not ended. */
  readonly working = new Set<RunId>();
  /**
   * What the model does with a Stop: ends its turn at once, ends it later, works on to its
   * end, or hangs until the adapter gives up on it and ends the turn.
   */
  stopping: "at once" | "slowly" | "never" | "hanging" = "at once";
  /** When the model last answered a Stop, in real time. */
  stopAnsweredAt = -Infinity;
  /**
   * What the model does with a message sent while it works: reads it at once, takes it but
   * reads nothing before its turn ends, or answers only then that it cannot take it.
   */
  reading: "at once" | "later" | "refuses at the end" | "never answers" = "at once";
  /**
   * Whether the model works on a prompt, only ever reports its turn and drops the prompt, or
   * refuses the prompt after it reported the turn.
   */
  taking: "at once" | "never" | "refused" = "at once";
  /** Whether the agent program starts, or stays on its way until the gate "opening" opens. */
  opening: "at once" | "waits" | "refused" = "at once";
  /** Whether the agent program still has an earlier conversation, or starts a new one. */
  resuming: "at once" | "refused" = "at once";
  /** Leave the current side question mid-answer until its chat is deleted. */
  holdSideAnswer = false;
  answeringSide = false;
  /** Set while this computer cannot reach what its programs need. */
  outage: Outage | undefined;
  /** Mistakes in the script itself, which would otherwise look like a hung model. */
  readonly broken: Array<string> = [];

  constructor(input: {
    readonly state: FakeWorldState;
    readonly boot: number;
    readonly jobs: Jobs;
    readonly openGates: ReadonlySet<string>;
  }) {
    this.state = input.state;
    this.boot = input.boot;
    this.jobs = input.jobs;
    this.openGates = new Set(input.openGates);
  }

  gate(name: string) {
    let gate = this.gates.get(name);
    if (gate === undefined) {
      gate = Deferred.makeUnsafe<void>();
      this.gates.set(name, gate);
    }
    return gate;
  }

  /** What its programs do now that they cannot reach their provider. */
  get cutOff() {
    return this.outage === undefined || this.outage.of === "check" ? undefined : this.outage.way;
  }

  /** Whether the general check, or one provider's own host, gets an answer. */
  answers(host: string | undefined) {
    const { of } = this.outage ?? {};
    if (of === "gateway") return host !== testGateway;
    return of === undefined || of === "requests"
      ? true
      : host === undefined
        ? of === "provider"
        : of === "check";
  }

  /** Whether the chat shows this run as cut; with `now`, for longer than a stop takes to land. */
  hasEnded(threadId: ThreadId, runId: RunId, now?: DateTime.Utc) {
    return (
      this.orchestrator?.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
        Effect.orDie,
        Effect.map(({ runs }) =>
          runs.some(
            (run) =>
              ["interrupted", "cancelled", "failed"].includes(run.status) &&
              (now === undefined ||
                (run.completedAt !== null &&
                  DateTime.toEpochMillis(now) - DateTime.toEpochMillis(run.completedAt) > 1_000)),
          ),
        ),
      ) ?? Effect.succeed(false)
    );
  }

  native(id: string) {
    let native = this.state.native.get(id);
    if (native === undefined) {
      native = { jobs: new Map(), turns: [], said: "" };
      this.state.native.set(id, native);
    }
    return native;
  }
}

const OPEN = new Set(["pending", "running", "waiting"]);
/** What the app sends when the person presses Resume. The app's own retry begins with it, too. */
export const RESUME_TEXT = "Continue where you left off.";
const CONTINUE_PROMPTS = [
  RESTART_CONTINUE_PROMPT,
  QUIET_ACCOUNT_MOVE_PROMPT,
  RESUME_TEXT,
  LIMIT_RESET_PROMPT,
];
/** A request that failed on its way is sent once more, and says that it may be there already. */
export const isRepeatedWithWarning = (text: string) =>
  text.includes("may or may not have reached you");

export const breathe = Effect.yieldNow.pipe(
  Effect.andThen(Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))),
);

const openPipes = () =>
  process.getActiveResourcesInfo().filter((resource) => resource === "PipeWrap").length;
const ownPipes = openPipes();
/**
 * Whether a disk call or a command such as Git is still out. What it holds up has committed
 * nothing yet, but it is not waiting for time either.
 */
export const diskIsBusy = () =>
  process
    .getActiveResourcesInfo()
    .some((resource) => resource.startsWith("FSReq") || resource === "ProcessWrap") ||
  openPipes() > ownPipes;
/** Node does not list its other work off the main thread, such as making keys: queue behind it. */
export const threadsAreFree = Effect.promise(() =>
  Promise.all(
    Array.from(
      { length: 4 },
      () => new Promise<void>((resolve) => NodeCrypto.randomBytes(1, () => resolve())),
    ),
  ),
);

/** The scripted model behind one provider account. Its process dies with the server. */
function makeFakeAdapter(
  world: FakeWorld,
  selection: ModelSelection,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: selection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSideChat: () =>
      Effect.succeed({
        kind: "btw",
        // After reopening, the side conversation comes before the new question.
        ask: ({ prompt, onUpdate }) =>
          onUpdate({ type: "text", text: "Checking" }).pipe(
            Effect.andThen(() => {
              if (!world.holdSideAnswer) return Effect.void;
              world.answeringSide = true;
              return Deferred.await(world.gate("side")).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    world.answeringSide = false;
                  }),
                ),
              );
            }),
            Effect.as(
              `${selection.instanceId} answered ${prompt.split("\n\nSide question: ").at(-1)}`,
            ),
          ),
      }),
    openSession: (opened) =>
      Effect.gen(function* () {
        if (world.opening === "waits") yield* Deferred.await(world.gate("opening"));
        if (world.opening === "refused")
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: opened.providerSessionId,
            cause: "The fake agent program is not there.",
          });
        if (world.cutOff === "will not open")
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: opened.providerSessionId,
            cause: Object.assign(new Error("getaddrinfo ENOTFOUND provider.invalid"), {
              code: "ENOTFOUND",
            }),
          });
        const scope = yield* Effect.scope;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const ended = yield* Deferred.make<void, ProviderAdapter.ProviderAdapterV2Error>();
        const openedAt = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: opened.providerSessionId,
          driver,
          providerInstanceId: selection.instanceId,
          status: "ready",
          cwd: opened.runtimePolicy.cwd ?? process.cwd(),
          model: selection.model,
          capabilities: ClaudeProviderCapabilitiesV2,
          createdAt: openedAt,
          updatedAt: openedAt,
          lastError: null,
        };
        interface ActiveTurn {
          readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
          turn: OrchestrationV2ProviderTurn;
          readonly prompts: Array<Prompt>;
          fiber: Fiber.Fiber<void> | undefined;
          ended: boolean;
          /** It never heeds its Stop, whatever later ones do. */
          deaf?: true;
          /** It was told to stop and takes its time. */
          slow?: true;
          ordinal: number;
          /** Its commands that are still running. */
          readonly open: Map<TurnItemId, OrchestrationV2TurnItem>;
          /** It reports the end of its turn twice. */
          repeats: boolean;
          readonly unread: Array<ProviderAdapter.ProviderAdapterV2SteerInput>;
          /** Set while a message waits for the turn's end to be refused. */
          refusal?: Deferred.Deferred<void>;
        }
        const active = new Map<ProviderTurnId, ActiveTurn>();
        /**
         * The turn each job was asked in, by conversation. After a Stop that a model ignores, the
         * chat's next turn starts beside the old one, which must not take up what the new one is
         * asked: a real program works through its conversation one turn at a time.
         */
        const askedIn = new Map<string, ProviderTurnId>();
        const isAnotherTurns = (current: ActiveTurn, job: string) => {
          const { nativeId } = current.input.providerThread.nativeThreadRef!;
          const turnId = askedIn.get(`${nativeId}\n${job}`);
          return turnId !== undefined && turnId !== current.turn.id && active.has(turnId);
        };
        const answers = new Map<RuntimeRequestId, Deferred.Deferred<"resolved" | "cancelled">>();
        const publish = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          Queue.offer(events, event).pipe(Effect.andThen(breathe));

        const steerIs = (
          { threadId, runId, message }: ProviderAdapter.ProviderAdapterV2SteerInput,
          status: "pending" | "completed" | "cancelled",
        ) =>
          publish({
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: message.messageId,
            status,
          });

        const endTurn = Effect.fnUntraced(function* (
          current: ActiveTurn,
          status: "completed" | "interrupted" | "failed",
          reason: "error" | "busy" | Outage["way"] | { readonly resetAt: string } = "error",
        ) {
          if (current.ended) return;
          current.ended = true;
          active.delete(current.turn.id);
          world.working.delete(current.input.runId);
          const now = yield* DateTime.now;
          // A stopped program throws away what it had not read. Otherwise the server sends it again.
          if (status === "interrupted")
            for (const steer of current.unread) yield* steerIs(steer, "cancelled");
          for (const turnItem of current.open.values())
            yield* publish({
              type: "turn_item.updated",
              driver,
              turnItem: { ...turnItem, status: "interrupted", completedAt: now },
            });
          current.turn = {
            ...current.turn,
            status,
            completedAt: now,
            ...(current.prompts.length === 0 ? { promptDropped: true } : {}),
            // A fixed test tariff. One input token per character and one output
            // token per prompt acted on, independent of duplicate terminal frames.
            ...(world.meter
              ? {
                  turnTokenUsage: {
                    usageScope: "main_agent" as const,
                    usageStatus: "complete" as const,
                    hasSubagents: world.state.delegated.some(
                      (t) => t.threadId === current.input.threadId,
                    ),
                    inputTokens: current.prompts.reduce((n, p) => n + p.text.length, 0),
                    outputTokens: current.prompts.filter((p) => p.acted).length,
                  },
                }
              : {}),
          };
          for (let times = current.repeats ? 2 : 1; times > 0; times -= 1)
            yield* publish({
              type: "provider_turn.updated",
              driver,
              providerTurn: current.turn,
            });
          if (current.refusal !== undefined) {
            yield* Deferred.succeed(current.refusal, undefined);
            // The server hears of the refusal before it hears that the turn is over.
            yield* Effect.sleep("1 second");
          }
          const base = {
            type: "turn.terminal" as const,
            driver,
            providerTurnId: current.turn.id,
            providerThreadId: current.turn.providerThreadId,
            runOrdinal: current.input.runOrdinal,
            threadDisposition: "reusable" as const,
          };
          if (current.repeats && status !== "failed")
            yield* publish({ ...base, status, failure: null });
          yield* publish(
            status === "failed"
              ? {
                  ...base,
                  status,
                  failureItemOrdinal: current.ordinal + 1,
                  ...(reason === "cuts off" || reason === "tries first"
                    ? { retry: { attempt: 10, maxAttempts: 10, retryDelayMs: null } }
                    : {}),
                  failure: makeProviderFailure({
                    class: "provider_error",
                    ...(typeof reason === "object"
                      ? { class: "usage_limit", message: "You've hit your usage limit.", ...reason }
                      : reason === "error" || reason === "busy"
                        ? { message: "The fake model failed." }
                        : reason === "cuts off"
                          ? { message: "stream closed before response.completed", retryable: false }
                          : { message: "Unable to connect to API (ENOTFOUND)" }),
                    // The server retries a busy model by itself.
                    ...(reason === "busy" ? { retryable: true } : {}),
                  }),
                }
              : { ...base, status, failure: null },
          );
        });

        /**
         * A tool call that fails reaches the model as an error, and it tries again. A turn
         * being stopped is refused its tools, and ends in the middle of the call.
         */
        const callTool = <A, E>(
          { threadId, runId }: ProviderAdapter.ProviderAdapterV2TurnInput,
          call: Effect.Effect<A, E>,
        ): Effect.Effect<A> =>
          Effect.gen(function* () {
            for (let tries = 0; ; tries += 1) {
              const exit = yield* Effect.exit(call);
              if (Exit.isSuccess(exit)) return exit.value;
              yield* Effect.sleep("3 seconds");
              if (yield* world.hasEnded(threadId, runId)) {
                // Refused for good: a model that missed the Stop has nothing left to do either.
                world.working.delete(runId);
                return yield* Effect.never;
              }
              if (tries >= 60) return yield* Effect.die(Cause.squash(exit.cause));
            }
          });

        /** What `t3_thread_send` and `task_cancel` do for a subagent on this computer. */
        const talkHere: TalkElsewhere = ({ turn, child, job }) =>
          Effect.gen(function* () {
            const { threads } = world;
            if (threads === undefined) return yield* Effect.die("no threads yet");
            const { subagents, thread } = yield* threads.getThreadRecords(turn.threadId, [
              "subagents",
            ]);
            const card = subagents.find((task) => task.title === child);
            // After a power cut the server may know no such task.
            if (card?.childThreadId == null)
              return yield* new OrchestratorMcpFailure({
                code: "task_not_found",
                message: "No such subagent",
              });
            const threadId = card.childThreadId;
            if (job !== undefined) {
              yield* threads.sendToThread({
                projectId: thread.projectId,
                commandId: CommandId.make(`tell:${child}:${job}`),
                messageId: MessageId.make(`message:tell:${child}:${job}`),
                threadId,
                senderThreadId: turn.threadId,
                text: ask(job),
                attachments: [],
                mode: "auto",
                createdBy: "agent",
                creationSource: "mcp",
              });
              return {};
            }
            const commandId = CommandId.make(`call-off:${child}`);
            const stop = { commandId, threadId };
            yield* threads.dispatch({ type: "thread.stop", ...stop, stopDelegatedTasks: false });
            yield* threads.stopDelegatedTasks({ ...stop, reason: undefined });
            yield* threads.dispatch({
              type: "delegated_task.completion-delivery.dispose",
              commandId: CommandId.make(`${commandId}:dispose`),
              parentThreadId: turn.threadId,
              taskId: card.id,
            });
            return {};
          }).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: String(cause) }),
            ),
          );

        /** Every step asks the provider first. Without it the program waits, or its turn fails. */
        const askProvider = Effect.fnUntraced(function* (current: ActiveTurn) {
          const way = world.cutOff;
          if (way === undefined) return;
          const patience = way === "hangs" ? Infinity : way === "tries first" ? 100 : 0;
          for (let waited = 0; world.cutOff !== undefined && waited < patience; waited += 5)
            yield* Effect.sleep("5 seconds");
          if (world.cutOff === undefined) return;
          yield* endTurn(current, "failed", way);
          return yield* Effect.never;
        });
        const limitReset = Effect.map(DateTime.now, (now) => {
          const resetAt = world.state.resetAt.get(selection.instanceId);
          return resetAt !== undefined && DateTime.isLessThan(now, resetAt) ? resetAt : undefined;
        });
        /** An account at its usage limit refuses the turn. */
        const askAccount = Effect.fnUntraced(function* (current: ActiveTurn) {
          const resetAt = yield* limitReset;
          if (resetAt === undefined) return;
          const { jobs } = world.native(current.input.providerThread.nativeThreadRef!.nativeId!);
          world.state.limited.push({
            runId: current.input.runId,
            jobs: [...jobs].flatMap(([job, next]) =>
              next <= (world.jobs[job]?.length ?? 0) ? [job] : [],
            ),
          });
          yield* endTurn(current, "failed", { resetAt: DateTime.formatIso(resetAt) });
          return yield* Effect.never;
        });

        const runStep = Effect.fnUntraced(function* (current: ActiveTurn, job: string, step: Step) {
          const { input } = current;
          yield* world.awake;
          yield* askProvider(current);
          yield* askAccount(current);
          const now = yield* DateTime.now;
          // The app ends a program that never heeds a Stop.
          if (current.deaf === true && (yield* world.hasEnded(input.threadId, input.runId))) {
            world.working.delete(input.runId);
            return yield* Effect.never;
          }
          if (
            world.stopping === "at once" &&
            current.deaf !== true &&
            current.slow !== true &&
            (yield* world.hasEnded(input.threadId, input.runId, now))
          )
            world.broken.push(`the model still worked on ${input.runId} after it was stopped`);
          // A model that is too busy to answer may not have read it: the retry says it again. Nor
          // can the app tell that one which only thinks, waits or asks for an approval so far has.
          if (
            !("fail" in step && step.fail === "busy") &&
            !["limit", "pause", "gate", "approval"].some((quiet) => quiet in step)
          )
            for (const prompt of current.prompts) prompt.acted = true;
          current.ordinal += 1;
          const ordinal = current.ordinal;
          const item = {
            id: TurnItemId.make(`item:${current.turn.id}:${ordinal}`),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: input.rootNodeId,
            providerThreadId: input.providerThread.id,
            providerTurnId: current.turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            title: null,
            startedAt: now,
            updatedAt: now,
          };
          const message = (
            text: string,
            streaming: boolean,
            position = ordinal,
          ): ProviderAdapter.ProviderAdapterV2Event => ({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...item,
              id: TurnItemId.make(`item:${current.turn.id}:${position}`),
              ordinal: position,
              type: "assistant_message",
              messageId: MessageId.make(`message:${current.turn.id}:${position}`),
              text,
              streaming,
              status: streaming ? "running" : "completed",
              completedAt: streaming ? null : now,
            },
          });
          if ("say" in step || "twice" in step) {
            const text = "say" in step ? step.say : step.twice;
            if ("twice" in step) current.repeats = true;
            if (job !== "")
              world.native(input.providerThread.nativeThreadRef!.nativeId!).said = text;
            yield* publish(message(text.slice(0, 1), true));
            yield* publish(message(text, false));
            if ("twice" in step) yield* publish(message(text, false));
          } else if ("withdraw" in step) {
            for (const streaming of [true, false]) {
              const text = streaming ? step.draft : "";
              const block = {
                ...item,
                streaming,
                status: streaming ? ("running" as const) : ("cancelled" as const),
                completedAt: streaming ? null : now,
              };
              yield* publish({
                type: "turn_item.updated",
                driver,
                turnItem:
                  step.withdraw === "thought"
                    ? { ...block, type: "reasoning", text }
                    : step.withdraw === "plan"
                      ? {
                          ...block,
                          type: "proposed_plan",
                          planId: PlanId.make(`plan:${item.id}`),
                          markdown: text,
                        }
                      : {
                          ...block,
                          type: "assistant_message",
                          messageId: MessageId.make(`message:${item.id}`),
                          text,
                        },
              });
            }
          } else if ("goal" in step) {
            yield* publish({
              type: "provider_thread.updated",
              driver,
              providerThread: {
                ...input.providerThread,
                updatedAt: now,
                goal: { objective: "Review files", status: step.goal },
              },
            });
          } else if ("plan" in step) {
            const id = PlanId.make(`plan:${current.turn.id}:${ordinal}`);
            yield* publish({
              type: "plan.updated",
              driver,
              plan: {
                id,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: input.rootNodeId,
                kind: "proposed_plan",
                markdown: step.plan,
                status: "active",
              },
            });
            yield* publish({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...item,
                type: "proposed_plan",
                planId: id,
                markdown: step.plan,
                streaming: false,
                status: "completed",
                completedAt: now,
              },
            });
          } else if ("compacted" in step) {
            yield* publish({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...item,
                type: "compaction",
                driver,
                summary: step.compacted,
                status: "completed",
                completedAt: now,
              },
            });
          } else if ("pause" in step) {
            yield* world.pause(step.pause);
          } else if ("flood" in step) {
            // Written without waiting for the server to take any of it.
            for (let line = 0; line < step.flood; line += 1) {
              current.ordinal += 1;
              const text = `line ${line} of ${step.flood}`;
              for (let end = 1; end < text.length; end += 4)
                yield* Queue.offer(events, message(text.slice(0, end), true, current.ordinal));
              yield* Queue.offer(events, message(text, false, current.ordinal));
            }
            yield* breathe;
          } else if ("tool" in step || "begin" in step) {
            for (const status of "tool" in step
              ? (["running", "completed"] as const)
              : (["running"] as const)) {
              const turnItem: OrchestrationV2TurnItem = {
                ...item,
                type: "command_execution",
                input: "tool" in step ? step.tool : step.begin,
                status,
                ...(status === "completed" ? { output: "ok", exitCode: 0 } : {}),
                completedAt: status === "completed" ? now : null,
              };
              if (status === "running") current.open.set(turnItem.id, turnItem);
              else current.open.delete(turnItem.id);
              yield* publish({ type: "turn_item.updated", driver, turnItem });
            }
          } else if ("forget" in step) {
            yield* publish({
              type: "provider_thread.updated",
              driver,
              providerThread:
                step.forget === "session"
                  ? { ...input.providerThread, nativeThreadRef: null }
                  : input.providerThread,
              ...(step.forget === "session" ? {} : { retainedNativeTurnIds: [] }),
            });
          } else if ("gate" in step) {
            if (!world.openGates.has(step.gate)) yield* Deferred.await(world.gate(step.gate));
          } else if ("delegate" in step) {
            const orchestrator = world.orchestrator;
            if (orchestrator === undefined) return yield* Effect.die("no orchestrator yet");
            // The model called the tool in this turn. A resumed model calls it again only if
            // the first call never answered, which reuses the same tool call id.
            const handed = { threadId: input.threadId, job, child: step.delegate };
            world.state.delegated.push({ ...handed, sure: false });
            const delegate = (call: string): Effect.Effect<void, Error> => {
              const command: Extract<
                OrchestrationV2ServerCommand,
                { type: "delegated_task.request" }
              > = {
                type: "delegated_task.request",
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make(call),
                parentThreadId: input.threadId,
                parentRunId: input.runId,
                parentNodeId: input.rootNodeId,
                task: ask(step.delegate),
                title: step.delegate,
                modelSelection: input.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                completionWake: step.wake ?? "always",
              };
              if (world.workflowDelegate) return world.workflowDelegate(command);
              return orchestrator.dispatch(command).pipe(
                Effect.asVoid,
                // One refused in a turn that was being stopped is a new call in the next turn.
                Effect.catchIf(
                  (error) => error._tag === "OrchestratorCommandPreviouslyRejectedError",
                  () => delegate(`${call}:again`),
                ),
              );
            };
            yield* callTool(input, delegate(`delegate:${job}:${step.delegate}`));
            world.state.delegated.push({ ...handed, sure: true });
          } else if ("send" in step || "tell" in step || "callOff" in step) {
            const about = "tell" in step ? step.tell : "callOff" in step ? step.callOff : undefined;
            const here = Object.values(world.jobs).some((steps) =>
              steps.some((other) => "delegate" in other && other.delegate === about),
            );
            // A turn that goes on after a restart can be here before the link is.
            if (!here)
              for (let tries = 0; world.elsewhere === undefined && tries < 30; tries += 1)
                yield* Effect.sleep("1 second");
            const { elsewhere = () => Effect.die("no other computer") } = world;
            const talk = here ? talkHere : world.talkElsewhere;
            if (talk === undefined) return yield* Effect.die("no other computer");
            // One that is slow to heed its Stop calls nothing any more once the app ended its turn.
            if (yield* world.hasEnded(input.threadId, input.runId)) {
              world.working.delete(input.runId);
              return yield* Effect.never;
            }
            const child = "send" in step ? step.send : "tell" in step ? step.job : undefined;
            const handed = { threadId: input.threadId, job };
            if (child !== undefined) world.state.delegated.push({ ...handed, child, sure: false });
            // A lead does not try forever while the other computer is away.
            for (let tries = 0; tries < 5; tries += 1) {
              const call: Effect.Effect<
                { readonly task?: string; readonly result?: string | undefined },
                OrchestratorMcpFailure
              > =
                "send" in step
                  ? elsewhere({ turn: input, job, child: step.send, mode: step.mode })
                  : talk({
                      turn: input,
                      child: "tell" in step ? step.tell : step.callOff,
                      job: child,
                    });
              const answer = yield* Effect.exit(call);
              if (Exit.isSuccess(answer)) {
                const { result, task } = answer.value;
                if (child !== undefined)
                  world.state.delegated.push({
                    ...handed,
                    child,
                    sure: true,
                    ...(task === undefined ? {} : { task }),
                  });
                if (result !== undefined)
                  world.state.waited.push({
                    threadId: input.threadId,
                    runId: input.runId,
                    text: result,
                  });
                break;
              }
              if ("tell" in step) world.state.turnedAway.add(step.tell);
              yield* Effect.sleep("5 seconds");
              if (yield* world.hasEnded(input.threadId, input.runId)) {
                world.working.delete(input.runId);
                return yield* Effect.never;
              }
            }
          } else if ("wait" in step) {
            const orchestrator = world.orchestrator;
            if (orchestrator === undefined) return yield* Effect.die("no orchestrator yet");
            while (true) {
              // A resumed model that was told the result meanwhile does not wait for it again.
              if (
                promptsWith(world.state, resultOf(step.wait)).some(
                  (p) => p.threadId === input.threadId,
                )
              )
                break;
              const { subagents } = yield* orchestrator
                .getThreadRecords(input.threadId, ["subagents"])
                .pipe(Effect.orDie);
              const task = subagents.find((candidate) => candidate.title === step.wait);
              if (task !== undefined && !OPEN.has(task.status)) {
                if (!["acknowledged", "disposed"].includes(task.completionDelivery?.state ?? ""))
                  yield* orchestrator
                    .dispatch({
                      type: "delegated_task.completion-delivery.acknowledge",
                      commandId: CommandId.make(`acknowledge:${current.turn.id}:${task.id}`),
                      parentThreadId: input.threadId,
                      taskId: task.id,
                      observedByRunId: input.runId,
                    })
                    .pipe((call) => callTool(input, call));
                world.state.waited.push({
                  threadId: input.threadId,
                  runId: input.runId,
                  text: task.result ?? "",
                });
                break;
              }
              // The server says so when it knows no such task, as after a power cut.
              if (task === undefined) break;
              yield* Effect.sleep("1 second");
            }
          } else if ("approval" in step || "question" in step) {
            const name = "question" in step ? step.question : step.approval;
            const requestId = RuntimeRequestId.make(`request:${current.turn.id}:${name}`);
            const nodeId = NodeId.make(`node:${requestId}`);
            const answered = yield* Deferred.make<"resolved" | "cancelled">();
            answers.set(requestId, answered);
            const node = {
              id: nodeId,
              threadId: input.threadId,
              runId: input.runId,
              parentNodeId: input.rootNodeId,
              rootNodeId: input.rootNodeId,
              kind:
                "question" in step
                  ? ("user_input_request" as const)
                  : ("approval_request" as const),
              countsForRun: false,
              providerThreadId: input.providerThread.id,
              providerTurnId: current.turn.id,
              nativeItemRef: null,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
            };
            const request = {
              id: requestId,
              nodeId,
              providerTurnId: current.turn.id,
              nativeRequestRef: null,
              kind: "question" in step ? ("user_input" as const) : ("command" as const),
              responseCapability: {
                type: "live" as const,
                providerSessionId: opened.providerSessionId,
              },
              createdAt: now,
            };
            yield* publish({
              type: "node.updated",
              driver,
              node: { ...node, status: "waiting", completedAt: null },
            });
            yield* publish({
              type: "runtime_request.updated",
              driver,
              threadId: input.threadId,
              runtimeRequest: { ...request, status: "pending", resolvedAt: null },
            });
            const card = {
              ...item,
              nodeId,
              requestId,
              ...("question" in step
                ? { type: "user_input_request" as const, questions: [questionFor(name)] }
                : { type: "approval_request" as const, requestKind: "command" as const }),
            };
            yield* publish({
              type: "turn_item.updated",
              driver,
              turnItem: { ...card, status: "waiting", completedAt: null },
            });
            const close = Effect.fnUntraced(function* (status: "resolved" | "cancelled") {
              const resolvedAt = yield* DateTime.now;
              yield* publish({
                type: "runtime_request.updated",
                driver,
                threadId: input.threadId,
                runtimeRequest: { ...request, status, resolvedAt },
              });
              yield* publish({
                type: "node.updated",
                driver,
                node: {
                  ...node,
                  status: status === "resolved" ? "completed" : status,
                  completedAt: resolvedAt,
                },
              });
              yield* publish({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...card,
                  status: status === "resolved" ? "completed" : status,
                  completedAt: resolvedAt,
                  updatedAt: resolvedAt,
                },
              });
            });
            // Like the real programs, a stopped turn takes its question back.
            yield* Deferred.await(answered).pipe(
              Effect.onInterrupt(() => close("cancelled")),
              Effect.flatMap(close),
            );
          } else if ("card" in step) {
            const orchestrator = world.orchestrator;
            if (orchestrator === undefined) return yield* Effect.die("no orchestrator yet");
            yield* orchestrator
              .dispatch({
                type: "user_question.ask",
                commandId: CommandId.make(`card:${job}:${step.card}`),
                threadId: input.threadId,
                runId: input.runId,
                nodeId: input.rootNodeId,
                requestId: RuntimeRequestId.make(`card:${step.card}`),
                turnItemId: TurnItemId.make(`card:${step.card}`),
                questions: [questionFor(step.card)],
              })
              .pipe((call) => callTool(input, call));
          } else if ("limit" in step) {
            const resetAt = DateTime.add(now, { minutes: step.limit });
            world.state.resetAt.set(selection.instanceId, resetAt);
            yield* askAccount(current);
          } else if (step.fail === "error" || step.fail === "busy") {
            yield* endTurn(current, "failed", step.fail);
            return yield* Effect.never;
          } else {
            current.ended = true;
            active.delete(current.turn.id);
            world.working.delete(current.input.runId);
            yield* step.fail === "stream-ends"
              ? Deferred.succeed(ended, undefined)
              : Deferred.fail(
                  ended,
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver,
                    providerSessionId: opened.providerSessionId,
                    cause: "The fake model process crashed.",
                  }),
                );
            return yield* Effect.never;
          }
        });

        const hasWork = (current: ActiveTurn, job: string, next: number) =>
          next <= (world.jobs[job]?.length ?? 0) && !isAnotherTurns(current, job);
        const work = Effect.fnUntraced(function* (current: ActiveTurn) {
          const native = world.native(current.input.providerThread.nativeThreadRef!.nativeId!);
          let worked = false;
          while (true) {
            const job = [...native.jobs].find(([name, next]) => hasWork(current, name, next))?.[0];
            if (job === undefined) {
              // Asked to go on with nothing left to do, a model still answers.
              if (worked && !current.prompts.some((prompt) => !prompt.acted)) break;
              // A report can wake an older task after this chat answered another.
              // Acknowledge the news without repeating that other task's answer. The answer to
              // its own question is taken in like that, too.
              const request = requestIn(current.input.message.text);
              const unrelated =
                request.startsWith("Which one for ") ||
                world.state.delegated.some(
                  ({ threadId, job, child }) =>
                    threadId === current.input.threadId &&
                    native.said !== resultOf(job) &&
                    request.includes(resultOf(child)),
                );
              yield* runStep(current, "", { say: unrelated ? "Noted." : native.said || "Noted." });
              worked = true;
              continue;
            }
            worked = true;
            const steps = world.jobs[job] ?? [];
            const next = native.jobs.get(job)!;
            if (next === steps.length) {
              native.jobs.set(job, next + 1);
              world.state.finished.push({
                threadId: current.input.threadId,
                runId: current.input.runId,
                job,
                moment: (moments += 1),
              });
              continue;
            }
            // A step the server cut is taken again; a finished one or a failure never is.
            if ("fail" in steps[next]! || "limit" in steps[next]!) native.jobs.set(job, next + 1);
            yield* runStep(current, job, steps[next]!);
            native.jobs.set(job, next + 1);
          }
          yield* endTurn(current, "completed");
        });

        const dropUnfinished = (jobs: Map<string, number>, asked: ReadonlyArray<string> = []) => {
          for (const [job, next] of jobs)
            if (next <= (world.jobs[job]?.length ?? 0) && !asked.includes(job))
              jobs.set(job, Infinity);
        };
        /** A model that asked the user something still has that job in mind. */
        const askedJobs = (jobs: ReadonlyMap<string, number>) =>
          [...jobs].flatMap(([job, next]) =>
            next !== Infinity && world.jobs[job]?.slice(0, next).some((step) => "card" in step)
              ? [job]
              : [],
          );
        const read = Effect.fnUntraced(function* (
          kind: Prompt["kind"],
          current: ActiveTurn,
          text: string,
        ) {
          const limited = yield* limitReset;
          const nativeThreadId = current.input.providerThread.nativeThreadRef!.nativeId!;
          const native = world.native(nativeThreadId);
          const continuing =
            kind === "turn" && CONTINUE_PROMPTS.some((line) => text.includes(line));
          const prompt: Prompt = {
            account: selection.instanceId,
            model: current.input.modelSelection.model,
            boot: world.boot,
            turnId: current.turn.id,
            readAt: yield* Clock.currentTimeMillis,
            kind,
            runtimeMode: current.input.runtimePolicy.runtimeMode,
            threadId: current.input.threadId,
            nativeThreadId,
            cwd: current.input.runtimePolicy.cwd,
            attachmentIds:
              kind === "turn" ? current.input.message.attachments.map((a) => a.id) : [],
            runId: current.input.runId,
            text,
            ...(continuing && {
              resumed: [...native.jobs].flatMap(([job, next]) =>
                hasWork(current, job, next) ? [job] : [],
              ),
            }),
            acted: false,
            moment: (moments += 1),
          };
          world.state.prompts.push(prompt);
          current.prompts.push(prompt);
          const known = native.turns.find(({ id }) => id === current.turn.id);
          const asked = jobsIn(text, new Set(world.state.finished.map(({ job }) => job)));
          if (known === undefined) native.turns.push({ id: current.turn.id, jobs: [...asked] });
          else known.jobs.push(...asked);
          // A move interrupts the old runtime, then resumes the same conversation.
          // Only a continuation can take up a stopped job, even after a restart.
          if (kind === "turn") {
            if (!continuing) {
              if (native.interrupted) dropUnfinished(native.jobs);
              else if (limited === undefined && !text.startsWith("/compact"))
                dropUnfinished(native.jobs, [...asked, ...askedJobs(native.jobs)]);
            }
            delete native.interrupted;
          }
          // Asked anew for a job it had dropped, it does that job after all.
          for (const job of asked) {
            askedIn.set(`${nativeThreadId}\n${job}`, current.turn.id);
            if ((native.jobs.get(job) ?? Infinity) === Infinity) native.jobs.set(job, 0);
          }
        });

        const threadFor = (
          threadId: ThreadId,
          nativeId: string,
          now: DateTime.Utc,
        ): OrchestrationV2ProviderThread => ({
          id: ProviderThreadId.make(`provider-thread:${nativeId}`),
          driver,
          providerInstanceId: selection.instanceId,
          providerSessionId: opened.providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          contextUsage: null,
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        });

        const unused = (detail: string) =>
          Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: selection.instanceId,
          driver,
          providerSessionId: opened.providerSessionId,
          providerSession,
          backgroundTasksEndWithProcess: true,
          events: Stream.fromQueue(events).pipe(Stream.interruptWhen(Deferred.await(ended))),
          ensureThread: (input) =>
            Effect.map(DateTime.now, (now) =>
              threadFor(
                input.threadId,
                `native:${selection.instanceId}:${input.threadId}${world.resuming === "refused" ? `:${world.boot}` : ""}`,
                now,
              ),
            ),
          resumeThread: ({ providerThread }) =>
            world.resuming === "refused"
              ? unused("This conversation is gone.")
              : Effect.succeed({ ...providerThread, providerSessionId: opened.providerSessionId }),
          startTurn: (input) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const id = ProviderTurnId.make(`turn:${input.attemptId}`);
              const current: ActiveTurn = {
                input,
                turn: {
                  id,
                  providerThreadId: input.providerThread.id,
                  nodeId: input.rootNodeId,
                  runAttemptId: input.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
                prompts: [],
                fiber: undefined,
                ended: false,
                open: new Map(),
                repeats: false,
                unread: [],
                ordinal: input.providerTurnOrdinal * 100 + 1,
              };
              const way = world.cutOff;
              if (way === "start unsent" || way === "start read" || way === "start worked") {
                if (way !== "start unsent") yield* read("turn", current, input.message.text);
                const { jobs } = world.native(input.providerThread.nativeThreadRef!.nativeId!);
                const [job, next = 0] =
                  [...jobs].find(([name, at]) => at < (world.jobs[name]?.length ?? 0)) ?? [];
                const step = job === undefined ? undefined : world.jobs[job]![next]!;
                // It worked before the server heard that there was a turn.
                if (way === "start worked" && step !== undefined && "tool" in step) {
                  jobs.set(job!, next + 1);
                  for (const prompt of current.prompts) prompt.acted = true;
                }
                yield* Effect.sleep("1 second");
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: input.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.runId,
                  cause: new TypeError("fetch failed"),
                });
              }
              // The model works by itself from the moment it reads the prompt: it does not
              // stop because the server stopped waiting for the start to be confirmed.
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  active.set(id, current);
                  world.working.add(input.runId);
                  const takes = world.taking === "at once";
                  if (takes) yield* read("turn", current, input.message.text);
                  current.fiber = yield* Effect.forkIn(
                    Effect.interruptible(
                      publish({
                        type: "provider_turn.updated",
                        driver,
                        providerTurn: current.turn,
                      }).pipe(
                        Effect.andThen(takes ? work(current) : Effect.never),
                        Effect.tapDefect((defect) =>
                          Effect.sync(() =>
                            world.broken.push(`the fake model broke: ${String(defect)}`),
                          ),
                        ),
                        // The app closed its program.
                        Effect.onInterrupt(() =>
                          Effect.sync(() => world.working.delete(input.runId)),
                        ),
                      ),
                    ),
                    scope,
                  );
                }),
              );
              yield* breathe;
              if (world.taking !== "refused") return;
              yield* Effect.sleep("1 second");
              return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId: input.threadId,
                providerThreadId: input.providerThread.id,
                runId: input.runId,
                cause: "The program ended before it took the prompt.",
                refusedBeforePrompt: true,
              });
            }),
          steerTurn: (input) =>
            Effect.gen(function* () {
              const current = active.get(input.providerTurnId);
              if (current === undefined)
                return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: input.providerThread.id,
                });
              if (world.reading === "never answers") return yield* Effect.never;
              if (world.reading === "refuses at the end") {
                current.refusal ??= yield* Deferred.make<void>();
                yield* Deferred.await(current.refusal);
                return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: input.providerThread.id,
                });
              }
              // What it never began it reads no further messages in either.
              const waits = world.reading === "later" || current.prompts.length === 0;
              if (waits) current.unread.push(input);
              else yield* read("steer", current, input.message.text);
              yield* steerIs(input, waits ? "pending" : "completed");
            }),
          interruptTurn: (input) =>
            Effect.gen(function* () {
              const current = active.get(input.providerTurnId);
              if (current === undefined) return;
              if (world.stopping === "hanging") yield* Effect.sleep("25 seconds");
              world.stopAnsweredAt = performance.now();
              if (world.stopping === "never") {
                current.deaf = true;
                // It takes back what it asked, too, and then works on.
                for (const [requestId, answered] of answers)
                  if (requestId.startsWith(`request:${input.providerTurnId}:`))
                    yield* Deferred.succeed(answered, "cancelled");
                // Whatever it asks for later, the app has ended it by then.
                yield* Effect.sleep("1 second").pipe(
                  Effect.andThen(world.hasEnded(current.input.threadId, current.input.runId)),
                  Effect.repeat({ until: (over) => over }),
                  Effect.andThen(Effect.suspend(() => Fiber.interrupt(current.fiber!))),
                  Effect.forkIn(scope),
                );
                return;
              }
              const obey = Effect.gen(function* () {
                if (current.fiber !== undefined) yield* Fiber.interrupt(current.fiber);
                // It may have finished on its own before it got to this.
                if (active.get(input.providerTurnId) !== current) return;
                const native = world.native(input.providerThread.nativeThreadRef!.nativeId!);
                // Not what a turn that began meanwhile was asked.
                const at = native.turns.findIndex(({ id }) => id === current.turn.id);
                if (at === native.turns.length - 1) native.interrupted = true;
                else
                  dropUnfinished(
                    native.jobs,
                    native.turns.slice(at + 1).flatMap(({ jobs }) => jobs),
                  );
                // What it says next is about something else.
                native.said = "";
                yield* endTurn(current, "interrupted");
              });
              if (world.stopping === "slowly") {
                current.slow = true;
                yield* Effect.sleep("20 seconds").pipe(Effect.andThen(obey), Effect.forkIn(scope));
              } else yield* obey;
            }),
          respondToRuntimeRequest: (input) =>
            Effect.gen(function* () {
              const answered = answers.get(input.requestId);
              if (answered === undefined)
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver,
                  requestId: input.requestId,
                  cause: "Nothing is waiting on this request.",
                });
              yield* Deferred.succeed(answered, "resolved");
            }),
          readThreadSnapshot: () => unused("readThreadSnapshot"),
          rollbackThread: (input) => {
            const native = world.native(input.providerThread.nativeThreadRef!.nativeId!);
            const { target } = input;
            const kept =
              target.type === "thread_start"
                ? 0
                : native.turns.findIndex(({ id }) => id === target.providerTurn.id) + 1;
            // It knows nothing any more of what it was asked since.
            for (const { jobs } of native.turns.splice(kept))
              for (const job of jobs) native.jobs.delete(job);
            return Effect.succeed({
              // Like Claude, with nothing before the first turn it starts another conversation.
              providerThread:
                input.target.type === "thread_start" &&
                input.providerThread.nativeThreadRef !== null
                  ? {
                      ...input.providerThread,
                      nativeThreadRef: {
                        ...input.providerThread.nativeThreadRef,
                        nativeId: `${input.providerThread.nativeThreadRef.nativeId}:undo${(moments += 1)}`,
                      },
                    }
                  : input.providerThread,
              messages: [],
              runtimeRequests: [],
            });
          },
          forkThread: (input) =>
            Effect.map(DateTime.now, (now) => {
              const nativeId = `native:${selection.instanceId}:${input.targetThreadId}`;
              const source = world.native(input.sourceProviderThread.nativeThreadRef!.nativeId!);
              // A copy of the conversation: what it was still doing stays with the original.
              world.state.native.set(nativeId, {
                said: source.said,
                jobs: new Map([...source.jobs].map(([job]) => [job, Infinity])),
                turns: [],
              });
              return threadFor(input.targetThreadId, nativeId, now);
            }),
        };
        return runtime;
      }),
  };
}

const layerServer = (
  world: FakeWorld,
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  home: string | undefined,
  separateChats: boolean,
) => {
  const instances = [accountA, accountB].map((selection): ProviderInstance => ({
    instanceId: selection.instanceId,
    driverKind: driver,
    continuationIdentity: {
      driverKind: driver,
      continuationKey: separateChats ? selection.instanceId : "fake:shared",
    },
    displayName: selection.instanceId,
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: makeFakeAdapter(world, selection),
    textGeneration: {} as ProviderInstance["textGeneration"],
  }));
  const noIdentity = {
    repositoryIdentity: null,
    faviconPath: null,
    repositoryIdentityResolved: false,
  };
  const layerPlatform = Layer.merge(
    NodeServices.layer,
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused title link"),
    }),
  );
  const layerWorkers = Layer.mergeAll(
    ProviderContinuationService.layer,
    DelegatedTaskReconcileWorker.layer,
    DelegatedTaskQuestionReactor.layer,
    ProviderRetryWorker.layer.pipe(Layer.provide(InternetReach.layer)),
    UsageLimitRecoveryWorker.layer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(Scheduler.layer, ProviderContinuationRequests.layer, IdAllocator.layer),
    ),
  );
  return layerWorkers.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        RuntimeLayer.layer,
        RuntimeLayer.layerEventSink,
        // Socket tests must subscribe to the same publisher as the event sink.
        RuntimeLayer.layerEventInfrastructure,
        ProjectionStore.layer,
        EffectOutbox.layer,
      ),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        peek: () => Effect.succeed(noIdentity),
        request: () => Effect.void,
        getAvailable: () => Effect.succeed(noIdentity),
        awaitRepositoryIdentity: () => Effect.succeed(null),
        invalidate: () => Effect.void,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(
      Layer.mock(CheckpointStore.CheckpointStore)({
        isGitRepository: () => Effect.succeed(false),
        fromAnotherFolder: () => Effect.succeed(false),
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), home ?? { prefix: "t3-fault-harness-" }),
    ),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) => Effect.succeed(instances.find((entry) => entry.instanceId === id)),
        listInstances: Effect.succeed(instances),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(layerPlatform),
    // Moving an active turn also checks whether its destination is available.
    Layer.provide(ProviderRegistryMock.layer(catalog)),
    Layer.provideMerge(ServerSettings.layerTest(settings)),
    // A crash point is a commit's number, so every run needs the same commits. Last, because the
    // event store is built once for all the layers above.
    Layer.provide(Layer.succeed(EventSink.GroupCommitSpacing, 0)),
  );
};

type ServerContext = Layer.Success<ReturnType<typeof layerServer>> | SqlClient.SqlClient;

/** A copy of the disk and of what the model knew, taken right after one commit. */
export interface CrashPoint {
  readonly index: number;
  readonly path: string;
  readonly state: FakeWorldState;
  readonly openGates: ReadonlySet<string>;
  /** The statement that committed, for messages. */
  readonly sql: string;
  /** A copy of `BootOptions.home`, when the server had one. */
  readonly home?: string | undefined;
}

export interface FaultServer {
  readonly world: FakeWorld;
  readonly tap: SqliteTap;
  readonly workspace: string;
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly context: Context.Context<ServerContext>;
  /** Sends a command the way a client does: recorded first, so a crash sends it again. */
  readonly dispatch: (
    command: OrchestrationV2Command | OrchestrationV2ServerCommand,
  ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
  /** The same until it is saved, letting test time pass. */
  readonly send: (
    command: OrchestrationV2Command | OrchestrationV2ServerCommand,
  ) => Effect.Effect<Exit.Exit<unknown, unknown>>;
  readonly openGate: (name: string) => Effect.Effect<void>;
  /** Runs until nothing changes any more, letting test time pass. */
  readonly settle: (virtualSeconds?: number) => Effect.Effect<void>;
  /** Whether a Stop waits for its turn to end: up to two real seconds, whatever the test's clock says. */
  readonly awaitsStoppedTurn: Effect.Effect<boolean>;
  /** Runs until `ready` holds, without letting test time pass. */
  readonly until: (what: string, ready: () => Effect.Effect<boolean>) => Effect.Effect<void>;
  /** Whether `fiber` ends within this much test time. The database may be closed by then. */
  readonly endsWithin: (
    fiber: Fiber.Fiber<unknown>,
    virtualSeconds: number,
  ) => Effect.Effect<boolean>;
  /** Takes the disk away at once, from inside a commit too; `kill` then clears up. */
  readonly cut: () => CrashPoint;
  /** Ends the server as SIGKILL does: nothing gets to write anything more. */
  readonly kill: Effect.Effect<CrashPoint>;
  /** Ends the server as SIGTERM does: the shutdown finalizer runs. */
  readonly stop: Effect.Effect<CrashPoint>;
}

let template: Uint8Array | undefined;

/** Everything a harness creates lives here and goes with the scope. */
export const makeFaultFolder = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-faults-"))),
  (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
);

/** An empty database with every migration applied, which takes a while to make. */
const migratedTemplate = Effect.gen(function* () {
  if (template !== undefined) return template;
  const path = NodePath.join(yield* makeFaultFolder, "template.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`VACUUM INTO '${path}'`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  template = NodeFS.readFileSync(path);
  return template;
}).pipe(Effect.scoped, Effect.orDie);

export interface BootOptions {
  readonly folder: string;
  readonly jobs: Jobs;
  readonly from?: CrashPoint | undefined;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Neither account can open the other's conversations, as with two different agents. */
  readonly separateChats?: boolean;
  /** Called with a copy of the disk after each commit. */
  readonly onCrashPoint?: (point: CrashPoint) => void;
  /** Called after each commit, without the cost of a copy. */
  readonly onCommit?: () => void;
  /** Gates that are open from the start of this boot. */
  readonly openGates?: ReadonlyArray<string>;
  /** Where the server keeps its files besides the database; a crash keeps a copy of them too. */
  readonly home?: string;
  /** More services of this server, such as its side of the link to another computer. */
  readonly extend?: (
    context: Context.Context<ServerContext>,
    world: FakeWorld,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

let databases = 0;

/** Starts the server, as `serverRuntimeStartup` does: recovery, delegated tasks, worker, queues. */
export const bootServer = Effect.fnUntraced(function* (options: BootOptions) {
  const workspace = NodePath.join(options.folder, "workspace");
  NodeFS.mkdirSync(workspace, { recursive: true });
  // SQLite reports the resolved path to the fault tap, even when TMPDIR is a symlink.
  const path = NodePath.join(NodeFS.realpathSync(options.folder), `db-${databases++}.sqlite`);
  // A real date: many rules compare against the age of a chat.
  if (options.from === undefined) yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
  if (options.from === undefined) NodeFS.writeFileSync(path, yield* migratedTemplate);
  else NodeFS.copyFileSync(options.from.path, path);
  const world = new FakeWorld({
    state: options.from === undefined ? emptyState() : cloneState(options.from.state),
    boot: options.from === undefined ? 0 : (options.from.state.prompts.at(-1)?.boot ?? 0) + 1,
    jobs: options.jobs,
    openGates: new Set([...(options.from?.openGates ?? []), ...(options.openGates ?? [])]),
  });
  let commits = 0;
  let index = 0;
  const crashPoint = (sql: string): CrashPoint => {
    // The journal lives in memory, so after a commit the file alone is the whole database.
    const copy = NodePath.join(options.folder, `crash-${databases++}.sqlite`);
    NodeFS.copyFileSync(path, copy, NodeFS.constants.COPYFILE_FICLONE);
    const homeCopy = home === undefined ? undefined : `${copy}-home`;
    if (homeCopy !== undefined) NodeFS.cpSync(home!, homeCopy, { recursive: true });
    return {
      index: index++,
      path: copy,
      state: cloneState(world.state),
      openGates: new Set(world.openGates),
      sql: sql.replaceAll(/\s+/g, " ").trim().slice(0, 160),
      home: homeCopy,
    };
  };
  const tap: SqliteTap = {
    refused: 0,
    onCommit: (sql) => {
      commits += 1;
      options.onCommit?.();
      options.onCrashPoint?.(crashPoint(sql));
    },
  };
  yield* Effect.addFinalizer(() => Effect.sync(untap));
  const untap = tapSqlite(path, tap);
  const { home } = options;
  // At the same path as before, as what the server keeps names its own folders.
  if (home !== undefined && options.from?.home !== undefined) {
    NodeFS.rmSync(home, { recursive: true, force: true });
    NodeFS.cpSync(options.from.home, home, { recursive: true });
  }
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
  const layerDatabase = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`PRAGMA synchronous = OFF`;
      yield* sql`PRAGMA journal_mode = MEMORY`;
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: path })));
  // Overdue retries and the like start work of their own, and recovery would cancel it.
  const recovered = yield* Deferred.make<void>();
  const context: Context.Context<ServerContext> = yield* Layer.buildWithScope(
    layerServer(
      world,
      {
        responseStreamingMode: "turn",
        continueThreadsAfterServerUpdate: true,
        providerInstances: {
          [accountA.instanceId]: { driver, enabled: true, config: {} },
          [accountB.instanceId]: { driver, enabled: true, config: {} },
        },
        ...options.settings,
      },
      home,
      options.separateChats === true,
    ).pipe(Layer.provideMerge(layerDatabase)),
    scope,
  ).pipe(
    Effect.provideService(ServerActivation.ServerActivation, Deferred.await(recovered)),
    Effect.provideService(ProviderTurnReportClock, yield* Clock.Clock),
    // A check that gets no answer gives up after three seconds.
    Effect.provideService(InternetReach.PlayedNetwork, (host) =>
      Effect.suspend(() =>
        world.answers(host)
          ? Effect.succeed(true)
          : Effect.as(Effect.sleep("3 seconds"), world.answers(host)),
      ),
    ),
    Effect.orDie,
  );
  const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
  world.orchestrator = orchestrator;
  world.threads = Context.get(context, ThreadManagementService.ThreadManagementService);
  const recovery = Context.get(
    context,
    ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
  );
  const sessions = Context.get(context, ProviderSessionManager.ProviderSessionManagerV2);
  const sql = Context.get(context, SqlClient.SqlClient);
  // Nobody saw what the model began but the server had not stored, so its prompt may come again.
  // A turn stored as completed was read to its end, even if it had nothing to show for it.
  for (const prompt of world.state.prompts) {
    const seen = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE run_id = ${prompt.runId} AND provider_turn_id IS NOT NULL
        AND type NOT IN ('user_message', 'notification')
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE run_id = ${prompt.runId} AND status = 'completed'
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
      JOIN orchestration_v2_projection_provider_turns AS turn
        ON turn.run_attempt_id = attempt.attempt_id
      WHERE attempt.run_id = ${prompt.runId} AND turn.status = 'completed'
    `.pipe(Effect.orDie);
    if (seen.length === 0) prompt.acted = false;
  }
  yield* recovery.recover.pipe(Effect.orDie);
  yield* orchestrator.recoverDelegatedTasks.pipe(Effect.orDie);
  const worker = yield* EffectWorker.runDaemon.pipe(Effect.provide(context), Effect.forkIn(scope));
  yield* orchestrator.resumeQueuedRuns.pipe(Effect.orDie);
  yield* Deferred.succeed(recovered, undefined);
  yield* Context.get(context, DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor)
    .start()
    .pipe(Effect.provide(context), Scope.provide(scope));
  if (options.extend !== undefined)
    yield* options.extend(context, world).pipe(Scope.provide(scope));

  const quiet = Effect.gen(function* () {
    // Every fiber that can run without the clock has run once nothing commits any more.
    let still = 0;
    let seen = commits;
    while (still < 12) {
      yield* breathe;
      still = commits === seen && !diskIsBusy() ? still + 1 : 0;
      seen = commits;
    }
  });
  const stopping = sql<{ readonly open: number }>`
    SELECT COUNT(*) AS open FROM orchestration_v2_effect_outbox
    WHERE status = 'running' AND effect_type = 'provider-turn.interrupt'
  `.pipe(
    Effect.map((rows) => Number(rows[0]?.open ?? 0)),
    Effect.orDie,
  );
  const awaitsStoppedTurn = Effect.suspend(() =>
    performance.now() - world.stopAnsweredAt > 3_000 || tap.refuse !== undefined
      ? Effect.succeed(false)
      : stopping.pipe(
          Effect.map((open) => open > 0),
          // A server that was shut down meanwhile has closed its database.
          Effect.catchCause(() => Effect.succeed(false)),
        ),
  );
  const settle = Effect.fnUntraced(function* (virtualSeconds = 100) {
    const deadline = performance.now() + 5_000;
    yield* quiet;
    let calm = 0;
    while (calm < virtualSeconds || ((yield* stopping) > 0 && performance.now() < deadline)) {
      const before = commits;
      if (calm < virtualSeconds) yield* TestClock.adjust("1 second");
      yield* quiet;
      // Interrupts wait in real time for the native end of a turn.
      while ((yield* stopping) > 0 && performance.now() < deadline) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
        yield* quiet;
        if (commits === before) break;
      }
      // Skip ahead once a whole second changed nothing.
      calm = commits === before ? calm + 1 : 0;
      if (performance.now() > deadline + 25_000)
        return yield* Effect.die(new Error("The server never came to rest."));
    }
  });
  /** Waits without letting test time pass, unless the server itself is waiting for time. */
  const passTimeWhenIdle = () => {
    let idle = 0;
    let seen = commits;
    return Effect.suspend(() => {
      idle = commits === seen && !diskIsBusy() ? idle + 1 : 0;
      seen = commits;
      return idle < 50 ? breathe : Effect.andThen(breathe, TestClock.adjust("1 second"));
    });
  };
  const until: FaultServer["until"] = Effect.fnUntraced(function* (what, ready) {
    const deadline = performance.now() + 10_000;
    const waiting = passTimeWhenIdle();
    while (!(yield* ready())) {
      if (performance.now() > deadline)
        return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
      yield* waiting;
    }
  });
  const endsWithin: FaultServer["endsWithin"] = Effect.fnUntraced(
    function* (fiber, virtualSeconds) {
      const deadline = (yield* Clock.currentTimeMillis) + virtualSeconds * 1_000;
      const waiting = passTimeWhenIdle();
      while (fiber.pollUnsafe() === undefined) {
        if ((yield* Clock.currentTimeMillis) >= deadline) return false;
        yield* waiting;
      }
      return true;
    },
  );
  const copyNow = Effect.sync(() => crashPoint("the test"));
  let killed: CrashPoint | undefined;
  const cut = () => {
    killed ??= crashPoint("the test");
    tap.refuse = () => new Error("The server was killed.");
    return killed;
  };
  const dispatch: FaultServer["dispatch"] = (command) =>
    Effect.suspend(() => {
      if (!world.state.sent.some((sent) => sent.commandId === command.commandId))
        world.state.sent.push(command);
      return orchestrator.dispatch(command as OrchestrationV2ServerCommand);
    });
  return {
    world,
    tap,
    workspace,
    orchestrator,
    threads: Context.get(context, ThreadManagementService.ThreadManagementService),
    projections: Context.get(context, ProjectionStore.ProjectionStoreV2),
    sql,
    context,
    dispatch,
    send: Effect.fnUntraced(function* (command) {
      for (let tries = 0; ; tries += 1) {
        const refused = tap.refused;
        const sending = yield* Effect.forkChild(dispatch(command));
        const waiting = passTimeWhenIdle();
        while (sending.pollUnsafe() === undefined) yield* waiting;
        const exit = yield* Fiber.await(sending);
        // The user sees that it could not be saved and presses Send again.
        if (Exit.isSuccess(exit) || tries >= 60 || tap.refused === refused) return exit;
        yield* TestClock.adjust("2 seconds");
      }
    }),
    openGate: (name) =>
      Effect.suspend(() => {
        world.openGates.add(name);
        return Deferred.succeed(world.gate(name), undefined).pipe(Effect.asVoid);
      }),
    settle,
    awaitsStoppedTurn,
    until,
    endsWithin,
    cut,
    kill: Effect.sync(cut).pipe(Effect.tap(() => Scope.close(scope, Exit.void))),
    stop: Effect.gen(function* () {
      const before = cloneState(world.state).native;
      yield* recovery.beginShutdown;
      yield* Fiber.interrupt(worker);
      yield* recovery.prepareForShutdown.pipe(
        Effect.ensuring(sessions.shutdown),
        Effect.andThen(recovery.reconcile("shutdown")),
        Effect.catchCause((cause) =>
          isProviderStorageFailure(cause) ? Effect.void : Effect.die(Cause.squash(cause)),
        ),
      );
      // A turn the stop interrupted, as it could not be saved, is cut and not given up.
      for (const [id, { jobs }] of world.state.native)
        for (const [job, next] of jobs)
          if (next === Infinity) jobs.set(job, before.get(id)?.jobs.get(job) ?? next);
      const point = yield* copyNow;
      yield* Scope.close(scope, Exit.void);
      return point;
    }),
  } satisfies FaultServer;
});

/** Sends every command again, as clients do for what they never heard back about. */
export const reconnectClients = (server: FaultServer) =>
  Effect.forEach([...server.world.state.sent], (command) => server.send(command), {
    discard: true,
  });

export const createProject = (server: FaultServer) =>
  Context.get(server.context, ProjectService.ProjectService)
    .create({
      commandId: CommandId.make("create-project"),
      projectId: faultProjectId,
      title: "Faults",
      workspaceRoot: server.workspace,
    })
    .pipe(Effect.orDie);

export const createThread = (threadId: ThreadId): OrchestrationV2Command => ({
  type: "thread.create",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`create:${threadId}`),
  threadId,
  projectId: faultProjectId,
  title: "Chat",
  modelSelection: accountA,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
});

export const userMessage = (
  threadId: ThreadId,
  text: string,
  mode: "auto" | "steer" | "queue" = "auto",
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`send:${threadId}:${text}`),
  threadId,
  messageId: MessageId.make(`message:${threadId}:${text}`),
  text,
  attachments: [],
  ...(mode === "queue"
    ? { dispatchMode: { type: "queue_after_active" as const } }
    : { deliveryIntent: mode, dispatchMode: { type: "start_immediately" as const } }),
});

/** Answers every open question and approval, as a person who came back to the app would. */
export const answerRequests = Effect.fnUntraced(function* (server: FaultServer) {
  const threads = yield* server.sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
  `.pipe(Effect.orDie);
  let answered = 0;
  for (const row of threads) {
    const threadId = ThreadId.make(row.thread_id);
    const { runtimeRequests } = yield* server.projections
      .getThreadRecords(threadId, ["runtimeRequests"])
      .pipe(Effect.orDie);
    for (const request of runtimeRequests) {
      if (request.status !== "pending") continue;
      const exit = yield* server.send({
        type: "runtime-request.respond",
        commandId: CommandId.make(`respond:${request.id}`),
        threadId,
        requestId: request.id,
        ...(request.kind === "user_input"
          ? { answers: { q: "Red" } }
          : { decision: "accept" as const }),
      });
      if (Exit.isSuccess(exit)) answered += 1;
    }
  }
  return answered;
});

const ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);

/**
 * What a person would call stuck: anything a chat still shows as working while the model
 * rests. A Stop that races a start may leave the model side of an ended run marked running,
 * which nothing reads and the next start clears; `restarted` counts that as well.
 */
export const findStuckWork = Effect.fnUntraced(function* (
  server: FaultServer,
  { restarted = true }: { readonly restarted?: boolean } = {},
) {
  const problems: Array<string> = [];
  const threads = yield* server.sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
  `.pipe(Effect.orDie);
  for (const row of threads) {
    const threadId = ThreadId.make(row.thread_id);
    const projection = yield* server.projections.getThreadProjection(threadId).pipe(Effect.orDie);
    const note = (text: string) => problems.push(`${threadId}: ${text}`);
    const cards = new Set(
      projection.runtimeRequests
        .filter((request) => request.status === "pending")
        .flatMap((request) => {
          if (request.responseCapability.type !== "message")
            note(`request ${request.id} is pending on a model that is gone or idle`);
          return [request.nodeId as string];
        }),
    );
    for (const run of projection.runs) {
      if (!ACTIVE.has(run.status) && server.world.working.has(run.id))
        note(`run ${run.ordinal} is ${run.status} but the model still works on it`);
      if (ACTIVE.has(run.status)) note(`run ${run.ordinal} is ${run.status}`);
      if (run.status === "queued" && run.queueHeld !== true) note(`run ${run.ordinal} is queued`);
      if (run.status === "queued" && run.queueHeld === true)
        note(`run ${run.ordinal} is held (${run.queueHoldReason?.kind ?? "no reason"})`);
    }
    for (const attempt of projection.attempts)
      if (["pending", "running"].includes(attempt.status)) note(`attempt is ${attempt.status}`);
    for (const turn of projection.providerTurns)
      if (restarted && ["pending", "running"].includes(turn.status))
        note(`provider turn is ${turn.status}`);
    // Every screen reads a request and its item; the node of a closed one is never looked at.
    const closed = new Set<string>(
      projection.runtimeRequests.flatMap((r) => (r.status === "pending" ? [] : [r.nodeId])),
    );
    for (const node of projection.nodes)
      if (OPEN.has(node.status) && !cards.has(node.id) && !closed.has(node.id))
        note(`node ${node.kind} is ${node.status}`);
    for (const item of projection.turnItems)
      if (OPEN.has(item.status) && !(item.nodeId !== null && cards.has(item.nodeId)))
        note(`item ${item.type} is ${item.status}`);
    for (const message of projection.messages)
      if (message.streaming) note(`message ${message.id} is still streaming`);
    for (const task of projection.subagents) {
      if (OPEN.has(task.status)) note(`subagent ${task.title} is ${task.status}`);
      if (task.childThreadId === null || task.remote !== undefined) continue;
      const { runs, subagents: below } = yield* server.projections
        .getThreadRecords(task.childThreadId, ["runs", "subagents"])
        .pipe(Effect.orDie);
      const last = runs.at(-1)?.status;
      // As the screens do: work after a stopped task's end counts.
      const shown = projection.subagents.flatMap((card) =>
        // A chat that got more work has a card for each, and one of them is about its last turn.
        card.childThreadId === task.childThreadId
          ? [card.childActivity?.status ?? card.status]
          : [],
      );
      // Stop can end the subagents a finished turn waits for, and its work with them.
      const lostTeam =
        shown.includes("interrupted") &&
        below.some(
          ({ status, completionDelivery }) =>
            status === "interrupted" || completionDelivery?.withNextTurn === true,
        );
      if (last === "completed" && !shown.includes(last) && !lostTeam)
        note(`subagent ${task.title} did its work but shows as ${shown}`);
    }
    for (const thread of projection.providerThreads)
      if (restarted && thread.status === "active") note(`provider thread is active`);
  }
  const effects = yield* server.sql<{ readonly effect_type: string; readonly status: string }>`
    SELECT effect_type, status FROM orchestration_v2_effect_outbox
    WHERE status IN ('pending', 'running')
  `.pipe(Effect.orDie);
  for (const effect of effects) problems.push(`effect ${effect.effect_type} is ${effect.status}`);
  return problems;
});

/**
 * How often the model took these prompts in. One it had not acted on when the server died
 * is still in its transcript, so a later turn there reads it, and sending it again is no harm.
 */
export const timesHeard = (state: FakeWorldState, prompts: ReadonlyArray<Prompt>) => {
  const acted = prompts.filter((prompt) => prompt.acted).length;
  if (acted > 0) return acted;
  return prompts.some((prompt) =>
    state.prompts
      .slice(state.prompts.indexOf(prompt) + 1)
      .some((later) => later.acted && later.nativeThreadId === prompt.nativeThreadId),
  )
    ? 1
    : 0;
};

export const jobPrompts = (state: FakeWorldState, job: string) => {
  const done = state.finished.find((entry) => entry.job === job)?.moment ?? Infinity;
  return state.prompts.filter(({ moment, text }) =>
    jobsIn(text, new Set(done < moment ? [job] : [])).includes(job),
  );
};
export const promptsWith = (state: FakeWorldState, text: string) =>
  state.prompts.filter((prompt) => prompt.text.includes(text));
export const timesFinished = (state: FakeWorldState, job: string) =>
  state.finished.filter((entry) => entry.job === job).length;
/** How much of each prompt a report shows. */
const PROMPT_SHOWN = Number(process.env.CHAOS_PROMPT ?? 400);
export const describePrompts = (state: FakeWorldState) =>
  state.prompts
    .map(
      (prompt) =>
        `  boot ${prompt.boot} ${prompt.kind}${prompt.acted ? "" : " (cut unread)"} ${prompt.threadId}: ${JSON.stringify(prompt.text.slice(0, PROMPT_SHOWN))}`,
    )
    .join("\n");

/** A pending request's id on a thread, once it shows. */
export const pendingRequest = (server: FaultServer, threadId: ThreadId) =>
  server.projections.getThreadRecords(threadId, ["runtimeRequests"]).pipe(
    Effect.map(({ runtimeRequests }) =>
      Option.fromNullishOr(runtimeRequests.find((request) => request.status === "pending")),
    ),
    Effect.orDie,
  );
