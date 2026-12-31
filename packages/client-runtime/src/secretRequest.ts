export * from "./projectKeys.ts";
export * from "./keyAccess.ts";
export * from "./connectRequest.ts";
import {
  assignedProjectKey,
  defaultApiKeyOrigin,
  fitsSecretRequest,
  requestedKeyProvider,
  savedKeyProvider,
  secretNames,
} from "@t3tools/contracts";
import type {
  ApiKeyRequest,
  OrchestrationV2TurnItem,
  SecretRequestAnswerInput,
  ApiKeyScope,
  ApiKeyManageInput,
  ApiKeyMetadata,
  ApiKeyConnection,
} from "@t3tools/contracts";

import * as Redacted from "effect/Redacted";
import * as DateTime from "effect/DateTime";
import { privacyLabel } from "./privacy.ts";
import { connectDetails, connectionNames, keySiteLabel } from "./connectRequest.ts";
import { accessDetails, KEY_ITSELF, type AccessScope } from "./keyAccess.ts";
import { notificationMessageId } from "./work-log/restartNotice.ts";

/** Create a one-shot command, never a query, draft or setting. */
export function apiKeySaveInput(
  name: string,
  secret: string,
  replaceId: string | null,
): Extract<ApiKeyManageInput, { action: "save" }> | undefined {
  const key = name.trim(),
    value = secret.trim();
  if (
    !/^[A-Z_][A-Z0-9_]{0,127}$/.test(key) ||
    !value ||
    value.length > 16384 ||
    value.includes("\0") ||
    key === value
  )
    return;
  return { action: "save", name: key, replaceId, secret: Redacted.make(value) };
}

/** The placeholder inserted into a message in place of a saved API key value. */
export const formatComposerSecretPlaceholder = (name: string) => `{{${name.trim()}}}`;

/**
 * Validates and builds the one-shot `saveApiKey` input for a secret added from
 * the composer. Error copy is static and never echoes the secret value.
 */
export function composerSecretInput(
  name: string,
  secret: string,
):
  | { readonly name: string; readonly input: Extract<ApiKeyManageInput, { action: "save" }> }
  | { readonly error: string } {
  const key = name.trim();
  const value = secret.trim();
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(key)) {
    return { error: "Use capital letters, numbers and underscores, like API_KEY." };
  }
  if (!value || value.length > 16384 || value.includes("\0")) {
    return { error: "Enter a nonempty key without null characters (up to 16 KB)." };
  }
  if (key === value) {
    return { error: "Enter a value different from the key name." };
  }
  const input = apiKeySaveInput(key, value, null);
  if (!input) {
    return { error: "Enter a name like SERVICE_API_KEY and a different, nonempty key." };
  }
  return { name: key, input };
}

/** Reasons a save can fail for whose message is written for the owner, not for an agent. */
const API_KEY_SAVE_REASONS = new Set(["owner_required", "storage", "invalid_key"]);

/**
 * What to tell the owner when saving a key failed: the real reason where the server names one it
 * can act on, otherwise `fallback`. Never the raw failure, which may hold the value.
 */
export function apiKeySaveError(
  failure: unknown,
  fallback = "Couldn’t save this key. If that name already exists, replace it in Settings › Providers.",
): string {
  return typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "ApiKeyError" &&
    "reason" in failure &&
    typeof failure.reason === "string" &&
    API_KEY_SAVE_REASONS.has(failure.reason) &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : fallback;
}

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

/**
 * Shown under the field: the one promise the card makes about the value, pasted or picked. Only a
 * key's value never leaves the vault. An agent may collect any other secret as a private file, so
 * its card must not promise more.
 */
export const secretRequestPrivacyNote = (item: Pick<SecretRequestItem, "delivery" | "apiKey">) =>
  item.delivery === "file"
    ? "Kept out of chat, in a private file this agent's commands can read for 24 hours"
    : item.apiKey !== undefined
      ? "Stored securely, never shown to the agent"
      : "Kept out of chat, for this agent's tools and commands to use for 24 hours";
export const SECRET_REQUEST_DEFAULT_PLACEHOLDER = "Paste the secret";

