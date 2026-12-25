import {
  ApiKeyError,
  assignedProjectKey,
  isModalPart,
  MODAL_ID,
  MODAL_SECRET,
  ProjectKey,
  type ModalKeyEdit,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { active, revised, type StoredKey, type Writer } from "./ApiKeyLedger.ts";
import type { ApiKeyVault } from "./ApiKeyVault.ts";
import { allowedProjectKey } from "./ProjectKeys.ts";

const conflict = () => new ApiKeyError({ reason: "invalid_project" });
const isSelection = Schema.is(ProjectKey);
const parts = [MODAL_ID, MODAL_SECRET] as const;

// The caller holds the same lock as replication. Both records become visible in one
// metadata change. A staged record can only be swept, never read by a project.
export const editModal = Effect.fn("editModal")(function* (
  input: ModalKeyEdit,
  deps: {
    rows: readonly StoredKey[];
    machine: Writer | undefined;
    vault: ApiKeyVault["Service"];
    persist: (rows: readonly StoredKey[]) => Effect.Effect<void, ApiKeyError>;
    uuid: Effect.Effect<string, ApiKeyError>;
  },
) {
  const { rows, machine, vault, persist, uuid } = deps;
  const { previous, account, selection } = input;
  const now = yield* Clock.currentTimeMillis;
  const current = rows.filter((r) => active(r) && r.projectKey?.pairId === previous);
  if (
    (previous && !current.length) ||
    current.length > 2 ||
    current.some(
      (r) =>
        !r.projectKey || !isModalPart(r.projectKey.provider) || r.scope !== "all" || r.macManaged,
    )
  )
    return yield* conflict();
  const revise = (row: StoredKey) => (machine ? revised(row, machine, now) : row);
  const clear = (r: StoredKey) =>
    current.includes(r) ? revise({ ...r, projectKey: null, projectPermissions: undefined }) : r;
  if (selection.kind === "clear") {
    if (!previous) return yield* conflict();
    yield* persist(rows.map(clear));
    return;
  }
  if (
    (account !== undefined && (!account.trim() || account.trim() !== account)) ||
    rows.some(
      (r) =>
        active(r) &&
        !current.includes(r) &&
        r.projectKey &&
        isModalPart(r.projectKey.provider) &&
        r.projectKey.account?.toLowerCase() === account?.toLowerCase(),
    )
  )
    return yield* conflict();
  if (
    selection.expiresAt !== undefined &&
    selection.expiresAt !== null &&
    (!Number.isSafeInteger(selection.expiresAt) || selection.expiresAt <= now)
  )
    return yield* new ApiKeyError({ reason: "invalid_expiry" });
  if (
    selection.kind === "paste" &&
    Redacted.value(selection.tokenId) === Redacted.value(selection.tokenSecret)
  )
    return yield* new ApiKeyError({ reason: "invalid_key" });
  const pairId = yield* uuid;
  const assigned = new Map<string, StoredKey>();
  const staged: Array<{ row: StoredKey; value: Redacted.Redacted<string> }> = [];
  for (const provider of parts) {
    const key = { provider, pairId, ...(account ? { account } : {}) };
    if (!isSelection(key)) return yield* conflict();
    let row: StoredKey;
    if (selection.kind === "saved") {
      const ref = provider === MODAL_ID ? selection.tokenId : selection.tokenSecret;
      const item = rows.find((r) => r.id === ref.id && active(r) && r.scope === "all");
      if (
        !item ||
        item.macManaged ||
        (machine === "Remote" && !item.revision) ||
        assigned.has(item.id) ||
        item.expiresAt !== ref.expiresAt ||
        (assignedProjectKey(item) && !current.includes(item))
      )
        return yield* conflict();
      if (!(yield* vault.get(item.id))) return yield* new ApiKeyError({ reason: "storage" });
      row = item;
    } else {
      const value = provider === MODAL_ID ? selection.tokenId : selection.tokenSecret;
      const raw = Redacted.value(value);
      if (
        !raw.trim() ||
        raw.trim() !== raw ||
        raw.length > 16_384 ||
        /[\r\n\0]/.test(raw) ||
        raw === provider ||
        account?.includes(raw)
      )
        return yield* new ApiKeyError({ reason: "invalid_key" });
      // Separate storage names keep old machine-local keys untouched on both computers.
      const name = provider + "_" + pairId.replaceAll("-", "").slice(0, 10).toUpperCase();
      if (rows.some((r) => r.name === name) || name === raw) return yield* conflict();
      row = {
        name,
        id: yield* uuid,
        scope: "all",
        label: provider,
        threadId: null,
        expiresAt: selection.expiresAt,
        createdAt: now,
      };
      staged.push({ row: { ...row, staged: true }, value });
    }
    if (!allowedProjectKey(row, key)) return yield* conflict();
    assigned.set(
      row.id,
      revise({
        ...row,
        projectKey: key,
        projectPermissions: undefined,
        expiresAt: selection.expiresAt === undefined ? row.expiresAt : selection.expiresAt,
      }),
    );
  }
  const next = [...rows.filter((r) => !assigned.has(r.id)).map(clear), ...assigned.values()];
  if (!staged.length) {
    yield* persist(next);
    return;
  }
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      yield* persist([...rows, ...staged.map((s) => s.row)]);
      yield* Effect.gen(function* () {
        for (const { row, value } of staged) yield* vault.set(row.id, value);
        yield* persist(next);
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            for (const { row } of staged) {
              if (yield* vault.get(row.id)) yield* vault.remove(row.id);
            }
            yield* persist(rows);
          }).pipe(Effect.ignore),
        ),
      );
    }),
  );
});
