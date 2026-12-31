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
  /** Publish a competing edit saved by another window before replacing the local copy. */
  refresh?: (target: ComposerDraftTarget) => void;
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

// Keep only the fingerprint of the last common text (and any unconfirmed writes
// from this device), never another copy of the prompt.
// An explicit delete survives an offline restart. Missing local storage is not a delete.
type Receipt = { base: string; cleared: boolean; pending?: readonly string[] };
// Every typing pause while offline adds one, so a small cap would forget the write that did
// arrive before the connection dropped, and its text would come back after the message was sent.
const MAX_PENDING_WRITES = 256;
// The empty fingerprint is a clear, such as that of a message being sent.
const HASH_RE = /^(?:[a-f0-9]{64})?$/;
function loadReceipts(raw: string | null) {
  const result = new Map<string, Receipt>();
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (parsed && typeof parsed === "object") {
      for (const [id, value] of Object.entries(parsed)) {
        if (id && value && typeof value.base === "string" && HASH_RE.test(value.base)) {
          if (composerSyncKey(parseTarget(id)) === id) {
            const pending = Array.isArray(value.pending)
              ? value.pending
                  .filter(
                    (hash: unknown): hash is string =>
                      typeof hash === "string" && HASH_RE.test(hash),
                  )
                  .slice(-MAX_PENDING_WRITES)
              : [];
            result.set(id, {
              base: value.base,
              cleared: value.cleared === true,
              ...(pending.length ? { pending } : {}),
            });
          }
        }
      }
    }
  } catch {
    /* Without receipts, differing local and remote drafts require a choice. */
  }
  return result;
}

function samePending(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((hash, index) => hash === b[index]);
}

function addPending(pending: readonly string[] | undefined, hash: string): readonly string[] {
  const filtered = (pending ?? []).filter((entry) => entry !== hash);
  filtered.push(hash);
  return filtered.slice(-MAX_PENDING_WRITES);
}

/**
 * Where a device keeps its receipts for one computer. Remove them with the computer's drafts, or
 * the missing drafts count as cleared by hand and are deleted there once it is added again.
 */
export const draftReceiptsKey = (environmentId: EnvironmentId) =>
  "sshcode:draft-receipts:v1:" + environmentId;