/**
 * The inputs a pending card draws, in order: one per field for a credential in
 * parts, otherwise one named by the card itself.
 */
export function secretRequestInputs(
  item: Pick<SecretRequestItem, "label" | "placeholder" | "fields">,
): ReadonlyArray<{ readonly label: string; readonly placeholder: string }> {
  return (item.fields ?? [item]).map((field) => ({
    label: field.label,
    placeholder: field.placeholder ?? SECRET_REQUEST_DEFAULT_PLACEHOLDER,
  }));
}

/** Whether a card has a paste box a saved key could stand in for. */
export const takesSavedKey = (item: Pick<SecretRequestItem, "fields" | "apiKey">) =>
  item.fields === undefined &&
  item.apiKey?.access === undefined &&
  item.apiKey?.connect === undefined &&
  item.apiKey?.savedId === undefined;

/** The owner's saved keys that fit a card, best match first. Never the value. */
export function savedKeyOffers(
  item: Pick<SecretRequestItem, "label" | "fields" | "apiKey">,
  keys: readonly ApiKeyMetadata[],
  now: number,
) {
  if (!takesSavedKey(item)) return [];
  const names = item.apiKey ? [item.apiKey.name] : secretNames(item.label);
  const rank = (key: ApiKeyMetadata) => {
    const assigned = assignedProjectKey(key);
    return names.includes(key.name) ? 0 : assigned && !assigned.account ? 1 : 2;
  };
  return keys
    .filter(
      (key) => (key.expiresAt === null || key.expiresAt > now) && fitsSecretRequest(item, key),
    )
    .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
    .map((key) => ({
      id: key.id,
      label: key.label,
      detail: [
        ...(key.label === key.name ? [] : [key.name]),
        savedKeyProvider(key)?.title ?? "No provider",
        apiKeyExpiryLabel(key.expiresAt),
      ].join(" · "),
    }));
}

/** What tapping a saved key does: a key card approves it, any other card copies its value. */
export const savedKeyAction = (item: Pick<SecretRequestItem, "delivery" | "apiKey">) =>
  item.apiKey !== undefined
    ? { label: "Use", note: undefined }
    : {
        label: "Copy",
        note:
          item.delivery === "file"
            ? "Copies it to a private file for 24 hours"
            : "Copies it for this agent to use for 24 hours",
      };

/**
 * What a card says that the owner answers with one tap instead of a value: keys to allow, a program
 * or address that wants one, or the provider of the saved key `savedId` to confirm. Undefined for a
 * card with a paste box. `folded` rows belong behind "Details". The same while names are hidden:
 * nobody can allow what they cannot read.
 */
export function secretRequestApproval(
  item: Pick<SecretRequestItem, "label" | "reason" | "apiKey">,
  scope: AccessScope,
) {
  const { apiKey } = item;
  if (apiKey?.access)
    return {
      ...accessDetails(apiKey.access, scope, apiKey.alone === true, apiKey.itself === true),
      decline: "Decline",
      folded: false,
    };
  if (apiKey?.connect) {
    const { connection } = apiKey.connect;
    const recipient = apiKeyRecipient(connection, apiKey.name, apiKey.alone === true);
    return {
      heading: item.label,
      rows: connectDetails(apiKey.connect, apiKey.name, recipient),
      repo: undefined,
      paths: [],
      summary: item.reason,
      notice: connection.target.startsWith("https:")
        ? `${recipient} Only allow addresses you trust.`
        : `It gets the key each time it runs, from any chat, until you disconnect it in Settings.${
            apiKey.connect.forChat ? ` ${KEY_ITSELF}, until you revoke that in Settings.` : ""
          } Only allow programs you trust.`,
      confirm: "Allow",
      decline: "Not now",
      folded: true,
    };
  }
  const provider =
    apiKey?.savedId !== undefined && apiKey.provider !== undefined
      ? requestedKeyProvider(apiKey.name, apiKey.provider)
      : undefined;
  if (!apiKey?.savedId || !provider) return undefined;
  return {
    heading: `Use ${apiKey.name} with ${provider.title}?`,
    rows: [
      { id: apiKey.savedId, label: provider.title, detail: `${apiKey.name} · ${provider.origin}` },
    ],
    repo: undefined,
    paths: [],
    summary: item.reason,
    notice: apiKey.itself
      ? `You already saved this key. SSHCode sends it to ${provider.title}. ${KEY_ITSELF}.`
      : `You already saved this key. SSHCode will send it only to ${provider.title}.`,
    confirm: "Use this key",
    decline: "Decline",
    folded: false,
  };
}

