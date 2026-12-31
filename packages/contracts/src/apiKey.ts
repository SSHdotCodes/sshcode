import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  conflictsWithProjectProvider,
  assignedProjectKey,
  isModalPart,
  ProjectKey,
  ProjectKeyUsage,
  projectProvider,
  projectProviders,
  type ProjectProvider,
} from "./projectKeys.ts";
export * from "./projectKeys.ts";

export const ApiKeyName = Schema.String.check(Schema.isPattern(/^[A-Z_][A-Z0-9_]{0,127}$/));
export const ApiKeyScope = Schema.Literals(["chat", "all"]);
export type ApiKeyScope = typeof ApiKeyScope.Type;
export const ApiKeyExpiry = Schema.NullOr(Schema.Finite.check(Schema.isGreaterThan(0)));
export const ApiKeyDevice = Schema.Literals(["Mac", "Remote"]);
export type ApiKeyDevice = typeof ApiKeyDevice.Type;
const approvalText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);
const repositoryPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^\/[^\p{Cc}]+$/u),
);
export const KeyRepo = Schema.Struct({
  root: repositoryPath,
  name: approvalText,
  otherRoot: Schema.optional(repositoryPath),
});
export type KeyRepo = typeof KeyRepo.Type;
export const KeyChat = Schema.Struct({ device: ApiKeyDevice, id: ThreadId, title: approvalText });
export type KeyChat = typeof KeyChat.Type;
const toolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_:@.-]{0,127}$/));
export const ProjectPermission = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/)),
  chat: KeyChat,
  // The name this chat asked for, when the owner answered with a key saved under another one.
  name: Schema.optional(ApiKeyName),
  // Present only when the owner explicitly chose "All chats in this repo".
  repo: Schema.optional(KeyRepo),
  at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  provider: ApiKeyName,
  endpoint: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  partnerId: Schema.optional(approvalText),
  // The owner was told that commands get the key itself too, not only the address. It counts for
  // this chat and its subagents on the chat's computer, never for the other chats of a repo.
  // Builds from before read the approval without it: the address, as they always did.
  itself: Schema.optional(Schema.Literal(true)),
});
export type ProjectPermission = typeof ProjectPermission.Type;
export const ProjectKeyAccess = Schema.Struct({
  chat: KeyChat,
  repo: Schema.optional(KeyRepo),
  keys: Schema.Array(
    Schema.Struct({
      name: ApiKeyName,
      variable: ApiKeyName,
      savedAs: ApiKeyName,
      id: approvalText,
      title: approvalText,
      endpoint: ProjectPermission.fields.endpoint,
      partnerId: Schema.optional(approvalText),
      // Always false now: approvals cover the chat. Older apps still read the field.
      once: Schema.Boolean,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type ProjectKeyAccess = typeof ProjectKeyAccess.Type;
/** Only non-secret MCP options specified when proposing a connection. Only their digest
 * is stored. They have to match the transport settings at launch. */
export const ApiKeyPublicOptions = Schema.Array(
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_-]{0,127}$/)),
    value: Schema.String.check(Schema.isMaxLength(2048)),
  }),
).check(Schema.isMaxLength(32));
export type ApiKeyPublicOptions = typeof ApiKeyPublicOptions.Type;
export const ApiKeyConnection = Schema.Struct({
  device: ApiKeyDevice,
  kind: Schema.Literals(["harness", "mcp", "command", "service", "job", "api"]),
  tool: toolName,
  variable: ApiKeyName,
  /** Absolute executable path or fixed HTTPS endpoint. No URL credentials, fragments or query. */
  target: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  /** Where `target` led when it was proposed, if it is a link. It runs only while it leads there. */
  resolved: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  argsDigest: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  optionsDigest: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  baseVariable: Schema.optional(ApiKeyName),
  /** A public config template. The marker is expanded only in a private descriptor. */
  fileTemplate: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  /** The owner reviewed an endpoint outside this credential's default origin. */
  providerProxy: Schema.optional(Schema.Literal(true)),
  delivery: Schema.Literals(["env", "stdin", "helper", "file"]),
});
export type ApiKeyConnection = typeof ApiKeyConnection.Type;
/** What an agent asks the owner to give a key to. Only the digests are kept once it is allowed. */
export const ApiKeyProposal = Schema.Struct({
  connection: ApiKeyConnection,
  args: Schema.Array(Schema.String),
  publicOptions: Schema.optional(ApiKeyPublicOptions),
  /** Allowing it also lets the commands of the chat that asks get the key itself. */
  forChat: Schema.optional(Schema.Literal(true)),
});
export type ApiKeyProposal = typeof ApiKeyProposal.Type;
export const ApiKeyRequest = Schema.Struct({
  name: ApiKeyName,
  // The standard variable of the provider shown on the card, e.g. OPENROUTER_API_KEY.
  provider: Schema.optional(ApiKeyName),
  syncSupported: Schema.optional(Schema.Literal(true)),
  // The chat's computer has no second one, so the card names no computer.
  alone: Schema.optional(Schema.Literal(true)),
  suggestedScope: Schema.optional(ApiKeyScope),
  suggestedExpiresAt: Schema.optional(ApiKeyExpiry),
  access: Schema.optional(ProjectKeyAccess),
  // A yes on this card lets commands of this chat get the key itself too, and the card says so.
  // A card from before lacks it and promises the provider's address only.
  itself: Schema.optional(Schema.Literal(true)),
  // The key already saved under this name that only lacks `provider`: the card asks the owner
  // to confirm the provider. Older apps ignore it and show the paste box.
  savedId: Schema.optional(approvalText),
  // A saved key an agent wants for a program or address: the card asks the owner to allow
  // exactly this. Older apps ignore it and show the paste box, which the server refuses.
  connect: Schema.optional(
    Schema.Struct({
      keyId: approvalText,
      ...ApiKeyProposal.fields,
      /** When the request ends by itself. */
      until: Schema.Number,
    }),
  ),
});
export type ApiKeyRequest = typeof ApiKeyRequest.Type;
export const ApiKeyConnections = Schema.Array(ApiKeyConnection).check(Schema.isMaxLength(256));
export const ApiKeyMetadata = Schema.Struct({
  id: Schema.String,
  name: ApiKeyName,
  label: TrimmedNonEmptyString,
  scope: ApiKeyScope,
  threadId: Schema.NullOr(ThreadId),
  createdAt: Schema.Number,
  expiresAt: ApiKeyExpiry,
  /** Confirmed on this revision. Web clients never see sync packets or values. */
  devices: Schema.optional(Schema.Array(ApiKeyDevice)),
  storedOn: Schema.optional(ApiKeyDevice),
  // Owner-only readback, never stored: the key's computer has no second one, so no line about
  // the key names a computer.
  alone: Schema.optional(Schema.Literal(true)),
  macManaged: Schema.optional(Schema.Literal(true)),
  proposals: Schema.optional(
    Schema.Array(
      Schema.Struct({
        ...ApiKeyProposal.fields,
        /** The chat whose card asks for it. */
        threadId: Schema.optional(ThreadId),
      }),
    ),
  ),
  originalMacCopy: Schema.optional(Schema.Literal(true)),
  connections: Schema.optional(ApiKeyConnections),
  // The provider the owner saw on the request card. The key goes only to its origin.
  provider: Schema.optional(ApiKeyName),
  // A cleared choice stays null. Its key is still for projects and must
  // never become an implicit provider credential when the alias is removed.
  projectKey: Schema.optional(Schema.NullOr(ProjectKey)),
  projectPermissions: Schema.optional(
    Schema.Array(ProjectPermission).check(Schema.isMaxLength(64)),
  ),
  // Owner-only readback. Never stored on credentials or sent to agents.
  projectUsage: Schema.optional(Schema.Array(ProjectKeyUsage)),
  projectUsageUnavailable: Schema.optional(Schema.Literal(true)),
});
export type ApiKeyMetadata = typeof ApiKeyMetadata.Type;
export const ApiKeyUpdateInput = Schema.Struct({ id: Schema.String, expiresAt: ApiKeyExpiry });
export const ApiKeyDeleteInput = Schema.Struct({ id: Schema.String });
const SavedModalPart = Schema.Struct({ id: TrimmedNonEmptyString, expiresAt: ApiKeyExpiry });
export const ModalKeyEdit = Schema.Struct({
  action: Schema.Literal("modal-default"),
  previous: Schema.NullOr(TrimmedNonEmptyString),
  account: Schema.optional(TrimmedNonEmptyString),
  selection: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("clear") }),
    Schema.Struct({
      kind: Schema.Literal("saved"),
      tokenId: SavedModalPart,
      tokenSecret: SavedModalPart,
      expiresAt: Schema.optional(ApiKeyExpiry),
    }),
    Schema.Struct({
      kind: Schema.Literal("paste"),
      tokenId: Schema.RedactedFromValue(Schema.String),
      tokenSecret: Schema.RedactedFromValue(Schema.String),
      expiresAt: ApiKeyExpiry,
    }),
  ]),
});
export type ModalKeyEdit = typeof ModalKeyEdit.Type;

