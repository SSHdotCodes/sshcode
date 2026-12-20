// @effect-diagnostics nodeBuiltinImport:off -- Process lifetime is tied to a private loopback socket.
import type { ApiKeyDevice, KeyRepo, ProjectKeyAccess, ThreadId } from "@t3tools/contracts";
import { ApiKeyError } from "@t3tools/contracts";
import * as NodeTimers from "node:timers";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import type * as Semaphore from "effect/Semaphore";
import { privateToolChat, onChatPrivacyChange } from "../bots/botsRuntime.ts";
import type { StoredKey } from "./ApiKeyLedger.ts";
import type { ApiKeyVault } from "./ApiKeyVault.ts";
import {
  callerProof,
  encodeLease,
  launchProof,
  launchAccount,
  tokenPattern,
  type CommandLease,
} from "./CommandLease.ts";
import {
  addApprovals,
  approvalFor,
  describeCommand,
  invalidProject,
  projectRows,
  removeApprovals,
  validCommand,
  type CommandGrant,
  type CommandKey,
  type ProjectScope,
} from "./ProjectAccess.ts";
import type { makeProjectKeyUsage } from "./ProjectKeyUsage.ts";
import { inScope } from "./ProjectAccess.ts";
import type { ToolGate } from "./ToolGate.ts";

export type ProjectCaller = ProjectScope & {
  readonly thread: ThreadId;
  readonly project: { id: string; name: string };
  readonly privateNow: () => boolean;
  readonly peerRoot?: () => Promise<string | undefined>;
  /** Re-read the host's project and thread binding when the local CLI connects. */
  readonly current: () => Promise<boolean>;
};
type Once = { id: string; thread: ThreadId; key: CommandKey; until: number };
const isError = Schema.is(ApiKeyError);
const asError = (e: unknown) => (isError(e) ? e : invalidProject());
const check = <T>(fn: () => T) => Effect.try({ try: fn, catch: asError });