/** What a secret request card shows: the form while pending, otherwise a one-line outcome. */
export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

const SAVED_DISPLAY: SecretRequestDisplay = {
  kind: "answered",
  outcome: "saved",
  label: "Saved securely and kept private",
};
const DECLINED_DISPLAY: SecretRequestDisplay = {
  kind: "answered",
  outcome: "declined",
  label: "Declined",
};
const ENDED_DISPLAY: SecretRequestDisplay = {
  kind: "answered",
  outcome: "ended",
  label: "Request ended",
};
const PENDING_DISPLAY: SecretRequestDisplay = { kind: "pending" };
const PENDING_ELSEWHERE_DISPLAY: SecretRequestDisplay = {
  kind: "pending-elsewhere",
  label: "Waiting for an answer in the original chat",
};

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus" | "fields" | "apiKey"> &
    Partial<Pick<SecretRequestItem, "completedAt">>,
  visibility: "local" | "inherited" | "synthetic",
): SecretRequestDisplay {
  const connect = item.apiKey?.connect;
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local" ? PENDING_DISPLAY : PENDING_ELSEWHERE_DISPLAY;
    case "saved":
      if (item.apiKey?.access) return { kind: "answered", outcome: "saved", label: "Approved" };
      if (connect) return { kind: "answered", outcome: "saved", label: "Allowed" };
      return item.fields === undefined
        ? SAVED_DISPLAY
        : {
            kind: "answered",
            outcome: "saved",
            label:
              item.fields.length === 2
                ? "Both parts saved privately"
                : `All ${item.fields.length} parts saved privately`,
          };
    case "declined":
      return connect
        ? { kind: "answered", outcome: "declined", label: "Not now" }
        : DECLINED_DISPLAY;
    case "cancelled":
      return connect &&
        item.completedAt &&
        DateTime.toEpochMillis(item.completedAt) >= connect.until
        ? { kind: "answered", outcome: "ended", label: "No answer for a day" }
        : ENDED_DISPLAY;
  }
}

/**
 * Builds the RPC payload for an answer, with one value per input in
 * `secretRequestInputs` order. A save with any blank value returns null, since
 * the server rejects it; callers keep Save disabled instead. Only a card with
 * fields is answered with `secrets`, so servers from before fields never get one.
 */
export function secretRequestAnswerInput(
  item: Pick<SecretRequestItem, "id" | "threadId" | "fields" | "apiKey">,
  answer:
    | {
        readonly type: "save";
        readonly values: ReadonlyArray<string>;
        readonly scope?: ApiKeyScope;
        readonly expiresAt?: number | null;
      }
    | { readonly type: "approve-project"; readonly scope: AccessScope }
    | { readonly type: "use-saved"; readonly keyId: string }
    | { readonly type: "decline" },
): SecretRequestAnswerInput | null {
  // Tells the server that this app showed what the card's mark means before the owner pressed.
  const itself = item.apiKey?.itself ? { itself: true as const } : {};
  // The card has one thing to allow, so an approval of it needs no scope.
  if (item.apiKey?.connect && answer.type === "approve-project")
    return {
      threadId: item.threadId,
      turnItemId: item.id,
      answer: {
        type: "connect",
        ...(item.apiKey.connect.forChat ? { itself: true as const } : {}),
      },
    };
  if (answer.type === "approve-project") {
    const access = item.apiKey?.access;
    if (!access || access.chat.id !== item.threadId || (answer.scope === "repo" && !access.repo))
      return null;
    return { threadId: item.threadId, turnItemId: item.id, answer: { ...answer, ...itself } };
  }
  if ((item.apiKey?.access || item.apiKey?.connect) && answer.type !== "decline") return null;
  if (answer.type === "decline") {
    return { threadId: item.threadId, turnItemId: item.id, answer: { type: "decline" } };
  }
  if (answer.type === "use-saved") {
    return item.fields === undefined
      ? { threadId: item.threadId, turnItemId: item.id, answer: { ...answer, ...itself } }
      : null;
  }
  const { values, ...rest } = answer;
  const secrets = values.map((value) => value.trim());
  if (secrets.length !== (item.fields?.length ?? 1) || secrets.some((value) => value === "")) {
    return null;
  }
  return {
    threadId: item.threadId,
    turnItemId: item.id,
    answer:
      item.fields === undefined
        ? { ...rest, secret: secrets[0]!, ...itself }
        : { type: "save", secrets },
  };
}

