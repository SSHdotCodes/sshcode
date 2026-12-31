import {
  ApiKeyError,
  ApiKeyMetadata,
  ApiKeyName,
  ApiKeyExpiry,
  ApiKeyConnections,
  type ApiKeyDevice,
  type ApiKeyConnection,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { allowsKeyOrigin } from "./ApiKeyProvider.ts";

export type Writer = ApiKeyDevice;
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Revision = Schema.Struct({
  Mac: Count,
  Remote: Count,
  deleted: Schema.Boolean,
  at: Count,
  by: Schema.Literals(["Mac", "Remote"]),
});
export type Revision = typeof Revision.Type;
export const StoredKey = Schema.Struct({
  ...ApiKeyMetadata.fields,
  staged: Schema.optional(Schema.Literal(true)),
  /** Staged for a request card; waits for finalize instead of being dropped at the next sweep. */
  fromCard: Schema.optional(Schema.Literal(true)),
  revision: Schema.optional(Revision),
  // A committed metadata update can outlive deletion of the previous
  // Keychain entry. Finish that cleanup after a crash.
  retired: Schema.optional(Schema.Array(Schema.String)),
});
export type StoredKey = typeof StoredKey.Type;
export const VALID_KEY_ID = /^[A-Za-z0-9_:-]{1,160}$/;
export const WireKey = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(VALID_KEY_ID)),
  name: ApiKeyName,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  macManaged: Schema.optional(Schema.Literal(true)),
  scope: Schema.Literal("all"),
  threadId: Schema.Null,
  createdAt: Count,
  expiresAt: ApiKeyExpiry,
  revision: Revision,
  connections: ApiKeyConnections,
  provider: ApiKeyMetadata.fields.provider,
  projectKey: ApiKeyMetadata.fields.projectKey,
  projectPermissions: ApiKeyMetadata.fields.projectPermissions,
});
export type WireKey = typeof WireKey.Type;
export type Value = Redacted.Redacted<string>;
export type Change = {
  readonly item: WireKey;
  readonly value?: Value;
  /** This computer's vault has lost the value, so the key stays out of what it sends. */
  readonly lost?: true;
};
/** Vault entry of the key that seals what the two computers send each other. */
export const wrapId = "sshcode.peer.key.v1";
export interface Peer {
  readonly machine: Writer;
  readonly index: Effect.Effect<ReadonlyArray<WireKey>, ApiKeyError>;
  readonly snapshot: Effect.Effect<ReadonlyArray<Change>, ApiKeyError>;
  readonly receive: (changes: ReadonlyArray<Change>) => Effect.Effect<void, ApiKeyError>;
  readonly confirm: (
    device: ApiKeyDevice,
    items: ReadonlyArray<WireKey>,
  ) => Effect.Effect<void, ApiKeyError>;
}

/** Only a provider's default takes its approvals to the other computer. Any other key keeps
 * them on the computer where the owner gave them. */
export const syncsApprovals = (item: Pick<ApiKeyMetadata, "projectKey">) =>
  !!item.projectKey && !item.projectKey.account;

/** Whether two versions of a key go to the same place, so an approval of one holds for the other. */
export const sameDestination = (
  a: Pick<ApiKeyMetadata, "provider" | "projectKey" | "connections">,
  b: Pick<ApiKeyMetadata, "provider" | "projectKey" | "connections">,
) => {
  const proxies = (item: typeof a) => (item.connections ?? []).filter((c) => c.kind === "api");
  return (
    Equal.equals(a.projectKey ?? null, b.projectKey ?? null) &&
    // A provider's default goes to that provider, whatever its request card recorded.
    (syncsApprovals(a) || a.provider === b.provider) &&
    Equal.equals(proxies(a), proxies(b))
  );
};

export function metadata(item: StoredKey): ApiKeyMetadata {
  const { id, name, label, scope, threadId, createdAt, expiresAt, connections, devices } = item;
  return {
    id,
    name,
    label,
    scope,
    threadId,
    createdAt,
    expiresAt,
    ...(connections?.length ? { connections } : {}),
    ...(devices ? { devices } : {}),
    ...(item.provider !== undefined ? { provider: item.provider } : {}),
    ...(item.projectKey !== undefined ? { projectKey: item.projectKey } : {}),
    ...(item.projectPermissions?.length ? { projectPermissions: item.projectPermissions } : {}),
    ...(item.macManaged ? { macManaged: true as const } : {}),
  };
}

export function exportKey(item: StoredKey): WireKey | undefined {
  if (!item.revision || item.staged || item.scope !== "all") return undefined;
  const { id, name, label, createdAt, expiresAt, revision, connections } = item;
  return {
    id,
    name,
    label,
    scope: "all",
    threadId: null,
    createdAt,
    expiresAt,
    revision,
    connections: connections ?? [],
    ...(item.provider !== undefined ? { provider: item.provider } : {}),
    ...(item.projectKey !== undefined ? { projectKey: item.projectKey } : {}),
    ...(item.projectPermissions?.length && syncsApprovals(item)
      ? { projectPermissions: item.projectPermissions }
      : {}),
    ...(item.macManaged ? { macManaged: true as const } : {}),
  };
}

