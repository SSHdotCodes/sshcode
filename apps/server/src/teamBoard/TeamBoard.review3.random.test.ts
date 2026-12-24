// Extended seeded delivery interleaving tests for board-review-3.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TeamBoardError,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as TeamBoardGitTestkit from "./TeamBoardGit.testkit.ts";
import * as TeamBoardTestkit from "./TeamBoard.testkit.ts";
import * as TeamBoard from "./TeamBoard.ts";
import type { TeamBoardNotice } from "./TeamBoardJournal.ts";
import * as Mailbox from "./TeamBoardMailbox.ts";
import * as TeamBoardRuntime from "./TeamBoardRuntime.ts";

const makeRng = (seed: number) => {
  let state = seed;
  return (limit: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
};

it.effect.each([101337, 202611, 314159, 424242, 555777])(
  "extended mailbox interleavings (batched, attachOnly, wakes, stale steers, concurrent receipts, discardPush, restarts), seed %i",
  (seed) =>
    Effect.gen(function* () {
      const choose = makeRng(seed);
      const sharedThread = ThreadId.make("shared-thread");
      const otherThread = ThreadId.make("other-thread");
      const readers = [
        {
          pushId: "push-a",
          threadId: sharedThread,
          runId: RunId.make("run-a-0"),
          closed: false,
          seq: 0,
        },
        {
          pushId: "push-b",
          threadId: otherThread,
          runId: RunId.make("run-b-0"),
          closed: false,
          seq: 0,
        },
      ];
      type Reader = (typeof readers)[number];

      let saved: ReadonlyArray<TeamBoardNotice> = [];
      let failNextSave = false;
      const unpersistedDeletes = new Set<string>();
      const open = Mailbox.make({
        loadNotices: Effect.sync(() => saved),
        saveNotices: (current) =>
          Effect.suspend(() => {
            if (failNextSave) {
              failNextSave = false;
              const nextIds = new Set(current.map(({ id }) => id));
              for (const prior of saved)
                if (!nextIds.has(prior.id)) unpersistedDeletes.add(prior.id);
              return Effect.fail(new TeamBoardError({ message: "Injected save failure" }));
            }
            saved = current;
            const liveIds = new Set(current.map(({ id }) => id));
            for (const id of unpersistedDeletes)
              if (!liveIds.has(id)) unpersistedDeletes.delete(id);
            return Effect.void;
          }),
      });
      let mailbox = yield* open;

      const delivered = new Set<string>();
      const activeOwners = new Set<string>();
      const seqById = new Map<string, { readonly pushId: string; readonly seq: number }>();
      const maxAttachedSeqByPush = new Map<string, number>();
      const staleOffers: Array<{
        readonly reader: Reader;
        readonly id: string;
        readonly runId: RunId;
        readonly at: number;
      }> = [];
      const inFlight: Array<{
        readonly reader: Reader;
        readonly delivery: Mailbox.NoticeDelivery;
        readonly kind: "attach" | "steer" | "wake";
      }> = [];

      let step = -1;
      const loc = () => `seed ${seed}, step ${step}`;
      const live = (reader: Reader) => (notice: TeamBoardNotice) =>
        !reader.closed &&
        notice.threadId === reader.threadId &&
        notice.pushId === reader.pushId &&
        notice.runId === reader.runId;

      const enqueueOne = Effect.fnUntraced(function* (
        reader: Reader,
        variant: "immediate" | "batched" | "attachOnly" | "wake" | "nonDurable",
      ) {
        const now = yield* Clock.currentTimeMillis;
        const seq = reader.seq++;
        const id = `${reader.pushId}-${seq}`;
        seqById.set(id, { pushId: reader.pushId, seq });
        yield* mailbox.enqueue({
          id,
          at: now,
          threadId: reader.threadId,
          pushId: reader.pushId,
          runId: reader.runId,
          durable: variant !== "nonDurable",
          ...(variant === "batched" ? { batchAt: now + 120_000 } : {}),
          ...(variant === "attachOnly" ? { attachOnly: true } : {}),
          ...(variant === "wake" ? { wake: true as const } : {}),
          text: `${id}:${variant}`,
        });
      });

      const trackReserve = (
        reader: Reader,
        delivery: Mailbox.NoticeDelivery | undefined,
        kind: "attach" | "steer" | "wake",
      ) => {
        if (delivery === undefined) return;
        for (const notice of delivery.notices) {
          // Exclusive ownership: two in-flight receipts must never hold the same notice.
          expect(activeOwners.has(notice.id), `${loc()} double-owned ${notice.id}`).toBe(false);
          activeOwners.add(notice.id);
        }
        inFlight.push({ reader, delivery, kind });
      };

      const settleDelivery = Effect.fnUntraced(function* (
        entry: (typeof inFlight)[number],
        accepted: boolean,
      ) {
        for (const notice of entry.delivery.notices) {
          activeOwners.delete(notice.id);
          if (!accepted || notice.dropped !== undefined) continue;
          // No duplicate delivery (unless a prior saveNotices failure prevented persistence across restart).
          const redeliveredAfterSaveFailure = unpersistedDeletes.has(notice.id);
          if (!redeliveredAfterSaveFailure) {
            expect(delivered.has(notice.id), `${loc()} duplicate delivery ${notice.id}`).toBe(
              false,
            );
          }
          delivered.add(notice.id);
          // Strict FIFO within attachment deliveries for durable non-wake notices.
          if (
            !redeliveredAfterSaveFailure &&
            entry.kind === "attach" &&
            notice.durable &&
            !notice.wake
          ) {
            const meta = seqById.get(notice.id);
            if (meta !== undefined) {
              const prev = maxAttachedSeqByPush.get(meta.pushId) ?? -1;
              expect(
                meta.seq,
                `${loc()} out-of-order attach ${notice.id} (${meta.seq} <= ${prev})`,
              ).toBeGreaterThan(prev);
              maxAttachedSeqByPush.set(meta.pushId, meta.seq);
            }
          }
        }
        yield* entry.delivery.finish(accepted);
      });

      for (step = 0; step < 1_500; step++) {
        const reader = readers[choose(readers.length)]!;
        const now = yield* Clock.currentTimeMillis;
        switch (choose(18)) {
          case 0:
          case 1:
          case 2: {
            const variants = ["immediate", "batched", "attachOnly", "wake", "nonDurable"] as const;
            yield* enqueueOne(reader, variants[choose(variants.length)]!);
            break;
          }
          case 3:
          case 4: {
            const offer = mailbox.offerSteer(reader.threadId, now, (note) =>
              !reader.closed && note.pushId === reader.pushId ? reader.runId : undefined,
            );
            if (offer !== undefined) {
              staleOffers.push({ reader, id: offer.id, runId: reader.runId, at: now });
              if (staleOffers.length > 32) staleOffers.shift();
            }
            break;
          }
          case 5:
          case 6: {
            // Concurrent attachment tool calls (may overlap existing inFlight receipts).
            const d = mailbox.reserve(
              reader.threadId,
              live(reader),
              undefined,
              reader.runId,
              reader.runId,
            );
            trackReserve(reader, d, "attach");
            break;
          }
          case 7: {
            // Native steer reservation using a possibly-stale offer from earlier steps or runs.
            if (staleOffers.length === 0) break;
            const pick = staleOffers[choose(staleOffers.length)]!;
            const d = mailbox.reserve(
              pick.reader.threadId,
              live(pick.reader),
              pick.id,
              pick.runId,
              pick.reader.runId,
            );
            if (pick.runId !== pick.reader.runId || now - pick.at >= Mailbox.STEER_OFFER_MS)
              expect(d, `${loc()} reserved a stale, uncommitted offer`).toBeUndefined();
            trackReserve(pick.reader, d, "steer");
            break;
          }
          case 8: {
            // Idle wake reservation (wakeOnly = true).
            const wakes = mailbox.dueWakes(now, () => false);
            for (const wake of wakes) {
              const target = readers.find((r) => r.threadId === wake.threadId)!;
              const d = mailbox.reserve(
                target.threadId,
                live(target),
                wake.id,
                undefined,
                undefined,
                true,
              );
              trackReserve(target, d, "wake");
            }
            break;
          }
          case 9:
          case 10:
          case 11: {
            if (inFlight.length === 0) break;
            const [entry] = inFlight.splice(choose(inFlight.length), 1);
            if (entry !== undefined) {
              const accepted = choose(2) === 0;
              yield* settleDelivery(entry, accepted);
              if (choose(5) === 0) yield* entry.delivery.finish(!accepted);
            }
            break;
          }
          case 12: {
            mailbox.due(now);
            break;
          }
          case 13: {
            // Advance clock by 5s, 61s, or 125s.
            const jump = (["5 seconds", "61 seconds", "125 seconds"] as const)[choose(3)]!;
            yield* TestClock.adjust(jump);
            break;
          }
          case 14: {
            // New run on reader.
            reader.runId = RunId.make(`run-${reader.pushId}-${step + 1}`);
            yield* mailbox.carryOver(reader.threadId, reader.runId, reader.pushId, now);
            break;
          }
          case 15: {
            // Close push mid-delivery (with surviving wakes), then reopen a new push on same thread!
            if (reader.threadId === sharedThread) {
              yield* mailbox.discardPush(reader.pushId);
              reader.pushId = `push-a-${step}`;
              reader.runId = RunId.make(`run-${reader.pushId}-0`);
              reader.seq = 0;
            }
            break;
          }
          case 16: {
            // Inject a failed saveNotices (crash mid-write) on next write.
            failNextSave = true;
            break;
          }
          case 17: {
            // Restart from last successfully saved snapshot (drop all in-memory state).
            inFlight.length = 0;
            activeOwners.clear();
            staleOffers.length = 0;
            mailbox = yield* open;
            for (const r of readers) {
              r.runId = RunId.make(`run-${r.pushId}-restart-${step}`);
              yield* mailbox.carryOver(r.threadId, r.runId, r.pushId, now);
            }
            // Steer-lane liveness check right after restart: once matured, an attachOnly
            // plus an aborted tool result that took `offer` must not block a newer notice.
            yield* TestClock.adjust("125 seconds");
            const checkNow = yield* Clock.currentTimeMillis;
            mailbox.due(checkNow);
            yield* enqueueOne(reader, "attachOnly");
            const probeId = `${reader.pushId}-probe-${step}`;
            yield* mailbox.enqueue({
              id: probeId,
              at: checkNow,
              threadId: reader.threadId,
              pushId: reader.pushId,
              runId: reader.runId,
              durable: true,
              text: probeId,
            });
            const offer = mailbox.offerSteer(reader.threadId, checkNow, (n) =>
              n.pushId === reader.pushId ? reader.runId : undefined,
            );
            if (offer !== undefined) {
              const aborting = mailbox.reserve(
                reader.threadId,
                live(reader),
                undefined,
                reader.runId,
                reader.runId,
              );
              const tookOffer =
                aborting?.notices.some((candidate) => candidate.id === offer.id) ?? false;
              if (aborting !== undefined) yield* aborting.finish(false);
              if (tookOffer) {
                const nextId = `${reader.pushId}-after-abort-${step}`;
                yield* mailbox.enqueue({
                  id: nextId,
                  at: checkNow,
                  threadId: reader.threadId,
                  pushId: reader.pushId,
                  runId: reader.runId,
                  durable: true,
                  text: nextId,
                });
                const afterAbort = mailbox.offerSteer(reader.threadId, checkNow, (n) =>
                  n.pushId === reader.pushId ? reader.runId : undefined,
                );
                expect(
                  afterAbort,
                  `${loc()} steer lane wedged after aborted tool result`,
                ).toBeDefined();
                expect(afterAbort?.id, `${loc()} re-offered aborted notice`).not.toBe(offer.id);
                if (afterAbort !== undefined) mailbox.deferSteer(afterAbort.id, reader.runId);
              } else {
                mailbox.deferSteer(offer.id, reader.runId);
              }
            }
            break;
          }
        }
      }
      // Drain remaining in-flight receipts cleanly.
      for (const entry of inFlight) yield* settleDelivery(entry, false);
      expect(activeOwners.size, loc()).toBe(0);
    }),
);

it.effect.each([771122, 882233, 993344])(
  "extended runtime interleavings with accepted steers, delayed EffectWorker receipts, mode limits, and restarts, seed %i",
  (seed) =>
    Effect.gen(function* () {
      const choose = makeRng(seed);
      const fixture = ServerConfig.layerTest(process.cwd(), {
        prefix: `team-board-r3-rand-${seed}-`,
      }).pipe(Layer.provideMerge(NodeServices.layer));
      const leadId = ThreadId.make("r3-rand-lead");
      const first = ThreadId.make("first");
      const second = ThreadId.make("second");
      const delivered = new Set<string>();
      let steerReceipts = 0;

      yield* Effect.gen(function* () {
        for (let epoch = 0; epoch < 3; epoch++) {
          yield* Effect.gen(function* () {
            const board = yield* TeamBoard.TeamBoard;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const timestamp = yield* DateTime.now;
            const projectId = ProjectId.make("r3-rand-project");
            const instanceId = ProviderInstanceId.make("codex");
            const modelSelection = { instanceId, model: "fixture" };
            const base = "a".repeat(40);
            const queuedSteers: Array<{
              readonly threadId: ThreadId;
              readonly commandId: string;
              readonly messageId: string;
            }> = [];
            const modeViolations: string[] = [];

            const startRuntime = Layer.build(
              TeamBoardRuntime.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(TeamBoard.TeamBoard, board),
                    Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
                    Layer.mock(ProjectStore.ProjectStoreV2)({
                      get: () =>
                        Effect.succeed(
                          Option.some({
                            projectId,
                            title: "Fixture project",
                            workspaceRoot: "/lab/root",
                            defaultModelSelection: null,
                            defaultThreadEnvMode: null,
                            autoPull: false,
                            faviconPath: null,
                            projectIcon: null,
                            scripts: [],
                            createdAt: DateTime.formatIso(timestamp),
                            updatedAt: DateTime.formatIso(timestamp),
                            deletedAt: null,
                          }),
                        ),
                    }),
                    Layer.mock(EventSink.EventSinkV2)({
                      latestSequence: () => Effect.succeed(0),
                      stream: () => Stream.empty,
                    }),
                    Layer.mock(ThreadManagement.ThreadManagementService)({
                      sendToThread: ({ threadId, mode, commandId, messageId }) =>
                        Effect.gen(function* () {
                          const limit = yield* DispatchModeLimit;
                          const shell = yield* projections
                            .getThreadShell(threadId)
                            .pipe(Effect.orDie);
                          if (
                            shell !== null &&
                            limit !== undefined &&
                            exceededDispatchModeLimit(limit, shell) !== undefined
                          ) {
                            modeViolations.push(`${mode}:${commandId}`);
                            return yield* new ThreadManagement.ThreadManagementNoSteerableRunError({
                              threadId,
                              mode: "steer",
                            });
                          }
                          if (mode === "steer" && choose(2) === 0) {
                            queuedSteers.push({ threadId, commandId, messageId });
                            return undefined as never;
                          }
                          if (mode === "queue" && choose(2) === 0) {
                            return undefined as never;
                          }
                          return yield* new ThreadManagement.ThreadManagementNoSteerableRunError({
                            threadId,
                            mode: "steer",
                          });
                        }),
                    }),
                    TeamBoardGitTestkit.layerLabCheckouts,
                    Layer.mock(Git.GitVcsDriver)({
                      execute: ({ args }) =>
                        Effect.succeed({
                          stdout: args.includes("--git-common-dir") ? "/lab/.git\n" : `${base}\n`,
                          stderr: "",
                          exitCode: ChildProcessSpawner.ExitCode(0),
                          stdoutTruncated: false,
                          stderrTruncated: false,
                        }),
                    }),
                  ),
                ),
              ),
            );

            const create = (
              threadId: ThreadId,
              child: boolean,
              runtimeMode: "full-access" | "approval-required" = "full-access",
            ) =>
              projections.apply({
                id: EventId.make(`c-${epoch}-${threadId}`),
                type: "thread.created",
                threadId,
                occurredAt: timestamp,
                payload: {
                  id: threadId,
                  projectId,
                  title: threadId,
                  providerInstanceId: instanceId,
                  modelSelection,
                  runtimeMode,
                  interactionMode: runtimeMode === "approval-required" ? "plan" : "default",
                  branch: child ? `fixture-${threadId}` : null,
                  worktreePath: child ? `/lab/${threadId}` : null,
                  activeProviderThreadId: null,
                  lineage: {
                    parentThreadId: child ? leadId : null,
                    ...(child ? { teamBoard: true } : {}),
                    relationshipToParent: child ? "subagent" : null,
                    rootThreadId: leadId,
                  },
                  forkedFrom: child
                    ? { type: "node", nodeId: NodeId.make(`task-${threadId}`) }
                    : null,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: timestamp,
                  updatedAt: timestamp,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              });

            const runPayload = (
              threadId: ThreadId,
              status: "starting" | "running" | "waiting" | "completed",
              runId: RunId,
              ordinal: number,
            ) => ({
              id: runId,
              threadId,
              ordinal,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`in-${runId}`),
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: timestamp,
              startedAt: timestamp,
              completedAt: status === "completed" ? timestamp : null,
              checkpointId: null,
              contextHandoffId: null,
            });

            yield* create(leadId, false);
            yield* create(first, true, "approval-required");
            yield* create(second, true, "full-access");
            let current = RunId.make(`run-second-${epoch}-0`);
            const firstRun = RunId.make(`run-first-${epoch}`);
            for (const id of [first, second]) {
              yield* projections.apply({
                id: EventId.make(`sub-${epoch}-${id}`),
                type: "subagent.updated",
                threadId: leadId,
                occurredAt: timestamp,
                payload: {
                  id: NodeId.make(`task-${id}`),
                  threadId: leadId,
                  childThreadId: id,
                  runId: null,
                  parentNodeId: NodeId.make("parent-node"),
                  origin: "app_owned",
                  createdBy: "user",
                  driver: ProviderDriverKind.make("codex"),
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Fixture task",
                  title: id,
                  model: "fixture",
                  status: "running",
                  result: null,
                  startedAt: timestamp,
                  completedAt: null,
                  updatedAt: timestamp,
                },
              });
              const r = id === first ? firstRun : current;
              yield* projections.apply({
                id: EventId.make(`run-${epoch}-${id}`),
                type: "run.created",
                threadId: id,
                runId: r,
                occurredAt: timestamp,
                payload: runPayload(id, "running", r, 1),
              });
            }
            yield* startRuntime;
            for (const id of [first, second]) yield* board.prepareChild(leadId, id);

            let ordinal = 1;
            let event = 0;
            for (let step = 0; step < 20; step++) {
              const label = `seed ${seed}, epoch ${epoch}, step ${step}`;
              const action = choose(6);
              if (action === 0) {
                yield* board.postUser({ threadId: leadId, text: `User ${epoch}-${step}` });
              } else if (action === 1) {
                // Execute a possibly-delayed EffectWorker reserveSteer on a queued steer.
                const next = queuedSteers.shift();
                if (next !== undefined) {
                  const receipt = board.reserveSteer(next.threadId, next.messageId, next.commandId);
                  if (receipt !== undefined) {
                    steerReceipts++;
                    const accept = choose(2) === 0;
                    if (accept) {
                      for (const { id } of receipt.notices) {
                        expect(delivered.has(id), `${label} dup steer ${id}`).toBe(false);
                        delivered.add(id);
                      }
                    }
                    yield* receipt.finish(accept);
                  }
                }
              } else if (action === 2) {
                // Two concurrent MCP tool calls racing reserveNotices.
                const r1 = board.reserveNotices(second, current);
                const r2 = board.reserveNotices(second, current);
                if (r1 !== undefined && r2 !== undefined) {
                  const ids1 = new Set(r1.notices.map(({ id }) => id));
                  for (const { id } of r2.notices) {
                    expect(ids1.has(id), `${label} double-reserved ${id}`).toBe(false);
                  }
                }
                if (r2 !== undefined) yield* r2.finish(false);
                if (r1 !== undefined) {
                  const accept = choose(2) === 0;
                  if (accept) {
                    for (const { id } of r1.notices) {
                      expect(delivered.has(id), `${label} dup attach ${id}`).toBe(false);
                      delivered.add(id);
                    }
                  }
                  yield* r1.finish(accept);
                }
              } else if (action === 3) {
                // Wait from full-access second on approval-required first, then done.
                yield* board.access(second, { wait: { on: "first" } });
                yield* board.access(first, {
                  post: { kind: "done", text: `Done ${step}`, commit: "abcdef1" },
                });
              } else if (action === 4) {
                // Run transition on second.
                yield* projections.apply({
                  id: EventId.make(`end-${epoch}-${event++}`),
                  type: "run.updated",
                  threadId: second,
                  runId: current,
                  occurredAt: timestamp,
                  payload: runPayload(second, "completed", current, ordinal),
                });
                yield* board.endRun({ threadId: second, runId: current });
                current = RunId.make(`run-second-${epoch}-${step + 1}`);
                yield* projections.apply({
                  id: EventId.make(`start-${epoch}-${event++}`),
                  type: "run.created",
                  threadId: second,
                  runId: current,
                  occurredAt: timestamp,
                  payload: runPayload(second, "running", current, ++ordinal),
                });
                yield* board.prepareChild(leadId, second);
              } else {
                yield* TestClock.adjust(choose(2) === 0 ? "5 seconds" : "65 seconds");
                yield* board.tick;
              }
            }
          }).pipe(
            Effect.scoped,
            Effect.provide(Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer)),
          );
        }
      }).pipe(
        Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
      );
      expect(steerReceipts, `seed ${seed} never reserved a committed steer`).toBeGreaterThan(0);
    }),
);
