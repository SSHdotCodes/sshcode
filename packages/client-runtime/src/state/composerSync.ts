import {
  MAX_SYNCED_DRAFT_LENGTH,
  ThreadId,
  ComposerDraftTarget,
  NewComposerDraft,
  composerSyncKey,
  WS_METHODS,
  type DraftFrame,
  type EnvironmentId,
  type WriteDraft,
} from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "./runtime.ts";

type Drafts = ReadonlyMap<string, string>;
// null protects the entire draft when its attachments or inline contexts exist only here.
type Local = ReadonlyMap<string, string | null>;
type Conflict = { other: string; choose: (which: "mine" | "other") => void };
const conflictsAtom = Atom.make<ReadonlyMap<string, Conflict>>(new Map()).pipe(Atom.keepAlive);
export const draftConflictAtom = Atom.family((key: string) =>
  conflictsAtom.pipe(Atom.map((conflicts) => conflicts.get(key) ?? null)),
);

const parseTarget = Schema.decodeUnknownSync(Schema.fromJsonString(ComposerDraftTarget));
const isNewComposerDraft = Schema.is(NewComposerDraft);
export function syncableDrafts<T>(
  environmentId: EnvironmentId,
  drafts: Readonly<Record<string, T>>,
  read: (draft: T) => string | null,
  projectDraft?: (key: string, draft: T) => NewComposerDraft | undefined,
): Local {
  const result = new Map<string, string | null>();
  const prefix = environmentId + ":";
  for (const [key, draft] of Object.entries(drafts)) {
    if (key.includes("~queued-edit~")) continue;
    const id = key.startsWith(prefix) ? key.slice(prefix.length) : "";
    const target = id ? ThreadId.make(id) : projectDraft?.(key, draft);
    if (!target || (typeof target !== "string" && !isNewComposerDraft(target))) continue;
    const text = read(draft);
    if (text === "") continue;
    result.set(
      composerSyncKey(target),
      text !== null &&
        (text.length > MAX_SYNCED_DRAFT_LENGTH ||
          text.includes("t3-context://") ||
          text.includes("\uFFFC"))
        ? null
        : text,
    );
  }
  return result;
}

export function applyDraftFrame(current: Drafts, frame: DraftFrame): Drafts {
  if (frame.type === "snapshot")
    return new Map(frame.drafts.map((d) => [composerSyncKey(d.target), d.text]));
  const next = new Map(current);
  if (frame.draft.text) next.set(composerSyncKey(frame.draft.target), frame.draft.text);
  else next.delete(composerSyncKey(frame.draft.target));
  return next;
}

interface LocalStore {
  read: () => Local;
  apply: (target: ComposerDraftTarget, text: string) => void;
  conflictKey: (target: ComposerDraftTarget) => string;
  watch: (onChange: () => void) => () => void;
  readReceipts: (key: string) => string | null;
  writeReceipts: (key: string, data: string) => void;
}

interface SyncPort extends LocalStore {
  environmentId: EnvironmentId;
  push: (input: WriteDraft) => Promise<boolean | null>;
  conflict: (id: string, value: Conflict | null) => void;
}

// Keep only the fingerprint of the last common text, never another copy of the prompt.
// An explicit delete survives an offline restart. Missing local storage is not a delete.
type Receipt = { base: string; cleared: boolean };
function loadReceipts(port: SyncPort, key: string) {
  const result = new Map<string, Receipt>();
  try {
    const parsed: unknown = JSON.parse(port.readReceipts(key) ?? "{}");
    if (parsed && typeof parsed === "object") {
      for (const [id, value] of Object.entries(parsed)) {
        if (
          id &&
          value &&
          typeof value.base === "string" &&
          /^(?:[a-f0-9]{64})?$/.test(value.base)
        ) {
          if (composerSyncKey(parseTarget(id)) === id)
            result.set(id, { base: value.base, cleared: value.cleared === true });
        }
      }
    }
  } catch {
    /* Without receipts, differing local and remote drafts require a choice. */
  }
  return result;
}

