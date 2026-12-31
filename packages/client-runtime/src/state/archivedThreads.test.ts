import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { v2ThreadShell, v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentConnectionPresentation } from "../connection/presentation.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  archiveLoadNotice,
  createArchiveChangesAtomFamily,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
  parseArchivedThreadsEnvironmentKey,
  restoreArchivedThreads,
} from "./archivedThreads.ts";
import { createOrchestrationEnvironmentAtoms } from "./orchestration.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";

it("keeps archived chats across reconnects but accepts an emptied archive or an older server", () => {
  const held = { ...v2ShellSnapshot, threadsDigest: "first" };
  const current = { ...held, snapshotSequence: 10, projects: [], threads: [] };
  const restored = restoreArchivedThreads(held, current);
  expect(restored.threads).toBe(held.threads);
  expect(restored.snapshotSequence).toBe(10);
  expect(restored.projects).toEqual([]);
  expect(restoreArchivedThreads(restored, { ...current, threadsDigest: "empty" }).threads).toEqual(
    [],
  );
  const legacy = { ...v2ShellSnapshot, threads: [] };
  expect(restoreArchivedThreads(v2ShellSnapshot, legacy)).toBe(legacy);
  expect(restoreArchivedThreads(restored, legacy)).toBe(legacy);
});

it.effect(
  "shows every archived chat after each new read, over failures, edits and older servers",
  () =>
    Effect.gen(function* () {
      type Answer = OrchestrationV2ArchivedShellSnapshot | "failed";
      const known: Array<string | null | undefined> = [];
      // Answers as a computer does: the rows only when the client does not hold them already.
      const computer = Effect.fnUntraced(function* (id: string) {
        const environmentId = EnvironmentId.make(id);
        const held: { answer: Answer; open: boolean } = { answer: "failed", open: false };
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: (input: {
            readonly knownThreadsDigest?: string | null;
          }) =>
            Effect.suspend(() => {
              known.push(input.knownThreadsDigest);
              const { answer } = held;
              if (answer === "failed") return Effect.die("The archive could not be read.");
              return Effect.succeed(
                answer.threadsDigest !== undefined &&
                  answer.threadsDigest === input.knownThreadsDigest
                  ? { ...answer, threads: [] }
                  : answer,
              );
            }),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId,
            label: id,
            httpBaseUrl: "https://computer.example.test",
            wsBaseUrl: "wss://computer.example.test",
          }),
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
          }),
          session: yield* SubscriptionRef.make(
            Option.some({ client, closed: Effect.never } as unknown as RpcSession),
          ),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        return { environmentId, held, supervisor };
      });
      const desk = yield* computer("desk");
      const attic = yield* computer("attic");
      const supervisorOf = (id: EnvironmentId) =>
        (id === desk.environmentId ? desk : attic).supervisor;
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (id, effect) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorOf(id),
          ),
        followStream: (id, stream) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorOf(id),
          ),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const atoms = createOrchestrationEnvironmentAtoms(
        Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("The archive never comes over HTTP.")),
            ),
          ),
        ),
      );
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() => AtomRegistry.make()),
        (created) => Effect.sync(() => created.dispose()),
      );
      const read = Effect.fnUntraced(function* (from: typeof desk, answer: Answer) {
        from.held.answer = answer;
        const atom = atoms.archivedShellSnapshot({ environmentId: from.environmentId, input: {} });
        if (from.held.open) registry.refresh(atom);
        else registry.mount(atom);
        from.held.open = true;
        yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(Effect.exit);
        const shown = Option.getOrNull(AsyncResult.value(registry.get(atom)));
        return shown?.threads.map((thread) => thread.title);
      });
      const archive = (threadsDigest: string | undefined, ...titles: string[]) => ({
        schemaVersion: 1,
        snapshotSequence: known.length + 1,
        projects: [],
        ...(threadsDigest === undefined ? {} : { threadsDigest }),
        threads: titles.map((title) => ({ ...v2ThreadShell, id: ThreadId.make(title), title })),
      });

      expect(yield* read(desk, archive("one", "Plans", "Taxes"))).toEqual(["Plans", "Taxes"]);
      expect(yield* read(desk, archive("one", "Plans", "Taxes"))).toEqual(["Plans", "Taxes"]);
      expect(yield* read(desk, "failed")).toEqual(["Plans", "Taxes"]);
      expect(yield* read(desk, archive("one", "Plans", "Taxes"))).toEqual(["Plans", "Taxes"]);
      expect(yield* read(desk, archive("two", "Plans, renamed"))).toEqual(["Plans, renamed"]);
      // Another computer starts without rows, whatever the first one holds.
      expect(yield* read(attic, archive("two", "Boxes"))).toEqual(["Boxes"]);
      // An older server knows no digest, and neither does the read after it.
      expect(yield* read(desk, archive(undefined, "Plans, renamed"))).toEqual(["Plans, renamed"]);
      expect(yield* read(desk, archive("two", "Plans, renamed"))).toEqual(["Plans, renamed"]);
      expect(yield* read(desk, archive("none"))).toEqual([]);
      expect(known).toEqual([null, "one", "one", "one", "one", null, "two", null, "two"]);
    }).pipe(Effect.scoped),
);