export function startDraftSync(port: SyncPort) {
  const key = draftReceiptsKey(port.environmentId);
  let saved: string | null = null;
  try {
    saved = port.readReceipts(key);
  } catch {
    // Without storage the in-memory comparison still works.
  }
  const receipts = loadReceipts(saved);
  let stored = receipts;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const sending = new Map<string, WriteDraft>();
  const retry = new Map<string, number>();
  const conflicts = new Map<string, Conflict>();
  let local = port.read();
  let remote: Drafts | null = null;
  // A write reply can arrive before its change on the subscription. The next edit
  // already builds on that reply, even when several echoes are still in transit.
  const ahead = new Map<string, { text: string; earlier: string[] }>();
  const serverText = (id: string) => ahead.get(id)?.text ?? remote?.get(id) ?? "";
  let stopped = false;
  const record = (id: string, base: string, cleared = false, pending?: readonly string[]) => {
    const normalizedPending = pending?.length ? pending.slice(-MAX_PENDING_WRITES) : undefined;
    const old = receipts.get(id);
    if (
      (old?.base ?? "") === base &&
      (old?.cleared ?? false) === cleared &&
      samePending(old?.pending, normalizedPending)
    )
      return;
    if (base || cleared || normalizedPending)
      receipts.set(id, {
        base,
        cleared,
        ...(normalizedPending ? { pending: normalizedPending } : {}),
      });
    else receipts.delete(id);
    try {
      // Another tab may have sent a different chat's draft offline. Preserve its clear
      // on disk without treating that tab's receipts as acknowledgements of our writes.
      const latest = port.readReceipts(key);
      if (latest !== saved) stored = loadReceipts(latest);
      if (stored !== receipts) {
        const receipt = receipts.get(id);
        if (receipt) stored.set(id, receipt);
        else stored.delete(id);
      }
      const next = JSON.stringify(Object.fromEntries(stored));
      port.writeReceipts(key, next);
      saved = next;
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
        if (stopped || conflicts.get(id) !== choice || serverText(id) !== other) return;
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
    const saved = receipts.get(id);
    record(
      id,
      saved?.base ?? "",
      saved?.cleared ?? false,
      addPending(saved?.pending, draftFingerprint(text)),
    );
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
        if (accepted && remote && draftFingerprint(serverText(id)) === base) {
          const pending = ahead.get(id);
          if (pending) pending.earlier.push(base);
          ahead.set(id, { text, earlier: pending?.earlier ?? [] });
          record(id, draftFingerprint(text), !!text && !local.has(id));
        }
        if (!accepted && draftFingerprint(serverText(id)) === base) {
          // The winning update is on its way over the subscription.
          schedule(id, 1500);
        } else reconcile(id);
      });
  }

  function reconcile(id: string, flush = false, fromRemote = false) {
    if (stopped || !remote) return;
    const mine = local.get(id);
    const other = serverText(id);
    const otherHash = draftFingerprint(other);
    // Also while the draft is protected or after a restart: finding a fingerprint we
    // wrote from this device on the server is never another device's writing.
    const beforePending = receipts.get(id);
    if ((other || mine) && beforePending?.pending?.includes(otherHash)) {
      const remaining = beforePending.pending.filter((hash) => hash !== otherHash);
      record(id, otherHash, beforePending.cleared, remaining);
    }
    if (mine === null) {
      cancel(id);
      dismiss(id);
      return;
    }
    const text = mine ?? "";
    const inFlight = sending.get(id);
    if (inFlight) {
      if (other !== inFlight.text) return;
      sending.delete(id);
      record(id, otherHash, !!other && !text);
    }
    const saved = receipts.get(id);
    const base = saved?.base ?? "";
    if (text === other) {
      dismiss(id);
      cancel(id);
      if (!text && !fromRemote && (saved?.cleared || (saved?.pending?.length ?? 0) > 0)) {
        // Keep the pending write fingerprint and clear marker until a fresh server
        // snapshot confirms the server stayed empty rather than committing our write.
        return;
      }
      retry.delete(id);
      record(id, draftFingerprint(text));
      return;
    }
    // Clearing yesterday's draft must not delete newer writing on another device.
    if (text ? draftFingerprint(text) === base : !saved?.cleared || otherHash !== base) {
      if (fromRemote && port.refresh) {
        port.refresh(parseTarget(id));
        if (local.get(id) !== mine) {
          reconcile(id, flush);
          return;
        }
      }
      adopt(id, other);
      return;
    }
    if (otherHash !== base) {
      conflict(id, other);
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
      const old = receipts.get(id);
      if (text === undefined && before.has(id)) record(id, old?.base ?? "", true, old?.pending);
      else if (old?.cleared) record(id, old.base, false, addPending(old.pending, ""));
      if (text && !conflicts.has(id)) schedule(id, 360);
      else reconcile(id);
    }
  });
  return {
    receive(next: Drafts, kind: DraftFrame["type"] = "snapshot") {
      if (stopped) return;
      const prior = remote;
      remote = next;
      const ids = new Set([
        ...(prior ?? local).keys(),
        ...next.keys(),
        ...receipts.keys(),
        ...ahead.keys(),
      ]);
      for (const id of ids) {
        if (kind === "change" && prior) {
          // The accumulated map may include several changes. Only a change to
          // this chat can confirm a pending clear or supersede a write reply.
          if (prior.get(id) === next.get(id)) continue;
          const pending = ahead.get(id);
          if (pending?.earlier.length) {
            const index = pending.earlier.indexOf(draftFingerprint(next.get(id) ?? ""));
            if (index >= 0) {
              pending.earlier.splice(0, index + 1);
              continue;
            }
          }
        }
        const confirmed = ahead.delete(id);
        if (
          !prior ||
          confirmed ||
          prior.get(id) !== next.get(id) ||
          sending.has(id) ||
          retry.has(id) ||
          (receipts.get(id)?.pending?.length ?? 0) > 0
        )
          reconcile(id, false, true);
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
            return [next, [{ drafts: next, kind: frame.type }]] as const;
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
    /**
     * Call this as soon as the composers are loaded, also offline: a message sent before the
     * first connection must be noted as sent, or the server's copy would bring its text back.
     * The server's drafts are only read once this login may sync them.
     */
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
      let unsubscribe = () => {};
      const stopPermission = registry.subscribe(
        write.permissionAtom(environmentId),
        (allowed) => {
          unsubscribe();
          unsubscribe = allowed
            ? registry.subscribe(
                state({ environmentId, input: {} }),
                (result) => {
                  if (result._tag === "Success")
                    sync.receive(result.value.drafts, result.value.kind);
                },
                { immediate: true },
              )
            : () => {};
        },
        { immediate: true },
      );
      return {
        flush: sync.flush,
        stop: () => {
          stopPermission();
          unsubscribe();
          sync.stop();
        },
      };
    },
  };
}
