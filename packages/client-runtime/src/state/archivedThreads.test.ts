import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { v2ThreadShell, v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  archiveLoadNotice,
  createArchiveChangesAtomFamily,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
  parseArchivedThreadsEnvironmentKey,
} from "./archivedThreads.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";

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
