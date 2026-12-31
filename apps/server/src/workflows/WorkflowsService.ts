import {
  CommandId,
  ComposerContextId,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ProjectId,
  REMEMBER_CHAT_RUNTIME_MODE,
  ThreadId,
  WorkflowRunId,
  WorkflowsError,
  WorkflowsState,
  type WorkflowCompileRequest,
  type WorkflowCompileResult,
  type WorkflowOperation,
  type WorkflowStartRequest,
  type WorkflowStartResult,
  WorkflowRun,
  type WorkflowRunAgent,
  type WorkflowContextRecord,
  type OrchestrationMessageContext,
  ModelSelection,
  NodeId,
  RunId,
  RuntimeMode,
  ProviderInteractionMode,
  OrchestrationV2WorkspacePreparation,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ChatAttachment,
  OrchestratorMcpDelegateTaskInput,
  type WorkflowDefinition,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  compactWorkflowPlan,
  isWorkflowBrief,
  rollupWorkflowRun,
  validateWorkflow,
  withRunLabels,
  workflowRunDiagnostics,
} from "@t3tools/shared/workflows";
import { sketchCountTag, sketchTitle } from "@t3tools/shared/workflowSketch";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { completionWakeOutstanding } from "@t3tools/provider-core/server/subagentProjection";
import { type DelegateTaskDetails } from "../mcp/delegateTaskDetails.ts";
import { pendingTaskNeeds } from "../mcp/pendingTaskRequests.ts";
import { resolveRuntimeMode, resolveInteractionMode } from "../mcp/delegationModes.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as Rankings from "../subagentRankings/SubagentRankings.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as ServerConfig from "../config.ts";
import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import { callerAttachmentAccess } from "../mcp/threadAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PROVIDER_CONTINUATION_GRACE } from "../orchestration-v2/RunExecutionService.ts";
import { stopTargets } from "../orchestration-v2/Orchestrator.ts";
import { carriesOn, wentOnSince } from "../orchestration-v2/runContinuation.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Folders from "../project/ManagedProjectFolders.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Generation from "../textGeneration/TextGeneration.ts";
import { parseWorkflowCompile, workflowCompileModel, workflowCompilePrompt } from "./compile.ts";
import { planWorkflowDelegation, precedingResults } from "./delegation.ts";
import { registerWorkflowsAgentAccess, setWorkflowsBetaEnabled } from "./workflowsBeta.ts";

export class WorkflowsService extends Context.Service<
  WorkflowsService,
  {
    readonly subscribe: (input?: {
      readonly leadThreadId?: ThreadId;
    }) => Stream.Stream<WorkflowsState, WorkflowsError>;
    readonly mutate: (operation: WorkflowOperation) => Effect.Effect<void, WorkflowsError>;
    readonly compile: (
      input: WorkflowCompileRequest,
    ) => Effect.Effect<WorkflowCompileResult, WorkflowsError>;
    readonly start: (
      input: WorkflowStartRequest,
    ) => Effect.Effect<WorkflowStartResult, WorkflowsError>;
    /** An agent's run: `spawn` creates the lead as the caller's subagent, so its result wakes the caller. */
    readonly startChild: <E, R>(
      input: {
        readonly workflowId: WorkflowStartRequest["workflowId"];
        readonly task: string;
        readonly key: string;
        readonly leadThreadId: ThreadId;
        readonly parentThreadId?: ThreadId;
      },
      spawn: (lead: OrchestratorMcpDelegateTaskInput) => Effect.Effect<DelegateTaskDetails, E, R>,
    ) => Effect.Effect<
      DelegateTaskDetails & { readonly runId: WorkflowRunId },
      E | WorkflowsError,
      R
    >;
    /** Wrap only creation, never a blocking wait, so child boxes can delegate immediately. */
    readonly delegate: <E, R>(
      threadId: ThreadId,
      key: string,
      input: OrchestratorMcpDelegateTaskInput,
      inherited: ModelSelection,
      execute: (
        input: OrchestratorMcpDelegateTaskInput,
        context?: WorkflowContextRecord,
        admit?: (command: DelegationCommand) => Effect.Effect<void, WorkflowsError>,
        admittedAttachments?: ReadonlyArray<ChatAttachment>,
      ) => Effect.Effect<DelegateTaskDetails, E, R>,
      context?: OrchestrationMessageContext,
    ) => Effect.Effect<DelegateTaskDetails, E | WorkflowsError, R>;
    readonly refresh: Effect.Effect<void, WorkflowsError>;
    /**
     * After an agent saves a workflow: its name is only a seed, replaced by a
     * generated one, unless the user had named the workflow themselves.
     */
    readonly agentSaved: (
      workflowId: WorkflowDefinition["id"],
      previousName: string | undefined,
    ) => Effect.Effect<void>;
  }
>()("t3/workflows/WorkflowsService") {}

type DelegationCommand = Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>;
const launchDetails = Schema.Struct({
  attachments: Schema.optionalKey(Schema.Array(ChatAttachment)),
  parentRunId: RunId,
  parentNodeId: NodeId,
  task: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: Schema.optional(OrchestrationV2WorkspacePreparation),
});
// A JSON write-ahead record: identity and capacity are saved before any child can run.
const Admission = Schema.Struct({
  key: Schema.String,
  runId: WorkflowRunId,
  threadId: ThreadId,
  parentThreadId: Schema.NullOr(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  reuseThread: Schema.optionalKey(Schema.Boolean),
  input: OrchestratorMcpDelegateTaskInput,
  command: Schema.optionalKey(launchDetails),
  launched: Schema.Boolean,
  stopped: Schema.optionalKey(Schema.Boolean),
  stoppedAt: Schema.optionalKey(Schema.String),
  stopRunIds: Schema.optionalKey(Schema.Array(RunId)),
  stopApplied: Schema.optionalKey(Schema.Boolean),
  noticePending: Schema.optionalKey(Schema.Boolean),
});
type Admission = typeof Admission.Type;
const storedSchema = Schema.Struct({
  ...WorkflowsState.fields,
  activeRuns: Schema.optionalKey(Schema.Array(WorkflowRun)),
  admissions: Schema.optionalKey(Schema.Array(Admission)),
  // Retry keys are private persistence, never sent to clients or agents.
  receipts: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: Schema.String, threadId: ThreadId })),
  ),
  starts: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: Schema.String, runId: WorkflowRunId })),
  ),
  // Names the server gave (or an agent seeded); a different current name is the user's own.
  autoNamed: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, content: Schema.String })),
  ),
});
const storedJson = Schema.fromJsonString(storedSchema);
const decodeStored = Schema.decodeEffect(storedJson);
const encodeStored = Schema.encodeEffect(storedJson);
export const rebased = (
  adopted: ReadonlyArray<WorkflowDefinition>,
  before: ReadonlyArray<WorkflowDefinition>,
  next: ReadonlyArray<WorkflowDefinition>,
) => {
  if (next === before) return adopted;
  const was = new Map(before.map((w) => [w.id, w]));
  const kept = new Set(next.map((w) => w.id));
  const edited = next.filter((w) => was.get(w.id) !== w);
  const replaced = new Set(edited.map((w) => w.id));
  return [
    ...adopted.filter((w) => !replaced.has(w.id) && !(was.has(w.id) && !kept.has(w.id))),
    ...edited,
  ];
};
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const terminal = (status: string) =>
  ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
const live = (status: string) => ["pending", "running", "waiting"].includes(status);
const activeRun = (run: WorkflowRun) =>
  !terminal(run.status) || run.agents.some((agent) => !terminal(agent.status));

type AgentTurn = OrchestrationV2ThreadProjection["runs"][number];
/** The start message of a run; a chat that is busy when it uses the workflow queues it. */
const startMessageId = (id: WorkflowRunId) => `workflow:${id}`;
const retryScheduled = (turn: AgentTurn) => turn.automaticProviderRetry?.status === "scheduled";
/** A turn at work, or one that starts by itself. A held queue waits for the user. */
const atWork = (turn: AgentTurn) =>
  retryScheduled(turn) ||
  (!terminal(turn.status) && !(turn.status === "queued" && turn.queueHeld === true));

/** The turn an agent is in, else the one it starts next, else the last it ended. */
export function currentTurn(turns: ReadonlyArray<AgentTurn>): AgentTurn | undefined {
  const executed = latestExecutedRun(turns) ?? undefined;
  if (executed && atWork(executed)) return executed;
  const next = turns
    .filter((turn) => turn.status === "queued" && atWork(turn))
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))[0];
  return next ?? executed ?? turns.at(-1);
}

const turnTime = (time: DateTime.Utc | null) => (time === null ? null : DateTime.formatIso(time));

/**
 * The turn `turn` carries on without anybody asking: after a restart, a provider retry, a usage
 * limit's reset, a new sign-in or an account move.
 */
function continuedTurn(turn: AgentTurn, turns: ReadonlyArray<AgentTurn>): AgentTurn | undefined {
  return turns.find((other) => Threads.continuesRun(turn, other));
}

/** Whether `turn` goes back, by itself, to the agent's last recorded turn. */
function continuesByItself(
  agent: Pick<WorkflowRunAgent, "startedAt" | "completedAt">,
  turn: AgentTurn,
  turns: ReadonlyArray<AgentTurn>,
): boolean {
  let current: AgentTurn | undefined = turn;
  for (let hops = 0; hops < turns.length; hops++) {
    current = continuedTurn(current, turns);
    if (!current) return false;
    const [startedAt, completedAt] = [turnTime(current.startedAt), turnTime(current.completedAt)];
    if (
      (startedAt !== null && startedAt === agent.startedAt) ||
      (completedAt !== null && completedAt === agent.completedAt)
    )
      return true;
  }
  return false;
}

/** Whether a turn began after the agent's last recorded one ended or was stopped. */
const beganAfter = (agent: Pick<WorkflowRunAgent, "completedAt">, turn: AgentTurn) =>
  agent.completedAt !== null &&
  DateTime.formatIso(turn.startedAt ?? turn.requestedAt) > agent.completedAt;

/**
 * Whether `turn` was asked for since the stop. Old files only recorded the agent's turn times:
 * never give a retry of theirs today's cutoff.
 */
const afterStop = (
  stop: Admission,
  agent: WorkflowRunAgent,
  turn: AgentTurn,
  turns: ReadonlyArray<AgentTurn>,
) =>
  // What the stop left in the queue waits for a person.
  !(turn.status === "queued" && turn.queueHeld === true) &&
  (stop.stopRunIds
    ? !stop.stopRunIds.includes(turn.id) &&
      // Until the stop lands, what goes on by itself with the stopped turn belongs to it.
      (stop.stopApplied === true ||
        (turn.status !== "queued" && !carriesOn(turns, turn, stop.stopRunIds)))
    : turn.userMessageId !== startMessageId(stop.runId) &&
      (stop.reuseThread || turn.ordinal !== 1) &&
      DateTime.formatIso(turn.requestedAt) >
        (stop.stoppedAt ?? agent.completedAt ?? agent.startedAt ?? ""));

const OUT_OF_USAGE = "Out of usage. Goes on by itself after the reset.";

/** The reset notice lasts only for the wait. An agent's own progress can stay across turns. */
const agentProgress = (paused: boolean, previous?: string, current?: string) =>
  paused
    ? OUT_OF_USAGE
    : (current?.slice(0, 300) ?? (previous === OUT_OF_USAGE ? undefined : previous));

const MAX_FINISHED_RUNS = 200;
/**
 * The run history kept: every run still going (its membership enforces the
 * drawing), plus the newest finished ones. Order is kept, newest first.
 */
export function retainWorkflowRuns<
  R extends {
    readonly status: string;
    readonly agents?: ReadonlyArray<{ readonly status: string }>;
  },
>(runs: ReadonlyArray<R>): ReadonlyArray<R> {
  let finished = 0;
  return runs.filter(
    (run) =>
      ["starting", "running", "waiting"].includes(run.status) ||
      run.agents?.some((agent) => !terminal(agent.status)) ||
      ++finished <= MAX_FINISHED_RUNS,
  );
}

/** A run's chat title from its task's first line ("Lead: Fix the tests" with a prefix), at most 80 characters. */
const UNTITLED_WORKFLOW = "Untitled workflow";

