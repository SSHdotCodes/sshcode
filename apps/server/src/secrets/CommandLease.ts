// @effect-diagnostics nodeBuiltinImport:off -- Same-user CLI authenticates the local launch before reading the OS vault.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import { ApiKeyName, MODAL_ID, MODAL_SECRET, ProjectKeyAccess, ThreadId } from "@t3tools/contracts";
import { active, safeForOneUse, VALID_KEY_ID, type StoredKey } from "./ApiKeyLedger.ts";
import { validCommand } from "./ProjectAccess.ts";

// Only the launcher and the local server consult this OS keyring entry. It is
// per installation and never synchronized, put in argv or sent over the socket.
export const launchAccount = "sshcode.command-proof.v1";
export const tokenPattern = /^[a-f0-9]{64}$/;
const id = Schema.String.check(Schema.isPattern(VALID_KEY_ID));
const lease = Schema.Struct({
  local: Schema.Array(
    Schema.Struct({
      name: ApiKeyName,
      variable: ApiKeyName,
      token: Schema.String.check(Schema.isPattern(tokenPattern)),
      prefix: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(20)),
  modal: Schema.optional(Schema.Struct({ id, secret: id })),
  /** Keys without a known address: the command gets each one under these variables. */
  native: Schema.optional(
    Schema.Array(
      Schema.Struct({ id, variables: Schema.Array(ApiKeyName).check(Schema.isMinLength(1)) }),
    ).check(Schema.isMaxLength(20)),
  ),
  /**
   * What the launcher looks for in the key list once the server is gone. Only a command that
   * holds every key itself gets it, from a server that says so when it ends a command on purpose.
   */
  watch: Schema.optional(
    Schema.Struct({
      access: ProjectKeyAccess,
      ancestors: Schema.Array(ThreadId).check(Schema.isMaxLength(64)),
      /** One for each key of `access`, in its order. */
      grants: Schema.Array(
        Schema.Struct({
          approvalId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
          itself: Schema.optional(Schema.Literal(true)),
        }),
      ).check(Schema.isMaxLength(20)),
    }),
  ),
});
export type CommandLease = typeof lease.Type;
/** The launcher reads its lease in one piece of at most this many bytes. */
export const LEASE_BYTES = 16384;
/**
 * What the server writes before it ends a command on purpose: a revoked approval, a removed or
 * expired key, a chat that is shared now. A connection that closes without it means that the
 * server stopped.
 */
export const LEASE_ENDED = "end\n";

/** Whether the key list still gives a command what its lease gave it. */
export function leaseStands(
  rows: readonly StoredKey[],
  { access, ancestors, grants }: NonNullable<CommandLease["watch"]>,
  now: number,
) {
  if (grants.length !== access.keys.length) return false;
  const stored = (id: string | undefined) => {
    const row = id === undefined ? undefined : rows.find((r) => r.id === id);
    return id === undefined || (!!row && active(row) && (row.expiresAt ?? Infinity) > now);
  };
  return (
    access.keys.every((key) => stored(key.id) && stored(key.partnerId)) &&
    validCommand(
      rows,
      access.chat.id,
      { chat: access.chat, ...(access.repo ? { repo: access.repo } : {}), ancestors },
      access.keys.map((key, index) => {
        const { approvalId, itself } = grants[index]!;
        return { key, ...(approvalId ? { approvalId } : {}), ...(itself ? { itself } : {}) };
      }),
    )
  );
}
export const encodeLease = Schema.encodeSync(Schema.fromJsonString(lease));
export const decodeLease = Schema.decodeUnknownSync(Schema.fromJsonString(lease));

// A hostile process can bind a fake port. Never let it select an entry for
// environment delivery. The nonce is chosen by this invocation of the CLI.
export function launchProof(
  secret: string,
  nonce: string,
  cwd: string,
  ticket: string,
  body: string,
) {
  if (!tokenPattern.test(secret) || !tokenPattern.test(nonce)) throw new Error();
  return NodeCrypto.createHmac("sha256", Buffer.from(secret, "hex"))
    .update([launchAccount, nonce, cwd, ticket, body].join("\0"))
    .digest("hex");
}

// The CLI's proof that it runs as the OS user who owns the vault. The gate
// checks it before handing out any command token, so a ticket read from
// another account's process list launches nothing.
export function callerProof(secret: string, nonce: string, cwd: string, ticket: string) {
  if (!tokenPattern.test(secret) || !tokenPattern.test(nonce)) throw new Error();
  return NodeCrypto.createHmac("sha256", Buffer.from(secret, "hex"))
    .update(["sshcode.command-caller.v1", nonce, cwd, ticket].join("\0"))
    .digest("hex");
}

// SDK roots differ. Include the version exactly once. Keep the original
// SSHCODE_API_BASE available for commands written against the earlier gate.
const bases: Record<string, [string, string][]> = {
  OPENAI_API_KEY: [
    ["OPENAI_BASE_URL", "/v1"],
    ["OPENAI_API_BASE", "/v1"],
  ],
  ANTHROPIC_API_KEY: [["ANTHROPIC_BASE_URL", ""]],
  GEMINI_API_KEY: [
    ["GOOGLE_GEMINI_BASE_URL", ""],
    ["GEMINI_BASE_URL", ""],
  ],
  GOOGLE_GENERATIVE_AI_API_KEY: [
    ["GOOGLE_GEMINI_BASE_URL", ""],
    ["GEMINI_BASE_URL", ""],
  ],
  OPENROUTER_API_KEY: [
    ["OPENROUTER_BASE_URL", "/api/v1"],
    ["OPENROUTER_API_BASE", "/api/v1"],
  ],
  MISTRAL_API_KEY: [
    ["MISTRAL_BASE_URL", ""],
    ["MISTRAL_SERVER_URL", ""],
  ],
  HF_TOKEN: [["HF_ENDPOINT", ""]],
  GROQ_API_KEY: [["GROQ_BASE_URL", ""]],
  TOGETHER_API_KEY: [["TOGETHER_BASE_URL", "/v1"]],
  DEEPSEEK_API_KEY: [["DEEPSEEK_BASE_URL", ""]],
  XAI_API_KEY: [
    ["XAI_API_BASE", "/v1"],
    ["XAI_BASE_URL", "/v1"],
  ],
  FIREWORKS_API_KEY: [["FIREWORKS_BASE_URL", "/inference/v1"]],
  PERPLEXITY_API_KEY: [["PERPLEXITY_BASE_URL", ""]],
  GITHUB_TOKEN: [["GITHUB_API_URL", ""]],
  REPLICATE_API_TOKEN: [["REPLICATE_API_BASE_URL", ""]],
  WANDB_API_KEY: [["WANDB_BASE_URL", ""]],
};

/** Only derived placeholder variables travel to an HTTP client. An environment
 * credential is resolved locally, never accepted in a response from a server. */
export function sdkVariables(entries: CommandLease["local"], port: number) {
  const vars: Record<string, string> = Object.create(null);
  const base = "http://127.0.0.1:" + port;
  const put = (name: string, value: string) => {
    if (
      !safeForOneUse(name) ||
      name === MODAL_ID ||
      name === MODAL_SECRET ||
      (vars[name] !== undefined && vars[name] !== value)
    )
      throw new Error();
    vars[name] = value;
  };
  if (entries.length) vars.SSHCODE_API_BASE = base;
  for (const { name, variable, token, prefix } of entries) {
    put(variable, token);
    put(name, token);
    const config = bases[variable];
    if (config) {
      for (const [key, path] of config) put(key, base + (prefix ? "" : path));
    } else {
      const root = variable.replace(/_(?:API_KEY|API_TOKEN|KEY|TOKEN|SECRET)$/, "");
      put(root + "_BASE_URL", base);
    }
  }
  return vars;
}