export function startDraftSync(port: SyncPort) {
  const key = "sshcode:draft-receipts:v1:" + port.environmentId;
  const receipts = loadReceipts(port, key);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const sending = new Map<string, WriteDraft>();
  const retry = new Map<string, number>();
  const conflicts = new Map<string, Conflict>();
  let local = port.read();
  let remote: Drafts | null = null;
  let stopped = false;
  const record = (id: string, base: string, cleared = false) => {
    const old = receipts.get(id);
    if ((old?.base ?? "") === base && (old?.cleared ?? false) === cleared) return;
    if (base || cleared) receipts.set(id, { base, cleared });
    else receipts.delete(id);
    try {
      port.writeReceipts(key, JSON.stringify(Object.fromEntries(receipts)));
    } catch {
      /* Local composer persistence and the in-memory comparison still work. */
    }
  };
  function cancel(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }
  function dismiss(id: string) {
    if (conflicts.delete(id)) port.conflict(id, null);
  }
  function adopt(id: string, text: string) {
    dismiss(id);
    cancel(id);
    record(id, draftFingerprint(text));
    // Set the comparison point first. Synchronous store observers must not
    // transform a received change into a new local edit or an echoed clear.
    const next = new Map(local);
    if (text) next.set(id, text);
    else next.delete(id);
    local = next;
    port.apply(parseTarget(id), text);
    // An adapter can decline an import (for example, a project draft that was
    // moved on this computer). Never mistake that refusal for a local delete.
    if (local === next) local = port.read();
  }
  function schedule(id: string, delay: number) {
    cancel(id);
    timers.set(
      id,
      // @effect-diagnostics-next-line globalTimers:off - Event-driven debounce shared by the DOM and React Native, outside Effect.
      setTimeout(() => {
        timers.delete(id);
        reconcile(id, true);
      }, delay),
    );
  }
  function conflict(id: string, other: string) {
    cancel(id);
    if (conflicts.get(id)?.other === other) return;
    const choice: Conflict = {
      other,
      choose: (which) => {
        if (stopped || conflicts.get(id) !== choice || (remote?.get(id) ?? "") !== other) return;
        if (which === "other") adopt(id, other);
        else {
          dismiss(id);
          record(id, draftFingerprint(other));
          reconcile(id, true);
        }
      },
    };
    conflicts.set(id, choice);
    port.conflict(id, choice);
  }

  function submit(request: WriteDraft) {
    const { target, base, text } = request;
    const id = composerSyncKey(target);
    sending.set(id, request);
    void port
      .push(request)
      .catch(() => null)
      .then((accepted) => {
        if (stopped || sending.get(id) !== request) return;
        sending.delete(id);
        if (accepted === null) {
          const delay = Math.min((retry.get(id) ?? 750) * 2, 30000);
          retry.set(id, delay);
          schedule(id, delay);
          return;
        }
        retry.delete(id);
        // The subscription can beat the reply. Never move it back after a
        // different device has already written a newer revision.
        if (accepted && remote && draftFingerprint(remote.get(id) ?? "") === base) {
          const next = new Map(remote);
          if (text) next.set(id, text);
          else next.delete(id);
          remote = next;
          record(id, draftFingerprint(text), !!text && !local.has(id));
        }
        if (!accepted && draftFingerprint(remote?.get(id) ?? "") === base) {
          // The winning update is on its way over the subscription.
          schedule(id, 1500);
        } else reconcile(id);
      });
  }

  function reconcile(id: string, flush = false) {
    if (stopped || !remote) return;
    const mine = local.get(id);
    if (mine === null) {
      cancel(id);
      dismiss(id);
      return;
    }
    const text = mine ?? "";
    const other = remote.get(id) ?? "";
    const inFlight = sending.get(id);
    if (inFlight) {
      if (other !== inFlight.text) return;
      sending.delete(id);
      record(id, draftFingerprint(other), !!other && !text);
    }
    const saved = receipts.get(id);
    const base = saved?.base ?? "";
    if (text === other) {
      dismiss(id);
      cancel(id);
      record(id, draftFingerprint(text));
      return;
    }
    if ((!text && !saved?.cleared) || (text && draftFingerprint(text) === base)) {
      adopt(id, other);
      return;
    }
    if (draftFingerprint(other) !== base) {
      // Clearing yesterday's draft must not delete newer writing on another device.
      if (!text) adopt(id, other);
      else conflict(id, other);
      return;
    }
    dismiss(id);
    if (!flush && text) {
      schedule(id, 360);
      return;
    }
    cancel(id);
    submit({ target: parseTarget(id), base, text });
  }

  const unwatch = port.watch(() => {
    const before = local;
    local = port.read();
    for (const id of new Set([...before.keys(), ...local.keys()])) {
      if (before.get(id) === local.get(id)) continue;
      const text = local.get(id);
      if (text === undefined && before.has(id)) record(id, receipts.get(id)?.base ?? "", true);
      else if (receipts.get(id)?.cleared) record(id, receipts.get(id)?.base ?? "");
      if (text && !conflicts.has(id)) schedule(id, 360);
      else reconcile(id);
    }
  });
  return {
    receive(next: Drafts) {
      if (stopped) return;
      const prior = remote;
      remote = next;
      const ids = new Set([...(prior ?? local).keys(), ...next.keys(), ...receipts.keys()]);
      for (const id of ids) {
        if (!prior || prior.get(id) !== next.get(id) || sending.has(id) || retry.has(id))
          reconcile(id);
      }
    },
    flush() {
      for (const id of timers.keys()) {
        cancel(id);
        reconcile(id, true);
      }
    },
    stop() {
      stopped = true;
      unwatch();
      for (const id of timers.keys()) cancel(id);
      for (const id of conflicts.keys()) dismiss(id);
    },
  };
}

export function createComposerSyncAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const state = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "composer drafts",
    tag: WS_METHODS.draftsSubscribe,
    idleTtlMs: 0,
    resubscribeOnWakeup: true,
    transform: (stream) =>
      stream.pipe(
        Stream.mapAccum(
          (): Drafts => new Map(),
          (current, frame) => {
            const next = applyDraftFrame(current, frame);
            return [next, [next]] as const;
          },
        ),
      ),
  });
  const write = createEnvironmentRpcCommand(runtime, {
    label: "sync composer draft",
    tag: WS_METHODS.draftsWrite,
    concurrency: {
      mode: "serial",
      key: ({ environmentId, input }) => environmentId + ":" + composerSyncKey(input.target),
    },
  });
  return {
    permissionAtom: write.permissionAtom,
    connect(registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId, store: LocalStore) {
      const sync = startDraftSync({
        ...store,
        environmentId,
        push: async (input) => {
          const r = await runAtomCommand(
            registry,
            write,
            { environmentId, input },
            { reportFailure: false, reportDefect: false },
          );
          return r._tag === "Success" ? r.value : null;
        },
        conflict: (id, value) => {
          const key = store.conflictKey(parseTarget(id));
          const next = new Map(registry.get(conflictsAtom));
          if (value) next.set(key, value);
          else next.delete(key);
          registry.set(conflictsAtom, next);
        },
      });
      const unsubscribe = registry.subscribe(
        state({ environmentId, input: {} }),
        (result) => {
          if (result._tag === "Success") sync.receive(result.value);
        },
        { immediate: true },
      );
      return {
        flush: sync.flush,
        stop: () => {
          unsubscribe();
          sync.stop();
        },
      };
    },
  };
}