it("round-trips environment keys in sorted order", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const key = makeArchivedThreadsEnvironmentKey([envB, envA]);

  expect(parseArchivedThreadsEnvironmentKey(key)).toEqual([envA, envB]);
});

it("does not expose an archived snapshot failure message", () => {
  const environmentId = EnvironmentId.make("env-sensitive");
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.failure<OrchestrationV2ArchivedShellSnapshot, Error>(
          Cause.fail(new Error("credential=secret-value")),
        ),
      ),
    labelPrefix: "test:archived-thread-snapshots",
  });
  const registry = AtomRegistry.make();

  expect(registry.get(snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])))).toEqual({
    snapshots: [],
    error: "Could not load archived threads.",
    failedEnvironmentIds: [environmentId],
    isLoading: false,
  });

  registry.dispose();
});

it("stops waiting for a computer that keeps failing to connect", () => {
  const environmentId = EnvironmentId.make("archive-env");
  const connection = Atom.make<{ connection: EnvironmentConnectionPresentation }>({
    connection: { phase: "connecting", error: null, traceId: null },
  });
  const view = createArchivedThreadSnapshotsAtomFamily<Error>({
    // A query waits for as long as its computer is being tried.
    getSnapshotAtom: () =>
      Atom.make(AsyncResult.initial<OrchestrationV2ArchivedShellSnapshot, Error>(true)),
    getPresentationAtom: () => connection,
    labelPrefix: "test:out-of-reach",
  })(makeArchivedThreadsEnvironmentKey([environmentId]));
  const registry = AtomRegistry.make();
  registry.mount(view);
  expect(registry.get(view)).toMatchObject({ isLoading: true, failedEnvironmentIds: [] });
  registry.set(connection, {
    connection: { phase: "reconnecting", error: "No route answered.", traceId: null },
  });
  expect(registry.get(view)).toMatchObject({
    isLoading: false,
    failedEnvironmentIds: [environmentId],
  });
  registry.set(connection, { connection: { phase: "connected", error: null, traceId: null } });
  expect(registry.get(view)).toMatchObject({ isLoading: true, failedEnvironmentIds: [] });
  registry.dispose();
});

it("keeps helpers out of web and phone archived chat snapshots", () => {
  const environmentId = EnvironmentId.make("archive-env");
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.success({
          schemaVersion: 1,
          snapshotSequence: 0,
          projects: v2ShellSnapshot.projects,
          threads: [v2ThreadShell, { ...v2ThreadShell, id: ThreadId.make("models:saved") }],
        }),
      ),
    labelPrefix: "test:helpers",
  });
  const registry = AtomRegistry.make();
  const result = registry.get(snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])));
  expect(result.snapshots[0]?.snapshot.threads.map((thread) => thread.id)).toEqual([
    v2ThreadShell.id,
  ]);
  registry.dispose();
});