/** What a name describes: changes here (not positions) earn a new generated name. */
function workflowNamingContent(workflow: WorkflowDefinition): string {
  return JSON.stringify([
    workflow.description,
    workflow.nodes.map((node) =>
      node.kind === "agent"
        ? [node.label, node.text, node.model?.model ?? null, node.instructions, node.count]
        : [node.text],
    ),
  ]);
}

function workflowNamingPrompt(workflow: WorkflowDefinition): string {
  const labels = new Map(workflow.nodes.map((node) => [node.id, sketchTitle(node)]));
  const lines = workflow.nodes.flatMap((node) => {
    if (node.kind !== "agent") return node.text.trim() ? [`- Note: ${node.text.trim()}`] : [];
    const parent = workflow.edges.find((edge) => edge.to === node.id && edge.kind === "delegates");
    const count = sketchCountTag(node);
    const brief = (node.instructions || node.text).trim().replace(/\s+/g, " ").slice(0, 160);
    return [
      `- ${labels.get(node.id)}${count ? ` (${count})` : ""}${node.model ? ` on ${node.model.model}` : ""}${parent ? `, started by ${labels.get(parent.from)}` : ", leads"}${brief ? `: ${brief}` : ""}`,
    ];
  });
  return [
    'Name this saved team of AI agents the way a chat gets its title: 2 to 5 words, Title Case, specific to what the team does or how it is built. No quotes, no final period, no word "workflow". Reply with the name only.',
    "",
    ...(workflow.description.trim() ? [`Description: ${workflow.description.trim()}`] : []),
    `Current name: ${workflow.name}`,
    "Agents:",
    ...lines,
  ].join("\n");
}

