import { ApiKeyError } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import { type ApiKeyVault } from "./ApiKeyVault.ts";
import {
  WireKey,
  wrapId,
  exportKey,
  reconcile,
  revised,
  sameConnectionSlot,
  sameRevision,
  storageError,
  validateConnection,
  type Change,
  type Peer,
  type StoredKey,
  type Writer,
  sameDestination,
  syncsApprovals,
} from "./ApiKeyLedger.ts";

import { allowedProjectKey } from "./ProjectKeys.ts";
const valid = Schema.is(WireKey);

/** Same metadata lock as a save from the UI. No network I/O under it. */
export function replica(input: {
  readonly machine: Writer;
  readonly changed: Effect.Effect<void>;
  readonly lock: Semaphore.Semaphore;
  readonly sweep: Effect.Effect<readonly StoredKey[], ApiKeyError>;
  readonly vault: ApiKeyVault["Service"];
  readonly persist: (items: readonly StoredKey[]) => Effect.Effect<void, ApiKeyError>;
  readonly finish: (
    items: readonly StoredKey[],
  ) => Effect.Effect<readonly StoredKey[], ApiKeyError>;
}): Peer {
  const { machine, lock, sweep, vault, persist, finish } = input;
  const index = sweep.pipe(
    Effect.map((items) =>
      items
        .flatMap((item) => exportKey(item) ?? [])
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    ),
  );
  const activeSnapshot = Effect.gen(function* () {
    const rows: Array<Change> = [];
    let lost = false;
    for (const item of yield* index) {
      if (!valid(item)) return yield* storageError();
      if (item.revision.deleted || (machine === "Remote" && item.macManaged)) {
        rows.push({ item });
        continue;
      }
      const value = yield* vault.get(item.id);
      if (item.expiresAt !== null && item.expiresAt <= (yield* Clock.currentTimeMillis))
        return yield* storageError();
      lost ||= value === undefined;
      rows.push(value === undefined ? { item, lost: true } : { item, value });
    }
    // A locked vault shows no value at all, not even the key this sync is sealed with. Only one
    // that is open has truly lost a value, and that must not hold back the others.
    if (lost && !rows.some((row) => row.value) && !(yield* vault.get(wrapId)))
      return yield* storageError();
    return rows;
  });
  return {
    machine,
    index: index.pipe(lock.withPermits(1)),
    snapshot: activeSnapshot.pipe(lock.withPermits(1)),
    confirm: (device, seen) =>
      Effect.gen(function* () {
        const base = yield* sweep;
        const revisions = new Map(seen.map((x) => [x.name, x]));
        let dirty = false;
        const next = base.map((row) => {
          if (!row.revision || row.staged || device === machine) return row;
          const there = revisions.get(row.name);
          const present =
            there && row.id === there.id && sameRevision(there.revision, row.revision);
          const devices = row.devices ?? [machine];
          if (Boolean(present) === devices.includes(device)) return row;
          dirty = true;
          return {
            ...row,
            devices: present ? [...devices, device] : devices.filter((d) => d !== device),
          };
        });
        if (dirty) yield* persist(next);
      }).pipe(lock.withPermits(1)),
    receive: (changes) =>
      Effect.gen(function* () {
        const ids = new Set<string>();
        const names = new Set<string>();
        for (const { item, value } of changes) {
          if (
            !valid(item) ||
            (item.projectKey &&
              (item.revision.deleted || !allowedProjectKey(item, item.projectKey))) ||
            (item.projectPermissions?.length &&
              (!item.projectKey ||
                item.projectKey.account ||
                item.projectPermissions.some((p) => p.provider !== item.projectKey?.provider))) ||
            names.has(item.name) ||
            ids.has(item.id) ||
            item.revision[item.revision.by] < 1 ||
            (item.revision.deleted && (item.connections.length > 0 || item.expiresAt !== null)) ||
            (item.macManaged && (item.revision.by !== "Mac" || item.revision.Remote !== 0)) ||
            (item.revision.deleted || Boolean(machine === "Mac" && item.macManaged)) !==
              (value === undefined) ||
            item.connections.some(
              (c, index) =>
                !validateConnection(c, item) ||
                item.connections.some(
                  (other, prior) => prior < index && sameConnectionSlot(c, other),
                ),
            )
          )
            return yield* storageError();
          if (value !== undefined) {
            const text = Redacted.value(value);
            if (!text.trim() || text.includes("\0") || text.length > 16_384)
              return yield* storageError();
          }
          names.add(item.name);
          ids.add(item.id);
        }
        const now = yield* Clock.currentTimeMillis;
        let items = yield* sweep;
        // Retry the handoff after a local card finishes. Skipping the
        // incoming change now would acknowledge an uncommitted version.
        if (items.some((row) => row.staged && row.scope === "all" && names.has(row.name)))
          return yield* storageError();
        for (const { item: other, value } of changes) {
          const local = items.find(
            (row) => row.scope === "all" && !row.staged && row.name === other.name,
          );
          const existing = local && exportKey(local);
          // A historical Mac credential is acknowledged on Remote but never
          // authored there. A name collision must not extend sharing.
          if (machine === "Mac" && (other.macManaged || local?.macManaged)) continue;
          if (other.macManaged && existing && !existing.macManaged) continue;
          // A pre-upgrade local key is private to this machine.
          if ((local && !existing) || items.some((row) => row !== local && row.id === other.id))
            continue;
          const { winner, revision } = existing
            ? reconcile(existing, other)
            : { winner: other, revision: other.revision };
          // The list can still name a value this vault has lost: on Linux without a password
          // store, keys live in the kernel, which forgets them at a restart.
          const lostValue =
            value !== undefined &&
            local?.id === other.id &&
            !local.revision?.deleted &&
            (yield* vault.get(other.id)) === undefined;
          if (existing && sameRevision(existing.revision, revision)) {
            if (lostValue) {
              yield* vault.set(other.id, value);
              yield* input.changed;
            }
            continue;
          }
          const expired = winner.expiresAt !== null && winner.expiresAt <= now;
          if (expired && winner.macManaged) {
            if (local) {
              const next = items.filter((row) => row !== local);
              for (const id of [...(local.retired ?? []), local.id]) yield* vault.remove(id);
              yield* persist(next);
              yield* input.changed;
              items = next;
            }
            continue;
          }
          const peer = machine === "Mac" ? "Remote" : "Mac";
          // Incomparable version vectors mean two offline edits. An unrelated
          // change must never restore access that the other device revoked.
          const concurrent =
            existing &&
            !sameRevision(existing.revision, revision) &&
            !sameRevision(other.revision, revision);
          // Approvals that stay here outlive an unrelated edit from the other computer.
          const kept =
            local &&
            local.id === winner.id &&
            !revision.deleted &&
            !syncsApprovals(winner) &&
            sameDestination(local, winner)
              ? local.projectPermissions
              : undefined;
          const combined: StoredKey = {
            ...winner,
            ...(kept?.length ? { projectPermissions: kept } : {}),
            ...(concurrent && !kept
              ? {
                  projectPermissions: existing?.projectPermissions?.filter((p) =>
                    other.projectPermissions?.some((q) => Equal.equals(p, q)),
                  ),
                }
              : {}),
            revision,
            devices: sameRevision(other.revision, revision) ? [machine, peer] : [machine],
          };
          let next =
            expired && !revision.deleted ? revised(combined, machine, now, true) : combined;
          const obsolete =
            local && !local.revision?.deleted && (next.revision?.deleted || local.id !== next.id)
              ? local.id
              : undefined;
          const retired = [...(local?.retired ?? []), ...(obsolete ? [obsolete] : [])];
          if (retired.length) next = { ...next, retired };
          // A deleted key ID is permanently retired and may never be resurrected.
          if (local?.revision?.deleted && !next.revision?.deleted && local.id === next.id)
            return yield* storageError();
          // The value belonging to an ID is immutable. Expiry/connection updates
          // reuse it. Write a new credential only for an actual rotation.
          if (!next.revision?.deleted && local?.id !== next.id) {
            if (!value || next.id !== other.id) return yield* storageError();
            // Noted first, as an unfinished key of no chat: when the server ends before the list
            // names the value, the next sweep removes it.
            const { id, name, label } = next;
            yield* persist([
              ...items,
              {
                id,
                name,
                label,
                scope: "chat",
                threadId: null,
                createdAt: 0,
                expiresAt: null,
                staged: true,
              },
            ]);
            yield* vault.set(next.id, value);
          } else if (lostValue && !next.revision?.deleted) yield* vault.set(next.id, value);
          const updated = [...items.filter((row) => row !== local), next];
          yield* persist(updated).pipe(
            Effect.tapError(() =>
              !next.revision?.deleted && local?.id !== next.id
                ? vault.remove(next.id).pipe(Effect.ignore)
                : Effect.void,
            ),
          );
          yield* input.changed;
          items = yield* finish(updated);
        }
      }).pipe(lock.withPermits(1)),
  };
}
