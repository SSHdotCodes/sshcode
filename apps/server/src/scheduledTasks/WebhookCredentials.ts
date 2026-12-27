// @effect-diagnostics nodeBuiltinImport:off -- Versioned authenticated encryption at the server credential boundary.
import * as NodeCrypto from "node:crypto";
import { ScheduledTaskError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const prefix = "hook:v1:";
const refId = (value: string) => /^hook:v1:([a-f0-9]{64})$/.exec(value)?.[1];
type Field = "token" | "signature";
type Row = {
  readonly task_id: string;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
};
const unavailable = () =>
  new ScheduledTaskError({
    message: "Could not open this computer’s webhook credentials. Check its private storage.",
  });

// The database holds opaque references. Even a reference copied to a different
// task or field cannot authorize that task. A database rollback can still use
// the previous version, but only on a computer with its original private store.
export function makeWebhookCredentials(store: ServerSecretStore.ServerSecretStore["Service"]) {
  const access = (task: string, field: Field) =>
    Buffer.from(JSON.stringify(["sshcode-hook-v1", task, field]));
  const master = store.getOrCreateRandom("webhook-key-v1", 32).pipe(Effect.mapError(unavailable));
  const reference = (key: Uint8Array, aad: Buffer, value: string) =>
    NodeCrypto.createHmac("sha256", key).update("ref\0").update(aad).update(value).digest("hex");
  const protect = (task: string, field: Field, value: string | null) =>
    Effect.gen(function* () {
      if (value === null) return null;
      const key = yield* master;
      const aad = access(task, field);
      const id = reference(key, aad, value);
      const blob = yield* Effect.try({
        try: () => {
          const iv = NodeCrypto.randomBytes(12);
          const aes = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
          aes.setAAD(aad);
          const bytes = Buffer.concat([aes.update(value, "utf8"), aes.final()]);
          return Buffer.concat([iv, aes.getAuthTag(), bytes]);
        },
        catch: unavailable,
      });
      yield* store.set("webhook-" + id, blob, { durable: true }).pipe(Effect.mapError(unavailable));
      return prefix + id;
    });
  const migrate = (task: string, field: Field, value: string | null) =>
    value === null || refId(value) !== undefined
      ? Effect.succeed(value)
      : protect(task, field, value);
  // A list refresh or scheduler tick should not reopen every secret file.
  // One redacted entry per current task/field, bounded even across deletions.
  const opened = new Map<string, { id: string; value: Redacted.Redacted<string> }>();
  const resolve = (task: string, field: Field, ref: string | null) =>
    Effect.gen(function* () {
      if (ref === null) return null;
      const id = refId(ref);
      if (id === undefined) return yield* unavailable();
      const identity = access(task, field).toString("base64url");
      const prior = opened.get(identity);
      if (prior?.id === id) return Redacted.value(prior.value);
      const key = yield* master;
      const stored = yield* store
        .get("webhook-" + id, { privateMaxBytes: 1024 * 1024 })
        .pipe(Effect.mapError(unavailable));
      if (Option.isNone(stored)) return yield* unavailable();
      const blob = stored.value;
      return yield* Effect.try({
        try: () => {
          const aad = access(task, field);
          const aes = NodeCrypto.createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
          aes.setAuthTag(blob.subarray(12, 28));
          aes.setAAD(aad);
          const text = Buffer.concat([aes.update(blob.subarray(28)), aes.final()]).toString("utf8");
          if (reference(key, aad, text) !== id) throw new Error();
          if (opened.size >= 512) opened.delete(opened.keys().next().value!);
          opened.set(identity, { id, value: Redacted.make(text) });
          return text;
        },
        catch: unavailable,
      });
    });
  const read = <R extends Row>(rows: readonly R[]) =>
    Effect.forEach(rows, (row) =>
      row.webhook_token === null && row.webhook_secret === null
        ? Effect.succeed(row)
        : Effect.gen(function* () {
            const webhook_token = yield* resolve(row.task_id, "token", row.webhook_token);
            const webhook_secret = yield* resolve(row.task_id, "signature", row.webhook_secret);
            // The edit mark can use the keyed reference after the secret has been opened.
            return { ...row, webhookSecretRef: row.webhook_secret, webhook_token, webhook_secret };
          }),
    );
  return { protect, migrate, read };
}