const SECRET_ANSWER_MESSAGE_PREFIX = "message:secret-request-answer:";

/**
 * Hide only the duplicate. A saved API key belongs at the moment of saving
 * (the server notification) even if its original request is several runs
 * earlier. During paging or delivery either row can be the only one present.
 */
export function secretAnswerNoticeIds(
  items: Iterable<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<string> {
  const cards = new Map<string, SecretRequestItem>();
  const notices: Array<{ readonly id: string; readonly cardId: string }> = [];
  for (const { item } of items) {
    if (item.type === "secret_request") cards.set(item.id, item);
    else if (item.type === "notification") {
      const messageId = notificationMessageId(item.id);
      if (messageId?.startsWith(SECRET_ANSWER_MESSAGE_PREFIX)) {
        notices.push({ id: item.id, cardId: messageId.slice(SECRET_ANSWER_MESSAGE_PREFIX.length) });
      }
    }
  }
  const redundant = new Set<string>();
  for (const { cardId, id } of notices) {
    const card = cards.get(cardId);
    if (card) redundant.add(card.apiKey && card.secretStatus === "saved" ? cardId : id);
  }
  return redundant;
}

export const SECRET_REQUEST_OWNER_HINT =
  "Answer this in SSHCode on the computer itself, or on a phone you added.";

/** Failures whose message is written for the user and never echoes the request payload. */
const USER_FACING_FAILURE_TAGS = new Set(["SecretRequestError", "EnvironmentAuthorizationError"]);

/**
 * Inline error copy for a failed answer. Only known server errors pass their
 * message through: anything else (transport or encoding failures) gets the
 * generic copy, so the typed value can never surface in the UI.
 */
export function secretRequestFailureMessage(failure: unknown): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return failure.message;
  }
  return "Could not answer the request. Try again.";
}

export const API_KEY_EXPIRY_PRESETS = [
  { label: "1 day", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "1 year", days: 365 },
  { label: "Never", days: null },
] as const;
export const apiKeyExpiryFromDays = (days: number | null, now: number) =>
  days === null ? null : now + days * 86_400_000;
export function apiKeyCustomExpiry(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  // @effect-diagnostics-next-line globalDate:off -- Native/web date pickers use local calendar dates, including the user timezone.
  const parsed = new Date(`${date}T23:59:59`);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.getFullYear() !== Number(date.slice(0, 4)) ||
    parsed.getMonth() + 1 !== Number(date.slice(5, 7)) ||
    parsed.getDate() !== Number(date.slice(8, 10))
  )
    return null;
  return parsed.getTime();
}
export function apiKeyExpiryLabel(expiresAt: number | null): string {
  if (expiresAt === null) return "Never expires";
  // @effect-diagnostics-next-line globalDate:off -- Locale formatting at the shared client presentation boundary.
  const date = new Date(expiresAt);
  return `Deletes ${date.toLocaleDateString()}`;
}

const keyMachines = ["Mac", "Remote"] as const;

/** Whether a key comes from a computer that has no second one. No line about it names a computer. */
export const keyOfOneComputer = (item: Pick<ApiKeyMetadata, "alone">) => item.alone === true;