describe("an archive list open while another device changes it", () => {
  const environmentId = EnvironmentId.make("archive-env");
  const archivedId = ThreadId.make("thread-archived");
  const archivedChat = { ...v2ThreadShell, id: archivedId };
  const shellAt = (
    snapshotSequence: number,
    threads: typeof v2ShellSnapshot.threads,
    removedAt: EnvironmentShellState["removedAt"] = EMPTY_SHELL_STATE.removedAt,
  ): EnvironmentShellState => ({
    ...EMPTY_SHELL_STATE,
    status: "live",
    snapshot: Option.some({ ...v2ShellSnapshot, snapshotSequence, threads }),
    removedAt,
  });
  const archiveAt = (snapshotSequence: number, threads: typeof v2ShellSnapshot.threads) =>
    AsyncResult.success<OrchestrationV2ArchivedShellSnapshot, Error>({
      schemaVersion: 1,
      snapshotSequence,
      projects: v2ShellSnapshot.projects,
      threads,
    });
  const makeView = (archive: ReturnType<typeof archiveAt>, initial: EnvironmentShellState) => {
    const shell = Atom.make(initial).pipe(Atom.keepAlive);
    const view = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: () => Atom.make(archive),
      getShellStateAtom: () => shell,
      labelPrefix: "test:follow",
    })(makeArchivedThreadsEnvironmentKey([environmentId]));
    const registry = AtomRegistry.make();
    registry.mount(view);
    const ids = () => registry.get(view).snapshots[0]?.snapshot.threads.map((thread) => thread.id);
    return { shell, view, registry, ids };
  };

  it("drops a chat that was brought back elsewhere", () => {
    const { shell, registry, ids } = makeView(archiveAt(10, [archivedChat]), shellAt(10, []));
    expect(ids()).toEqual([archivedId]);
    registry.set(shell, shellAt(11, [archivedChat]));
    expect(ids()).toEqual([]);
    registry.dispose();
  });

  it("keeps a chat that a chat list from before the archive read still shows", () => {
    const { registry, ids } = makeView(archiveAt(10, [archivedChat]), shellAt(9, [archivedChat]));
    expect(ids()).toEqual([archivedId]);
    registry.dispose();
  });

  it("does not redraw for list changes that leave the archive alone", () => {
    const { shell, view, registry } = makeView(archiveAt(10, [archivedChat]), shellAt(10, []));
    const before = registry.get(view);
    registry.set(shell, shellAt(12, [v2ThreadShell]));
    expect(registry.get(view)).toBe(before);
    registry.dispose();
  });

  it("changes its re-read signal only when a chat leaves the list", () => {
    const shell = Atom.make(shellAt(10, [v2ThreadShell])).pipe(Atom.keepAlive);
    const signal = createArchiveChangesAtomFamily(() => shell)(environmentId);
    const registry = AtomRegistry.make();
    registry.mount(signal);
    const before = registry.get(signal);
    registry.set(shell, shellAt(11, [{ ...v2ThreadShell, title: "Renamed" }]));
    expect(registry.get(signal)).toBe(before);
    registry.set(shell, shellAt(12, [], new Map([[v2ThreadShell.id, 12]])));
    expect(registry.get(signal)).not.toBe(before);
    registry.dispose();
  });
});

describe("archiveLoadNotice", () => {
  const mac = EnvironmentId.make("environment-mac");
  const box = EnvironmentId.make("environment-box");
  const third = EnvironmentId.make("environment-third");
  const labels = { [mac]: "MacBook", [box]: "Workstation", [third]: "Server" };

  it("says nothing when every archive loaded", () => {
    expect(
      archiveLoadNotice({
        failedEnvironmentIds: [],
        connectedEnvironmentIds: new Set([mac]),
        labels,
      }),
    ).toEqual({ offline: null, error: null });
  });

  it("gives a computer that is not connected a quiet line, not an error", () => {
    expect(
      archiveLoadNotice({
        failedEnvironmentIds: [box],
        connectedEnvironmentIds: new Set([mac]),
        labels,
      }),
    ).toEqual({
      offline: "Workstation isn't connected. Its archived chats show when it is.",
      error: null,
    });
  });

  it("keeps the error for a connected computer and names several that are away", () => {
    expect(
      archiveLoadNotice({
        failedEnvironmentIds: [mac, box, third],
        connectedEnvironmentIds: new Set([mac]),
        labels,
      }),
    ).toEqual({
      offline: "Workstation and Server aren't connected. Their archived chats show when they are.",
      error: "Could not load archived chats from MacBook.",
    });
  });
});