export const active = (item: StoredKey) => !item.revision?.deleted && !item.staged;

export function revised(item: StoredKey, by: Writer, at: number, deleted = false): StoredKey {
  const old = item.revision;
  return {
    ...metadata(item),
    ...(deleted
      ? {
          connections: [],
          label: item.name,
          expiresAt: null,
          provider: undefined,
          projectKey: undefined,
          projectPermissions: undefined,
        }
      : {}),
    devices: [by],
    revision: {
      Mac: (old?.Mac ?? 0) + Number(by === "Mac"),
      Remote: (old?.Remote ?? 0) + Number(by === "Remote"),
      deleted,
      at,
      by,
    },
    ...(item.retired?.length ? { retired: item.retired } : {}),
  };
}

export function sameRevision(a: Revision, b: Revision) {
  return (
    a.Mac === b.Mac &&
    a.Remote === b.Remote &&
    a.by === b.by &&
    a.deleted === b.deleted &&
    a.at === b.at
  );
}

// There are exactly two writers. A phone writes through the selected
// computer. Neither clock nor a missing entry can erase another device's
// work. Concurrent deletes win, then a rotation, then the most recent edit.
export function reconcile(
  local: WireKey,
  incoming: WireKey,
): { winner: WireKey; revision: Revision } {
  const a = local.revision,
    b = incoming.revision;
  if (a.Mac >= b.Mac && a.Remote >= b.Remote) return { winner: local, revision: a };
  if (b.Mac >= a.Mac && b.Remote >= a.Remote) return { winner: incoming, revision: b };
  const order =
    Number(b.deleted) - Number(a.deleted) ||
    incoming.createdAt - local.createdAt ||
    b.at - a.at ||
    (b.by > a.by
      ? 1
      : b.by < a.by
        ? -1
        : incoming.id > local.id
          ? 1
          : incoming.id < local.id
            ? -1
            : b.Mac - a.Mac);
  const winner = order > 0 ? incoming : local;
  return {
    winner,
    revision: {
      ...winner.revision,
      Mac: Math.max(a.Mac, b.Mac),
      Remote: Math.max(a.Remote, b.Remote),
    },
  };
}

export const storageError = () => new ApiKeyError({ reason: "storage" });

export const planTool = /^(?:claude(?:agent|-code)?|codex)(?:$|[._@:-])/i;
export const planCommand = (command: readonly string[]) =>
  command.some((s) => /(?:^|[^\w-])(?:claude(?:agent|-code)?|codex)(?=$|[^\w-])/i.test(s));

// A one-time key keeps its owner-assigned name. Persistent connections
// accept only credential variable names, never arbitrary startup options.
// Names a shell, a loader or a common tool reads by itself: it runs, loads or prints the value,
// or sends traffic by it. The launcher clears the proxy and Modal settings before a command.
const READ_AS_SETTING =
  /^(?:PS[0-4]|EDITOR|VISUAL|PAGER|MANPAGER|LESSOPEN|LESSCLOSE|GLIBC_TUNABLES|OPENSSL_(?:CONF|MODULES|ENGINES)|CLASSPATH|FPATH|INPUTRC|HOSTALIASES|USER|LOGNAME|HOSTNAME|TZ|TZDIR|DISPLAY|OLDPWD|_|TMP|TEMP|TEMPDIR|LC_(?:ALL|COLLATE|CTYPE|MESSAGES|MONETARY|NUMERIC|TIME)|(?:NO|FTP|SOCKS)_PROXY|MODAL_(?:SERVER_URL|CONFIG_PATH|ACCESS_TOKEN|OIDC_.+|OAUTH_.+))$/;

export function safeForOneUse(name: string) {
  return (
    !READ_AS_SETTING.test(name) &&
    !/^(?:(?:T3CODE|SSHCODE|ELECTRON|LD|DYLD|NODE|NPM_CONFIG|SSL_CERT|GIT|SSH|BASH|ZSH|HTTP|HTTPS|ALL|CURL|XDG)_|(?:PYTHON|RUBY|PERL)|(?:PATH|CDPATH|ENV|PWD|IFS|HOME|SHELL|ZDOTDIR|PROMPT_COMMAND|TMPDIR|SHELLOPTS|BASHOPTS|LANG|LOCPATH|GCONV_PATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|JAVA_HOME|REQUESTS_CA_BUNDLE|SSLKEYLOGFILE|RUSTC_WRAPPER|BUN_OPTIONS|DOTNET_STARTUP_HOOKS|TERM)$)/i.test(
      name,
    )
  );
}

