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
export const ApiKeyRequest = Schema.Struct({
  name: ApiKeyName,
  // The standard variable of the provider shown on the card, e.g. OPENROUTER_API_KEY.
  provider: Schema.optional(ApiKeyName),
  syncSupported: Schema.optional(Schema.Literal(true)),
  suggestedScope: Schema.optional(ApiKeyScope),
  suggestedExpiresAt: Schema.optional(ApiKeyExpiry),
  access: Schema.optional(ProjectKeyAccess),
  // The key already saved under this name that only lacks `provider`: the card asks the owner
  // to confirm the provider. Older apps ignore it and show the paste box.
  savedId: Schema.optional(approvalText),
});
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
  tool: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_:@.-]{0,127}$/)),
  variable: ApiKeyName,
  /** Absolute executable path or fixed HTTPS endpoint. No URL credentials, fragments or query. */
  target: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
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
  macManaged: Schema.optional(Schema.Literal(true)),
  proposals: Schema.optional(
    Schema.Array(
      Schema.Struct({
        connection: ApiKeyConnection,
        args: Schema.Array(Schema.String),
        publicOptions: Schema.optional(ApiKeyPublicOptions),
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
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid_project":
        return "Check the provider, key and current default. Change Mac-managed keys on the Mac.";
      case "no_provider":
        return "This key has no provider. Call request_api_key with its name and provider, e.g. OPENROUTER_API_KEY; the user only confirms it, nothing is pasted again.";
      case "invalid_connection":
        return "Propose the exact HTTPS base or executable and public arguments with prepare_api_key, then ask the owner to review it in Settings › API keys. Claude and Codex keep their plan sign-ins.";
      case "owner_required":
        return "Open SSHCode on your computer or use a direct owner connection to manage API keys.";
      case "storage":
        return "SSHCode could not open the saved API keys on this computer. Unlock its keychain, or save the key again in Settings › API keys.";
      case "unavailable":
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
