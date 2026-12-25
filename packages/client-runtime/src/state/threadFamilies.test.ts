import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { buildDayActivity } from "../dayActivity.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import {
  applyShellStreamEvents,
  carryOmittedShellDecorations,
  mergeShellSnapshotProjects,
} from "./shellReducer.ts";
import {
  createThreadFamilyAtoms,
  threadFamilyRead,
  threadFamilyRowsMissingFromShell,
} from "./threadFamilies.ts";

import { pendingSubagentRequestsByThread } from "./threadShell.ts";

const row = (id: string, title = id, parent?: string, root = "parent") =>
  ({
    id: ThreadId.make(id),
    title,
    createdBy: parent === undefined ? "user" : "agent",
    creationSource: parent === undefined ? "web" : "mcp",
    lineage: {
      parentThreadId: parent === undefined ? null : ThreadId.make(parent),
      relationshipToParent: parent === undefined ? null : "subagent",
      rootThreadId: ThreadId.make(root),
    },
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
  }) as unknown as OrchestrationV2ThreadShell;

describe("threadFamilyRowsMissingFromShell", () => {
  it("adds only the rows the shell left out, once, with shell rows winning", () => {
    const missing = threadFamilyRowsMissingFromShell({
      shellThreads: [row("parent"), row("live", "live from shell")],
      families: [
        { snapshotSequence: 4, threads: [row("live", "stale family copy"), row("idle")] },
        { snapshotSequence: 6, threads: [row("idle", "newer family title"), row("other")] },
      ],
      removedAt: new Map(),
    });
    expect(missing.map((thread) => thread.id)).toEqual(["idle", "other"]);
    expect(missing[0]?.title).toBe("newer family title");
  });

  it("drops a family copy read before the shell removed that thread", () => {
    const missing = threadFamilyRowsMissingFromShell({
      shellThreads: [],
      families: [
        {
          snapshotSequence: 5,
          threads: [row("archived-after-read"), row("removed-before-read")],
        },
      ],
      removedAt: new Map([
        [ThreadId.make("archived-after-read"), 7],
        [ThreadId.make("removed-before-read"), 3],
      ]),
    });
    expect(missing.map((thread) => thread.id)).toEqual(["removed-before-read"]);
  });
});

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-family"),
  label: "Family environment",
  httpBaseUrl: "https://family.example.test",
  wsBaseUrl: "wss://family.example.test",
});

const makeFamilyRuntime = Effect.fnUntraced(function* (
  supported: boolean,
  shells?: ReadonlyArray<OrchestrationV2ThreadShell>,
  config: object = {},
) {
  let reads = 0;
  const shellReads: ThreadId[] = [];
  const replies =
    yield* Queue.unbounded<
      Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>
    >();
  const requests: unknown[] = [];
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: unknown) =>
      Effect.sync(() => {
        reads++;
        requests.push(input);
      }).pipe(Effect.andThen(Effect.flatten(Queue.take(replies)))),
    [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: ({ threadId }: { threadId: ThreadId }) =>
      Effect.suspend(() => {
        shellReads.push(threadId);
        return shells
          ? Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null)
          : Effect.die("Unknown request tag: orchestration.getThreadShell");
      }),
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed(
      (supported ? { shellThreadFamilies: true, ...config } : {}) as never,
    ),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
    ),
  );
  return { runtime, replies, supervisor, shellReads, requests, readCount: () => reads };
});

