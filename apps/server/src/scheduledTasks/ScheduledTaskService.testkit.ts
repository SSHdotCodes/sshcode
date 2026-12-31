import * as ScheduledTaskStateTest from "./ScheduledTaskState.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTasks from "./ScheduledTaskService.ts";
import { RuntimeRequestId, ScheduledTaskUpsertInput } from "@t3tools/contracts";

const decodeInput = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);
export const input = decodeInput({
  commandId: "scheduled-message-test",
  title: "Follow up",
  prompt: "Review the result.",
  enabled: true,
  schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z" },
  projectId: "project:test",
  threadId: "thread:test",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
});

export const makeHarness = (
  options: {
    readonly raceAtClaim?: boolean;
    readonly missingProject?: boolean;
    readonly targetAlreadyUsed?: boolean;
    readonly nonGit?: boolean;
    readonly checkingProject?: Effect.Effect<void>;
    /** What the project calls its main branch. */
    readonly mainBranch?: string;
    /** Runs in place of a send until it is cleared, like a dispatch the server is still working on. */
    readonly holdSend?: Ref.Ref<Effect.Effect<void> | null>;
    /** Fails sends until cleared, like an archived target chat. */
    readonly failSend?: Ref.Ref<ThreadManagement.ThreadManagementThreadArchivedError | null>;
    /** The target chat's turn waits on a question, so it takes no agent's message into the turn. */
    readonly questionOpen?: boolean;
    /** What the target chat holds, for the look at its queue before a repeating send. */
    readonly records?: Ref.Ref<object>;
  } = {},
) =>
  Effect.gen(function* () {
    const poll = yield* Ref.make(Effect.void);
    const sends: Array<
      Parameters<ThreadManagement.ThreadManagementService["Service"]["sendToThread"]>[0]
    > = [];
    const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
    let targetReads = 0;
    const acceptedReceipts = new Set<string>();
    const rejectedReceipts = new Set<string>();
    const acceptedMessages = new Set<string>();
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.succeed(Scheduler.Scheduler, {
        register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            yield* Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignoreCause));
          }),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        sendToThread: (send) =>
          Effect.gen(function* () {
            const hold = options.holdSend === undefined ? null : yield* Ref.get(options.holdSend);
            if (hold !== null) yield* hold;
            const failure =
              options.failSend === undefined ? null : yield* Ref.get(options.failSend);
            if (failure !== null) return yield* Effect.fail(failure);
            if (options.questionOpen && send.mode === "auto")
              return yield* new Orchestrator.OrchestratorSteerBlockedByQuestionError({
                commandId: send.commandId,
                threadId: send.threadId,
                requestIds: [RuntimeRequestId.make("request:open-question")],
              });
            sends.push(send);
            acceptedReceipts.add(send.commandId);
            acceptedMessages.add(send.messageId);
            return {} as never;
          }),
        getThreadRecords: () =>
          (options.records === undefined
            ? Effect.succeed({ runs: [], messages: [] })
            : Ref.get(options.records)) as never,
        hasReceipt: (commandId, settings) =>
          Effect.succeed(
            acceptedReceipts.has(commandId) ||
              (settings?.acceptedOnly !== true && rejectedReceipts.has(commandId)),
          ),
        getProjectThreadRecords: (target, fields) =>
          target.projectId !== input.projectId
            ? Effect.fail(new ThreadManagement.ThreadManagementThreadNotFoundError(target))
            : Effect.sync(
                () =>
                  ({
                    runs:
                      options.targetAlreadyUsed ||
                      (options.raceAtClaim &&
                        fields.some((field) => field === "runs") &&
                        targetReads++ > 0)
                        ? [{}]
                        : [],
                  }) as never,
              ),
        getMessageCount: () => Effect.succeed(0),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        isNonGitProject: () =>
          (options.checkingProject ?? Effect.void).pipe(Effect.as(options.nonGit === true)),
        mainBranch: () => Effect.succeed(options.mainBranch ?? "main"),
        launch: (launch) =>
          Effect.sync(() => {
            launches.push(launch);
            if (options.raceAtClaim || options.missingProject)
              rejectedReceipts.add(launch.commandId);
            else {
              acceptedReceipts.add(launch.commandId);
              acceptedReceipts.add(`${launch.commandId}:initial-message`);
              if (launch.initialMessage?.messageId)
                acceptedMessages.add(launch.initialMessage.messageId);
            }
          }).pipe(
            Effect.andThen(
              options.raceAtClaim || options.missingProject
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchError({
                      operation: options.missingProject ? "resolve-project" : "update-thread",
                      commandId: launch.commandId,
                      projectId: launch.projectId,
                      cause: options.missingProject
                        ? "Project not found."
                        : "Thread is no longer empty",
                    }),
                  )
                : Effect.succeed({} as never),
            ),
          ),
      }),
    );
    const layer = ScheduledTasks.layer.pipe(Layer.provide(dependencies));

    const tick = ScheduledTaskStateTest.runTick(Ref.get(poll).pipe(Effect.flatten));
    return { layer, tick, sends, launches, acceptedMessages };
  });
