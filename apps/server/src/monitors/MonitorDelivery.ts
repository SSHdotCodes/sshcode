import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as MonitorService from "./MonitorService.ts";

/**
 * Least time between two wakes of an idle thread by the same monitor. A wake
 * of an idle thread starts a turn that rereads the whole conversation, and a
 * monitor printing every minute or two cost a turn each time.
 */
export const MONITOR_IDLE_WAKE_INTERVAL_MS = 120_000;
/**
 * Output that keeps coming, and that no wakeOn asked for, doubles the time to the next wake up to
 * this: a job printing every minute overnight cost 30 turns an hour, all to read "still running".
 */
const MONITOR_LONGEST_WAKE_INTERVAL_MS = 10 * 60_000;
// An idle monitor often prints its answer just before exiting. Give its exit
// two seconds to join that output before spending a turn on progress alone.
const MONITOR_EXIT_GRACE_MS = 2_000;
/** Detail kept when held outputs are delivered together; the latest lines win. */
const MAX_COMBINED_DETAIL = 8_000;
const deliveryRetry = Schedule.exponential("2 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

interface MonitorDeliveryState {
  lastDeliveredAt: number | null;
  /** Least time from the last wake of the idle thread to the next. */
  interval: number;
  latestSequence: number;
  held: Array<MonitorService.MonitorEvent>;
  timer: Fiber.Fiber<void> | null;
  retrying: Set<ReadonlyArray<MonitorService.MonitorEvent>>;
}

/**
 * An event without the half characters that a limit left where it cut through an emoji. Codex never
 * answers a message with one, so its chat would hang.
 */
function wellFormed(event: MonitorService.MonitorEvent): MonitorService.MonitorEvent {
  const { summary, detail } = event.notification;
  return {
    ...event,
    text: event.text.toWellFormed(),
    notification: {
      ...event.notification,
      summary: summary.toWellFormed(),
      ...(detail === undefined ? {} : { detail: detail.toWellFormed() }),
    },
  };
}

/** The latest held outputs and the end, if any, as one event, keeping the last one's identity. */
function combineEvents(
  events: ReadonlyArray<MonitorService.MonitorEvent>,
): MonitorService.MonitorEvent {
  const last = events.at(-1)!;
  if (events.length === 1) return last;
  // Durable jobs keep all output in their log. On exit, include the last matched
  // batch if the final log tail doesn't already show it. Keep the log path intact.
  if (last.durable && last.notification.outcome !== "updated") {
    const progress = events.slice(0, -1).findLast((event) => event.notification.detail)
      ?.notification.detail;
    const end = last.notification.detail ?? "";
    if (progress === undefined || end.includes(progress)) return last;
    return {
      ...last,
      text: `${last.text}\n${progress}`,
      notification: { ...last.notification, detail: [end, progress].filter(Boolean).join("\n") },
    };
  }
  const details = events
    .map((event) => event.notification.detail ?? "")
    .filter((part) => part.length > 0);
  let detail =
    last.durable === true && details.length > 1
      ? `[earlier matches in the log]\n${details.at(-1)}`
      : details.join("\n");
  const maxDetail = last.durable === true ? 2_000 : MAX_COMBINED_DETAIL;
  if (detail.length > maxDetail) {
    const tail = detail.slice(-maxDetail);
    detail = `[earlier output omitted]\n${tail.slice(tail.indexOf("\n") + 1)}`;
  }
  const header = last.text.split("\n", 1)[0]!;
  const { detail: _detail, ...notification } = last.notification;
  return {
    ...last,
    text: detail.length > 0 ? `${header}\n${detail}` : header,
    notification: detail.length > 0 ? { ...notification, detail } : notification,
  };
}

/**
 * Hands monitor events to their thread through the notification mailbox,
 * with its active steering and idle queue promotion.
 *
 * Failures, urgent notices and output for a busy thread go out immediately.
 * Idle progress waits briefly for the exit and respects the monitor's interval, which grows
 * while output nobody asked for keeps coming and starts over after a quiet spell.
 * Further output joins the pending wake without moving its deadline.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const monitors = yield* MonitorService.MonitorService;
    const engine = yield* Orchestrator.OrchestratorV2;
    const scope = yield* Effect.scope;
    // One chat's messages go out in order. Another chat's never wait for them: a chat takes
    // none while it restores files or runs another long command.
    const lock = yield* KeyedLock.make<ThreadId>();
    const states = new Map<string, MonitorDeliveryState>();

    const dispatch = (
      state: MonitorDeliveryState,
      events: ReadonlyArray<MonitorService.MonitorEvent>,
    ) => {
      if (events.length === 0) return Effect.void;
      const event = wellFormed(combineEvents(events));
      const acknowledgeAll = monitors.acknowledge(
        events.length === 1
          ? event
          : {
              ...event,
              sequences: events.flatMap((e) => e.sequences ?? [e.sequence]),
            },
      );
      const key = `${event.generation}:${event.monitorId}`;
      const messageId = (sequence: number) => MessageId.make(`message:monitor:${key}:${sequence}`);
      const terminal = event.notification.outcome !== "updated";
      const rejected = (error: { readonly _tag: string }) =>
        Effect.logWarning("Monitor notification was permanently rejected", {
          monitorId: event.monitorId,
          errorClass: error._tag,
        });
      // The ids are fixed per event, so a retry after an unclear failure can't post twice.
      const send = Effect.gen(function* () {
        if (!monitors.canDeliver(event)) return;
        // A crash after dispatch but before journal removal replays the progress first.
        // If the exit already reached the chat, its original batch is accounted for too.
        if (event.replayedWithExit !== undefined) {
          const exit = messageId(event.replayedWithExit);
          const { messages } = yield* engine.getThreadRecords(event.threadId, ["messages"], {
            messageIds: [exit],
          });
          if (messages.some((message) => message.id === exit)) return;
        }
        // A retry can arrive after newer progress. Never make an exit wait for it.
        const delayed =
          !terminal && event.sequence < state.latestSequence
            ? `[Earlier update #${event.sequence}, latest #${state.latestSequence}] `
            : "";
        // The orchestrator checks the generation in the message ID again under the thread lock.
        yield* engine
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:monitor:${key}:${event.sequence}`),
            threadId: event.threadId,
            messageId: messageId(event.sequence),
            text: delayed + event.text,
            notification: delayed
              ? { ...event.notification, summary: delayed + event.notification.summary }
              : event.notification,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.asVoid,
            Effect.catchTags({
              OrchestratorCommandPreviouslyRejectedError: rejected,
              OrchestratorCommandIdConflictError: rejected,
            }),
          );
      });
      return send.pipe(
        Effect.andThen(acknowledgeAll),
        Effect.catchCause(() =>
          Effect.gen(function* () {
            if (!terminal) state.retrying.add(events);
            // Claim progress under the same lock that lets an exit take over its retry batch.
            const retry = terminal
              ? send.pipe(Effect.andThen(acknowledgeAll))
              : lock.withLock(
                  event.threadId,
                  Effect.gen(function* () {
                    if (!state.retrying.has(events)) return;
                    yield* send;
                    state.retrying.delete(events);
                    yield* acknowledgeAll;
                  }),
                );
            yield* Effect.sleep("2 seconds").pipe(
              Effect.andThen(retry),
              Effect.retry({
                schedule: deliveryRetry,
                ...(terminal || event.durable === true ? {} : { times: 5 }),
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Monitor notification delivery failed", {
                  monitorId: event.monitorId,
                  terminal,
                  cause,
                }),
              ),
              Effect.forkIn(scope),
            );
          }),
        ),
      );
    };

    // A thread whose state can't be read counts as busy, so its output is never held.
    const threadIsBusy = (event: MonitorService.MonitorEvent) =>
      engine.getThreadShell(event.threadId).pipe(
        Effect.map((thread) => (thread?.activeRunId ?? null) !== null),
        Effect.orElseSucceed(() => true),
      );

    const deliverHeld = (state: MonitorDeliveryState, now: number) =>
      Effect.gen(function* () {
        const held = state.held;
        state.held = [];
        state.timer = null;
        if (held.length === 0) return;
        state.lastDeliveredAt = now;
        yield* dispatch(state, held);
      });

    // An idle lead can finish answering a monitor before its subagents report a second
    // later. Give those reports (or other monitors) one short chance to share its turn.
    // Keep each exit in its own journal until its own stable command has been accepted.
    const exits = new Map<ThreadId, MonitorDeliveryState[]>();
    const flushExits = Effect.fnUntraced(function* (threadId: ThreadId) {
      const group = exits.get(threadId);
      if (!group) return;
      exits.delete(threadId);
      const now = yield* Clock.currentTimeMillis;
      for (const state of group) yield* deliverHeld(state, now);
    });
    const shareExit = Effect.fnUntraced(function* (
      event: MonitorService.MonitorEvent,
      state: MonitorDeliveryState,
    ) {
      const { threadId } = event;
      const group = exits.get(threadId);
      if (group) {
        group.push(state);
        return;
      }
      const first = [state];
      exits.set(threadId, first);
      // A question, failure or any other wake can start a turn before the deadline.
      yield* Orchestrator.streamDomainEventsFiltered(engine, {
        eventTypes: ["run.created", "run.updated"],
        filter: (change) =>
          change.threadId === threadId &&
          (change.type === "run.created" ||
            (change.type === "run.updated" && change.payload.status === "starting")),
      }).pipe(
        Stream.runHead,
        Effect.timeoutOption(MONITOR_EXIT_GRACE_MS),
        Effect.ignore,
        Effect.andThen(
          lock.withLock(
            threadId,
            Effect.suspend(() =>
              exits.get(threadId) === first ? flushExits(threadId) : Effect.void,
            ),
          ),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    });

    const handle = (event: MonitorService.MonitorEvent) =>
      lock.withLock(
        event.threadId,
        Effect.gen(function* () {
          const key = `${event.threadId}\u0000${event.monitorId}`;
          // Stopping a chat invalidates delivery before the monitor's final event arrives.
          // Discard its timer and pending output just as for an individual monitor stop.
          if (!monitors.canDeliver(event) || event.notification.outcome === "cancelled") {
            const existing = states.get(key);
            if (existing !== undefined) {
              states.delete(key);
              if (existing.timer !== null) yield* Fiber.interrupt(existing.timer);
              const dropped = [...existing.held, ...[...existing.retrying].flat()];
              existing.held = [];
              existing.retrying.clear();
              if (dropped.length > 0) {
                return yield* monitors.acknowledge({
                  ...event,
                  sequences: [
                    ...dropped.flatMap((entry) => entry.sequences ?? [entry.sequence]),
                    ...(event.sequences ?? [event.sequence]),
                  ],
                });
              }
            }
            return yield* monitors.acknowledge(event);
          }
          const state: MonitorDeliveryState = states.get(key) ?? {
            lastDeliveredAt: null,
            interval: MONITOR_IDLE_WAKE_INTERVAL_MS,
            latestSequence: event.sequence,
            held: [],
            timer: null,
            retrying: new Set(),
          };
          state.latestSequence = Math.max(state.latestSequence, event.sequence);
          states.set(key, state);
          const now = yield* Clock.currentTimeMillis;
          const timer = state.timer;
          if (event.notification.outcome !== "updated" || event.urgent === true) {
            // The monitor ended or looks stuck: deliver what it held with this.
            if (event.notification.outcome !== "updated") {
              states.delete(key);
              for (const batch of state.retrying) state.held.push(...batch);
              state.held.sort((left, right) => left.sequence - right.sequence);
              state.retrying.clear();
            }
            if (timer !== null) yield* Fiber.interrupt(timer);
            state.held.push(event);
            if (event.notification.outcome === "completed" && !event.urgent) {
              const thread = yield* engine
                .getThreadShell(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (
                thread?.activeRunId === null &&
                thread.pendingBackgroundTasks?.some(
                  (task) =>
                    (task.kind === "subagent" && !task.usageLimitPause && !task.held) ||
                    (task.kind === "monitor" && task.taskId !== `app-monitor:${event.monitorId}`) ||
                    (task.kind === "command" && task.wakesAgent),
                )
              )
                return yield* shareExit(event, state);
            }
            yield* flushExits(event.threadId);
            return yield* deliverHeld(state, now);
          }
          state.held.push(event);
          if (yield* threadIsBusy(event)) {
            // A running turn takes the output as a steer; no new turn starts.
            if (timer !== null) yield* Fiber.interrupt(timer);
            yield* flushExits(event.threadId);
            return yield* deliverHeld(state, now);
          }
          if (timer !== null) return;
          const delay =
            state.lastDeliveredAt === null
              ? MONITOR_EXIT_GRACE_MS
              : Math.max(
                  MONITOR_EXIT_GRACE_MS,
                  // Never longer than the interval, also when the clock was set back since.
                  Math.min(state.interval, state.lastDeliveredAt + state.interval - now),
                );
          state.timer = yield* Effect.sleep(delay).pipe(
            Effect.andThen(
              lock.withLock(
                event.threadId,
                Effect.gen(function* () {
                  if (states.get(key) !== state || state.held.length === 0) return;
                  const at = yield* Clock.currentTimeMillis;
                  const keepsComing =
                    state.lastDeliveredAt !== null &&
                    at - state.lastDeliveredAt < 2 * state.interval &&
                    state.held.every((entry) => entry.picked !== true);
                  state.interval = keepsComing
                    ? Math.min(state.interval * 2, MONITOR_LONGEST_WAKE_INTERVAL_MS)
                    : MONITOR_IDLE_WAKE_INTERVAL_MS;
                  yield* flushExits(event.threadId);
                  yield* deliverHeld(state, at);
                }),
              ),
            ),
            Effect.forkIn(scope),
          );
        }),
      );

    // Started at once, so each event is in its chat's line before the next is read.
    yield* monitors.events.pipe(
      Stream.runForEach((event) =>
        handle(event).pipe(Effect.forkIn(scope, { startImmediately: true })),
      ),
      Effect.forkScoped,
    );

    // Monitors the last server left running come back once startup recovery has
    // settled runs and the server is ready, or after two minutes regardless.
    const access = (threadId: Parameters<typeof engine.getThreadShell>[0]) =>
      engine.getThreadShell(threadId).pipe(
        Effect.map((thread): MonitorService.MonitorRecoveryAccess =>
          thread === null || thread.archivedAt != null || thread.deletedAt != null
            ? "gone"
            : // Plan mode is how the chat talks, not a safety choice: what runs goes on.
              thread.runtimeMode === "full-access"
              ? "ok"
              : "denied",
        ),
        Effect.orElseSucceed((): MonitorService.MonitorRecoveryAccess => "retry"),
      );
    const lifecycle = yield* Effect.serviceOption(ServerLifecycleEvents.ServerLifecycleEvents);
    const ready = Option.isNone(lifecycle)
      ? Effect.void
      : lifecycle.value.snapshot.pipe(
          Effect.map((snapshot) => snapshot.events.some((event) => event.type === "ready")),
          Effect.repeat({ until: (isReady) => isReady, schedule: Schedule.spaced("1 second") }),
          Effect.timeoutOption("2 minutes"),
          Effect.asVoid,
        );
    yield* ready.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          let delay = 5_000;
          while (true) {
            yield* monitors.recover(access);
            yield* Effect.sleep(delay);
            delay = Math.min(delay * 2, 60_000);
          }
        }),
      ),
      Effect.forkScoped,
    );
  }),
);