export function credentialVariable(name: string) {
  if (name === "MODAL_TOKEN_ID") return true;
  return (
    /^(?:[A-Z][A-Z0-9]*_)*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS|AUTH|AUTHORIZATION)(?:_FILE|_HELPER)?$/.test(
      name,
    ) &&
    !/^(?:T3CODE|SSHCODE|ELECTRON|LD|DYLD|NODE|BASH|ZSH|PYTHON|PERL|RUBY|NPM_CONFIG|SSL_CERT|GIT|SSH)_/.test(
      name,
    )
  );
}

export function validEndpoint(target: string) {
  if (!target.startsWith("https://") || /[?#\\\s]/.test(target)) return false;
  try {
    const url = new URL(target);
    return (
      !url.username &&
      !url.password &&
      (url.href === target || url.origin === target) &&
      !/(?:%2f|%5c|%2e|%25)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export const publicConfigVariable =
  /^(?!(?:T3CODE|SSHCODE|ELECTRON|LD|DYLD|NODE|BASH|ZSH|PYTHON|PERL|RUBY|NPM|SSL|GIT|SSH|CURL|PIP|UV|XDG)_)(?:[A-Z][A-Z0-9]*_)+(?:CONFIG|SETTINGS|CREDENTIALS)(?:_FILE|_PATH)?$/;

export function sameConnectionSlot(a: ApiKeyConnection, b: ApiKeyConnection) {
  return (
    a.device === b.device &&
    a.tool === b.tool &&
    a.kind === b.kind &&
    (a.variable === b.variable || (a.delivery === "stdin" && b.delivery === "stdin"))
  );
}

export function validateConnection(
  binding: ApiKeyConnection,
  key: string | Pick<ApiKeyMetadata, "name" | "provider">,
) {
  const name = typeof key === "string" ? key : key.name;
  const { tool, kind, variable, target, resolved, delivery, argsDigest, baseVariable } = binding;
  if (
    (!credentialVariable(variable) &&
      !(delivery === "file" && publicConfigVariable.test(variable))) ||
    (binding.fileTemplate !== undefined &&
      (delivery !== "file" ||
        binding.fileTemplate.includes("\0") ||
        binding.fileTemplate.split("{{KEY}}").length !== 2)) ||
    name === "GEMINI_API_KEY_AUTO" ||
    (binding.providerProxy
      ? !validEndpoint(target)
      : target.startsWith("https:") && !allowsKeyOrigin(key, target)) ||
    (binding.optionsDigest !== undefined && kind !== "mcp") ||
    !target ||
    Array.from(target).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return false;
  if (kind === "api")
    return (
      delivery === "env" &&
      !baseVariable &&
      !argsDigest &&
      !resolved &&
      validEndpoint(target) &&
      tool === "api" &&
      variable === "API_KEY"
    );
  if (kind === "harness") {
    // Only a scoped local request handle goes into the model's environment.
    return (
      !planTool.test(tool) &&
      delivery === "env" &&
      validEndpoint(target) &&
      argsDigest === undefined &&
      resolved === undefined &&
      !!baseVariable &&
      /^(?:[A-Z][A-Z0-9]*_)*(?:BASE_URL|API_BASE|API_URL|ENDPOINT)$/.test(baseVariable) &&
      !/^(?:T3CODE|SSHCODE|ELECTRON|LD|DYLD|NODE|BASH|ZSH|PYTHON|PERL|RUBY|NPM_CONFIG|SSL_CERT|GIT|SSH)_/.test(
        baseVariable,
      )
    );
  }
  if (baseVariable || (planTool.test(tool) && kind !== "mcp")) return false;
  if (kind === "mcp") {
    if (validEndpoint(target))
      return argsDigest === undefined && resolved === undefined && delivery === "env";
    if (delivery !== "env" && delivery !== "file") return false;
  }
  return (
    isProgramPath(target) && (resolved === undefined || isProgramPath(resolved)) && !!argsDigest
  );
}

/** An absolute path without a detour, to anything but a program with its own plan sign-in. */
const isProgramPath = (path: string) =>
  path.startsWith("/") &&
  !path.includes("\0") &&
  !/(?:\/\.{1,2}(?:\/|$)|\/\/|\/$)/.test(path) &&
  !planTool.test(path.slice(path.lastIndexOf("/") + 1));

/**
 * Whether a typed program is the approved one. `real` is where the typed path leads. An approved
 * link runs under its own name, as a virtual environment's python must, and only while it leads
 * where it did when the owner saw it.
 */
export const isApprovedProgram = (
  { target, resolved }: Pick<ApiKeyConnection, "target" | "resolved">,
  typed: string,
  real: string,
) => (resolved === undefined ? target === real : target === typed && resolved === real);
