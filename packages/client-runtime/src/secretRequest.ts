export * from "./projectKeys.ts";
export * from "./keyAccess.ts";
import { defaultApiKeyOrigin, requestedKeyProvider } from "@t3tools/contracts";
import type {
  OrchestrationV2TurnItem,
  SecretRequestAnswerInput,
  ApiKeyScope,
  ApiKeyManageInput,
  ApiKeyMetadata,
  ApiKeyConnection,
} from "@t3tools/contracts";

import * as Redacted from "effect/Redacted";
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

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

/**
 * Shown under the field: the one promise the card makes about the value. A
 * `file` request lets the agent's commands read it, so its card must not promise more.
 */
export const secretRequestPrivacyNote = (item: Pick<SecretRequestItem, "delivery">) =>
  item.delivery === "file"
    ? "Kept out of chat, in a private file this agent's commands can read for 24 hours"
    : "Stored securely, never shown to the agent";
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
  label: "Waiting for an answer in the original thread",
};

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus" | "fields" | "apiKey">,
  visibility: "local" | "inherited" | "synthetic",
): SecretRequestDisplay {
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local" ? PENDING_DISPLAY : PENDING_ELSEWHERE_DISPLAY;
    case "saved":
      if (item.apiKey?.access) return { kind: "answered", outcome: "saved", label: "Approved" };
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
      return DECLINED_DISPLAY;
    case "cancelled":
      return ENDED_DISPLAY;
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
    | { readonly type: "approve-project"; readonly scope: "chat" | "repo" }
    | { readonly type: "decline" },
): SecretRequestAnswerInput | null {
  if (answer.type === "approve-project") {
    const access = item.apiKey?.access;
    if (
      !access ||
      access.chat.id !== item.threadId ||
      (answer.scope === "repo" && (!access.repo || access.keys.every((k) => k.once)))
    )
      return null;
    return { threadId: item.threadId, turnItemId: item.id, answer };
  }
  if (item.apiKey?.access && answer.type !== "decline") return null;
  if (answer.type === "decline") {
    return { threadId: item.threadId, turnItemId: item.id, answer: { type: "decline" } };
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
      item.fields === undefined ? { ...rest, secret: secrets[0]! } : { type: "save", secrets },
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

export function apiKeyWhere(item: ApiKeyMetadata, localLabel?: string) {
  if (item.originalMacCopy) return "Mac and Remote · Managed on Mac";
  if (!item.devices) return localLabel ?? item.storedOn ?? "This computer";
  const here = keyMachines.filter((name) => item.devices?.includes(name));
  const waiting = keyMachines.filter((name) => !item.devices?.includes(name));
  return [here.join(" · "), waiting.length ? "Waiting for " + waiting.join(" and ") : ""]
    .filter(Boolean)
    .join(" · ");
}

export function apiKeyConnectionLabel(binding: ApiKeyConnection) {
  if (binding.kind === "api")
    return [
      binding.device,
      binding.providerProxy ? "Provider proxy" : "Provider API",
      binding.target,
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
    binding.tool,
    binding.device,
    binding.variable,
    binding.kind === "harness" ? "private endpoint" : delivery,
    binding.target,
  ].join(" · ");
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

/** One sentence naming the program or address that gets the key, and where it runs. */
export function apiKeyRecipient(c: ApiKeyConnection, name: string) {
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
    return `${c.target} runs as you on ${c.device} and gets ${name} ${how}.`;
  }
  const fallback = c.providerProxy ? defaultApiKeyOrigin(name) : undefined;
  const where = !c.providerProxy
    ? origin
    : fallback
      ? `${origin} instead of the default ${fallback}`
      : `${origin}, a custom address`;
  return c.kind === "api"
    ? `Requests from ${c.device} send ${name} to ${where}.`
    : c.kind === "harness"
      ? `${c.tool} on ${c.device} gets a private handle. SSHCode sends ${name} to ${where}.`
      : `SSHCode sends ${name} to ${where} for ${c.tool} on ${c.device}.`;
}
