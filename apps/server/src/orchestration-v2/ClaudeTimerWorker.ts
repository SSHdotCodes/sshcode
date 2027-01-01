import { CommandId, MessageId, ProviderDriverKind } from "@t3tools/contracts";
import { formatElapsedLabel } from "@t3tools/shared/chatControls";
import { TextWakeIsCurrent } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ClaudeTimers, type DueTimer } from "./ClaudeTimers.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
/** Later than this, the chat says how late the wake-up is. */
const LATE_MS = 10 * 60_000;

const isRejected = Schema.is(
  Schema.Union([
    Orchestrator.OrchestratorCommandRejectedError,
    Orchestrator.OrchestratorCommandPreviouslyRejectedError,
    ThreadManagement.ThreadManagementThreadNotFoundError,
    ThreadManagement.ThreadManagementThreadArchivedError,
    ThreadManagement.ThreadManagementProviderInstanceDisabledError,
  ]),
);

const timerPrefix = ({ threadId, timer }: DueTimer) => `claude-timer:${threadId}:${timer.id}:`;

/** One command per timer and time, so a crash right after sending cannot send it twice. */
export function timerCommand({ threadId, timer }: DueTimer, nowMs: number) {
  const id = timerPrefix({ threadId, timer }) + Math.floor(timer.at);
  const late = nowMs - timer.at;
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId,
    // As Claude would send it: the prompt can be a command such as `/loop`. A loop without a task
    // has a mark for a prompt, which only Claude's own timer turns into words.
    text: /^<<autonomous-loop(?:-dynamic)?>>$/.test(timer.prompt.trim())
      ? "Next check of the autonomous loop."
      : timer.prompt,
    notification: {
      source: { kind: "background_task" as const },
      outcome: "updated" as const,
      summary: `Scheduled wake-up${late >= LATE_MS ? `, ${formatElapsedLabel(late)} late` : ""}`,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
  };
}

/** Sends the timers that no Claude process sends. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const timers = yield* ClaudeTimers;
    const clock = yield* Clock.Clock;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const scheduler = yield* Scheduler.Scheduler;
    const scope = yield* Effect.scope;
    const sending = new Set<string>();

    const send = Effect.fn("ClaudeTimerWorker.send")(function* (due: DueTimer) {
      const { threadId } = due;
      const chat = yield* projections.getThreadShell(threadId);
      // A refused dispatch uses up the occurrence. Wait until the imported chat is complete.
      if (chat?.moveImport) return;
      const driver =
        chat === null
          ? undefined
          : (yield* instances.getInstance(chat.providerInstanceId))?.driverKind;
      // Put away, or handed to another program: nobody waits for it any more.
      if (
        chat === null ||
        chat.deletedAt !== null ||
        chat.archivedAt !== null ||
        chat.movedTo !== undefined ||
        chat.settledOverride === "settled" ||
        (driver !== undefined && driver !== CLAUDE)
      )
        return timers.session.forget(threadId);
      // A previous tick can still be waiting behind work, including after a restart.
      const queued =
        due.timer.repeats !== undefined &&
        (yield* projections.getThreadRecords(threadId, ["runs"], {
          activeRunsOnly: true,
        })).runs.some(
          (run) => run.status === "queued" && run.userMessageId.startsWith(timerPrefix(due)),
        );
      const nowMs = yield* Clock.currentTimeMillis;
      if (!timers.stillDue(due, nowMs)) return;
      if (queued) return timers.sent(due, nowMs);
      const result = yield* threads.dispatch(timerCommand(due, nowMs)).pipe(
        Effect.provideService(TextWakeIsCurrent, () =>
          timers.stillDue(due, clock.currentTimeMillisUnsafe()),
        ),
        Effect.catchIf(isRejected, (cause) =>
          Effect.logWarning("A chat did not take its scheduled wake-up", { threadId, cause }),
        ),
      );
      // A no-op under the lock must not consume the timer its new process now owns.
      if (result?.sequence !== 0) timers.sent(due, yield* Clock.currentTimeMillis);
    });

    yield* scheduler.register(
      "claude-timers",
      Effect.gen(function* () {
        for (const due of timers.due(yield* Clock.currentTimeMillis)) {
          const key = `${due.threadId} ${due.timer.id}`;
          // A chat can hold its lock for long. The others don't wait for it.
          if (sending.has(key)) continue;
          sending.add(key);
          yield* send(due).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not send a scheduled wake-up; trying again", {
                threadId: due.threadId,
                cause,
              }),
            ),
            Effect.ensuring(Effect.sync(() => sending.delete(key))),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }
      }),
    );
  }),
);
