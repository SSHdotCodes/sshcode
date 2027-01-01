import type {
  EnvironmentId,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";
import {
  attachShellThreadsDelta,
  threadArrayIndexMap,
  type ShellThreadReplacement,
} from "./shellReducer.ts";

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  sequence?: number;
}

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const pending = get(pendingAtom(environmentId));
      if (snapshot === null || pending.length === 0) return snapshot;
      const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
      for (const update of pending) {
        if (update.sequence !== undefined && update.sequence <= snapshot.snapshotSequence) continue;
        const updates = byThread.get(update.threadId) ?? [];
        updates.push(update);
        byThread.set(update.threadId, updates);
      }
      if (byThread.size === 0) return snapshot;
      const indices = threadArrayIndexMap(snapshot.threads);
      const replacements: ShellThreadReplacement[] = [];
      for (const [id, updates] of byThread) {
        const index = indices.get(id);
        if (index === undefined) continue;
        const previous = snapshot.threads[index]!;
        const next = updates.reduce((row, update) => update.apply(row), previous);
        if (next !== previous) replacements.push({ index, previous, next });
      }
      if (replacements.length === 0) return snapshot;
      const threads = snapshot.threads.slice();
      for (const { index, next } of replacements) threads[index] = next;
      attachShellThreadsDelta(snapshot.threads, threads, replacements);
      return { ...snapshot, threads };
    }),
  );

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      OrchestrationV2DispatchCommandResult,
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): typeof command {
    return {
      label: command.label,
      run: async (registry, target) => {
        const now = DateTime.nowUnsafe();
        const pending = pendingAtom(target.environmentId);
        const source = sourceSnapshotAtom(target.environmentId);
        // One chat's answer applies every waiting update again. The rows of the others stay the
        // same objects, so nothing that shows them is drawn again.
        let held:
          | {
              readonly from: OrchestrationV2ThreadShell;
              readonly accepted: boolean;
              readonly row: OrchestrationV2ThreadShell;
            }
          | undefined;
        const update: PendingThreadUpdate = {
          threadId: target.input.threadId,
          apply: (from) => {
            const accepted = update.sequence !== undefined;
            if (held?.from !== from || held.accepted !== accepted)
              held = { from, accepted, row: apply(from, target.input, now, accepted) };
            return held.row;
          },
        };
        const remove = () =>
          registry.update(pending, (current) => current.filter((item) => item !== update));
        registry.update(pending, (current) => [...current, update]);
        let confirmed = false;
        try {
          const result = await command.run(registry, target);
          if (result._tag === "Success") {
            update.sequence = result.value.sequence;
            const reconcile = (snapshot: OrchestrationV2ShellSnapshot | null) => {
              if (snapshot === null || snapshot.snapshotSequence >= result.value.sequence) {
                remove();
                unsubscribe();
              }
            };
            const unsubscribe = registry.subscribe(source, reconcile);
            const snapshot = registry.get(source);
            // Only actions withheld until acceptance need to appear now. A change
            // already on screen stays in place until the list catches up.
            if (
              snapshot &&
              snapshot.snapshotSequence < result.value.sequence &&
              held &&
              held.from === held.row
            ) {
              registry.update(pending, (current) => [...current]);
            }
            reconcile(snapshot);
            confirmed = true;
          }
          return result;
        } finally {
          if (!confirmed) remove();
        }
      },
    };
  }

  return { snapshotAtom, wrap };
}