function cleanWorkflowName(output: string): string | null {
  const line = output
    .split("\n")
    .map((candidate) => candidate.replace(/^[#*\s"'`“”]+|[\s"'`“”*.]+$/g, "").trim())
    .find(Boolean);
  if (!line || line === UNTITLED_WORKFLOW) return null;
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

function runTitleSeed(task: string, fallback: string, prefix?: string): string {
  const line =
    task
      .split("\n")
      .find((candidate) => candidate.trim())
      ?.trim() ?? "";
  const title = prefix && line ? `${prefix}: ${line}` : line || fallback;
  return title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title;
}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const localFiles = yield* LocalFiles.LocalFileAttachments;
  const threads = yield* Threads.ThreadManagementService;
  const launch = yield* Launch.ThreadLaunchService;
  const folders = yield* Folders.ManagedProjectFolders;
  const providers = yield* Providers.ProviderRegistry;
  const generation = yield* Generation.TextGeneration;
  const monitors = yield* Effect.serviceOption(MonitorService.MonitorService);
  const rankings = yield* Effect.serviceOption(Rankings.SubagentRankings);
  const projects = yield* Effect.serviceOption(Projects.ProjectService);
  const git = yield* Effect.serviceOption(Git.GitVcsDriver);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const layerScope = yield* Effect.scope;
  const filePath = path.join(config.stateDir, "workflows.json");
  const empty: typeof storedSchema.Type = { version: 1, workflows: [], runs: [] };
  const loadStored = Effect.gen(function* () {
    const contents = yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (e) => e._tag === "PlatformError" && e.reason._tag === "NotFound",
        () => Effect.succeed(undefined),
      ),
      Effect.mapError(
        () => new WorkflowsError({ reason: "read", message: "Could not read workflows." }),
      ),
    );
    const loaded =
      contents === undefined
        ? empty
        : yield* decodeStored(contents).pipe(
            Effect.catch(() =>
              Effect.gen(function* () {
                const names = new Set(
                  yield* fs.readDirectory(config.stateDir).pipe(
                    Effect.mapError(
                      () =>
                        new WorkflowsError({
                          reason: "read",
                          message:
                            "The workflows file has mistakes, and no copy of it could be saved. Correct the file first.",
                        }),
                    ),
                  ),
                );
                let backup = "workflows.json.unreadable",
                  i = 0;
                while (names.has(backup)) backup = `workflows.json.unreadable.${++i}`;
                yield* fs.rename(filePath, path.join(config.stateDir, backup)).pipe(
                  Effect.mapError(
                    () =>
                      new WorkflowsError({
                        reason: "read",
                        message:
                          "The workflows file has mistakes, and no copy of it could be saved. Correct the file first.",
                      }),
                  ),
                );
                yield* Effect.logWarning("Invalid workflows were preserved; starting empty.");
                return empty;
              }),
            ),
          );
    if (loaded.activeRuns === undefined) return loaded;
    const seen = new Set<WorkflowRunId>();
    const runs = [...loaded.activeRuns, ...loaded.runs]
      .filter((run) => {
        if (seen.has(run.id)) return false;
        seen.add(run.id);
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { ...loaded, runs };
  });
  // Adopt external edits to definitions before reading or saving. Runs and admissions
  // belong to this server.
  const stampOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(
        (info) =>
          `${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`,
      ),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError(
        () => new WorkflowsError({ reason: "read", message: "Could not check workflows." }),
      ),
    );
  const fileStamp = stampOf(filePath);
  // A replacement after we read or publish the file must be noticed on the next
  // pass. Take the stamp before reading, or from the staged file before renaming.
  const stampOrUnknown = (file: string) => stampOf(file).pipe(Effect.orElseSucceed(() => null));
  let seen = yield* stampOrUnknown(filePath);
  const loaded = yield* loadStored.pipe(Effect.result);
  /** Only advance the stamp once the definitions are in the published state. */
  const changedDefinitions = Effect.gen(function* () {
    const current = yield* fileStamp;
    if (current === seen || current === null) return { stamp: current, workflows: undefined };
    const stored = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap((contents) => decodeStored(contents)),
      Effect.mapError(
        () =>
          new WorkflowsError({
            reason: "read",
            message: "Could not read the updated workflows. Try again.",
          }),
      ),
    );
    return { stamp: current, workflows: stored.workflows };
  });
  let storageError = loaded._tag === "Failure" ? loaded.failure : undefined;
  const initial = loaded._tag === "Success" ? loaded.success : empty;
  if (Option.isSome(serverSettings)) {
    const settings = yield* serverSettings.value.getSettings.pipe(
      Effect.mapError(
        () => new WorkflowsError({ reason: "read", message: "Could not read workflow settings." }),
      ),
    );
    setWorkflowsBetaEnabled(settings.workflowsBeta === true);
    const changes = yield* serverSettings.value.subscribeChanges;
    yield* changes.pipe(
      Stream.runForEach((settings) =>
        Effect.sync(() => setWorkflowsBetaEnabled(settings.workflowsBeta === true)),
      ),
      Effect.forkScoped,
    );
  } else setWorkflowsBetaEnabled(false);
  const state = yield* SubscriptionRef.make<WorkflowsState>({
    version: 1,
    workflows: initial.workflows,
    runs: retainWorkflowRuns(initial.runs).map((run) => ({
      ...run,
      diagnostics: workflowRunDiagnostics(run),
    })),
  });
  const receipts = new Map(initial.receipts?.map((r) => [r.key, r.threadId]));
  const autoNamed = new Map(
    initial.autoNamed?.map((entry) => [entry.id, { name: entry.name, content: entry.content }]),
  );
  const starts = new Map(initial.starts?.map((entry) => [entry.key, entry.runId]));
  const admissions = new Map(initial.admissions?.map((a) => [a.key, a]));
  const launching = new Set<string>();
  const threadAdmissions = new Map<ThreadId, Admission>();
  // Policy ownership is indexed independently of the bounded history presented to clients.
  /** Each agent of a run at work, to the newest such run: a stopped one can still hold agents. */
  const activeMembership = new Map<ThreadId, WorkflowRun>();
  /** Each agent of an ended run, to the newest one it was in. */
  const endedMembership = new Map<ThreadId, WorkflowRun>();
  const taskMembership = new Map<NodeId, WorkflowRunId>();
  const indexMembership = (runs: ReadonlyArray<WorkflowRun>) => {
    threadAdmissions.clear();
    for (const admission of admissions.values()) {
      threadAdmissions.set(admission.threadId, admission);
      if (admission.parentThreadId)
        taskMembership.set(
          derive.delegatedTaskNode({ commandId: CommandId.make(admission.key) }),
          admission.runId,
        );
    }
    activeMembership.clear();
    endedMembership.clear();
    for (const run of runs) {
      const active = activeRun(run);
      for (const agent of run.agents) {
        if (active) {
          if (!activeMembership.has(agent.threadId)) activeMembership.set(agent.threadId, run);
        } else if (!endedMembership.has(agent.threadId)) endedMembership.set(agent.threadId, run);
      }
    }
  };
  indexMembership(initial.runs);
  const lock = yield* Semaphore.make(1);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const changedDuringSave = new WorkflowsError({
    reason: "write",
    message: "Workflows changed while saving. Try again.",
  });
  type ExpectedWorkflow = Pick<WorkflowDefinition, "id" | "updatedAt">;
  const save = (edited: WorkflowsState, expected?: ExpectedWorkflow) =>
    Effect.gen(function* () {
      const before = yield* SubscriptionRef.get(state);
      const unchanged = new Set(before.runs);
      const adopted = yield* changedDefinitions;
      // Check inside the write lock and again on a retry that adopts a replacement file.
      if (expected) {
        const current = (adopted.workflows ?? before.workflows).find((w) => w.id === expected.id);
        if (current?.updatedAt !== expected.updatedAt)
          return yield* new WorkflowsError({
            reason: "invalid",
            changed: true,
            message: "This workflow changed. Check it and try again.",
          });
      }
      const next =
        adopted.workflows === undefined
          ? edited
          : {
              ...edited,
              workflows: rebased(adopted.workflows, before.workflows, edited.workflows),
            };
      const bounded = {
        ...next,
        runs: retainWorkflowRuns(next.runs).map((run) =>
          unchanged.has(run) ? run : { ...run, diagnostics: workflowRunDiagnostics(run) },
        ),
      };
      const ids = new Set(bounded.runs.flatMap((r) => r.agents.map((a) => a.threadId)));
      const storedReceipts = [...receipts]
        .filter(([, id]) => ids.has(id))
        .map(([key, threadId]) => ({ key, threadId }));
      const workflowIds = new Set(bounded.workflows.map((w) => w.id as string));
      const contents = yield* encodeStored({
        ...bounded,
        // Live execution is durable independently of the terminal history limit.
        activeRuns: bounded.runs.filter(activeRun),
        runs: bounded.runs.filter((run) => !activeRun(run)),
        receipts: storedReceipts,
        admissions: [...admissions.values()].filter((a) => ids.has(a.threadId)),
        starts: [...starts]
          .filter(([, id]) => bounded.runs.some((r) => r.id === id))
          .map(([key, runId]) => ({ key, runId })),
        autoNamed: [...autoNamed]
          .filter(([id]) => workflowIds.has(id))
          .map(([id, entry]) => ({ id, ...entry })),
      }).pipe(
        Effect.mapError(
          () =>
            new WorkflowsError({
              reason: "write",
              message: "The workflows could not be saved. Try again.",
            }),
        ),
      );
      yield* writeFileStringAtomically({
        filePath,
        contents: `${contents}\n`,
        // A copy can arrive while the new file is being written. Rebase the
        // same edits on that copy before replacing it.
        beforeRename: (tempPath) =>
          Effect.gen(function* () {
            const stamp = yield* stampOrUnknown(tempPath);
            if ((yield* fileStamp) !== adopted.stamp) return yield* changedDuringSave;
            return stamp;
          }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((error) =>
          error._tag === "WorkflowsError"
            ? error
            : new WorkflowsError({ reason: "write", message: "Could not save workflows." }),
        ),
        Effect.map((stamp) => {
          seen = stamp ?? null;
          indexMembership(bounded.runs);
          for (const [key, id] of receipts) if (!ids.has(id)) receipts.delete(key);
          for (const [key, admission] of admissions)
            if (!ids.has(admission.threadId)) admissions.delete(key);
          const kept = new Set(bounded.runs.map((run) => run.id));
          for (const [taskId, id] of taskMembership)
            if (!kept.has(id)) taskMembership.delete(taskId);
          for (const [key, id] of starts) if (!kept.has(id)) starts.delete(key);
        }),
        Effect.andThen(SubscriptionRef.set(state, bounded)),
        Effect.uninterruptible,
      );
    }).pipe(Effect.retry({ times: 1, while: (error) => error === changedDuringSave }));
  let onStorageRestored: Effect.Effect<void> = Effect.void;
  const ensureStorage = lock.withPermits(1)(
    Effect.gen(function* () {
      if (storageError === undefined) {
        const { stamp, workflows } = yield* changedDefinitions;
        if (workflows !== undefined) {
          yield* SubscriptionRef.update(state, (s) => ({ ...s, workflows }));
          seen = stamp;
        }
        return;
      }
      const stamp = yield* stampOrUnknown(filePath);
      const restored = yield* loadStored.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            storageError = error;
          }),
        ),
      );
      admissions.clear();
      for (const admission of restored.admissions ?? []) admissions.set(admission.key, admission);
      receipts.clear();
      for (const receipt of restored.receipts ?? []) receipts.set(receipt.key, receipt.threadId);
      starts.clear();
      for (const start of restored.starts ?? []) starts.set(start.key, start.runId);
      autoNamed.clear();
      for (const entry of restored.autoNamed ?? [])
        autoNamed.set(entry.id, { name: entry.name, content: entry.content });
      const runs = retainWorkflowRuns(restored.runs).map((run) => ({
        ...run,
        diagnostics: workflowRunDiagnostics(run),
      }));
      indexMembership(runs);
      yield* SubscriptionRef.set(state, { version: 1, workflows: restored.workflows, runs });
      seen = stamp;
      storageError = undefined;
      // The starts and stops a restart cut short, which this start could not know of until now.
      yield* onStorageRestored;
    }),
  );
  const requireEnabled = Effect.gen(function* () {
    const settings = Option.isSome(serverSettings)
      ? yield* serverSettings.value.getSettings.pipe(
          Effect.mapError(
            () =>
              new WorkflowsError({ reason: "read", message: "Could not read workflow settings." }),
          ),
        )
      : undefined;
    if (settings?.workflowsBeta !== true)
      return yield* new WorkflowsError({
        reason: "start",
        message: "Workflows are off on this server.",
      });
    return settings;
  });
  const update = (f: (s: WorkflowsState) => WorkflowsState, expected?: ExpectedWorkflow) =>
    lock.withPermits(1)(
      SubscriptionRef.get(state).pipe(
        Effect.flatMap((s) => {
          const next = f(s);
          return next === s ? Effect.void : save(next, expected);
        }),
      ),
    );

  // Workflows get chat-style names from the chat title model, like chats do: an
  // untitled one once it has agents, an agent-saved one (its name is a seed), and
  // again when a generated one's agents change. A name the user typed stays.
  const autoNameable = (workflow: WorkflowDefinition) =>
    workflow.name === UNTITLED_WORKFLOW || autoNamed.get(workflow.id)?.name === workflow.name;
  const namingFibers = new Map<string, Fiber.Fiber<void>>();
  const nameWorkflow = (workflowId: WorkflowDefinition["id"]) =>
    Effect.gen(function* () {
      if (Option.isNone(serverSettings) || !generation.rewriteProse) return;
      const workflow = (yield* SubscriptionRef.get(state)).workflows.find(
        (w) => w.id === workflowId,
      );
      if (!workflow || !autoNameable(workflow)) return;
      const seed = workflow.name;
      const content = workflowNamingContent(workflow);
      const { output } = yield* generation.rewriteProse({
        cwd: config.stateDir,
        modelSelection: (yield* serverSettings.value.getSettings).textGenerationModelSelection,
        prompt: workflowNamingPrompt(workflow),
      });
      const name = cleanWorkflowName(output);
      yield* update((s) => {
        const current = s.workflows.find((w) => w.id === workflowId);
        // Renamed or edited meanwhile: that save scheduled its own naming.
        if (!current || current.name !== seed || workflowNamingContent(current) !== content)
          return s;
        autoNamed.set(workflowId, { name: name ?? seed, content });
        return name === null || name === seed
          ? s
          : { ...s, workflows: s.workflows.map((w) => (w.id === workflowId ? { ...w, name } : w)) };
      });
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("workflows.naming-failed", { cause })));
  const scheduleNaming = (workflowId: WorkflowDefinition["id"]) =>
    Effect.gen(function* () {
      const workflow = (yield* SubscriptionRef.get(state)).workflows.find(
        (w) => w.id === workflowId,
      );
      if (
        !workflow ||
        !autoNameable(workflow) ||
        !workflow.nodes.some(
          (n) => n.kind === "agent" && (n.label.trim() || n.text.trim() || n.model !== null),
        ) ||
        autoNamed.get(workflowId)?.content === workflowNamingContent(workflow)
      )
        return;
      const previous = namingFibers.get(workflowId);
      if (previous) yield* Fiber.interrupt(previous);
      // Editors save on every change; name once they pause.
      const fiber = yield* nameWorkflow(workflowId).pipe(
        Effect.delay("4 seconds"),
        Effect.forkIn(layerScope),
      );
      namingFibers.set(workflowId, fiber);
    });

  /** A per-chat scratch folder fills worktreePath too, but it isn't a worktree. */
  const scratchFolderCheck = Effect.suspend(() => folders.scratchRoot).pipe(
    Effect.catchCause(() => Effect.succeed(Option.none<string>())),
    Effect.map((root) => (folder: string) => {
      if (Option.isNone(root)) return false;
      return folder === root.value || folder.startsWith(`${root.value.replace(/\/+$/, "")}/`);
    }),
  );

  /**
   * Whether an ended run is going again. Its end is only what its chats showed at that moment:
   * a restart, a provider retry or a usage limit ends the lead's turn and starts the next one
   * later, and a lead may end its turn with a question before it has started every box. A chat
   * `lentOn` to a newer run works for that one.
   */
  const goesOn = Effect.fnUntraced(function* (run: WorkflowRun, lentOn: boolean) {
    const replaced = new Set(run.agents.flatMap((a) => (a.retryOf ? [a.retryOf] : [])));
    const unfinished =
      run.status !== "completed" || run.diagnostics?.some((d) => d.kind === "missing") === true;
    for (const agent of run.agents) {
      if (agent.threadLink || replaced.has(agent.threadId)) continue;
      const records = yield* threads.getThreadRecords(agent.threadId, ["runs"]).pipe(Effect.option);
      if (Option.isNone(records)) continue;
      const turns = records.value.runs;
      const turn = currentTurn(turns);
      if (!turn || !atWork(turn)) continue;
      if (continuesByItself(agent, turn, turns)) return true;
      // The chat of a run started from Workflows is that run's; another chat only lent itself.
      if (
        agent.threadId === run.leadThreadId &&
        run.origin === "workflows" &&
        !lentOn &&
        unfinished &&
        beganAfter(agent, turn)
      )
        return true;
    }
    return false;
  });

  /** Chats whose program runs background work of its own, by turn, and when its wake is overdue. */
  const ownWork = new Map<ThreadId, { readonly turn: string; readonly overdue: number | null }>();

  /** Whether the program behind an ended turn still runs work it goes on from, or just ended it. */
  const goesOnFromOwnWork = Effect.fnUntraced(function* (
    runId: WorkflowRunId,
    threadId: ThreadId,
    turn: AgentTurn | undefined,
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const before = ownWork.get(threadId);
    ownWork.delete(threadId);
    if (turn?.status !== "completed") return false;
    if (
      providerThreads.some((t) => backgroundWorkHoldsCompletion(t.pendingBackgroundTasks ?? []))
    ) {
      ownWork.set(threadId, { turn: turn.id, overdue: null });
      return true;
    }
    if (before?.turn !== turn.id) return false;
    const time = yield* Clock.currentTimeMillis;
    if (before.overdue !== null && time >= before.overdue) return false;
    ownWork.set(threadId, {
      turn: turn.id,
      overdue: before.overdue ?? time + Duration.toMillis(PROVIDER_CONTINUATION_GRACE),
    });
    if (before.overdue === null)
      yield* Effect.suspend(() => refreshRuns(new Set([runId]))).pipe(
        Effect.delay(PROVIDER_CONTINUATION_GRACE),
        Effect.catch(() => Effect.logWarning("Could not update workflow runs.")),
        Effect.forkIn(layerScope),
      );
    return true;
  });

  const refreshRuns = (ids?: ReadonlySet<WorkflowRunId>): Effect.Effect<void, WorkflowsError> =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (!current.runs.length) return;
          const inScratch = yield* scratchFolderCheck;
          const timestamp = yield* now;
          const grades = Option.isSome(rankings)
            ? new Map((yield* rankings.value.getSnapshot()).thumbs.map((r) => [r.taskId, r.grade]))
            : new Map<NodeId, number | undefined>();
          const runs: WorkflowRun[] = [];
          let admissionChanged = false;
          for (const [index, run] of current.runs.entries()) {
            const over = terminal(run.status);
            const finished = over && run.agents.every((a) => terminal(a.status));
            // An ended run changes only through an event of one of its chats, or a grade.
            if (ids ? !ids.has(run.id) : finished) {
              runs.push(run);
              continue;
            }
            const lentOn =
              over &&
              current.runs.slice(0, index).some((newer) => newer.leadThreadId === run.leadThreadId);
            const again = over && (yield* goesOn(run, lentOn));
            const settled = finished && !again;
            const agents = [...run.agents];
            // After a restart the lead may be the last one back.
            let resumed = false;
            // Walk mapped threads: nested subagents belong to the same run, never to another branch.
            for (let i = 0; i < agents.length; i++) {
              const agent = agents[i]!;
              if (agent.threadLink) continue;
              const projection = yield* threads
                .getThreadRecords(agent.threadId, [
                  "runs",
                  "subagents",
                  "runtimeRequests",
                  "providerThreads",
                ])
                .pipe(Effect.option);
              if (Option.isNone(projection)) continue; // Remote threads are reflected on their local parent.
              const actual = projection.value.thread;
              const needs = pendingTaskNeeds(projection.value);
              const { needs: _needs, ...withoutNeeds } = agent;
              agents[i] = {
                ...withoutNeeds,
                ...(needs ? { needs } : {}),
                model: actual.modelSelection.model,
                instanceId: actual.modelSelection.instanceId,
                machine:
                  agent.threadId === run.leadThreadId && agent.nodeId !== run.snapshot.rootNodeId
                    ? (agent.machine ?? "local")
                    : "local",
                isolation:
                  actual.worktreePath && !inScratch(actual.worktreePath) ? "worktree" : "shared",
              };
              const turns = projection.value.runs;
              // Until its own message starts, a run does not own the chat it was started in.
              const start =
                agent.threadId === run.leadThreadId
                  ? turns.find((turn) => turn.userMessageId === startMessageId(run.id))
                  : undefined;
              const latest =
                start &&
                (start.status === "queued" ||
                  (start.status === "cancelled" && start.startedAt === null))
                  ? start
                  : currentTurn(turns);
              resumed ||= latest !== undefined && atWork(latest) && !!continuedTurn(latest, turns);
              // Work that can wake an agent keeps it waiting after the turn ends. A finished
              // subagent's wake is scheduled after its result is saved.
              const busy =
                projection.value.subagents.some(
                  (task) => live(task.status) || completionWakeOutstanding(task.completionDelivery),
                ) ||
                (!settled &&
                  Option.isSome(monitors) &&
                  monitors.value.hasOpenWork(agent.threadId)) ||
                (!settled &&
                  (yield* goesOnFromOwnWork(
                    run.id,
                    agent.threadId,
                    latest,
                    projection.value.providerThreads,
                  )));
              const recovery = actual.limitRecovery;
              const paused =
                latest !== undefined &&
                latest.status === "failed" &&
                recovery?.autoResume === true &&
                recovery.runId === latest.id;
              let stop = threadAdmissions.get(agent.threadId);
              // A stop ends the turn it was for, not one asked for since: not even where the run
              // stays over and its lead's chat is a normal chat again.
              if (
                stop?.runId === run.id &&
                stop.stopped &&
                latest &&
                afterStop(stop, agent, latest, turns)
              ) {
                const {
                  stopped: _stopped,
                  stoppedAt: _at,
                  stopRunIds: _ids,
                  stopApplied: _applied,
                  ...rest
                } = stop;
                admissionChanged = true;
                stop = { ...rest, launched: true };
                admissions.set(stop.key, stop);
                threadAdmissions.set(agent.threadId, stop);
              }
              const stopped = stop?.stopApplied || (stop?.stopped && agent.status === "cancelled");
              if (settled || (lentOn && !again && agent.threadId === run.leadThreadId))
                agents[i] = { ...agents[i]!, status: agent.status, completedAt: agent.completedAt };
              else if (stopped) {
                const { progress: before, ...rest } = agents[i]!;
                const progress = agentProgress(false, before);
                agents[i] = {
                  ...rest,
                  ...(progress ? { progress } : {}),
                  status: "cancelled",
                  completedAt: agent.completedAt,
                };
              } else if (
                latest &&
                (agent.parentThreadId === null || agent.status !== "completed")
              ) {
                const status =
                  latest.status === "preparing" ||
                  latest.status === "queued" ||
                  latest.status === "starting"
                    ? "pending"
                    : latest.status === "rolled_back"
                      ? "cancelled"
                      : latest.status;
                const waiting =
                  (status === "completed" && busy) || paused || retryScheduled(latest);
                const { progress: before, ...rest } = agents[i]!;
                const progress = agentProgress(paused, before);
                agents[i] = {
                  ...rest,
                  status: waiting ? "waiting" : status,
                  startedAt: latest.startedAt
                    ? DateTime.formatIso(latest.startedAt)
                    : agent.startedAt,
                  completedAt:
                    latest.completedAt && !waiting ? DateTime.formatIso(latest.completedAt) : null,
                  ...(progress ? { progress } : {}),
                };
              } else if (agent.status === "completed" && busy) {
                agents[i] = { ...agents[i]!, status: "waiting", completedAt: null };
              }
              for (const task of projection.value.subagents) {
                if (!task.childThreadId) continue;
                taskMembership.set(task.id, run.id);
                const existing = agents.findIndex((a) => a.threadId === task.childThreadId);
                if (existing >= 0) {
                  const { grade: _grade, progress: before, ...ungraded } = agents[existing]!;
                  const grade = grades.get(task.id);
                  const stop = threadAdmissions.get(task.childThreadId);
                  const stopped =
                    stop?.stopApplied ||
                    (stop?.stopped && agents[existing]!.status === "cancelled");
                  const pausedTask =
                    !stopped && task.usageLimitPause !== undefined && live(task.status);
                  const progress = agentProgress(pausedTask, before, task.progress);
                  agents[existing] = {
                    ...ungraded,
                    ...(grade === undefined ? {} : { grade }),
                    model: task.model,
                    instanceId: task.providerInstanceId,
                    status: stopped
                      ? "cancelled"
                      : pausedTask
                        ? "waiting"
                        : task.status === "idle"
                          ? "pending"
                          : task.status,
                    ...(progress ? { progress } : {}),
                    startedAt: task.startedAt
                      ? DateTime.formatIso(task.startedAt)
                      : agents[existing]!.startedAt,
                    completedAt: task.completedAt ? DateTime.formatIso(task.completedAt) : null,
                  };
                }
              }
            }
            // A parent's task can read completed while its own children still work; bottom up,
            // any agent with a live child is still waiting.
            for (let changed = true; changed;) {
              changed = false;
              for (const [index, agent] of agents.entries()) {
                if (agent.status !== "completed") continue;
                if (!agents.some((a) => a.parentThreadId === agent.threadId && live(a.status)))
                  continue;
                agents[index] = { ...agent, status: "waiting", completedAt: null };
                changed = true;
              }
            }
            const rolledUp = rollupWorkflowRun(agents, run.leadThreadId);
            const status =
              settled || (run.status === "cancelled" && !again)
                ? run.status
                : resumed && terminal(rolledUp)
                  ? "running"
                  : rolledUp;
            // A cheap structural change check on plain data; nothing is decoded.
            const changed =
              status !== run.status ||
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify(agents) !== JSON.stringify(run.agents);
            runs.push(
              changed
                ? {
                    ...run,
                    agents,
                    status,
                    updatedAt: timestamp,
                    completedAt: terminal(status) ? (run.completedAt ?? timestamp) : null,
                  }
                : run,
            );
          }
          if (admissionChanged || runs.some((r, i) => r !== current.runs[i]))
            yield* save({ ...current, runs });
        }),
      )
      .pipe(Effect.withSpan("WorkflowsService.refresh"));

  const childContext = (run: WorkflowRun, agent: WorkflowRunAgent): WorkflowContextRecord => ({
    version: 1,
    kind: "workflow",
    contextId: ComposerContextId.make(`workflow_${run.id}`),
    label: run.snapshot.name,
    workflowId: run.workflowId,
    runId: run.id,
    nodeId: agent.nodeId,
    plan: compactWorkflowPlan(run.snapshot, agent.nodeId),
  });
  const childIdentity = (key: string) =>
    derive.delegatedTaskThread({ commandId: CommandId.make(key) });
  const saveAdmission = (admission: Admission) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const previous = admissions.get(admission.key);
        admissions.set(admission.key, {
          ...previous,
          ...admission,
          ...(previous?.stopped ? { stopped: true } : {}),
          ...(previous?.launched ? { launched: true } : {}),
        });
        yield* save({ ...(yield* SubscriptionRef.get(state)) }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (previous) admissions.set(admission.key, previous);
              else admissions.delete(admission.key);
            }),
          ),
        );
      }),
    );
  const admitCommand = (key: string, command: DelegationCommand) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const admission = admissions.get(key);
        if (!admission || admission.stopped)
          return yield* new WorkflowsError({ reason: "invalid", message: "Agent was stopped." });
        if (admission.command) return;
        admissions.set(key, { ...admission, command });
        yield* save({ ...(yield* SubscriptionRef.get(state)) }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              admissions.set(key, admission);
            }),
          ),
        );
      }),
    );
  const launchAdmission = Effect.fn("WorkflowsService.launchAdmission")(function* (
    admission: Admission,
  ) {
    const input = admission.input;
    const owner = (yield* SubscriptionRef.get(state)).runs.find((r) => r.id === admission.runId);
    const agent = owner?.agents.find((a) => a.threadId === admission.threadId);
    if (!owner || !agent)
      return yield* new WorkflowsError({
        reason: "notFound",
        message: "This agent is gone.",
      });
    // Preparation may wait on a scratch folder, project or attachment. Respect
    // cancellation before dispatch as well as checking after an in-flight launch.
    const checkAdmission = lock.withPermits(1)(
      Effect.suspend(() => {
        const current = admissions.get(admission.key);
        return current?.runId === admission.runId && !current.stopped
          ? Effect.void
          : Effect.fail(new WorkflowsError({ reason: "invalid", message: "Agent was stopped." }));
      }),
    );
    const context = childContext(owner, agent);
    if (!admission.parentThreadId) {
      if (!input.target?.providerInstanceId || !input.target.model)
        return yield* new WorkflowsError({ reason: "start", message: "Choose the lead model." });
      const modelSelection = {
        instanceId: input.target.providerInstanceId,
        model: input.target.model,
        ...(input.target.options ? { options: input.target.options } : {}),
      };
      const initialMessage = {
        text: `${input.task}\n\n${formatComposerContextReference(context)}`,
        attachments: [],
        context: { version: 1 as const, records: [context] },
      };
      if (admission.reuseThread) {
        yield* checkAdmission;
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(admission.key),
          threadId: admission.threadId,
          messageId: MessageId.make(admission.key),
          ...initialMessage,
          modelSelection,
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        });
      } else {
        const projectId = admission.projectId ?? (yield* folders.ensureScratchProject).projectId;
        yield* checkAdmission;
        yield* launch.launch({
          commandId: CommandId.make(admission.key),
          threadId: admission.threadId,
          projectId,
          title: runTitleSeed(input.task, context.label),
          generateTitle: true,
          modelSelection,
          runtimeMode:
            input.runtimeMode && input.runtimeMode !== "inherit"
              ? input.runtimeMode
              : DEFAULT_RUNTIME_MODE,
          interactionMode:
            input.interactionMode && input.interactionMode !== "inherit"
              ? input.interactionMode
              : "default",
          workspaceStrategy: { type: "root" },
          initialMessage,
          createdBy: "user",
          creationSource: "workflows",
        });
      }
      return { childThreadId: admission.threadId, status: "pending" };
    }
    const parent = yield* threads.getThreadRecords(admission.parentThreadId, ["runs"]);
    let details = admission.command;
    if (!details) {
      const parentRun = parent.runs
        .toSorted((a, b) => b.ordinal - a.ordinal)
        .find((r) => r.rootNodeId);
      if (!parentRun?.rootNodeId || !input.target?.providerInstanceId || !input.target.model)
        return yield* new WorkflowsError({
          reason: "start",
          message: "The chat's turn or this agent's model is gone. Start the workflow again.",
        });
      let workspaceStrategy: DelegationCommand["workspaceStrategy"];
      if (input.isolation === "worktree") {
        if (Option.isNone(projects) || Option.isNone(git))
          return yield* new WorkflowsError({
            reason: "start",
            message: "No worktree can be made here. Run this agent in the project folder.",
          });
        const project = yield* projects.value.getById(parent.thread.projectId);
        if (Option.isNone(project))
          return yield* new WorkflowsError({
            reason: "notFound",
            message: "This project is gone. It may have been removed.",
          });
        const cwd =
          input.repositoryPath ?? parent.thread.worktreePath ?? project.value.workspaceRoot;
        const snapshot = input.withEdits ? yield* git.value.captureParentEdits(cwd) : undefined;
        const base = snapshot
          ? snapshot.baseCommit
          : (yield* git.value.resolveCommit({ cwd, revision: "HEAD" })).commitSha;
        workspaceStrategy = {
          type: "worktree",
          baseRef: base,
          startFromOrigin: false,
          ...(input.repositoryPath ? { sourcePath: input.repositoryPath } : {}),
          ...(snapshot ? { parentSnapshot: snapshot.directory } : {}),
        };
      } else if (input.repositoryPath)
        workspaceStrategy = { type: "existing_worktree", worktreePath: input.repositoryPath };
      const modelSelection = {
        instanceId: input.target.providerInstanceId,
        model: input.target.model,
        ...(input.target.options ? { options: input.target.options } : {}),
      };
      const provider = (yield* providers.getProviders).find(
        (p) => p.instanceId === modelSelection.instanceId,
      );
      details = {
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        task: input.task,
        modelSelection,
        runtimeMode: yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode, {
          modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        }),
        interactionMode: yield* resolveInteractionMode(
          parent.thread.interactionMode,
          input.interactionMode,
        ),
        ...(workspaceStrategy ? { workspaceStrategy } : {}),
      };
    }
    let discard = Effect.void;
    if (!details.attachments?.length && input.attachmentPaths?.length) {
      // Restore a reservation interrupted before intake, or copy a previous
      // delivery into a retried child's own store so either chat can be deleted.
      const retryAttempt = agent.retryOf ? threadAdmissions.get(agent.retryOf) : undefined;
      const previous = retryAttempt?.command?.attachments;
      const project =
        !previous?.length && !parent.thread.worktreePath && Option.isSome(projects)
          ? yield* projects.value.getById(parent.thread.projectId)
          : Option.none();
      const workspaceRoot = previous?.length
        ? config.attachmentsDir
        : (parent.thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot);
      if (!workspaceRoot)
        return yield* new WorkflowsError({
          reason: "notFound",
          message: "The folder of this chat is gone, so its files cannot be sent.",
        });
      const copies = yield* localFiles
        .copyToThread({
          paths: previous?.length ? previous : input.attachmentPaths,
          threadId: admission.threadId,
          workspaceRoot,
          callerThreadId: parent.thread.id,
          attachmentAccess: callerAttachmentAccess(
            threads,
            parent.thread,
            retryAttempt?.parentThreadId === admission.parentThreadId
              ? [retryAttempt.threadId]
              : [],
          ),
        })
        .pipe(Effect.mapError((e) => new WorkflowsError({ reason: "start", message: e.message })));
      details = { ...details, attachments: copies.attachments };
      discard = copies.discard;
    }
    if (details !== admission.command)
      yield* saveAdmission({ ...admission, command: details }).pipe(Effect.onError(() => discard));
    if (!(yield* threads.hasReceipt(CommandId.make(admission.key)))) {
      yield* resolveRuntimeMode(parent.thread.runtimeMode, details.runtimeMode);
      yield* resolveInteractionMode(parent.thread.interactionMode, details.interactionMode);
    }
    yield* checkAdmission.pipe(Effect.onError(() => discard));
    const result = yield* threads.dispatch({
      ...details,
      type: "delegated_task.request",
      commandId: CommandId.make(admission.key),
      parentThreadId: admission.parentThreadId,
      ...(input.title ? { title: input.title } : {}),
      ...(input.role && input.role !== "general" ? { role: input.role } : {}),
      context: { version: 1, records: [context] },
      completionWake: "always",
      workflowAdmission: true,
      createdBy: "system",
      creationSource: "server",
    });
    const task = result.storedEvents.find((e) => e.event.type === "subagent.updated");
    if (task?.event.type !== "subagent.updated" || !task.event.payload.childThreadId)
      return yield* new WorkflowsError({ reason: "start", message: "Could not start agent." });
    const childThreadId = task.event.payload.childThreadId;
    const run = result.storedEvents.find(
      (e) => e.event.type === "run.created" && e.event.threadId === childThreadId,
    );
    if (run?.event.type === "run.created" && run.event.payload.workspacePreparation)
      yield* launch.prepareRun({
        commandId: CommandId.make(admission.key),
        threadId: task.event.payload.childThreadId,
        runId: run.event.payload.id,
      });
    return {
      taskId: task.event.payload.id,
      childThreadId: task.event.payload.childThreadId,
      status: task.event.payload.status === "idle" ? "pending" : task.event.payload.status,
    };
  });
  const finishAdmission = (
    key: string,
    result: {
      readonly childThreadId: ThreadId | null;
      readonly status: string;
      readonly childThreadLink?: string | undefined;
    },
  ) =>
    update((s) => {
      const admission = admissions.get(key);
      if (!admission || !result.childThreadId) return s;
      admissions.set(key, { ...admission, launched: true, threadId: result.childThreadId });
      receipts.set(key, result.childThreadId);
      return {
        ...s,
        runs: s.runs.map((r) =>
          r.id !== admission.runId
            ? r
            : {
                ...r,
                agents: r.agents.map((a) =>
                  a.threadId !== admission.threadId
                    ? a
                    : {
                        ...a,
                        threadId: result.childThreadId!,
                        status:
                          result.status === "queued" ||
                          result.status === "held" ||
                          result.status === "idle"
                            ? "pending"
                            : result.status === "starting" || result.status === "paused"
                              ? "running"
                              : (result.status as WorkflowRunAgent["status"]),
                        ...(result.childThreadLink ? { threadLink: result.childThreadLink } : {}),
                      },
                ),
              },
        ),
      };
    });

  const refresh = ensureStorage.pipe(Effect.andThen(refreshRuns()));

  const compile = Effect.fn("WorkflowsService.compile")(function* (input: WorkflowCompileRequest) {
    yield* ensureStorage;
    const catalog = yield* providers.getProviders;
    const model = input.model ?? workflowCompileModel(catalog);
    if (
      !model ||
      !catalog.some(
        (p) => p.instanceId === model.instanceId && p.models.some((m) => m.slug === model.model),
      )
    )
      return yield* new WorkflowsError({
        reason: "compile",
        message: input.model
          ? "Choose an available compile model."
          : "No ready provider can compile workflows. Set one up in Settings › Providers.",
      });
    if (!generation.rewriteProse)
      return yield* new WorkflowsError({
        reason: "compile",
        message: "This provider cannot compile workflows.",
      });
    const prompt = workflowCompilePrompt(input, catalog);
    const generate = (retry: boolean) =>
      generation.rewriteProse!({
        cwd: config.stateDir,
        modelSelection: model,
        prompt: `${prompt}${retry ? "\nPrevious output was invalid. Return valid JSON matching the requested schema and catalog." : ""}`,
      }).pipe(
        Effect.mapError(
          () =>
            new WorkflowsError({
              reason: "compile",
              message: "The compile model failed. Try again or choose another model.",
            }),
        ),
      );
    const first = yield* generate(false);
    const parsed = yield* parseWorkflowCompile(first.output, input, catalog).pipe(Effect.result);
    if (parsed._tag === "Success") return parsed.success;
    const second = yield* generate(true);
    return yield* parseWorkflowCompile(second.output, input, catalog).pipe(
      Effect.mapError(
        () =>
          new WorkflowsError({
            reason: "compile",
            message:
              "The model's plan could not be read, twice. Describe the workflow more clearly, or pick another model.",
          }),
      ),
    );
  });

  /**
   * Takes back a start that was refused before it reached a chat: the run, or only the new try of
   * an agent in the run it was `retried` in. Left in place, the next server start would run what
   * was reported as failed.
   */
  const withdraw = Effect.fn("WorkflowsService.withdraw")(function* (
    key: string,
    runId: WorkflowRunId,
    retried?: WorkflowRun,
  ) {
    if (yield* threads.hasReceipt(CommandId.make(key), { acceptedOnly: true })) return;
    yield* update((s) => {
      const admission = admissions.get(key);
      if (admission?.launched || admission?.stopped) return s;
      if (s.runs.find((r) => r.id === runId)?.status === "cancelled") return s;
      admissions.delete(key);
      starts.delete(key);
      if (!retried) return { ...s, runs: s.runs.filter((r) => r.id !== runId) };
      const { status, completedAt, leadThreadId } = retried;
      return {
        ...s,
        runs: s.runs.map((r) =>
          r.id !== runId
            ? r
            : {
                ...r,
                status,
                completedAt,
                leadThreadId,
                agents: r.agents.filter((a) => a.threadId !== admission?.threadId),
              },
        ),
      };
    }).pipe(Effect.catch(() => Effect.logWarning("Could not take back a workflow start.")));
  });

  const start = Effect.fn("WorkflowsService.start")(function* (input: WorkflowStartRequest) {
    yield* ensureStorage;
    const settings = yield* requireEnabled;
    const current = yield* SubscriptionRef.get(state);
    const startKey = input.startKey === undefined ? undefined : `asked:${input.startKey}`;
    const startedBefore = (runs: ReadonlyArray<WorkflowRun>) => {
      const id = startKey === undefined ? undefined : starts.get(startKey);
      const run = id === undefined ? undefined : runs.find((r) => r.id === id);
      // Stop can arrive before the first window gets its reply. Only a new key starts again.
      return run ? { runId: run.id, leadThreadId: run.leadThreadId } : undefined;
    };
    const before = startedBefore(current.runs);
    if (before) return before;
    const workflow = current.workflows.find((w) => w.id === input.workflowId);
    if (!workflow)
      return yield* new WorkflowsError({
        reason: "notFound",
        message: "This workflow is gone. It may have been deleted.",
      });
    if (input.expectedUpdatedAt !== undefined && workflow.updatedAt !== input.expectedUpdatedAt)
      return yield* new WorkflowsError({
        reason: "invalid",
        changed: true,
        message: "This workflow changed. Check it and choose it again.",
      });
    const issues = validateWorkflow(workflow);
    if (issues.length)
      return yield* new WorkflowsError({
        reason: "invalid",
        message: "Fix workflow issues before starting.",
        issues,
      });
    const root = workflow.nodes.find((n) => n.id === workflow.rootNodeId && n.kind === "agent")!;
    if (root.kind !== "agent" || !root.model)
      return yield* new WorkflowsError({ reason: "invalid", message: "Choose the lead model." });
    const existing = input.chatThreadId
      ? yield* threads.getThreadRecords(input.chatThreadId, []).pipe(
          Effect.mapError(
            () =>
              new WorkflowsError({
                reason: "start",
                message: "This chat is gone. It may have been deleted.",
              }),
          ),
        )
      : undefined;
    if (existing?.thread.worktreePath && !(yield* scratchFolderCheck)(existing.thread.worktreePath))
      return yield* new WorkflowsError({
        reason: "start",
        message: "This chat uses a worktree. Start the workflow from a shared chat.",
      });
    const threadId = input.chatThreadId ?? ThreadId.make(yield* randomUuidV4);
    if (
      current.runs.some((r) => !terminal(r.status) && r.agents.some((a) => a.threadId === threadId))
    )
      return yield* new WorkflowsError({
        reason: "start",
        message: "This chat already belongs to a live run.",
      });
    const runId = WorkflowRunId.make(yield* randomUuidV4),
      timestamp = yield* now;
    const modelSelection = existing?.thread.modelSelection ?? root.model;
    const definition = withRunLabels(structuredClone(workflow));
    const snapshot = existing
      ? {
          ...definition,
          nodes: definition.nodes.map((n) =>
            n.id === root.id && n.kind === "agent" ? { ...n, model: modelSelection } : n,
          ),
        }
      : definition;
    const run: WorkflowRun = {
      id: runId,
      workflowId: workflow.id,
      snapshot,
      task: input.task,
      origin: existing ? "chat" : "workflows",
      leadThreadId: threadId,
      status: "starting",
      agents: [
        {
          nodeId: root.id,
          slot: 0,
          threadId,
          parentThreadId: null,
          title:
            definition.nodes.find((n): n is typeof root => n.kind === "agent" && n.id === root.id)
              ?.label ?? root.label,
          model: modelSelection.model,
          status: "pending",
          startedAt: null,
          completedAt: null,
        },
      ],
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    };
    // Publish ownership before launch so even an immediate delegate call sees its policy.
    const meanwhile = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* SubscriptionRef.get(state);
        const same = startedBefore(latest.runs);
        if (same) return same;
        if (
          latest.runs.some(
            (r) => !terminal(r.status) && r.agents.some((a) => a.threadId === threadId),
          )
        )
          return yield* new WorkflowsError({
            reason: "start",
            message: "This chat already belongs to a live run.",
          });
        const admission: Admission = {
          key: startMessageId(runId),
          runId,
          threadId,
          parentThreadId: null,
          ...(existing
            ? { projectId: existing.thread.projectId, reuseThread: true }
            : input.projectId
              ? { projectId: input.projectId }
              : {}),
          input: {
            task: input.task,
            title: run.agents[0]!.title,
            target: {
              providerInstanceId: modelSelection.instanceId,
              model: modelSelection.model,
              ...(modelSelection.options ? { options: modelSelection.options } : {}),
            },
            runtimeMode:
              existing?.thread.runtimeMode ??
              (REMEMBER_CHAT_RUNTIME_MODE ? settings.defaultRuntimeMode : DEFAULT_RUNTIME_MODE),
            ...(existing
              ? {
                  interactionMode: existing.thread.interactionMode,
                }
              : {}),
          },
          launched: false,
        };
        admissions.set(admission.key, admission);
        if (startKey !== undefined) starts.set(startKey, runId);
        // The drawing can change while we check the chat and its folder.
        yield* save({ ...latest, runs: [run, ...latest.runs] }, workflow).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              admissions.delete(admission.key);
              if (startKey !== undefined) starts.delete(startKey);
            }),
          ),
        );
        return undefined;
      }),
    );
    if (meanwhile) return meanwhile;
    // Goes on when the window that asked for it closes.
    yield* resumeAdmission(startMessageId(runId)).pipe(
      Effect.tapError(() => withdraw(startMessageId(runId), runId)),
      Effect.forkDetach,
      Effect.flatMap(Fiber.join),
      Effect.mapError(
        (error) =>
          new WorkflowsError({
            reason: "start",
            message:
              error._tag === "ThreadManagementProviderInstanceDisabledError"
                ? "The lead's account is turned off. Turn it on or choose another model for the lead."
                : "Could not start the workflow lead.",
          }),
      ),
    );
    return { runId, leadThreadId: threadId };
  });

  const startChild: WorkflowsService["Service"]["startChild"] = (input, spawn) =>
    Effect.gen(function* () {
      yield* ensureStorage;
      yield* requireEnabled;
      const run = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          const previousId = starts.get(input.key);
          const previous = current.runs.find((r) => r.id === previousId);
          if (previous) {
            if (
              previous.workflowId !== input.workflowId ||
              previous.task !== input.task ||
              previous.leadThreadId !== input.leadThreadId
            )
              return yield* new WorkflowsError({
                reason: "start",
                message: "This start key belongs to another request.",
              });
            if (previous.status === "cancelled")
              return yield* new WorkflowsError({
                reason: "start",
                message: "This workflow start was cancelled.",
              });
            return previous;
          }
          const workflow = current.workflows.find((w) => w.id === input.workflowId);
          if (!workflow)
            return yield* new WorkflowsError({
              reason: "notFound",
              message: "This workflow is gone. It may have been deleted.",
            });
          const issues = validateWorkflow(workflow);
          if (issues.length)
            return yield* new WorkflowsError({
              reason: "invalid",
              message: "Fix workflow issues before starting.",
              issues,
            });
          const snapshot = withRunLabels(structuredClone(workflow));
          const root = snapshot.nodes.find((n) => n.id === snapshot.rootNodeId);
          if (root?.kind !== "agent" || !root.model)
            return yield* new WorkflowsError({
              reason: "invalid",
              message: "Choose the lead model.",
            });
          const id = WorkflowRunId.make(yield* randomUuidV4),
            timestamp = yield* now;
          const reserved: WorkflowRun = {
            id,
            workflowId: workflow.id,
            snapshot,
            task: input.task,
            origin: "workflows",
            leadThreadId: input.leadThreadId,
            status: "starting",
            agents: [
              {
                nodeId: root.id,
                slot: 0,
                threadId: input.leadThreadId,
                parentThreadId: null,
                title: root.label,
                model: root.model.model,
                status: "planned",
                startedAt: null,
                completedAt: null,
              },
            ],
            createdAt: timestamp,
            updatedAt: timestamp,
            completedAt: null,
          };
          starts.set(input.key, id);
          if (input.parentThreadId)
            admissions.set(input.key, {
              key: input.key,
              runId: id,
              threadId: input.leadThreadId,
              parentThreadId: input.parentThreadId,
              input: {
                task: `${input.task}\n\n${compactWorkflowPlan(snapshot, root.id)}`,
                title: runTitleSeed(input.task, root.label, root.label),
                target: {
                  providerInstanceId: root.model.instanceId,
                  model: root.model.model,
                  ...(root.model.options ? { options: root.model.options } : {}),
                  userNamedModel: true,
                },
                mode: "async",
              },
              launched: false,
            });
          yield* save({ ...current, runs: [reserved, ...current.runs] }).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                starts.delete(input.key);
                admissions.delete(input.key);
              }),
            ),
          );
          return reserved;
        }),
      );
      const root = run.snapshot.nodes.find((n) => n.id === run.snapshot.rootNodeId);
      if (root?.kind !== "agent" || !root.model)
        return yield* new WorkflowsError({ reason: "invalid", message: "Choose the lead model." });
      // The deterministic delegation command replays its receipt after a crash or lost response.
      const result = yield* spawn({
        task: `${run.task}\n\n${compactWorkflowPlan(run.snapshot, root.id)}`,
        title: runTitleSeed(run.task, root.label, root.label),
        target: {
          providerInstanceId: root.model.instanceId,
          model: root.model.model,
          ...(root.model.options ? { options: root.model.options } : {}),
          userNamedModel: true,
        },
        mode: "async",
      }).pipe(
        Effect.tapError((error) =>
          isOrchestratorMcpFailure(error) ? withdraw(input.key, run.id) : Effect.void,
        ),
      );
      if (result.childThreadId !== run.leadThreadId)
        return yield* new WorkflowsError({
          reason: "start",
          message: "Workflow lead identity changed.",
        });
      yield* update((s) => ({
        ...s,
        runs: s.runs.map((r) =>
          r.id === run.id
            ? {
                ...r,
                agents: r.agents.map((a) =>
                  a.threadId === run.leadThreadId
                    ? {
                        ...a,
                        status:
                          result.status === "queued" || result.status === "held"
                            ? "pending"
                            : result.status === "starting" || result.status === "paused"
                              ? "running"
                              : result.status,
                      }
                    : a,
                ),
              }
            : r,
        ),
      }));
      yield* refreshRuns(new Set([run.id]));
      if (
        (yield* SubscriptionRef.get(state)).runs.find((r) => r.id === run.id)?.status ===
        "cancelled"
      )
        yield* mutate({ type: "cancelRun", runId: run.id });
      return { ...result, runId: run.id };
    });

  /** Whether a workflow ever gave this chat a task, by the chat's own messages. */
  const workedForWorkflow = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] }).pipe(
      Effect.map(({ messages }) =>
        messages.some(
          (message) =>
            message.context?.records.some((r) => r.kind === "workflow" && !("payload" in r)) ===
              true || isWorkflowBrief(message.text),
        ),
      ),
      Effect.orElseSucceed(() => true),
    );
  const delegate: WorkflowsService["Service"]["delegate"] = (
    threadId,
    key,
    input,
    inherited,
    execute,
    context,
  ) =>
    Effect.gen(function* () {
      const storage = yield* ensureStorage.pipe(Effect.result);
      if (storage._tag === "Failure") {
        // Only a workflow's agent needs its rules, also in a turn that something else started. Any
        // other chat's subagents have nothing to do with a file that cannot be read.
        if (context !== undefined || (yield* workedForWorkflow(threadId)))
          return yield* storage.failure;
        return yield* execute(input);
      }
      // The caller is at work: it may carry on a run whose end was recorded meanwhile, or
      // answer after a stop.
      const earlier = endedMembership.get(threadId);
      if (earlier) yield* refreshRuns(new Set([earlier.id]));
      else if (threadAdmissions.get(threadId)?.stopped && activeMembership.has(threadId))
        yield* refreshRuns(new Set([activeMembership.get(threadId)!.id]));
      if (activeMembership.size && !activeMembership.has(threadId)) {
        // An immediate child call can precede its parent's event batch.
        const projection = yield* threads.getThreadRecords(threadId, []).pipe(Effect.option);
        const parentId = Option.isSome(projection)
          ? projection.value.thread.lineage.parentThreadId
          : null;
        const owner = parentId ? activeMembership.get(parentId) : undefined;
        if (owner) yield* refreshRuns(new Set([owner.id]));
      }
      // The caller can hear of an agent's end before this run does: look again before refusing.
      const own = activeMembership.get(threadId);
      if (
        own &&
        !admissions.has(key) &&
        !receipts.has(key) &&
        "error" in planWorkflowDelegation(own, threadId, input, inherited)
      )
        yield* refreshRuns(new Set([own.id]));
      const prepared = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const ended = endedMembership.get(threadId);
          if (!activeMembership.has(threadId) && ended) {
            if (ended.leadThreadId !== threadId || threadAdmissions.get(threadId)?.stopped)
              return yield* new WorkflowsError({
                reason: "invalid",
                message: "Workflow run has ended.",
              });
            // The lead's chat is a normal chat again. Filling a box still open goes on with the
            // run; anything else is the chat's own.
            const reopened: WorkflowRun = {
              ...ended,
              status: "running",
              completedAt: null,
              agents: ended.agents.map((a) =>
                a.threadId === threadId ? { ...a, status: "running", completedAt: null } : a,
              ),
            };
            if (
              !admissions.has(key) &&
              !receipts.has(key) &&
              !("error" in planWorkflowDelegation(reopened, threadId, input, inherited))
            )
              yield* save({
                ...(yield* SubscriptionRef.get(state)),
                runs: (yield* SubscriptionRef.get(state)).runs.map((r) =>
                  r.id === ended.id ? reopened : r,
                ),
              });
          }
          const run = activeMembership.get(threadId);
          if (run && threadAdmissions.get(threadId)?.stopped)
            return yield* new WorkflowsError({
              reason: "invalid",
              message: "Workflow parent has stopped.",
            });
          if (!run) {
            const admission = admissions.get(key);
            if (!admission || admission.parentThreadId !== threadId) return undefined;
            const owner = (yield* SubscriptionRef.get(state)).runs.find(
              (r) => r.id === admission.runId,
            );
            if (!owner) return undefined;
            return {
              run: owner,
              input: admission.input,
              agent: owner.agents.find((a) => a.threadId === admission.threadId)!,
              admission,
            };
          }
          // A queued workflow must not constrain the chat's preceding turn.
          if (
            run.origin === "chat" &&
            threadId === run.leadThreadId &&
            run.status === "starting" &&
            run.agents.length === 1 &&
            !context?.records.some(
              (r) => r.kind === "workflow" && !("payload" in r) && r.runId === run.id,
            )
          )
            return undefined;
          const admitted = admissions.get(key);
          if (admitted)
            return {
              run,
              previous: receipts.get(key),
              input: admitted.input,
              agent: run.agents.find((a) => a.threadId === admitted.threadId)!,
              admission: admitted,
            };
          const previous = receipts.get(key);
          if (previous)
            return {
              run,
              previous,
              input,
              agent: run.agents.find((a) => a.threadId === previous)!,
            };
          const planned = planWorkflowDelegation(run, threadId, input, inherited);
          if ("error" in planned)
            return yield* new WorkflowsError({ reason: "invalid", message: planned.error! });
          if (input.target?.driverKind) {
            const catalog = yield* providers.getProviders;
            if (
              catalog.find((p) => p.instanceId === planned.node.model!.instanceId)?.driver !==
              input.target.driverKind
            )
              return yield* new WorkflowsError({
                reason: "invalid",
                message: `Use the drawn provider. Allowed box: ${planned.node.label} (${planned.node.model!.model}).`,
              });
          }
          const agent: WorkflowRunAgent = {
            nodeId: planned.node.id,
            slot: planned.slot,
            threadId: childIdentity(key),
            parentThreadId: threadId,
            title: planned.input.title!,
            model: planned.node.model!.model,
            instanceId: planned.node.model!.instanceId,
            machine: planned.node.machine,
            isolation: planned.input.isolation ?? "shared",
            status: "pending",
            startedAt: null,
            completedAt: null,
          };
          const previousResults = new Map<ThreadId, string>();
          if (planned.predecessors.length) {
            const parent = yield* threads.getThreadRecords(threadId, ["subagents"]).pipe(
              Effect.mapError(
                () =>
                  new WorkflowsError({
                    reason: "read",
                    message: "Could not read preceding results.",
                  }),
              ),
            );
            // A follow-up is a later task of the same agent: its result is the current one.
            for (const task of parent.subagents)
              if (task.childThreadId && task.result)
                previousResults.set(task.childThreadId, task.result);
          }
          const preceding = precedingResults(planned.predecessors, previousResults);
          const preparedInput = preceding
            ? { ...planned.input, task: `${planned.input.task}\n\n${preceding}` }
            : planned.input;
          const admission: Admission = {
            key,
            runId: run.id,
            threadId: agent.threadId,
            parentThreadId: threadId,
            input: preparedInput,
            launched: false,
          };
          admissions.set(key, admission);
          const current = yield* SubscriptionRef.get(state);
          yield* save({
            ...current,
            runs: current.runs.map((r) =>
              r.id === run.id ? { ...r, agents: [...r.agents, agent] } : r,
            ),
          }).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                admissions.delete(key);
              }),
            ),
          );
          return { run, input: preparedInput, agent, admission };
        }),
      );
      if (!prepared) return yield* execute(input);
      const admission = admissions.get(key);
      const handoffContext = childContext(prepared.run, prepared.agent);
      const result = yield* execute(
        prepared.input,
        handoffContext,
        admission ? (command) => admitCommand(key, command) : undefined,
        admission?.command?.attachments,
      ).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            // An accepted command may have run even when its response was lost. Keep
            // its intent for replay; a request rejected before admission frees capacity.
            if (
              (yield* threads
                .hasReceipt(CommandId.make(key))
                .pipe(Effect.orElseSucceed(() => false))) ||
              admissions.get(key)?.command
            )
              return;
            yield* update((s) => {
              const current = admissions.get(key);
              if (!current) return s;
              admissions.delete(key);
              return {
                ...s,
                runs: s.runs.map((r) =>
                  r.id === current.runId
                    ? { ...r, agents: r.agents.filter((a) => a.threadId !== current.threadId) }
                    : r,
                ),
              };
            });
          }).pipe(Effect.catch(() => Effect.logWarning("Could not release workflow reservation."))),
        ),
      );
      yield* finishAdmission(key, result);
      const current = (yield* SubscriptionRef.get(state)).runs.find(
        (r) => r.id === prepared.run.id,
      );
      if (current?.status === "cancelled") yield* mutate({ type: "cancelRun", runId: current.id });
      else if (admissions.get(key)?.stopped && result.childThreadId)
        yield* mutate({
          type: "stopAgent",
          runId: prepared.run.id,
          threadId: result.childThreadId,
        });
      yield* refreshRuns(new Set([prepared.run.id]));
      return result;
    });

  const stopAgents = Effect.fn("WorkflowsService.stopAgents")(function* (
    runId: WorkflowRunId,
    root?: ThreadId,
    replay = false,
  ) {
    const run = (yield* SubscriptionRef.get(state)).runs.find((r) => r.id === runId);
    if (!run)
      return yield* new WorkflowsError({ reason: "notFound", message: "This run is gone." });
    if (root && !run.agents.some((a) => a.threadId === root))
      return yield* new WorkflowsError({ reason: "notFound", message: "This agent is gone." });
    const selected = new Set(root ? [root] : run.agents.map((a) => a.threadId));
    // Each descendant has its own saved stop. Replay must not select new descendants.
    for (let changed = !replay; changed;) {
      changed = false;
      for (const agent of run.agents)
        if (
          agent.parentThreadId &&
          selected.has(agent.parentThreadId) &&
          !selected.has(agent.threadId)
        ) {
          selected.add(agent.threadId);
          changed = true;
        }
    }
    const pending = run.agents.filter(
      (a) =>
        selected.has(a.threadId) &&
        (!terminal(a.status) ||
          (threadAdmissions.get(a.threadId)?.stopped &&
            !threadAdmissions.get(a.threadId)?.stopApplied)),
    );
    if (!pending.length) return;
    const timestamp = yield* now;
    const readTurns = (threadId: ThreadId, stopRunIds?: ReadonlyArray<RunId>) =>
      threads
        .getThreadRecords(threadId, ["runs"], {
          stopWork: stopRunIds ? { runIds: stopRunIds } : {},
        })
        .pipe(Effect.map(({ runs }) => runs));
    // Capture identities before saving the intent. A retry can see a different turn, even
    // one requested in the same millisecond. Keep the cutoff for a launch still in flight.
    const targets = new Map<ThreadId, ReadonlyArray<AgentTurn>>();
    for (const agent of pending) {
      const admission = threadAdmissions.get(agent.threadId);
      if (agent.threadLink || admission?.stopped || (admission && !admission.launched)) continue;
      const turns = yield* readTurns(agent.threadId).pipe(Effect.option);
      if (Option.isSome(turns)) targets.set(agent.threadId, stopTargets(turns.value));
    }
    // A launch already in flight rechecks the stop after its receipt.
    if (!replay)
      yield* update((s) => {
        let changed = false;
        for (const [key, a] of admissions)
          if (
            a.runId === runId &&
            !a.stopped &&
            pending.some((agent) => agent.threadId === a.threadId)
          ) {
            changed = true;
            const turns = targets.get(a.threadId);
            const queuedStart = turns?.find(
              (turn) => turn.status === "queued" && turn.userMessageId === startMessageId(runId),
            );
            const stopRunIds = queuedStart
              ? [queuedStart.id]
              : turns
                  ?.filter((turn) => DateTime.formatIso(turn.requestedAt) <= timestamp)
                  .map((turn) => turn.id);
            admissions.set(key, {
              ...a,
              stopped: true,
              stoppedAt: timestamp,
              ...(stopRunIds ? { stopRunIds } : {}),
            });
          }
        if (!changed && (root || run.status === "cancelled")) return s;
        return {
          ...s,
          runs: s.runs.map((r) =>
            r.id !== runId
              ? r
              : {
                  ...r,
                  ...(root ? {} : { status: "cancelled" as const, completedAt: timestamp }),
                  updatedAt: timestamp,
                },
          ),
        };
      });
    const cancelled = new Set<ThreadId>();
    const stoppedRemoteBranches = new Set<ThreadId>();
    /** The turns a stop ended, with those its own turn had gone on in by itself. */
    const ended = new Map<ThreadId, ReadonlyArray<RunId>>();
    const failures: unknown[] = [];
    const agentsByThread = new Map(run.agents.map((agent) => [agent.threadId, agent]));
    const remoteAncestors = (agent: WorkflowRunAgent) => {
      const ancestors = new Set<ThreadId>();
      let parentId = agent.threadLink ? agent.parentThreadId : null;
      while (parentId && !ancestors.has(parentId)) {
        const parent = agentsByThread.get(parentId);
        if (!parent?.threadLink) break;
        ancestors.add(parentId);
        parentId = parent.parentThreadId;
      }
      return [...ancestors];
    };
    const ordered = pending
      .map((agent) => ({ agent, ancestors: remoteAncestors(agent) }))
      .sort((a, b) => a.ancestors.length - b.ancestors.length);
    for (const { agent, ancestors } of ordered) {
      if (ancestors.some((id) => stoppedRemoteBranches.has(id))) {
        cancelled.add(agent.threadId);
        continue;
      }
      // A terminal parent's own work is done, but its live descendants still stop.
      const stopped = yield* Effect.gen(function* () {
        const admission = threadAdmissions.get(agent.threadId);
        // A deleted chat has nothing left to stop. Only a launch in flight can still create it.
        if (!agent.threadLink) {
          const shell = yield* threads.getThreadShell(agent.threadId);
          if (!shell || shell.deletedAt !== null) return replay || admission?.launched === true;
        }
        const effectiveParent = admission?.parentThreadId ?? agent.parentThreadId;
        const parent = effectiveParent
          ? yield* threads.getThreadRecords(effectiveParent, ["subagents"])
          : undefined;
        const task = parent?.subagents.find(
          (t) => t.childThreadId === agent.threadId && t.origin === "app_owned",
        );
        // A chat busy with a turn of its own still holds the run's start in its queue: only that
        // is taken back.
        const turns =
          targets.get(agent.threadId) ?? (yield* readTurns(agent.threadId, admission?.stopRunIds));
        const runs = stopTargets(turns);
        if (agent.parentThreadId === null) {
          const start = runs.find((turn) => turn.userMessageId === startMessageId(runId));
          if (start?.status === "queued") {
            yield* threads.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make(`workflow-cancel-start:${runId}:${timestamp}`),
              threadId: agent.threadId,
              runId: start.id,
            });
            return true;
          }
        }
        if (
          admission &&
          (admission.runId !== runId ||
            !admission.stopped ||
            (admission.stopRunIds
              ? wentOnSince(runs, turns, admission.stopRunIds)
              : runs.some((turn) => afterStop(admission, agent, turn, turns))))
        )
          return;
        // Each stop has its own command: an agent that went on since would only get the first
        // one's receipt.
        if (task && effectiveParent && !terminal(task.status) && !task.cancellationRequested)
          yield* threads.dispatch({
            type: "delegated_task.cancel-requested",
            commandId: CommandId.make(
              `workflow-cancel-result:${runId}:${agent.threadId}:${timestamp}`,
            ),
            parentThreadId: effectiveParent,
            taskId: task.id,
          });
        const stopRunIds = admission?.stopRunIds;
        // As the Stop button does, or its queue and its monitors would set it to work again.
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`workflow-cancel:${runId}:${agent.threadId}:${timestamp}`),
          threadId: agent.threadId,
          stopDelegatedTasks: false,
          // On a retry, not what was asked for since: it may start before this arrives.
          stopRunIds: stopRunIds ?? runs.map((turn) => turn.id),
          reason: root ? "Agent stopped" : "Workflow cancelled",
        });
        if (stopRunIds) {
          const left = yield* readTurns(agent.threadId, stopRunIds).pipe(
            Effect.orElseSucceed(() => turns),
          );
          // A held message keeps its turn's id, and is new work once a person sends it on.
          const held = new Set(left.filter((turn) => turn.status === "queued").map(({ id }) => id));
          const since = left.filter(
            (turn) => !stopRunIds.includes(turn.id) && carriesOn(left, turn, stopRunIds),
          );
          ended.set(
            agent.threadId,
            [...stopRunIds, ...since.map((turn) => turn.id)].filter((id) => !held.has(id)),
          );
        }
        return true;
      }).pipe(Effect.result);
      if (stopped._tag === "Failure") failures.push(stopped.failure);
      else if (stopped.success !== undefined) {
        cancelled.add(agent.threadId);
        if (stopped.success) {
          const admission = threadAdmissions.get(agent.threadId);
          const stopRunIds = ended.get(agent.threadId);
          if (admission)
            yield* saveAdmission({
              ...admission,
              stopApplied: true,
              ...(stopRunIds ? { stopRunIds } : {}),
            });
        }
      }
    }
    if (cancelled.size)
      yield* update((s) => ({
        ...s,
        runs: s.runs.map((r) =>
          r.id !== runId
            ? r
            : {
                ...r,
                agents: r.agents.map((a) => {
                  if (!cancelled.has(a.threadId)) return a;
                  const { needs: _needs, progress: before, ...rest } = a;
                  const progress = agentProgress(false, before);
                  return {
                    ...rest,
                    ...(progress ? { progress } : {}),
                    status: "cancelled" as const,
                    completedAt: timestamp,
                  };
                }),
              },
        ),
      }));
    if (failures.length)
      return yield* new WorkflowsError({
        reason: "start",
        message: "Some agents could not be stopped. Stop them again.",
      });
  });
  const retryNotice = (admission: Admission) =>
    Effect.gen(function* () {
      if (
        !admission.parentThreadId ||
        !admission.noticePending ||
        !admission.launched ||
        admission.stopped
      )
        return;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${admission.key}:notice`),
        threadId: admission.parentThreadId,
        messageId: MessageId.make(`${admission.key}:notice`),
        text: `Retry started: ${admission.input.title?.slice(0, 80) ?? "subagent"}.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "system",
        creationSource: "server",
      });
      yield* saveAdmission({ ...admission, noticePending: false });
    });
  const resumeAdmission = (key: string) =>
    Effect.gen(function* () {
      if (launching.has(key)) return;
      const admission = admissions.get(key);
      if (!admission) return;
      launching.add(key);
      yield* Effect.gen(function* () {
        if (!admission.launched && !admission.stopped) {
          const result = yield* launchAdmission(admission);
          yield* finishAdmission(key, result);
        }
        const current = admissions.get(key)!;
        if (current.stopped)
          yield* stopAgents(current.runId, current.threadId, true).pipe(
            Effect.catchIf(
              (error) => error._tag === "WorkflowsError" && error.reason === "notFound",
              () => Effect.void,
            ),
          );
        else yield* retryNotice(current);
        yield* refreshRuns(new Set([current.runId]));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            launching.delete(key);
          }),
        ),
      );
    });
  /**
   * Ends a start that this computer refused after a restart. Whoever asked for it no longer waits
   * for the answer, so the agent shows as failed, and can be tried again.
   */
  const failAdmission = Effect.fn("WorkflowsService.failAdmission")(function* (key: string) {
    if (yield* threads.hasReceipt(CommandId.make(key), { acceptedOnly: true })) return;
    const timestamp = yield* now;
    let before: Admission | undefined;
    yield* update((s) => {
      const admission = admissions.get(key);
      if (!admission || admission.launched || admission.stopped) return s;
      before = admission;
      const { noticePending: _notice, ...ended } = admission;
      admissions.set(key, { ...ended, launched: true });
      return {
        ...s,
        runs: s.runs.map((run) => {
          if (run.id !== admission.runId) return run;
          const agents = run.agents.map((agent) =>
            agent.threadId === admission.threadId
              ? { ...agent, status: "failed" as const, completedAt: timestamp }
              : agent,
          );
          const status = rollupWorkflowRun(agents, run.leadThreadId);
          return {
            ...run,
            agents,
            status,
            updatedAt: timestamp,
            completedAt: terminal(status) ? timestamp : null,
          };
        }),
      };
    }).pipe(
      // Not saved: the next try must find it unfinished.
      Effect.tapError(() =>
        Effect.sync(() => {
          if (before !== undefined && admissions.has(key)) admissions.set(key, before);
        }),
      ),
    );
  });
  const retryAgent = Effect.fn("WorkflowsService.retryAgent")(function* (
    runId: WorkflowRunId,
    threadId: ThreadId,
  ) {
    yield* requireEnabled;
    const prepared = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state),
          run = current.runs.find((r) => r.id === runId);
        if (!run)
          return yield* new WorkflowsError({ reason: "notFound", message: "This run is gone." });
        const agent = run.agents.find((a) => a.threadId === threadId);
        if (!agent)
          return yield* new WorkflowsError({ reason: "notFound", message: "This agent is gone." });
        const retryId = Hex.encode(
          yield* crypto.digest("SHA-256", new TextEncoder().encode(threadId)),
        ).slice(0, 24);
        const key = `workflow-retry:${runId}:${retryId}`;
        if (admissions.has(key)) return { key };
        if (!terminal(agent.status))
          return yield* new WorkflowsError({
            reason: "invalid",
            message: "Stop the agent first, then try again.",
          });
        if (run.agents.some((a) => a.retryOf === threadId))
          return yield* new WorkflowsError({
            reason: "invalid",
            message: "Only the newest agent here can be started again.",
          });
        const original = threadAdmissions.get(threadId);
        const parentThreadId = original?.parentThreadId ?? agent.parentThreadId;
        // A lead whose start was refused never got a chat.
        const parent =
          original && !parentThreadId && (yield* threads.getThreadShell(threadId)) === null
            ? undefined
            : yield* threads.getThreadRecords(parentThreadId ?? threadId, ["subagents"]);
        const task = parent?.subagents.find((t) => t.childThreadId === threadId);
        const child =
          !original && !agent.threadLink && task
            ? yield* threads.getThreadRecords(threadId, ["runs"])
            : undefined;
        const firstRun = child?.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0];
        const placement = firstRun?.workspacePreparation;
        const legacyCommand =
          child && task?.runId
            ? {
                parentRunId: task.runId,
                parentNodeId: task.parentNodeId,
                task: task.prompt,
                modelSelection: firstRun?.modelSelection ?? child.thread.modelSelection,
                runtimeMode: child.thread.runtimeMode,
                interactionMode: child.thread.interactionMode,
                ...(placement ? { workspaceStrategy: placement } : {}),
              }
            : undefined;
        const node = run.snapshot.nodes.find((n) => n.id === agent.nodeId && n.kind === "agent");
        if (
          node?.kind !== "agent" ||
          !node.model ||
          (!original && !task && threadId !== run.leadThreadId)
        )
          return yield* new WorkflowsError({
            reason: "invalid",
            message: "The task of this agent was not kept. Start the workflow again.",
          });
        const input: OrchestratorMcpDelegateTaskInput = original?.input ?? {
          task: task?.prompt ?? run.task,
          title: agent.title,
          target: {
            providerInstanceId: node.model.instanceId,
            model: node.model.model,
            ...(node.model.options ? { options: node.model.options } : {}),
          },
          isolation: node.isolation,
          ...(placement?.type === "worktree" && placement.sourcePath
            ? { repositoryPath: placement.sourcePath }
            : {}),
          ...(placement?.type === "existing_worktree"
            ? { repositoryPath: placement.worktreePath }
            : {}),
        };
        // Replace capacity, not history. Order still checks successors and predecessors.
        if (agent.parentThreadId && parent) {
          const planned = planWorkflowDelegation(
            {
              ...run,
              status: "running",
              agents: run.agents.map((a) =>
                a.threadId === agent.parentThreadId ? { ...a, status: "running" } : a,
              ),
            },
            agent.parentThreadId,
            input,
            parent.thread.modelSelection,
            [],
            agent.nodeId,
            agent.threadId,
          );
          if ("error" in planned)
            return yield* new WorkflowsError({ reason: "invalid", message: planned.error! });
        }
        const next: WorkflowRunAgent = {
          ...agent,
          machine: "local",
          isolation: input.isolation ?? node.isolation,
          threadId: childIdentity(key),
          retryOf: threadId,
          status: "pending",
          startedAt: null,
          completedAt: null,
        };
        const {
          grade: _grade,
          needs: _needs,
          progress: _progress,
          threadLink: _link,
          ...clean
        } = next;
        const retryCommand = original?.command ?? legacyCommand;
        const admission: Admission = {
          key,
          runId,
          parentThreadId,
          threadId: next.threadId,
          ...(!parentThreadId
            ? parent
              ? { projectId: parent.thread.projectId }
              : original?.projectId
                ? { projectId: original.projectId }
                : {}
            : {}),
          input: { ...input, mode: "async" },
          launched: false,
          noticePending: true,
          ...(!input.withEdits && retryCommand
            ? { command: { ...retryCommand, attachments: [] } }
            : {}),
        };
        admissions.set(key, admission);
        yield* save({
          ...current,
          runs: current.runs.map((r) =>
            r.id !== runId
              ? r
              : {
                  ...r,
                  ...(threadId === r.leadThreadId ? { leadThreadId: next.threadId } : {}),
                  status: "starting",
                  completedAt: null,
                  agents: [...r.agents, clean],
                },
          ),
        }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              admissions.delete(key);
            }),
          ),
        );
        return { key, retried: run };
      }),
    );
    yield* resumeAdmission(prepared.key).pipe(
      Effect.tapError(() =>
        prepared.retried ? withdraw(prepared.key, runId, prepared.retried) : Effect.void,
      ),
    );
  });
  const mutate = Effect.fn("WorkflowsService.mutate")(function* (operation: WorkflowOperation) {
    yield* ensureStorage;
    if (operation.type === "stopAgent")
      return yield* stopAgents(operation.runId, operation.threadId).pipe(
        Effect.mapError((e) =>
          e._tag === "WorkflowsError"
            ? e
            : new WorkflowsError({ reason: "start", message: "Could not stop agent." }),
        ),
      );
    if (operation.type === "retryAgent")
      return yield* retryAgent(operation.runId, operation.threadId).pipe(
        Effect.mapError((e) =>
          e._tag === "WorkflowsError"
            ? e
            : new WorkflowsError({
                reason: "start",
                message:
                  e._tag === "ThreadManagementProviderInstanceDisabledError"
                    ? "This agent's account is turned off. Turn it on, then try again."
                    : "The agent could not be started again. Try again.",
              }),
        ),
      );
    if (operation.type === "cancelRun")
      return yield* stopAgents(operation.runId).pipe(
        Effect.mapError((e) =>
          e._tag === "WorkflowsError"
            ? e
            : new WorkflowsError({ reason: "start", message: "Could not cancel run." }),
        ),
      );
    const expected =
      operation.type !== "deleteRun" && operation.expectedUpdatedAt !== undefined
        ? {
            id: operation.type === "save" ? operation.workflow.id : operation.id,
            updatedAt: operation.expectedUpdatedAt,
          }
        : undefined;
    yield* update((s) => {
      switch (operation.type) {
        case "save":
          return {
            ...s,
            workflows: [
              ...s.workflows.filter((w) => w.id !== operation.workflow.id),
              operation.workflow,
            ],
          };
        case "delete":
          return { ...s, workflows: s.workflows.filter((w) => w.id !== operation.id) };
        case "deleteRun":
          return {
            ...s,
            runs: s.runs.filter(
              (r) =>
                r.id !== operation.runId ||
                !terminal(r.status) ||
                r.agents.some((a) => !terminal(a.status)),
            ),
          };
      }
    }, expected);
    if (operation.type === "save") yield* scheduleNaming(operation.workflow.id);
  });

  const threadChanges = Threads.streamDomainEventsFiltered(threads, {
    eventTypes: [
      "run.updated",
      "subagent.updated",
      "runtime-request.updated",
      "provider-thread.updated",
    ],
  }).pipe(
    Stream.filter(
      (e) =>
        e.type === "run.updated" ||
        e.type === "subagent.updated" ||
        e.type === "runtime-request.updated" ||
        (e.type === "provider-thread.updated" && ownWork.has(e.threadId)),
    ),
    Stream.map((event) => event.threadId),
  );
  yield* (
    Option.isSome(monitors) ? Stream.merge(threadChanges, monitors.value.settled) : threadChanges
  ).pipe(
    Stream.map((threadId) => (activeMembership.get(threadId) ?? endedMembership.get(threadId))?.id),
    Stream.filter((id): id is WorkflowRunId => id !== undefined),
    // Progress bursts share one write and one canvas update.
    Stream.groupedWithin(64, "100 millis"),
    Stream.runForEach((ids) =>
      refreshRuns(new Set(ids)).pipe(
        Effect.catch(() => Effect.logWarning("Could not update workflow runs.")),
      ),
    ),
    Effect.forkScoped,
  );
  if (Option.isSome(rankings)) {
    let previous = new Map<NodeId, number | undefined>();
    yield* rankings.value.subscribe().pipe(
      Stream.runForEach((snapshot) =>
        Effect.gen(function* () {
          const grades = new Map(snapshot.thumbs.map((r) => [r.taskId, r.grade]));
          const changed = new Set(
            [...grades.keys(), ...previous.keys()].filter(
              (id) => grades.get(id) !== previous.get(id),
            ),
          );
          previous = grades;
          if (!changed.size) return;
          const ids = new Set<WorkflowRunId>();
          for (const taskId of changed) {
            const id = taskMembership.get(taskId);
            if (id) ids.add(id);
          }
          if (ids.size) yield* refreshRuns(ids);
        }),
      ),
      Effect.catch(() => Effect.logWarning("Could not refresh workflow grades.")),
      Effect.forkScoped,
    );
  }
  // Another window may have stopped the agent or started a new run in its chat.
  const pendingStop = (entry: Admission | undefined) =>
    entry?.stopped && !entry.stopApplied && threadAdmissions.get(entry.threadId)?.key === entry.key;
  const retryStop = (key: string) =>
    Effect.suspend(() =>
      pendingStop(admissions.get(key)) ? resumeAdmission(key) : Effect.void,
    ).pipe(Effect.retry(Schedule.spaced("30 seconds")), Effect.delay("30 seconds"));
  const recoverAdmissions = Effect.suspend(() =>
    Effect.forEach(
      [...admissions.values()].filter((entry) =>
        entry.stopped ? pendingStop(entry) : !entry.launched || entry.noticePending,
      ),
      ({ key }) =>
        resumeAdmission(key).pipe(
          Effect.tapError(() => Effect.logWarning("Could not recover workflow agent.")),
          Effect.catch(() =>
            admissions.get(key)?.stopped
              ? retryStop(key)
              : failAdmission(key).pipe(
                  Effect.tapError(() =>
                    Effect.logWarning("Could not end a refused workflow agent. Trying again."),
                  ),
                  Effect.retry(Schedule.spaced("30 seconds")),
                ),
          ),
          Effect.forkIn(layerScope),
        ),
      { discard: true },
    ),
  );
  onStorageRestored = recoverAdmissions;
  yield* refresh.pipe(Effect.catch(() => Effect.logWarning("Could not restore workflow runs.")));
  yield* recoverAdmissions;
  for (const workflow of (yield* SubscriptionRef.get(state)).workflows)
    yield* scheduleNaming(workflow.id);
  const service = WorkflowsService.of({
    subscribe: (input) =>
      Stream.unwrap(
        ensureStorage.pipe(
          // The last good snapshot is still useful while an update cannot be read.
          Effect.catchIf(
            () => storageError === undefined,
            () => Effect.void,
          ),
          Effect.as(
            input?.leadThreadId
              ? SubscriptionRef.changes(state).pipe(
                  Stream.map((s) => ({
                    ...s,
                    workflows: [],
                    runs: s.runs.filter((r) => r.leadThreadId === input.leadThreadId),
                  })),
                )
              : SubscriptionRef.changes(state),
          ),
        ),
      ),
    mutate,
    compile,
    startChild,
    start,
    delegate,
    refresh,
    agentSaved: (workflowId, previousName) =>
      Effect.gen(function* () {
        const workflow = (yield* SubscriptionRef.get(state)).workflows.find(
          (w) => w.id === workflowId,
        );
        if (!workflow) return;
        const userNamed =
          previousName !== undefined &&
          previousName !== UNTITLED_WORKFLOW &&
          autoNamed.get(workflowId)?.name !== previousName;
        if (userNamed) return;
        autoNamed.set(workflowId, { name: workflow.name, content: "" });
        yield* scheduleNaming(workflowId);
      }),
  });
  registerWorkflowsAgentAccess({ service, providers: providers.getProviders });
  yield* Effect.addFinalizer(() => Effect.sync(() => registerWorkflowsAgentAccess(null)));
  return service;
});

export const layer = Layer.effect(WorkflowsService, make).pipe(Layer.provide(LocalFiles.layer));
