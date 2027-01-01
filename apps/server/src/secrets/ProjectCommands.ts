// @effect-diagnostics nodeBuiltinImport:off -- Process lifetime is tied to a private loopback socket.
import type {
  ApiKeyDevice,
  KeyChat,
  KeyRepo,
  ProjectKeyAccess,
  ThreadId,
} from "@t3tools/contracts";
import { ApiKeyError } from "@t3tools/contracts";
import * as NodeTimers from "node:timers";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Semaphore from "effect/Semaphore";
import { chatPrivacyKnown, localLeads, privateToolChat } from "../bots/botsRuntime.ts";
import type { StoredKey } from "./ApiKeyLedger.ts";
import type { ApiKeyVault } from "./ApiKeyVault.ts";
import {
  callerProof,
  encodeLease,
  launchProof,
  launchAccount,
  LEASE_BYTES,
  LEASE_ENDED,
  tokenPattern,
  type CommandLease,
} from "./CommandLease.ts";
import {
  addApprovals,
  addSavedApproval,
  approvalFor,
  behindAddress,
  describeCommand,
  invalidProject,
  projectRows,
  removeApprovals,
  removeMark,
  savedForChat,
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
const isError = Schema.is(ApiKeyError);
const asError = (e: unknown) => (isError(e) ? e : invalidProject());
const check = <T>(fn: () => T) => Effect.try({ try: fn, catch: asError });

export function makeProjectCommands(input: {
  machine: ApiKeyDevice;
  alone?: boolean;
  lock: Semaphore.Semaphore;
  sweep: Effect.Effect<readonly StoredKey[], ApiKeyError>;
  persist: (rows: readonly StoredKey[]) => Effect.Effect<void, ApiKeyError>;
  usage: ReturnType<typeof makeProjectKeyUsage>;
  gate: ToolGate;
  vault: ApiKeyVault["Service"];
  run: <T>(work: Effect.Effect<T, ApiKeyError>) => Promise<T>;
}) {
  const { machine, alone, sweep, persist, gate, vault, lock, usage, run } = input;
  // Per-install secret in the owner's OS vault. Only that OS user's CLI can
  // read it, so it must exist before a ticket is handed out.
  const launchSecret = Effect.gen(function* () {
    const stored = yield* vault.get(launchAccount);
    if (stored) return;
    yield* vault.set(launchAccount, Redacted.make(NodeCrypto.randomBytes(32).toString("hex")));
  });

  /** Running commands that end when this server stops, by the ticket each one was started with. */
  const ending = new Map<object, { readonly thread: ThreadId; readonly ticket: string }>();

  const revoke = (id: string) =>
    Effect.gen(function* () {
      const rows = yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      const next = yield* check(() => removeApprovals(rows, machine, id, now, alone));
      if (next.some((r, i) => r !== rows[i])) yield* persist(next);
    }).pipe(lock.withPermits(1));

  /** `itself`: the card said that commands of the chat get the key itself too. */
  const approve = (thread: ThreadId, access: ProjectKeyAccess, repo?: KeyRepo, itself = false) =>
    Effect.gen(function* () {
      if (!privateToolChat(thread)) return yield* invalidProject();
      const id = NodeCrypto.randomUUID();
      const rows = yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      const next = yield* check(() =>
        addApprovals(
          rows,
          thread,
          access,
          repo,
          machine,
          id,
          now,
          undefined,
          alone,
          itself,
          localLeads(thread),
        ),
      );
      if (next.some((r, i) => r !== rows[i])) yield* persist(next);
      return id;
    }).pipe(lock.withPermits(1));

  /**
   * Saving or choosing a key on a chat's card, or allowing one of its programs, also approves
   * the key for that chat. With `itself` the chat's commands get the key itself too, and its own
   * key, which needs no approval otherwise, is recorded for that. Returns how to take it back.
   */
  const approveSaved = (chat: KeyChat, id: string, name?: string, itself = false) =>
    Effect.gen(function* () {
      if (!privateToolChat(chat.id)) return yield* invalidProject();
      const rows = yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      const approval = NodeCrypto.randomUUID();
      const next = yield* check(() =>
        addSavedApproval(
          rows,
          chat,
          id,
          machine,
          approval,
          now,
          name,
          alone,
          itself,
          localLeads(chat.id),
        ),
      );
      if (!next?.some((r, i) => r !== rows[i])) return { undo: Effect.void };
      yield* persist(next);
      const before = rows.find((r) => r.id === id)?.projectPermissions ?? [];
      const marked = next
        .find((r) => r.id === id)
        ?.projectPermissions?.find(
          (p) => p.itself && before.some((o) => o.id === p.id && !o.itself),
        );
      return { undo: marked ? unmark(marked.id) : revoke(approval) };
    }).pipe(lock.withPermits(1));

  const unmark = (id: string) =>
    Effect.gen(function* () {
      const rows = yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      const next = yield* check(() => removeMark(rows, machine, id, now, alone));
      if (next.some((r, i) => r !== rows[i])) yield* persist(next);
    }).pipe(lock.withPermits(1));

  /** Whether a yes on a card for this connection also lets the chat's commands get the key. */
  const coversChat = (
    thread: ThreadId,
    id: string,
    connection: { readonly kind: string; readonly device: ApiKeyDevice },
  ) =>
    connection.kind !== "command" || connection.device !== machine
      ? Effect.succeed(false)
      : sweep.pipe(
          Effect.flatMap((rows) =>
            check(() =>
              behindAddress(
                rows,
                { device: machine, id: thread, title: "Chat" },
                id,
                machine,
                alone,
              ),
            ),
          ),
          Effect.orElseSucceed(() => false),
          lock.withPermits(1),
        );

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
            // Said before the close, so the launcher can tell it from a server that stopped. A
            // server that stops loses its index of linked chats before this
            // connection: every chat reads as not private then, and that is no order to end.
            const end = () => {
              if (!chatPrivacyKnown() || stream.destroyed || stream.writableEnded)
                return void stream.destroy();
              stream.end(LEASE_ENDED);
              // @effect-diagnostics-next-line globalTimers:off -- Cancelled on socket close and unrefed.
              const late = NodeTimers.setTimeout(() => stream.destroy(), 2_000);
              late.unref();
              stream.once("close", () => NodeTimers.clearTimeout(late));
            };
            gate.guard(stream, { thread, valid, privateNow }, end);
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
                const native: NonNullable<CommandLease["native"]>[number][] = [];
                let until = Infinity;
                for (const { key, itself } of grants) {
                  for (const id of [key.id, key.partnerId]) {
                    if (!id) continue;
                    const row = rows.find((r) => r.id === id);
                    if (!row) return yield* new ApiKeyError({ reason: "unavailable" });
                    if (!(yield* vault.get(id)))
                      return yield* new ApiKeyError({ reason: "storage" });
                    until = Math.min(until, row.expiresAt ?? Infinity);
                  }
                  if (key.endpoint === null || itself) {
                    if (!key.partnerId) {
                      native.push({
                        id: key.id,
                        // Under its own name. The provider's variable stays unset for a key
                        // that has an address: no program finds it there unasked.
                        variables: [...new Set([itself ? key.savedAs : key.variable, key.name])],
                      });
                      continue;
                    }
                    if (modal) return yield* invalidProject();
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
                const held = {
                  local,
                  ...(modal ? { modal } : {}),
                  ...(native.length ? { native } : {}),
                };
                // A command that holds all its keys goes on when this server stops, and looks in
                // the key list by itself. One through the address has no address then, and what a
                // chat got from the other computer is not in this list.
                const alone = encodeLease({
                  ...held,
                  watch: {
                    access: {
                      chat: caller.chat,
                      ...(caller.repo ? { repo: caller.repo } : {}),
                      keys: grants.map(({ key }) => key),
                    },
                    ancestors: caller.ancestors ?? [],
                    grants: grants.map(({ approvalId, itself }) => ({
                      ...(approvalId ? { approvalId } : {}),
                      ...(itself ? { itself } : {}),
                    })),
                  },
                });
                const body =
                  local.length || caller.peerGrants || Buffer.byteLength(alone) > LEASE_BYTES - 256
                    ? encodeLease(held)
                    : alone;
                const proof =
                  modal || native.length ? launchProof(signing, nonce, cwd, ticket, body) : "";
                yield* recheck;
                return {
                  line: proof + ":" + body + "\n",
                  alone: body === alone,
                  until,
                  now: yield* Clock.currentTimeMillis,
                };
              }).pipe(lock.withPermits(1)),
            );
            if (stream.destroyed || stream.writableEnded || lease.now >= lease.until)
              throw new Error();
            await new Promise<void>((resolve) => {
              let expiry: ReturnType<typeof NodeTimers.setTimeout> | undefined;
              function expire(ms: number) {
                if (!Number.isFinite(ms)) return;
                const delay = Math.min(ms, 2_147_483_647);
                // @effect-diagnostics-next-line globalTimers:off -- Cancelled on socket close and unrefed with the listener.
                expiry = NodeTimers.setTimeout(() => {
                  if (ms <= delay) end();
                  else expire(ms - delay);
                }, delay);
                expiry.unref();
              }
              if (!lease.alone) ending.set(stream, { thread, ticket });
              stream.once("close", () => {
                ending.delete(stream);
                if (expiry) NodeTimers.clearTimeout(expiry);
                resolve();
              });
              // A key in the environment bypasses the HTTP gate. Count one program launch only
              // after the CLI reports a successful spawn, never as a billable request.
              const direct = grants.filter((g) => g.key.endpoint === null || g.itself);
              stream.once("data", (chunk: Buffer) => {
                if (!direct.length || chunk.length !== 1 || chunk[0] !== 1) {
                  end();
                  return;
                }
                stream.once("data", end);
                for (const { key } of direct)
                  void usage
                    .forRequest(key.id, project)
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

  // The ledger can outlive the values after a reboot. Check before offering a command
  // or telling a waiting chat that its key is ready.
  const requireAvailable = (keys: readonly CommandKey[]) =>
    Effect.gen(function* () {
      for (const key of keys)
        for (const id of [key.id, key.partnerId])
          if (id && !(yield* vault.get(id))) return yield* new ApiKeyError({ reason: "storage" });
    });

  /**
   * `itself` is for a command that reads the keys from its environment. A key with an address
   * comes as itself then, where the owner's yes in this chat or one of its leads said so; without
   * such a yes the answer names the key, and the caller decides which card asks.
   */
  const request = (
    caller: ProjectCaller,
    names: readonly string[],
    prepare: boolean,
    itself = false,
  ) =>
    Effect.gen(function* () {
      const { thread, privateNow } = caller;
      if (!privateNow() || caller.chat.device !== machine || caller.chat.id !== thread)
        return yield* invalidProject();
      const rows = projectRows(yield* sweep, thread, caller.ancestors);
      const access = yield* check(() => describeCommand(rows, caller, names));
      const missing: CommandKey[] = [];
      const grants: CommandGrant[] = [];
      for (const key of access.keys) {
        const raw = itself && key.endpoint !== null && !key.partnerId;
        const active = approvalFor(rows, caller, key, raw);
        if (!active && (raw || !savedForChat(rows, key))) missing.push(key);
        grants.push({
          key,
          ...(active ? { approvalId: active.id } : {}),
          ...(raw ? { itself: true as const } : {}),
        });
      }
      if (missing.length) {
        if (caller.peerGrants) return yield* new ApiKeyError({ reason: "owner_required" });
        return { access: { ...access, keys: missing } } as const;
      }
      yield* requireAvailable(access.keys);
      if (!prepare) return { ready: true } as const;
      yield* launchSecret;
      return {
        ticket: yield* issue(caller, grants),
        /** What the command finds the keys under that reach it as themselves. */
        direct: grants.flatMap(({ key, itself: raw }) =>
          (raw || key.endpoint === null) && !key.partnerId ? [key.name] : [],
        ),
      } as const;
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
  return {
    machine,
    /**
     * The running commands that a restart of this server ends: their requests go through it, or
     * their keys came from the other computer. One that holds its keys itself goes on.
     */
    endWithServer: () => [...ending.values()],
    approve,
    approveSaved,
    coversChat,
    revoke,
    request,
    requireAvailable,
    inherited,
  };
}
export type ProjectCommands = ReturnType<typeof makeProjectCommands>;