export function makeProjectCommands(input: {
  machine: ApiKeyDevice;
  lock: Semaphore.Semaphore;
  sweep: Effect.Effect<readonly StoredKey[], ApiKeyError>;
  persist: (rows: readonly StoredKey[]) => Effect.Effect<void, ApiKeyError>;
  usage: ReturnType<typeof makeProjectKeyUsage>;
  gate: ToolGate;
  vault: ApiKeyVault["Service"];
  run: <T>(work: Effect.Effect<T, ApiKeyError>) => Promise<T>;
}) {
  const { machine, sweep, persist, gate, vault, lock, usage, run } = input;
  const once = new Map<string, Once>();
  const privacy = onChatPrivacyChange(() => {
    for (const [id, item] of once) if (!privateToolChat(item.thread)) once.delete(id);
  });
  gate.onClose(() => {
    privacy();
    once.clear();
  });
  const clean = (now: number) => {
    for (const [id, entry] of once) if (entry.until <= now) once.delete(id);
  };
  // Per-install secret in the owner's OS vault. Only that OS user's CLI can
  // read it, so it must exist before a ticket is handed out.
  const launchSecret = Effect.gen(function* () {
    const stored = yield* vault.get(launchAccount);
    if (stored) return;
    yield* vault.set(launchAccount, Redacted.make(NodeCrypto.randomBytes(32).toString("hex")));
  });

  const revoke = (id: string) =>
    Effect.gen(function* () {
      const rows = yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      const next = yield* check(() => removeApprovals(rows, machine, id, now));
      if (next.some((r, i) => r !== rows[i])) yield* persist(next);
      for (const [ref, item] of once) if (item.id === id) once.delete(ref);
    }).pipe(lock.withPermits(1));

  const approve = (thread: ThreadId, access: ProjectKeyAccess, repo?: KeyRepo) =>
    Effect.gen(function* () {
      if (!privateToolChat(thread)) return yield* invalidProject();
      const id = NodeCrypto.randomUUID();
      const rows = yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      clean(now);
      const single = access.keys.filter((k) => k.once);
      if (once.size + single.length > 512 || (repo && single.length === access.keys.length))
        return yield* invalidProject();
      const next = yield* check(() => addApprovals(rows, thread, access, repo, machine, id, now));
      if (next.some((r, i) => r !== rows[i])) yield* persist(next);
      for (const key of single)
        once.set(id + "." + key.id, { id, thread, key, until: now + 10 * 60_000 });
      return id;
    }).pipe(lock.withPermits(1));

  const issue = (caller: ProjectCaller, grants: readonly CommandGrant[]) =>
    Effect.tryPromise({
      try: async () => {
        const { thread, project, privateNow } = caller;
        const valid = (rows: readonly StoredKey[]) => validCommand(rows, thread, caller, grants);
        const recheck = Effect.gen(function* () {
          const rows = yield* sweep;
          if (!privateNow() || !valid(rows)) return yield* invalidProject();
          return rows;
        });
        const ticket = await gate.mcp(
          thread,
          async (stream, request) => {
            gate.guard(stream, { thread, valid, privateNow });
            const encoded = request.headers["x-sshcode-cwd"];
            const nonce = request.headers["x-sshcode-nonce"];
            const presented = request.headers["x-sshcode-proof"];
            if (
              typeof encoded !== "string" ||
              encoded.length > 6000 ||
              typeof nonce !== "string" ||
              !tokenPattern.test(nonce) ||
              typeof presented !== "string" ||
              !tokenPattern.test(presented)
            )
              throw new Error();
            const cwd = Buffer.from(encoded, "base64url").toString("utf8");
            if (!cwd.startsWith("/") || !(await caller.current()) || stream.destroyed)
              throw new Error();
            const lease = await run(
              Effect.gen(function* () {
                // The ticket alone is not enough: no command token exists until
                // the caller proves it can read this install's vault entry.
                const stored = yield* vault.get(launchAccount);
                const signing = stored ? Redacted.value(stored) : "";
                if (
                  !tokenPattern.test(signing) ||
                  !NodeCrypto.timingSafeEqual(
                    Buffer.from(callerProof(signing, nonce, cwd, ticket), "hex"),
                    Buffer.from(presented, "hex"),
                  )
                )
                  return yield* invalidProject();
                const rows = yield* recheck;
                const local: CommandLease["local"][number][] = [];
                let modal: CommandLease["modal"];
                let until = Infinity;
                for (const { key } of grants) {
                  for (const id of [key.id, key.partnerId]) {
                    if (!id) continue;
                    const row = rows.find((r) => r.id === id);
                    if (!row || !(yield* vault.get(id)))
                      return yield* new ApiKeyError({ reason: "unavailable" });
                    until = Math.min(until, row.expiresAt ?? Infinity);
                  }
                  if (key.endpoint === null) {
                    if (!key.partnerId || modal) return yield* invalidProject();
                    modal = { id: key.partnerId, secret: key.id };
                    continue;
                  }
                  const handle = gate.command(stream, {
                    thread,
                    valid,
                    privateNow,
                    provider: key.variable,
                    target: key.endpoint,
                    project: usage.forRequest(key.id, project),
                    use: async () => {
                      if (caller.peerGrants && !(await caller.current())) return;
                      return run(
                        Effect.gen(function* () {
                          yield* recheck;
                          const value = yield* vault.get(key.id);
                          yield* recheck;
                          if (!value || stream.destroyed) return;
                          return Redacted.value(value);
                        }).pipe(lock.withPermits(1)),
                      );
                    },
                  });
                  local.push({
                    name: key.name,
                    variable: key.variable,
                    token: handle.token,
                    prefix: new URL(key.endpoint).pathname !== "/",
                  });
                }
                // The server only vouches for references. No credential ever goes
                // over the wire, even for a native client that needs environment delivery.
                const body = encodeLease({ local, ...(modal ? { modal } : {}) });
                const proof = modal ? launchProof(signing, nonce, cwd, ticket, body) : "";
                yield* recheck;
                return {
                  line: proof + ":" + body + "\n",
                  until,
                  now: yield* Clock.currentTimeMillis,
                };
              }).pipe(lock.withPermits(1)),
            );
            if (stream.destroyed || lease.now >= lease.until) throw new Error();
            await new Promise<void>((resolve) => {
              let expiry: ReturnType<typeof NodeTimers.setTimeout> | undefined;
              function expire(ms: number) {
                if (!Number.isFinite(ms)) return;
                const delay = Math.min(ms, 2_147_483_647);
                // @effect-diagnostics-next-line globalTimers:off -- Cancelled on socket close and unrefed with the listener.
                expiry = NodeTimers.setTimeout(() => {
                  if (ms <= delay) stream.destroy();
                  else expire(ms - delay);
                }, delay);
                expiry.unref();
              }
              stream.once("close", () => {
                if (expiry) NodeTimers.clearTimeout(expiry);
                resolve();
              });
              // A native SDK bypasses the HTTP gate. Count one program launch only
              // after the CLI reports a successful spawn, never as a billable request.
              const pair = grants.find((g) => g.key.endpoint === null)?.key;
              stream.once("data", (chunk: Buffer) => {
                if (!pair || chunk.length !== 1 || chunk[0] !== 1) {
                  stream.destroy();
                  return;
                }
                stream.once("data", () => stream.destroy());
                void usage
                  .forRequest(pair.id, project)
                  .record({ launch: true, failed: false })
                  .catch(() => {});
              });
              stream.once("end", () => stream.destroy());
              expire(lease.until - lease.now);
              stream.write(lease.line);
            });
          },
          valid,
          privateNow,
          "command",
        );
        return ticket;
      },
      catch: asError,
    });

  const request = (caller: ProjectCaller, names: readonly string[], prepare: boolean) =>
    Effect.gen(function* () {
      const { thread, privateNow } = caller;
      if (!privateNow() || caller.chat.device !== machine || caller.chat.id !== thread)
        return yield* invalidProject();
      const rows = projectRows(yield* sweep, thread);
      const access = yield* check(() => describeCommand(rows, caller, names));
      const now = yield* Clock.currentTimeMillis;
      clean(now);
      const missing: CommandKey[] = [];
      const grants: CommandGrant[] = [];
      const consume: string[] = [];
      for (const key of access.keys) {
        const active = approvalFor(rows, caller, key);
        const single = key.once
          ? [...once].find(([, r]) => r.thread === thread && Equal.equals(key, r.key))
          : undefined;
        if (!active && !single) missing.push(key);
        if (single) consume.push(single[0]);
        grants.push({ key, ...(active ? { approvalId: active.id } : {}) });
      }
      if (missing.length) {
        if (caller.peerGrants) return yield* new ApiKeyError({ reason: "owner_required" });
        return { access: { ...access, keys: missing } } as const;
      }
      if (!prepare) return { ready: true } as const;
      yield* launchSecret;
      const ticket = yield* issue(caller, grants);
      for (const ref of consume) once.delete(ref);
      return { ticket } as const;
    }).pipe(lock.withPermits(1));
  const inherited = (scope: ProjectScope) =>
    sweep.pipe(
      Effect.map((rows) => [
        ...new Set(
          rows
            .filter((r) => !r.revision?.deleted && !r.staged)
            .flatMap(
              (r) => r.projectPermissions?.filter((p) => inScope(p, scope)).map((p) => p.id) ?? [],
            ),
        ),
      ]),
      lock.withPermits(1),
    );
  return { machine, approve, revoke, request, inherited };
}
export type ProjectCommands = ReturnType<typeof makeProjectCommands>;
