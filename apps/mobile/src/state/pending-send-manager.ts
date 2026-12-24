import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Equal from "effect/Equal";
import type { EnvironmentId, SideChatState } from "@t3tools/contracts";
import {
  PendingAnswerConflict,
  pendingEnvironmentPrefix,
  pendingSendKey,
  type PendingSend,
} from "./pending-send-model";

export interface PendingSendStorage {
  readonly load: () => Promise<{
    readonly sends: ReadonlyArray<PendingSend>;
    readonly errors: ReadonlyArray<unknown>;
  }>;
  readonly write: (send: PendingSend) => Promise<void>;
  readonly remove: (send: PendingSend) => Promise<void>;
}

/** Side questions and card answers are durable before their inputs clear. */
export function createPendingSendManager(
  registry: AtomRegistry.AtomRegistry,
  storage: PendingSendStorage,
) {
  const sendsAtom = Atom.make<ReadonlyArray<PendingSend>>([]).pipe(Atom.keepAlive);
  const acknowledgedIdsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
    Atom.keepAlive,
  );
  // A response can arrive before the subscription's first matching snapshot.
  const acknowledgedSideChatsAtom = Atom.make<Readonly<Record<string, SideChatState>>>({}).pipe(
    Atom.keepAlive,
  );
  const acknowledgedUserInputKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
    Atom.keepAlive,
  );
  const awaitingAckAtom = Atom.make((get) => {
    const ids = get(acknowledgedIdsAtom);
    const sends = get(sendsAtom);
    return ids.size ? sends.filter((send) => !ids.has(send.id)) : sends;
  });
  const acknowledge = (send: PendingSend) => {
    const ids = registry.get(acknowledgedIdsAtom);
    if (!ids.has(send.id) && current().some((item) => item.id === send.id)) {
      registry.set(acknowledgedIdsAtom, new Set([...ids, send.id]));
    }
  };
  let mutations: Promise<unknown> = Promise.resolve();
  const serialize = <A>(operation: () => Promise<A>): Promise<A> => {
    const result = mutations.then(operation, operation);
    mutations = result.catch(() => undefined);
    return result;
  };
  const current = () => registry.get(sendsAtom);
  const set = (sends: ReadonlyArray<PendingSend>) => registry.set(sendsAtom, sends);
  // A failed unlink must not put a forgotten send back in the drain on the
  // next load. Retain only its command ID until storage cleanup succeeds.
  const pendingDeletes = new Set<string>();
  const discard = async (send: PendingSend) => {
    pendingDeletes.add(send.id);
    await storage.remove(send);
    pendingDeletes.delete(send.id);
  };
  const load = () =>
    serialize(async () => {
      const result = await storage.load();
      const errors = [...result.errors];
      const available: PendingSend[] = [];
      for (const send of result.sends) {
        if (!pendingDeletes.has(send.id)) available.push(send);
        else await discard(send).catch((error) => errors.push(error));
      }
      const keys = new Set(current().map(pendingSendKey));
      const recovered = available
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .filter((send) => {
          const key = pendingSendKey(send);
          if (keys.has(key)) return false;
          keys.add(key);
          return true;
        });
      set([...current(), ...recovered]);
      if (errors.length > 0)
        throw new AggregateError(errors, "Some pending sends could not be read.");
    });
  const enqueue = (send: PendingSend) =>
    serialize(async () => {
      const acknowledged = registry.get(acknowledgedIdsAtom);
      const existing = current().find(
        (item) =>
          item.id === send.id ||
          (!acknowledged.has(item.id) && pendingSendKey(item) === pendingSendKey(send)),
      );
      // Repeated taps reuse an ID only for the same request and payload. The
      // caller clears the composer after a successful enqueue.
      if (existing && pendingSendKey(existing) !== pendingSendKey(send)) {
        throw new Error("A different pending send already uses this command ID.");
      }
      if (
        existing?.kind === "user-input" &&
        send.kind === "user-input" &&
        (!existing.error || existing.id === send.id) &&
        (!Equal.equals(existing.answers, send.answers) ||
          !Equal.equals(existing.attachmentsByQuestionId ?? {}, send.attachmentsByQuestionId ?? {}))
      ) {
        throw new PendingAnswerConflict();
      }
      if (
        existing?.kind === "side-question" &&
        send.kind === "side-question" &&
        (!existing.error || existing.id === send.id) &&
        existing.prompt !== send.prompt
      ) {
        throw new Error(
          "A side question is already waiting to send. Your new question is still in the composer.",
        );
      }
      if (existing && !existing.error) return existing;
      await storage.write(send);
      pendingDeletes.delete(send.id);
      set([...current().filter((item) => item !== existing), send]);
      if (existing && existing.id !== send.id) await discard(existing).catch(() => undefined);
      return send;
    });
  const remove = (send: PendingSend) =>
    serialize(async () => {
      await storage.remove(send);
      set(current().filter((item) => item.id !== send.id));
      const ids = registry.get(acknowledgedIdsAtom);
      if (ids.has(send.id)) {
        const next = new Set(ids);
        next.delete(send.id);
        registry.set(acknowledgedIdsAtom, next);
      }
    });
  const fail = (send: PendingSend, error: string) =>
    serialize(async () => {
      if (
        registry.get(acknowledgedIdsAtom).has(send.id) ||
        !current().some((item) => item.id === send.id)
      )
        return;
      const failed = { ...send, error };
      await storage.write(failed);
      set(current().map((item) => (item.id === send.id ? failed : item)));
    });
  const retry = (send: PendingSend) =>
    serialize(async () => {
      if (
        registry.get(acknowledgedIdsAtom).has(send.id) ||
        !current().some((item) => item.id === send.id)
      )
        return;
      const { error: _, ...pending } = send;
      await storage.write(pending);
      set(current().map((item) => (item.id === send.id ? pending : item)));
    });
  const clearEnvironment = (environmentId: EnvironmentId) =>
    serialize(async () => {
      // Forgetting a computer is one mutation. Never publish its saved sends
      // while deleting them, or include sends created after a new pairing.
      const forgotten = new Map<string, PendingSend>();
      const remember = (send: PendingSend) => {
        if (send.environmentId === environmentId) forgotten.set(send.id, send);
      };
      current().forEach(remember);
      set(current().filter((send) => send.environmentId !== environmentId));
      const prefix = pendingEnvironmentPrefix(environmentId);
      registry.set(
        acknowledgedIdsAtom,
        new Set([...registry.get(acknowledgedIdsAtom)].filter((id) => !forgotten.has(id))),
      );
      registry.set(
        acknowledgedUserInputKeysAtom,
        new Set(
          [...registry.get(acknowledgedUserInputKeysAtom)].filter((key) => !key.startsWith(prefix)),
        ),
      );
      registry.set(
        acknowledgedSideChatsAtom,
        Object.fromEntries(
          Object.entries(registry.get(acknowledgedSideChatsAtom)).filter(
            ([key]) => !key.startsWith(prefix),
          ),
        ),
      );

      const errors: unknown[] = [];
      try {
        const persisted = await storage.load();
        // Several IDs may belong to one card after a replacement or a crash.
        persisted.sends.forEach(remember);
        errors.push(...persisted.errors);
      } catch (error) {
        errors.push(error);
      }
      for (const send of forgotten.values()) {
        await discard(send).catch((error) => errors.push(error));
      }
      if (errors.length) throw new AggregateError(errors, "Some saved sends could not be cleared.");
    });
  return {
    sendsAtom,
    awaitingAckAtom,
    acknowledgedIdsAtom,
    acknowledgedSideChatsAtom,
    acknowledgedUserInputKeysAtom,
    acknowledge,
    load,
    enqueue,
    remove,
    fail,
    retry,
    clearEnvironment,
    flush: () => mutations.then(() => undefined),
  };
}