export function apiKeyWhere(item: ApiKeyMetadata, localLabel?: string) {
  if (item.originalMacCopy) return "Mac and Remote · Managed on Mac";
  if (!item.devices) return localLabel ?? item.storedOn ?? "This computer";
  const here = keyMachines.filter((name) => item.devices?.includes(name));
  const waiting = keyMachines.filter((name) => !item.devices?.includes(name));
  return [here.join(" · "), waiting.length ? "Waiting for " + waiting.join(" and ") : ""]
    .filter(Boolean)
    .join(" · ");
}

export function apiKeyConnectionLabel(binding: ApiKeyConnection, alone = false, hidden = false) {
  const { device, target, tool, variable } = connectionNames(binding, hidden);
  if (binding.kind === "api")
    return [
      ...(alone ? [] : [device]),
      binding.providerProxy ? "Provider proxy" : "Provider API",
      target,
    ].join(" · ");
  const delivery =
    binding.delivery === "file"
      ? "private file during use"
      : binding.delivery === "helper"
        ? "helper command"
        : binding.delivery === "stdin"
          ? "standard input"
          : "environment";
  return [
    tool,
    ...(alone ? [] : [device]),
    variable,
    binding.kind === "harness" ? "private endpoint" : delivery,
    target,
  ].join(" · ");
}
/** Under "This chat only" on a card that asks for a key: who else in the chat finds the key. */
export const KEY_CHAT_ONLY_NOTE = "Its subagents can use it too.";

/** The line on a card that asks for a key, about where the key goes once it is saved. */
export function apiKeySentTo(key: Pick<ApiKeyRequest, "name" | "provider" | "itself">) {
  const provider = apiKeyProviderLabel(key);
  return (
    provider && (key.itself ? `Sent to ${provider}. ${KEY_ITSELF}.` : `Sent only to ${provider}`)
  );
}

/** The provider a requested or saved key is sent to, e.g. "OpenRouter · openrouter.ai". */
export function apiKeyProviderLabel(key: Pick<ApiKeyMetadata, "name" | "provider">) {
  const found =
    key.provider === undefined ? undefined : requestedKeyProvider(key.name, key.provider);
  return found && found.title + " · " + new URL(found.origin).host;
}

export function apiKeyDescription(item: ApiKeyMetadata, localLabel?: string) {
  const provider = apiKeyProviderLabel(item);
  return [
    ...(provider ? [provider] : []),
    item.scope === "all" ? "All chats" : "This chat only",
    apiKeyExpiryLabel(item.expiresAt),
    apiKeyWhere(item, localLabel),
    ...(item.proposals?.length ? ["Connection requested"] : []),
  ].join(" · ");
}

/**
 * One sentence naming the program or address that gets the key, and where it runs. `alone`: the
 * key's computer has no second one, so the sentence names none.
 */
export function apiKeyRecipient(
  c: ApiKeyConnection,
  name: string,
  alone = false,
  displayName = name,
  hidden = false,
) {
  const { device, tool, target } = connectionNames(c, hidden);
  const on = alone ? "" : ` on ${device}`;
  const origin = /^https:\/\/[^/]+/i.exec(c.target)?.[0];
  if (!origin) {
    const how =
      c.delivery === "file"
        ? c.fileTemplate
          ? "in a private temporary config file"
          : "in a private temporary file"
        : c.delivery === "stdin"
          ? "on standard input"
          : c.delivery === "helper"
            ? "from a helper command"
            : "in its environment";
    const program =
      c.resolved === undefined
        ? target
        : `${target}, a link to ${privacyLabel(hidden, "File", c.resolved, c.resolved)},`;
    return `${program} runs as you${on} and gets ${displayName} ${how}.`;
  }
  const site = keySiteLabel(hidden, origin);
  const fallback = c.providerProxy ? defaultApiKeyOrigin(name) : undefined;
  const where = !c.providerProxy
    ? site
    : fallback
      ? `${site} instead of the default ${fallback}`
      : `${site}, a custom address`;
  return c.kind === "api"
    ? alone
      ? `Requests with ${displayName} go to ${where}.`
      : `Requests from ${device} send ${displayName} to ${where}.`
    : c.kind === "harness"
      ? `${tool}${on} gets a private handle. SSHCode sends ${displayName} to ${where}.`
      : `SSHCode sends ${displayName} to ${where} for ${tool}${on}.`;
}