describe("createThreadFamilyAtoms", () => {
  it("only looks for missing ancestors when omitted rows or removals change", () => {
    let visits = 0;
    const parent = row("parent");
    const snapshot = {
      schemaVersion: 1 as const,
      snapshotSequence: 1,
      idleAppOwnedSubagentsOmitted: true as const,
      projects: [],
      archivedThreads: [],
      threads: [
        {
          ...parent,
          // The ancestor walk reads a row's status before anything else.
          get status() {
            visits++;
            return parent.status;
          },
        },
      ],
    };
    const state = { ...EMPTY_SHELL_STATE, snapshot: Option.some(snapshot) };
    const source = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
      AsyncResult.success(state),
    );
    const families = createThreadFamilyAtoms(
      Atom.runtime(
        Layer.effect(EnvironmentRegistry.EnvironmentRegistry, Effect.die("unexpected read")),
      ),
      () => source,
    );
    const registry = AtomRegistry.make();
    const merged = families.snapshotAtom(TARGET.environmentId);
    registry.mount(merged);
    expect(registry.get(merged)?.snapshotSequence).toBe(1);
    expect(visits).toBeGreaterThan(0);
    visits = 0;
    registry.set(
      source,
      AsyncResult.success({
        ...state,
        snapshot: Option.some({ ...snapshot, snapshotSequence: 2 }),
      }),
    );
    expect(registry.get(merged)?.snapshotSequence).toBe(2);
    expect(visits).toBe(0);
    registry.set(source, AsyncResult.success({ ...state, removedAt: new Map([[parent.id, 3]]) }));
    registry.get(merged);
    expect(visits).toBeGreaterThan(0);
    registry.dispose();
  });

  it.effect("keeps family rows right while the shell's own rows change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runtime, replies } = yield* makeFamilyRuntime(true);
        const parent = row("parent");
        const child = row("idle-child", "Finished child", "parent");
        const other = row("other-child", "Another finished child", "parent");
        const shell = (
          snapshotSequence: number,
          threads: ReadonlyArray<OrchestrationV2ThreadShell>,
          removedAt: ReadonlyMap<ThreadId, number> = new Map(),
        ): EnvironmentShellState => ({
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          removedAt,
          snapshot: Option.some({
            schemaVersion: 1,
            snapshotSequence,
            idleAppOwnedSubagentsOmitted: true,
            projects: [],
            archivedThreads: [],
            threads: [...threads],
          } as OrchestrationV2ShellSnapshot),
        });
        const state = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
          AsyncResult.success(shell(3, [parent])),
        );
        const families = createThreadFamilyAtoms(runtime, () => state);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const lists = [
          families.snapshotAtom(TARGET.environmentId),
          families.allSnapshotAtom(TARGET.environmentId),
        ];
        for (const list of lists) registry.mount(list);
        families.mount(registry, TARGET.environmentId, parent.id);
        const everything = { snapshotSequence: 3, threads: [parent, child, other] };
        yield* Queue.offer(replies, Effect.succeed(everything));
        yield* Queue.offer(replies, Effect.succeed(everything));
        for (const read of [
          families.familyAtom(TARGET.environmentId, parent.id),
          families.allFamilyAtom(TARGET.environmentId),
        ]) {
          yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true });
        }
        yield* Effect.yieldNow;
        const titles = () =>
          lists.map((list) => registry.get(list)?.threads.map(({ title }) => title));
        const show = (next: EnvironmentShellState) => {
          registry.set(state, AsyncResult.success(next));
          return titles();
        };
        const both = (...names: ReadonlyArray<string>) => [names, names];
        expect(titles()).toEqual(both("parent", child.title, other.title));

        const renamed = applyShellStreamEvents(
          shell(3, [parent]).snapshot.pipe(Option.getOrThrow),
          [
            {
              kind: "thread.updated",
              sequence: 4,
              location: "active",
              thread: { ...parent, title: "renamed" },
            },
          ],
        );
        expect(show({ ...shell(4, []), snapshot: Option.some(renamed) })).toEqual(
          both("renamed", child.title, other.title),
        );
        // The child wakes: its own shell row replaces the copy the family read.
        const awake = { ...child, title: "Awake child" };
        expect(show(shell(5, [parent, awake]))).toEqual(both("parent", "Awake child", other.title));
        // A chat that left after the family was read does not come back from that read.
        expect(show(shell(6, [parent], new Map([[child.id, 6]])))).toEqual(
          both("parent", other.title),
        );
      }),
    ),
  );

  it.effect.each([true, false])(
    "reads families only when the server advertises support: %s",
    (supported) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runtime, replies, readCount } = yield* makeFamilyRuntime(supported);
          const parent = row("parent");
          const child = row("idle-child", "Finished app-owned child", "parent");
          const shellSnapshot = {
            schemaVersion: 1,
            snapshotSequence: 3,
            projects: [],
            threads: [parent],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot;
          const shellAt = (generation: number): EnvironmentShellState => ({
            ...EMPTY_SHELL_STATE,
            status: "live",
            snapshot: Option.some(shellSnapshot),
            generation,
          });
          const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
            AsyncResult.success(shellAt(0)),
          );
          const families = createThreadFamilyAtoms(runtime, () => shellState);
          const registry = yield* Effect.acquireRelease(
            Effect.sync(AtomRegistry.make),
            (registry) => Effect.sync(() => registry.dispose()),
          );
          const family = families.familyAtom(TARGET.environmentId, parent.id);
          const mergedIds = () =>
            registry.get(families.snapshotAtom(TARGET.environmentId))?.threads.map(({ id }) => id);
          // Waits for the read to finish either way; the assertions read its outcome.
          const settle = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true }).pipe(
            Effect.ignore,
            Effect.tap(() => Effect.yieldNow),
          );
          registry.mount(families.snapshotAtom(TARGET.environmentId));
          const release = families.mount(registry, TARGET.environmentId, parent.id);

          // A cached shell from before this session's first snapshot reads nothing.
          expect(threadFamilyRead(registry.get(family))).toBe("pending");
          expect(readCount()).toBe(0);

          registry.set(shellState, AsyncResult.success(shellAt(1)));
          if (!supported) {
            yield* settle;
            expect(threadFamilyRead(registry.get(family))).toBe("settled");
            expect(mergedIds()).toEqual(["parent"]);
            expect(readCount()).toBe(0);
            return;
          }

          yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 3, threads: [child] }));
          yield* settle;
          expect(threadFamilyRead(registry.get(family))).toBe("settled");
          expect(mergedIds()).toEqual(["parent", "idle-child"]);

          // A new authoritative snapshot never reuses the old read, even while the next one waits
          // or fails.
          registry.set(shellState, AsyncResult.success(shellAt(2)));
          expect(threadFamilyRead(registry.get(family))).toBe("pending");
          expect(mergedIds()).toEqual(["parent"]);
          yield* Queue.offer(
            replies,
            Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
          );
          yield* settle;
          expect(threadFamilyRead(registry.get(family))).toBe("failed");
          expect(mergedIds()).toEqual(["parent"]);
          yield* TestClock.adjust("1 minute");
          expect(readCount()).toBe(2);

          families.refresh(registry, TARGET.environmentId, parent.id);
          expect(threadFamilyRead(registry.get(family))).toBe("pending");
          yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 5, threads: [child] }));
          yield* settle;
          expect(threadFamilyRead(registry.get(family))).toBe("settled");
          expect(mergedIds()).toEqual(["parent", "idle-child"]);

          // At the next cold snapshot the whole idle branch is absent. A delta may wake the
          // grandchild without updating its intermediate parent.
          release();
          const grandchild = {
            ...row("woken", "Woken app-owned child", "idle-child"),
            status: "running" as const,
            activityRunStatus: "running" as const,
          };
          registry.set(
            shellState,
            AsyncResult.success({
              ...shellAt(3),
              snapshot: Option.some({
                ...shellSnapshot,
                snapshotSequence: 7,
                idleSubagentsOmitted: true,
                threads: [parent, grandchild],
              }),
            }),
          );
          expect(mergedIds()).toEqual(["parent", "woken"]);
          yield* Queue.offer(
            replies,
            Effect.succeed({ snapshotSequence: 7, threads: [child, grandchild] }),
          );
          yield* settle;
          expect(mergedIds()).toEqual(["parent", "woken", "idle-child"]);

          // An earlier delta restored the middle chat, but its idle parent is still omitted.
          const middle = row("middle", "Already in the shell", "idle-child");
          const waiting = {
            ...row("waiting", "Needs approval", "middle"),
            activityRunStatus: "waiting" as const,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request"),
              kind: "command" as const,
              createdAt: DateTime.makeUnsafe(0),
            },
          };
          registry.set(
            shellState,
            AsyncResult.success({
              ...shellAt(4),
              snapshot: Option.some({
                ...shellSnapshot,
                idleAppOwnedSubagentsOmitted: true,
                threads: [parent, middle, waiting],
              }),
            }),
          );
          yield* Queue.offer(
            replies,
            Effect.succeed({ snapshotSequence: 8, threads: [child, middle, waiting] }),
          );
          yield* settle;
          const rows = registry.get(families.snapshotAtom(TARGET.environmentId))!.threads;
          expect(pendingSubagentRequestsByThread(rows).get(parent.id)).toBe("approval");
        }),
      ),
  );

  it.effect("bounds automatic retries and starts fresh for a changed gap or generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runtime, replies, readCount } = yield* makeFamilyRuntime(true);
        const shellState = Atom.make(AsyncResult.success(EMPTY_SHELL_STATE));
        const families = createThreadFamilyAtoms(runtime, () => shellState);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const parent = row("parent");
        const waiting = (parentId: string) => ({
          ...row("waiting", "Needs approval", parentId),
          activityRunStatus: "waiting" as const,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request"),
            kind: "command" as const,
            createdAt: DateTime.makeUnsafe(0),
          },
        });
        const updateShell = (
          generation: number,
          threads: ReadonlyArray<OrchestrationV2ThreadShell>,
        ) =>
          registry.set(
            shellState,
            AsyncResult.success({
              ...EMPTY_SHELL_STATE,
              generation,
              status: "live",
              snapshot: Option.some({
                schemaVersion: 1,
                snapshotSequence: 7,
                idleSubagentsOmitted: true,
                projects: [],
                threads,
                archivedThreads: [],
              }),
            }),
          );
        const merged = families.snapshotAtom(TARGET.environmentId);
        const family = families.familyAtom(TARGET.environmentId, parent.id);
        const settle = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true }).pipe(
          Effect.ignore,
        );
        const failed = Effect.fail(
          new OrchestrationV2GetShellSnapshotError({ message: "read failed" }),
        );
        const expectRetryAt = Effect.fnUntraced(function* (delay: number, reads: number) {
          yield* TestClock.adjust(delay - 1);
          expect(readCount()).toBe(reads);
          yield* TestClock.adjust(1);
          expect(readCount()).toBe(reads + 1);
          yield* settle;
        });
        registry.mount(merged);
        yield* Queue.offer(replies, failed);
        updateShell(1, [parent, waiting("middle")]);
        yield* settle;
        expect(readCount()).toBe(1);

        for (const [index, delay] of [1_000, 3_000, 10_000].entries()) {
          yield* Queue.offer(replies, failed);
          yield* expectRetryAt(delay, index + 1);
        }
        updateShell(1, [parent, waiting("middle"), row("unrelated")]);
        yield* TestClock.adjust("1 minute");
        expect(readCount()).toBe(4);

        const newMiddle = row("new-middle", "Idle subagent", "parent");
        const newChild = waiting(newMiddle.id);
        updateShell(1, [parent, newChild]);
        yield* Queue.offer(replies, failed);
        yield* expectRetryAt(1_000, 4);

        // The shell supplied the missing row before the second retry.
        updateShell(1, [parent, newChild, newMiddle]);
        yield* TestClock.adjust("10 seconds");
        expect(readCount()).toBe(5);

        // A reconnect with the same missing row gets its own initial read and retry budget.
        yield* Queue.offer(replies, failed);
        updateShell(2, [parent, newChild]);
        yield* settle;
        expect(readCount()).toBe(6);
        expect(
          pendingSubagentRequestsByThread(registry.get(merged)!.threads).get(parent.id),
        ).toBeUndefined();
        yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 7, threads: [newMiddle] }));
        yield* expectRetryAt(1_000, 6);
        expect(pendingSubagentRequestsByThread(registry.get(merged)!.threads).get(parent.id)).toBe(
          "approval",
        );
        yield* TestClock.adjust("1 minute");
        expect(readCount()).toBe(7);
      }),
    ),
  );

  it.effect("keeps the merged rows when an opened chat's family adds none", () =>
    Effect.gen(function* () {
      const { runtime, replies } = yield* makeFamilyRuntime(true);
      const parent = row("parent");
      const other = row("other", "Other chat", undefined, "other");
      const child = row("idle-child", "Idle child", "parent");
      const snapshot = {
        schemaVersion: 1,
        snapshotSequence: 10,
        idleSubagentsOmitted: true,
        projects: [],
        threads: [parent, other],
        archivedThreads: [],
      } as OrchestrationV2ShellSnapshot;
      const source = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
        AsyncResult.success({
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          snapshot: Option.some(snapshot),
        } satisfies EnvironmentShellState),
      );
      const families = createThreadFamilyAtoms(runtime, () => source);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );
      const merged = families.snapshotAtom(TARGET.environmentId);
      registry.mount(merged);
      const open = (threadId: ThreadId, threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
        Effect.gen(function* () {
          const release = families.mount(registry, TARGET.environmentId, threadId);
          yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 10, threads }));
          yield* AtomRegistry.getResult(
            registry,
            families.familyAtom(TARGET.environmentId, threadId),
            { suspendOnWaiting: true },
          );
          return release;
        });
      yield* open(parent.id, [parent, child]);
      const rows = registry.get(merged)?.threads;
      expect(rows?.map((thread) => thread.id)).toEqual([parent.id, other.id, child.id]);
      const closeOther = yield* open(other.id, [other]);
      expect(registry.get(merged)?.threads).toBe(rows);
      closeOther();
      expect(registry.get(merged)?.threads).toBe(rows);
    }),
  );

  it.effect.each([true, false])(
    "counts the day's idle subagents without their rows, from servers that can: %s",
    (canTellRuns) =>
      Effect.gen(function* () {
        const { runtime, replies, requests } = yield* makeFamilyRuntime(true, undefined, {
          shellAppOwnedSubagentOmission: true,
        });
        const now = Date.parse("2026-12-24T15:30:00.000Z");
        yield* TestClock.setTime(now);
        const at = (hour: number) => DateTime.makeUnsafe(now + hour * 3_600_000);
        const lead = row("lead", "Lead", undefined, "lead");
        const ran = (id: string, start: number, end: number) => ({
          ...v2ThreadShell,
          ...row(id, id, "lead", "lead"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          createdAt: at(start),
          updatedAt: at(end),
          latestRunId: RunId.make(`run:${id}`),
          latestRunRequestedAt: at(start),
          latestRunStartedAt: at(start),
          latestRunCompletedAt: at(end),
          latestUserMessageAt: at(start),
        });
        const subagents = [ran("one", -3, -1), ran("two", -20, -19), ran("woken", -5, -4)];
        const shell = (
          threads: ReadonlyArray<OrchestrationV2ThreadShell>,
          removedAt: ReadonlyMap<ThreadId, number> = new Map(),
        ) =>
          AsyncResult.success<EnvironmentShellState>({
            ...EMPTY_SHELL_STATE,
            status: "live",
            generation: 1,
            removedAt,
            snapshot: Option.some({
              schemaVersion: 1,
              snapshotSequence: 10,
              idleAppOwnedSubagentsOmitted: true,
              projects: [],
              threads,
              archivedThreads: [],
            } as OrchestrationV2ShellSnapshot),
          });
        const source = Atom.make(shell([lead]));
        const families = createThreadFamilyAtoms(runtime, () => source);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );
        const dayRuns = families.dayRunsAtom(TARGET.environmentId);
        const filled = yield* Queue.unbounded<void>();
        registry.subscribe(dayRuns, (runs) => {
          if (runs.length > 0) Queue.offerUnsafe(filled, undefined);
        });
        registry.get(dayRuns);
        yield* Queue.offer(
          replies,
          Effect.succeed(
            canTellRuns
              ? {
                  snapshotSequence: 10,
                  threads: [],
                  runs: subagents.map((subagent) => ({
                    id: subagent.id,
                    providerInstanceId: subagent.providerInstanceId,
                    startedAt: subagent.latestRunStartedAt,
                    completedAt: subagent.latestRunCompletedAt,
                  })),
                }
              : { snapshotSequence: 10, threads: subagents },
          ),
        );
        yield* Queue.take(filled);
        expect(requests).toEqual([{ all: true, ranSince: "2026-12-23T14:30:00.000Z" }]);
        const day = () => {
          const activity = buildDayActivity(registry.get(dayRuns), now, now - 23.5 * 3_600_000);
          return { ...activity, levels: activity.levels.join("") };
        };
        expect(day()).toEqual({
          // One twenty hours ago, one five hours ago and one three hours to one hour ago.
          levels: "000440000000000000444440",
          currentHour: 23,
          chats: 0,
          subagents: 3,
          working: 0,
          leadSource: "environment-family:codex",
        });
        const before = registry.get(dayRuns);

        // One wakes: its own row counts from now on. Another chat's change alters nothing.
        registry.set(source, shell([lead, subagents[2]!]));
        expect(registry.get(dayRuns).map((run) => run.id)).toEqual(["one", "two"]);
        const same = registry.get(dayRuns);
        registry.set(source, shell([{ ...lead, title: "Renamed" }, subagents[2]!]));
        expect(registry.get(dayRuns)).toBe(same);
        // One is deleted.
        registry.set(source, shell([lead, subagents[2]!], new Map([[ThreadId.make("two"), 12]])));
        expect(registry.get(dayRuns)).toEqual([before[0]]);
      }).pipe(Effect.scoped),
  );

  it.effect("opens a lead with its newest subagents and counts the older ones by id", () =>
    Effect.gen(function* () {
      const { runtime, replies, requests } = yield* makeFamilyRuntime(true);
      const lead = row("lead", "Lead", undefined, "lead");
      const newest = row("newest", "Newest", "lead", "lead");
      const older = row("older", "Older", "lead", "lead");
      const oldest = row("oldest", "Oldest", "lead", "lead");
      const shell = (
        threads: ReadonlyArray<OrchestrationV2ThreadShell>,
        removedAt: ReadonlyMap<ThreadId, number> = new Map(),
      ) =>
        AsyncResult.success<EnvironmentShellState>({
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          removedAt,
          snapshot: Option.some({
            schemaVersion: 1,
            snapshotSequence: 10,
            idleAppOwnedSubagentsOmitted: true,
            projects: [],
            threads,
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot),
        });
      const source = Atom.make(shell([lead]));
      const families = createThreadFamilyAtoms(runtime, () => source);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );
      const merged = families.snapshotAtom(TARGET.environmentId);
      const olderIds = families.olderFinishedIdsAtom(TARGET.environmentId, lead.id);
      registry.mount(merged);
      registry.mount(olderIds);
      const ids = () => registry.get(merged)?.threads.map(({ id }) => id);

      const release = families.mount(registry, TARGET.environmentId, lead.id, "newest");
      expect(registry.get(olderIds)).toEqual([]);
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 10,
          threads: [newest],
          olderFinishedIds: [older.id, oldest.id],
        }),
      );
      yield* AtomRegistry.getResult(
        registry,
        families.familyAtom(TARGET.environmentId, lead.id, "newest"),
        { suspendOnWaiting: true },
      );
      yield* Effect.yieldNow;
      expect(requests).toEqual([{ threadId: lead.id, newest: true }]);
      expect(ids()).toEqual([lead.id, newest.id]);
      expect(registry.get(olderIds)).toEqual([older.id, oldest.id]);

      // One deleted since is no longer counted.
      registry.set(source, shell([lead], new Map([[oldest.id, 11]])));
      expect(registry.get(olderIds)).toEqual([older.id]);

      // Asking for all of them is a read of its own, and the rows of both stay until released.
      const releaseAll = families.mount(registry, TARGET.environmentId, lead.id);
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 12, threads: [newest, older] }),
      );
      yield* AtomRegistry.getResult(registry, families.familyAtom(TARGET.environmentId, lead.id), {
        suspendOnWaiting: true,
      });
      yield* Effect.yieldNow;
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual({ threadId: lead.id });
      expect(new Set(ids())).toEqual(new Set([lead.id, newest.id, older.id]));
      releaseAll();
      expect(ids()).toEqual([lead.id, newest.id]);
      release();
      expect(ids()).toEqual([lead.id]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a lead's records of all its finished subagents, without their rows", () =>
    Effect.gen(function* () {
      const { runtime, replies, requests } = yield* makeFamilyRuntime(true);
      const lead = row("lead", "Lead", undefined, "lead");
      const shell = (removedAt: ReadonlyMap<ThreadId, number>) =>
        AsyncResult.success<EnvironmentShellState>({
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          removedAt,
          snapshot: Option.some({
            schemaVersion: 1,
            snapshotSequence: 10,
            idleAppOwnedSubagentsOmitted: true,
            projects: [],
            threads: [lead],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot),
        });
      const source = Atom.make(shell(new Map()));
      const families = createThreadFamilyAtoms(runtime, () => source);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );
      const finished = families.finishedSubagentsAtom(TARGET.environmentId, lead.id);
      registry.mount(finished);
      expect(registry.get(finished)).toEqual([]);
      const record = (child: string) =>
        ({ id: `task:${child}`, childThreadId: ThreadId.make(child) }) as OrchestrationV2Subagent;
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 10,
          threads: [],
          finishedSubagents: [record("here"), record("on tower")],
        }),
      );
      yield* AtomRegistry.getResult(
        registry,
        families.familyAtom(TARGET.environmentId, lead.id, "finished"),
        { suspendOnWaiting: true },
      );
      expect(requests).toEqual([{ threadId: lead.id, finished: true }]);
      expect(registry.get(finished)).toEqual([record("here"), record("on tower")]);
      registry.set(source, shell(new Map([[ThreadId.make("here"), 11]])));
      expect(registry.get(finished)).toEqual([record("on tower")]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([true, false])(
    "reads only the parents missing above a live child, from servers that can: %s",
    (single) =>
      Effect.scoped(
        Effect.gen(function* () {
          const lead = row("lead", "Lead", undefined, "lead");
          const outer = row("outer", "Finished", "lead", "lead");
          const middle = row("middle", "Finished", "outer", "lead");
          const asking = {
            ...row("asking", "Needs approval", "middle", "lead"),
            activityRunStatus: "waiting",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request"),
              kind: "command" as const,
              createdAt: DateTime.makeUnsafe(0),
            },
          } as OrchestrationV2ThreadShell;
          const { runtime, replies, shellReads, readCount } = yield* makeFamilyRuntime(
            true,
            single ? [lead, outer, middle, asking] : undefined,
          );
          const source = Atom.make(
            AsyncResult.success<EnvironmentShellState>({
              ...EMPTY_SHELL_STATE,
              generation: 1,
              status: "live",
              snapshot: Option.some({
                schemaVersion: 1,
                snapshotSequence: 7,
                idleSubagentsOmitted: true,
                projects: [],
                threads: [lead, asking],
                archivedThreads: [],
              }),
            }),
          );
          const families = createThreadFamilyAtoms(runtime, () => source, {
            readMissingParentsOnly: true,
          });
          const registry = yield* Effect.acquireRelease(
            Effect.sync(AtomRegistry.make),
            (registry) => Effect.sync(() => registry.dispose()),
          );
          const filled = yield* Queue.unbounded<ReadonlyArray<ThreadId>>();
          if (!single)
            yield* Queue.offer(
              replies,
              Effect.succeed({ snapshotSequence: 7, threads: [outer, middle] }),
            );
          registry.subscribe(
            families.snapshotAtom(TARGET.environmentId),
            (snapshot) => {
              if (snapshot && snapshot.threads.length > 2)
                Queue.offerUnsafe(
                  filled,
                  snapshot.threads.map(({ id }) => id),
                );
            },
            { immediate: true },
          );
          const ids = yield* Queue.take(filled);
          expect(new Set(ids)).toEqual(new Set(["lead", "asking", "middle", "outer"]));
          expect(
            pendingSubagentRequestsByThread(
              registry.get(families.snapshotAtom(TARGET.environmentId))!.threads,
            ).get(lead.id),
          ).toBe("approval");
          expect(shellReads).toEqual(single ? ["middle", "outer"] : ["middle"]);
          expect(readCount()).toBe(single ? 0 : 1);
        }),
      ),
  );

  it.effect(
    "skips re-fetching a settled family on incremental reconnect while applying omitted decorations",
    () =>
      Effect.gen(function* () {
        const { runtime, replies, supervisor, readCount } = yield* makeFamilyRuntime(true);
        const parent = row("parent");
        const oldChild = { ...row("idle-child", "Idle child", "parent"), boxName: "Old box" };
        const updatedChild = { ...oldChild, boxName: "New box" };
        const snapshot: OrchestrationV2ShellSnapshot = {
          schemaVersion: 1,
          snapshotSequence: 10,
          idleSubagentsOmitted: true,
          decorationCursor: { epoch: "e1", revision: 1 },
          projects: [],
          threads: [parent],
          archivedThreads: [],
        };
        const shell: EnvironmentShellState = {
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          snapshot: Option.some(snapshot),
        };
        const source = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
          AsyncResult.success(shell),
        );
        const families = createThreadFamilyAtoms(runtime, () => source);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );
        const merged = families.snapshotAtom(TARGET.environmentId);
        const family = families.familyAtom(TARGET.environmentId, parent.id);
        registry.mount(merged);
        families.mount(registry, TARGET.environmentId, parent.id);
        yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 10, threads: [oldChild] }));
        yield* AtomRegistry.getResult(registry, family, { suspendOnWaiting: true });
        expect(registry.get(merged)?.threads.at(-1)?.boxName).toBe("Old box");
        expect(readCount()).toBe(1);

        const liveState = yield* SubscriptionRef.get(supervisor.state);
        const liveSession = yield* SubscriptionRef.get(supervisor.session);
        yield* SubscriptionRef.set(supervisor.state, {
          ...liveState,
          phase: "connecting",
          stage: "opening",
        });
        yield* SubscriptionRef.set(supervisor.session, Option.none());
        yield* Effect.yieldNow;

        const decorated = mergeShellSnapshotProjects(
          snapshot,
          { ...snapshot, threads: [updatedChild] },
          { resolvedRepositoryIdentityRoots: [] },
        );
        expect(decorated.threads.map((thread) => thread.id)).toEqual([parent.id]);
        // Non-authoritative metadata clone preserves omitted decorations.
        const cursorUpdated = carryOmittedShellDecorations(decorated, {
          ...decorated,
          decorationCursor: { epoch: "e1", revision: 2 },
        });
        registry.set(
          source,
          AsyncResult.success({ ...shell, snapshot: Option.some(cursorUpdated) }),
        );

        yield* SubscriptionRef.set(supervisor.session, liveSession);
        yield* SubscriptionRef.set(supervisor.state, { ...liveState, generation: 2 });
        yield* Effect.yieldNow;
        yield* AtomRegistry.getResult(registry, family, { suspendOnWaiting: true });
        expect(registry.get(merged)?.threads.at(-1)?.boxName).toBe("New box");
        expect(registry.get(merged)?.threads.map((t) => t.id)).toEqual([parent.id, oldChild.id]);
        // Applied directly from the enrichment frame: no extra family RPC needed.
        expect(readCount()).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "updates a family anchored at an omitted child when a sibling is decorated, without flicker or duplicate RPCs",
    () =>
      Effect.gen(function* () {
        const { runtime, replies, supervisor, readCount } = yield* makeFamilyRuntime(true);
        const root = row("parent");
        const anchor = { ...row("omitted-a", "Anchor", "parent", "parent"), boxName: "Anchor" };
        const siblingBefore = {
          ...row("omitted-b", "Sibling", "parent", "parent"),
          boxName: "Before",
          longRunningWork: { monitorCount: 1, backgroundTaskCount: 0, runningSubagentCount: 0 },
        };
        const siblingAfter = {
          ...siblingBefore,
          boxName: "After",
          longRunningWork: { monitorCount: 2, backgroundTaskCount: 0, runningSubagentCount: 0 },
        };
        const snapshot: OrchestrationV2ShellSnapshot = {
          schemaVersion: 1,
          snapshotSequence: 10,
          idleSubagentsOmitted: true,
          decorationCursor: { epoch: "e1", revision: 1 },
          projects: [],
          threads: [root],
          archivedThreads: [],
        };
        const shell: EnvironmentShellState = {
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          snapshot: Option.some(snapshot),
        };
        const source = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
          AsyncResult.success(shell),
        );
        const families = createThreadFamilyAtoms(runtime, () => source);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );
        const merged = families.snapshotAtom(TARGET.environmentId);
        const family = families.familyAtom(TARGET.environmentId, anchor.id);
        registry.mount(merged);
        families.mount(registry, TARGET.environmentId, anchor.id);
        yield* Queue.offer(
          replies,
          Effect.succeed({ snapshotSequence: 10, threads: [anchor, siblingBefore] }),
        );
        const initial = yield* AtomRegistry.getResult(registry, family, { suspendOnWaiting: true });
        expect(initial.threads.at(-1)?.boxName).toBe("Before");
        expect(registry.get(merged)?.threads.map((t) => t.id)).toEqual([
          root.id,
          anchor.id,
          siblingBefore.id,
        ]);

        // Reconnect + enrichment patch for omitted sibling.
        const connected = yield* SubscriptionRef.get(supervisor.state);
        yield* SubscriptionRef.set(supervisor.state, {
          ...connected,
          phase: "connecting",
          stage: "opening",
        });
        yield* Effect.yieldNow;
        const decorated1 = mergeShellSnapshotProjects(
          snapshot,
          { ...snapshot, threads: [siblingAfter] },
          { resolvedRepositoryIdentityRoots: [] },
        );
        registry.set(source, AsyncResult.success({ ...shell, snapshot: Option.some(decorated1) }));
        // Visible rows are never dropped while decorated.
        expect(registry.get(merged)?.threads.map((t) => t.id)).toEqual([
          root.id,
          anchor.id,
          siblingBefore.id,
        ]);

        // Replaying the exact same monitor patch does not trigger another read or churn.
        const decorated2 = mergeShellSnapshotProjects(
          decorated1,
          { ...snapshot, threads: [siblingAfter] },
          { resolvedRepositoryIdentityRoots: [] },
        );
        registry.set(source, AsyncResult.success({ ...shell, snapshot: Option.some(decorated2) }));

        yield* SubscriptionRef.set(supervisor.state, { ...connected, generation: 2 });
        yield* Effect.yieldNow;
        const updated = yield* AtomRegistry.getResult(registry, family, { suspendOnWaiting: true });
        expect(updated.threads.at(-1)?.boxName).toBe("After");
        expect(updated.threads.at(-1)?.longRunningWork?.monitorCount).toBe(2);
        expect(readCount()).toBe(1);

        // An authoritative full snapshot resets omitted decorations and starts a new generation.
        const freshSnapshot = mergeShellSnapshotProjects(decorated2, {
          ...snapshot,
          snapshotSequence: 11,
        });
        const freshSibling = { ...siblingBefore, boxName: "FromServer" };
        yield* Queue.offer(
          replies,
          Effect.succeed({ snapshotSequence: 11, threads: [anchor, freshSibling] }),
        );
        registry.set(
          source,
          AsyncResult.success({ ...shell, generation: 2, snapshot: Option.some(freshSnapshot) }),
        );
        const refreshed = yield* AtomRegistry.getResult(registry, family, {
          suspendOnWaiting: true,
        });
        expect(refreshed.threads.at(-1)?.boxName).toBe("FromServer");
        expect(readCount()).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not overwrite a fresher family read with an older omitted decoration and isolates unrelated families",
    () =>
      Effect.gen(function* () {
        const { runtime, replies, readCount } = yield* makeFamilyRuntime(true);
        const rootA = row("root-a", "Root A", undefined, "root-a");
        const rootB = row("root-b", "Root B", undefined, "root-b");
        const childA = { ...row("child-a", "Child A", "root-a", "root-a"), boxName: "A1" };
        const childBStale = { ...row("child-b", "Child B", "root-b", "root-b"), boxName: "StaleB" };
        const childBFresh = { ...row("child-b", "Child B", "root-b", "root-b"), boxName: "FreshB" };
        const baseSnapshot: OrchestrationV2ShellSnapshot = {
          schemaVersion: 1,
          snapshotSequence: 10,
          idleSubagentsOmitted: true,
          decorationCursor: { epoch: "e1", revision: 1 },
          projects: [],
          threads: [rootA, rootB],
          archivedThreads: [],
        };
        // Pre-existing omitted decoration for childB before family B is ever fetched.
        const decoratedBeforeFetch = mergeShellSnapshotProjects(
          baseSnapshot,
          { ...baseSnapshot, threads: [childBStale] },
          { resolvedRepositoryIdentityRoots: [] },
        );
        const shell: EnvironmentShellState = {
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          snapshot: Option.some(decoratedBeforeFetch),
        };
        const source = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
          AsyncResult.success(shell),
        );
        const families = createThreadFamilyAtoms(runtime, () => source);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );
        const familyA = families.familyAtom(TARGET.environmentId, rootA.id);
        const familyB = families.familyAtom(TARGET.environmentId, rootB.id);
        registry.mount(familyA);
        registry.mount(familyB);

        yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 10, threads: [childA] }));
        yield* Queue.offer(
          replies,
          Effect.succeed({ snapshotSequence: 10, threads: [childBFresh] }),
        );
        const resA = yield* AtomRegistry.getResult(registry, familyA, { suspendOnWaiting: true });
        const resB = yield* AtomRegistry.getResult(registry, familyB, { suspendOnWaiting: true });
        expect(resA.threads[0]?.boxName).toBe("A1");
        // Older omitted decoration from before family B's read must not overwrite FreshB.
        expect(resB.threads[0]?.boxName).toBe("FreshB");
        expect(readCount()).toBe(2);

        // New decoration on childB leaves familyA's result untouched and causes zero extra RPCs.
        const childBNewer = { ...childBFresh, boxName: "NewerB" };
        const afterNewer = mergeShellSnapshotProjects(
          decoratedBeforeFetch,
          { ...baseSnapshot, threads: [childBNewer] },
          { resolvedRepositoryIdentityRoots: [] },
        );
        const prevAResult = registry.get(familyA);
        registry.set(source, AsyncResult.success({ ...shell, snapshot: Option.some(afterNewer) }));
        expect(registry.get(familyA)).toBe(prevAResult);
        expect(
          Option.getOrNull(AsyncResult.value(registry.get(familyB)))?.threads[0]?.boxName,
        ).toBe("NewerB");
        expect(readCount()).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves the decoration sequence across unrelated removals so later omitted patches apply",
    () =>
      Effect.gen(function* () {
        const { runtime, replies, supervisor, readCount } = yield* makeFamilyRuntime(true);
        const root = row("parent");
        const child = { ...row("idle-child", "Child", "parent"), boxName: "Before" };
        const other = {
          ...row("unrelated-child", "Other", "other-root", "other-root"),
          boxName: "Other",
        };
        const base: OrchestrationV2ShellSnapshot = {
          schemaVersion: 1,
          snapshotSequence: 10,
          idleSubagentsOmitted: true,
          decorationCursor: { epoch: "e1", revision: 1 },
          projects: [],
          threads: [root],
          archivedThreads: [],
        };
        const decorate = (
          snapshot: OrchestrationV2ShellSnapshot,
          changed: OrchestrationV2ThreadShell,
        ) =>
          mergeShellSnapshotProjects(
            snapshot,
            { ...snapshot, threads: [changed] },
            { resolvedRepositoryIdentityRoots: [] },
          );
        const snapshot = decorate(base, other);
        const shell = { ...EMPTY_SHELL_STATE, generation: 1, snapshot: Option.some(snapshot) };
        const source = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
          AsyncResult.success(shell),
        );
        const families = createThreadFamilyAtoms(runtime, () => source);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (r) =>
          Effect.sync(() => r.dispose()),
        );
        const family = families.familyAtom(TARGET.environmentId, root.id);
        registry.mount(family);
        const result = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true });
        yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 10, threads: [child] }));
        expect((yield* result).threads[0]?.boxName).toBe("Before");

        const connected = yield* SubscriptionRef.get(supervisor.state);
        const session = yield* SubscriptionRef.get(supervisor.session);
        yield* SubscriptionRef.set(supervisor.state, {
          ...connected,
          phase: "connecting",
          stage: "opening",
        });
        yield* SubscriptionRef.set(supervisor.session, Option.none());
        yield* Effect.yieldNow;

        // Replay removes the only decorated omitted row, then patches a different omitted row.
        const removed = applyShellStreamEvents(snapshot, [
          { kind: "thread.removed", threadId: other.id, sequence: 11, location: "active" },
        ]);
        const renamed = { ...child, boxName: "After" };
        registry.set(
          source,
          AsyncResult.success({ ...shell, snapshot: Option.some(decorate(removed, renamed)) }),
        );
        yield* SubscriptionRef.set(supervisor.session, session);
        yield* SubscriptionRef.set(supervisor.state, { ...connected, generation: 2 });
        yield* Effect.yieldNow;
        expect((yield* result).threads[0]?.boxName).toBe("After");
        expect(readCount()).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "revalidates a mounted family on incremental reconnect against a server without decorationCursor",
    () =>
      Effect.gen(function* () {
        const { runtime, replies, supervisor, readCount } = yield* makeFamilyRuntime(true);
        const parent = row("parent");
        const child = { ...row("idle-child", "Child", "parent"), boxName: "Before" };
        const snapshot: OrchestrationV2ShellSnapshot = {
          schemaVersion: 1,
          snapshotSequence: 10,
          idleSubagentsOmitted: true,
          projects: [],
          threads: [parent],
          archivedThreads: [],
        };
        const source = Atom.make(
          AsyncResult.success({
            ...EMPTY_SHELL_STATE,
            generation: 1,
            snapshot: Option.some(snapshot),
          }),
        );
        const families = createThreadFamilyAtoms(runtime, () => source);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (r) =>
          Effect.sync(() => r.dispose()),
        );
        const family = families.familyAtom(TARGET.environmentId, parent.id);
        registry.mount(family);
        const result = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true });
        yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 10, threads: [child] }));
        expect((yield* result).threads[0]?.boxName).toBe("Before");

        const connected = yield* SubscriptionRef.get(supervisor.state);
        const session = yield* SubscriptionRef.get(supervisor.session);
        yield* SubscriptionRef.set(supervisor.state, {
          ...connected,
          phase: "connecting",
          stage: "opening",
        });
        yield* SubscriptionRef.set(supervisor.session, Option.none());
        yield* Effect.yieldNow;
        // A server predating the decoration journal omits decorationCursor and emits no patch.
        yield* Queue.offer(
          replies,
          Effect.succeed({
            snapshotSequence: 10,
            threads: [{ ...child, boxName: "After" }],
          }),
        );
        yield* SubscriptionRef.set(supervisor.session, session);
        yield* SubscriptionRef.set(supervisor.state, { ...connected, generation: 2 });
        yield* Effect.yieldNow;
        expect((yield* result).threads[0]?.boxName).toBe("After");
        expect(readCount()).toBe(2);
      }).pipe(Effect.scoped),
  );
});
