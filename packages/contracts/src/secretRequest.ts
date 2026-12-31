import * as Schema from "effect/Schema";
import {
  ApiKeyExpiry,
  ApiKeyScope,
  savedKeyProvider,
  type ApiKeyMetadata,
  type ApiKeyRequest,
} from "./apiKey.ts";
import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import { assignedProjectKey, mentionedProvider } from "./projectKeys.ts";

/**
 * Every secret card's turn item id starts with this. The chat list finds pending cards by
 * it on the primary key, because no index holds a turn item's type.
 */
export const SECRET_REQUEST_TURN_ITEM_ID_PREFIX = "turn-item:secret-request:";

// A name made only of these words, such as API_KEY, does not say which secret it is.
const GENERIC_NAME =
  /^(?:(?:ACCESS|ADMIN|API|APP|AUTH|BEARER|CLIENT|DATABASE|DB|ID|KEY|MY|PASSWORD|PRIVATE|PUBLIC|ROOT|SECRET|SERVICE|SIGNING|SUDO|TOKEN|URL|USER|WEBHOOK)(?:_|$))+$/;
/** The variable names a card's label spells out, e.g. PI_ANTHROPIC_API_KEY. */
export const secretNames = (label: string) =>
  [...new Set(label.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g))].filter(
    (name) => !GENERIC_NAME.test(name),
  );

// Words for a secret that a saved API key is not, even when it belongs to the same provider.
const OTHER_SECRET =
  /(?:^|[^a-z])(?:admin|deploy|encryption|id|passphrase|password|private[ _-]key|public|recovery|refresh|signing|ssh|webhook)(?:[^a-z]|$)/i;
const stripHidden = (text: string) =>
  text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
/**
 * Whether a label asks for a provider's API key. What stands in brackets only adds detail, so
 * "Signing secret (OPENAI_API_KEY)" does not ask for that key.
 */
const asksForKey = (label: string) =>
  /(?:^|[^a-z])(?:key|token)(?:[^a-z]|$)/i.test(label.replace(/[([][^()[\]]*[)\]]/g, " ")) &&
  !OTHER_SECRET.test(label);

/**
 * Whether a card may offer the owner this saved key instead of a paste. The card lists by this
 * rule and the server checks the answer by it. Only all-chat keys: another chat's own key never
 * fits. A key card also needs the key to go to the very provider the card names, since choosing
 * one approves it there. Any other card must ask for an API key, since choosing one copies it.
 */
export function fitsSecretRequest(
  request: {
    readonly label: string;
    readonly fields?: ReadonlyArray<unknown> | undefined;
    readonly apiKey?: typeof ApiKeyRequest.Type | undefined;
  },
  key: ApiKeyMetadata,
): boolean {
  const { apiKey } = request;
  const label = stripHidden(request.label);
  const assigned = assignedProjectKey(key);
  if (
    // Such a card has no paste box: it asks for parts, an approval or one key's provider.
    request.fields ||
    apiKey?.access ||
    apiKey?.savedId !== undefined ||
    apiKey?.connect !== undefined ||
    key.scope !== "all" ||
    key.threadId !== null ||
    key.name === "GEMINI_API_KEY_AUTO" ||
    // Half a Modal pair, or a key the owner set up for a proxy instead of its provider.
    key.projectKey?.pairId ||
    key.connections?.some((c) => c.kind === "api" && c.providerProxy) ||
    // Approvals of a default the Mac manages can only be given on the Mac.
    (key.originalMacCopy && (!key.macManaged || (assigned && !assigned.account)))
  )
    return false;
  const wanted =
    apiKey?.provider ?? mentionedProvider(apiKey ? `${apiKey.name} ${label}` : label)?.provider;
  const provider = savedKeyProvider(key);
  if (apiKey) return wanted !== undefined && provider?.provider === wanted;
  if (!asksForKey(label)) return false;
  const names = secretNames(label);
  return (
    names.includes(key.name) ||
    (assigned !== undefined && !assigned.account && names.includes(assigned.provider)) ||
    (wanted !== undefined && (provider ?? mentionedProvider(key.name))?.provider === wanted)
  );
}

/**
 * The user's answer to an agent's request for a secret. A saved value is kept
 * by the server under a one-use SecretRef; the thread learns only status and handles.
 * A card with `fields` is saved with `secrets`, one per field in order; only
 * servers that ask with `fields` ever receive that shape.
 */
export const SecretRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    // `itself` on an answer: the card the owner pressed said that commands of this chat get the
    // key itself too. An app from before never sends it, and its yes covers the address only.
    Schema.Struct({
      type: Schema.Literal("save"),
      secret: TrimmedNonEmptyString,
      scope: Schema.optional(ApiKeyScope),
      expiresAt: Schema.optional(ApiKeyExpiry),
      itself: Schema.optional(Schema.Literal(true)),
    }),
    Schema.Struct({
      type: Schema.Literal("save"),
      secrets: Schema.Array(TrimmedNonEmptyString),
    }),
    Schema.Struct({
      type: Schema.Literal("approve-project"),
      scope: Schema.Literals(["chat", "repo"]),
      itself: Schema.optional(Schema.Literal(true)),
    }),
    // A key the owner saved before, picked on the card instead of pasting it again.
    Schema.Struct({
      type: Schema.Literal("use-saved"),
      keyId: TrimmedNonEmptyString,
      itself: Schema.optional(Schema.Literal(true)),
    }),
    // Allows exactly the program or address the server's own card names.
    Schema.Struct({
      type: Schema.Literal("connect"),
      itself: Schema.optional(Schema.Literal(true)),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
  ]),
});
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

const SECRET_REQUEST_FAILURE_MESSAGES = {
  project_changed: "The chat, repo or keys changed. Ask for a new access card.",
  load_failed: "Could not load the secret request.",
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  thread_unavailable: "This chat is archived or removed. Reopen it before answering.",
  settings_write_required:
    "Answer this over a direct connection to the chat’s computer: in SSHCode there, or on a phone you added. A shared chat cannot answer it. The card stays open.",
  store_failed:
    "Could not store the secret. If the keychain or keyring of the chat’s computer is locked, unlock it and answer again.",
  saved_key_unavailable:
    "That saved key was changed, removed or expired. Pick another one, or paste the key.",
  proposal_ended: "This request ended: a day passed, or the key changed. The agent can ask again.",
  record_failed: "Saved the secret, but could not update the request.",
  invalid_ref: "That secretRef is not valid.",
  read_failed: "Could not read the secret.",
  ref_unavailable:
    "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
  consume_failed: "Could not use that secretRef. Try again.",
  value_gone:
    "This saved secret was already used, or deleted after 24 hours. Ask again with request_secret and a new clientRequestId.",
} as const;

export const SecretRequestFailureReason = Schema.Literals(
  Object.keys(SECRET_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_REQUEST_FAILURE_MESSAGES
  >,
);
export type SecretRequestFailureReason = typeof SecretRequestFailureReason.Type;

/** Answering a request or using its ref failed; the message is shown to users and agents. */
export class SecretRequestError extends Schema.TaggedError<SecretRequestError>()(
  "SecretRequestError",
  {
    reason: SecretRequestFailureReason,
    /** Safe, plain-language guidance (for example when the OS key store is full or locked). */
    detail: Schema.optional(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? SECRET_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}