export const ApiKeyManageInput = Schema.Union([
  ModalKeyEdit,
  Schema.Struct({
    action: Schema.Literal("revoke-project"),
    approvalId: ProjectPermission.fields.id,
  }),
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({
    action: Schema.Literal("assign"),
    id: TrimmedNonEmptyString,
    previous: Schema.NullOr(ProjectKey),
    expiry: Schema.optional(Schema.Struct({ previous: ApiKeyExpiry, expiresAt: ApiKeyExpiry })),
    projectKey: Schema.NullOr(ProjectKey),
    replaceId: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("add-project"),
    expiresAt: ApiKeyExpiry,
    name: ApiKeyName,
    secret: Schema.RedactedFromValue(Schema.String),
    projectKey: ProjectKey,
    replaceId: Schema.NullOr(TrimmedNonEmptyString),
  }),
  // The owner can add or rotate an all-chat key directly in Settings.
  // Null means insert only. A replacement must name the current key id.
  Schema.Struct({
    action: Schema.Literal("save"),
    name: ApiKeyName,
    replaceId: Schema.NullOr(TrimmedNonEmptyString),
    secret: Schema.RedactedFromValue(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literals(["connect", "disconnect", "dismiss"]),
    id: Schema.String,
    connection: ApiKeyConnection,
    /** Sent with "connect" by Settings that showed what `forChat` on the request means. */
    forChat: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({ action: Schema.Literal("update"), ...ApiKeyUpdateInput.fields }),
  Schema.Struct({ action: Schema.Literal("delete"), ...ApiKeyDeleteInput.fields }),
]);
export type ApiKeyManageInput = typeof ApiKeyManageInput.Type;
export class ApiKeyError extends Schema.TaggedError<ApiKeyError>()("ApiKeyError", {
  reason: Schema.Literals([
    "storage",
    "unavailable",
    "invalid_expiry",
    "invalid_key",
    "invalid_ticket",
    "owner_required",
    "invalid_connection",
    "invalid_project",
    "no_provider",
  ]),
  /** An `invalid_ticket` that was redeemed before: each ticket works once. */
  used: Schema.optional(Schema.Boolean),
  /** What is wrong with this very `invalid_connection`, and what to pass instead. */
  detail: Schema.optional(Schema.String),
  /** An `unavailable` key saved or asked for under a name programs read as a setting. */
  setting: Schema.optional(Schema.String),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid_project":
        return "Check the provider, key and current default.";
      case "no_provider":
        return "Call request_api_key with the key's name to confirm its provider.";
      case "invalid_connection":
        return (
          this.detail ??
          "Pass connect with the absolute path of the program and its public args, or an HTTPS address. The owner is asked on a card. Claude and Codex keep their plan sign-ins."
        );
      case "owner_required":
        return "Manage API keys in SSHCode on the computer itself, or on a phone you added.";
      case "storage":
        return (
          this.detail ??
          "SSHCode could not open the saved API keys on this computer. Unlock its keychain, or save the key again in Settings › Providers."
        );
      case "unavailable":
        if (this.setting !== undefined)
          return `Programs read ${this.setting} as a setting, so no command gets a key under that name. Call request_api_key with {"name":"MY_${this.setting}"}.`;
        return "This API key is missing, expired, or unavailable to this chat. Use request_api_key.";
      case "invalid_expiry":
        return "Choose an expiry in the future, or Never.";
      case "invalid_key":
        return "Enter a nonempty API key without null characters (up to 16 KB).";
      case "invalid_ticket":
        return this.used === true
          ? "This API key ticket was already used; each ticket works once. Call prepare_api_key again for a new one."
          : "This API key ticket expired or was already used. Call prepare_api_key again.";
    }
  }
}

// Exact names only. Do not infer a credential's issuer from its value, a
// project's settings, request text, a suffix match or the calling program.
// A path supplied to a command is relative to one of these fixed origins.
const providers = new Map<string, string>([
  ["OPENAI_API_KEY", "https://api.openai.com"],
  ["ANTHROPIC_API_KEY", "https://api.anthropic.com"],
  ["GEMINI_API_KEY", "https://generativelanguage.googleapis.com"],
  ["GOOGLE_GENERATIVE_AI_API_KEY", "https://generativelanguage.googleapis.com"],
  ["OPENROUTER_API_KEY", "https://openrouter.ai"],
  ["MISTRAL_API_KEY", "https://api.mistral.ai"],
  ["MISTRAL_STUDIO_API_KEY", "https://api.mistral.ai"],
  ["HF_TOKEN", "https://huggingface.co"],
  ["HUGGINGFACE_API_KEY", "https://huggingface.co"],
  ["HUGGING_FACE_HUB_TOKEN", "https://huggingface.co"],
  ["X_API_BEARER_TOKEN", "https://api.x.com"],
  ["XAI_API_KEY", "https://api.x.ai"],
  ["DEEPSEEK_API_KEY", "https://api.deepseek.com"],
]);

export const defaultApiKeyOrigin = (name: string): string | undefined => providers.get(name);

/** A provider an agent may name for a key, shown on the owner's card. It must be a
 * known single-part provider and cannot contradict the key's own name. */
export function requestedKeyProvider(name: string, provider: string) {
  const found = projectProviders.find((p) => p.provider === provider && !isModalPart(p.provider));
  const named = defaultApiKeyOrigin(name);
  if (
    !found ||
    name === "GEMINI_API_KEY_AUTO" ||
    conflictsWithProjectProvider(name, found) ||
    (named && named !== new URL(found.origin).origin)
  )
    return;
  return found;
}

/** The card's default for a name ending in a provider's variable, e.g. ASIDE_OPENROUTER_API_KEY.
 * Cloud resellers' keys (AZURE_OPENAI_API_KEY) belong to another service: no default. */
export function suggestedKeyProvider(name: string) {
  if (/(^|_)AZURE(_|$)/.test(name)) return undefined;
  return projectProviders.find(
    (p) =>
      (name === p.provider || name.endsWith("_" + p.provider)) &&
      !!requestedKeyProvider(name, p.provider),
  )?.provider;
}

/** A key's name as people say it: PARALLEL_API_KEY is "Parallel". */
export function spokenKeyName(name: string) {
  const words = name
    .replace(/_(?:API_)?(?:KEY|TOKEN|SECRET)$/, "")
    .split("_")
    .filter(Boolean);
  return words.length === 0 || /^(?:API|AUTH|KEY|MY|SECRET|TOKEN)$/.test(words.join("_"))
    ? name
    : words.map((word) => word[0] + word.slice(1).toLowerCase()).join(" ");
}

const INTERPRETER =
  /^(?:python|pypy|node|bun|ruby|perl|php|lua|Rscript|bash|dash|zsh|fish|sh)[\d.]*$/;
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/**
 * What a proposal gives the key to, as the owner knows it: a script, a program, an MCP server or
 * an address. An interpreter counts as its script only when that comes first, because options
 * before it can run something else, and a link only when it leads to an interpreter too.
 */
export function proposalSubject({
  connection,
  args,
}: {
  readonly connection: Pick<ApiKeyConnection, "kind" | "target" | "tool"> &
    Partial<Pick<ApiKeyConnection, "resolved">>;
  readonly args: readonly string[];
}) {
  const { kind, target, tool, resolved = target } = connection;
  if (kind === "mcp" || kind === "harness") return tool;
  if (kind === "api") return /^https:\/\/([^/]+)/i.exec(target)?.[1] ?? target;
  const program = fileName(target);
  const script = args[0];
  return script !== undefined &&
    INTERPRETER.test(program) &&
    INTERPRETER.test(fileName(resolved)) &&
    /^[^-].*(?:\/[^/]+|\.(?:[cm]?[jt]s|py|rb|pl|php|lua|r|sh))$/i.test(script)
    ? fileName(script)
    : program;
}

/** Where a key may be sent by default: its exact standard name, or the provider recorded
 * from its card. A record that contradicts the name has no destination at all. */
export function keyDestination(item: Pick<ApiKeyMetadata, "name" | "provider">) {
  if (item.provider === undefined) return defaultApiKeyOrigin(item.name);
  return requestedKeyProvider(item.name, item.provider)?.origin;
}

/** The provider a saved key belongs to: its project default, else the one its card or name set. */
export function savedKeyProvider(key: ApiKeyMetadata): ProjectProvider | undefined {
  const assigned = assignedProjectKey(key);
  if (assigned) return projectProvider(assigned);
  const origin = keyDestination(key);
  return origin === undefined ? undefined : projectProviders.find((p) => p.origin === origin);
}
