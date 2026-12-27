import { PROVIDER_DISPLAY_NAMES, type ProviderDriverKind } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import { isDiskFullError, isStorageUnavailable } from "../persistence/retrySqliteFull.ts";

const GENERIC_ERROR_PREFIXES = [
  "Failed to dispatch orchestration V2 command",
  "Failed to dispatch orchestration command ",
  "Provider adapter failed while dispatching orchestration command ",
];

/**
 * User-facing prose for capability rejections. The internal error messages
 * keep command ids and capability codes for logs; the toast should say what
 * did not happen and why in the provider's own name.
 */
const CAPABILITY_REJECTION_MESSAGES: Record<string, (provider: string) => string> = {
  queued_messages: (p) =>
    `${p} cannot line up messages while it works. Send yours when it is done.`,
  active_steering: (p) =>
    `${p} cannot take a message while it works. Stop it first, then send the message.`,
  interrupt_restart_steering: (p) =>
    `${p} cannot take a message while it works. Stop it first, then send the message.`,
  interrupt: (p) => `${p} cannot be stopped once it has started.`,
  native_fork: (p) => `${p} cannot fork this chat.`,
  fork_from_turn: (p) => `${p} cannot fork from an earlier point in this chat.`,
  rollback: (p) => `${p} cannot rewind, so this chat cannot go back to that point.`,
  rollback_snapshot: (p) => `${p} did not confirm the rewind, so nothing was restored.`,
  context_handoff: (p) => `${p} cannot take over what was said in this chat so far.`,
  strong_terminal_status: (p) => `${p} does not say reliably when it is done, and this needs that.`,
};

function providerDisplayName(instanceId: string): string {
  const known = PROVIDER_DISPLAY_NAMES[instanceId as ProviderDriverKind];
  if (known !== undefined) return known;
  const trimmed = instanceId.replace(/Agent$/i, "").trim();
  if (trimmed.length === 0) return instanceId;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Friendly translation for command-policy rejections; undefined otherwise. */
function policyRejectionMessage(value: unknown): string | undefined {
  if (!Predicate.isObject(value) || typeof value.providerInstanceId !== "string") return undefined;
  const provider = providerDisplayName(value.providerInstanceId);
  if (value._tag === "CommandPolicyCapabilityUnsupportedError") {
    const capability = typeof value.capability === "string" ? value.capability : "";
    return CAPABILITY_REJECTION_MESSAGES[capability]?.(provider);
  }
  if (value._tag === "CommandPolicyUnsupportedError") {
    return `${provider} cannot deliver a message that way right now.`;
  }
  return undefined;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function messageFrom(value: unknown): string | undefined {
  if (typeof value === "string") {
    return textValue(value);
  }
  const friendly = policyRejectionMessage(value);
  if (friendly !== undefined) {
    return friendly;
  }
  if (value instanceof Error) {
    return textValue(value.message);
  }
  if (!Predicate.isObject(value)) {
    return undefined;
  }
  return textValue(value.detail) ?? textValue(value.message);
}

function isGenericErrorMessage(message: string): boolean {
  return GENERIC_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix));
}

function collectErrorMessages(value: unknown, seen: Set<unknown>): ReadonlyArray<string> {
  if (value === undefined || value === null || seen.has(value)) {
    return [];
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectErrorMessages(item, seen));
  }

  const message = messageFrom(value);
  if (!Predicate.isObject(value)) {
    return message === undefined ? [] : [message];
  }

  const nested = [
    ...collectErrorMessages(value.cause, seen),
    ...collectErrorMessages(value.error, seen),
    ...collectErrorMessages(value.errors, seen),
  ];

  return message === undefined ? nested : [message, ...nested];
}

const dispatchErrorMessages = (cause: unknown) =>
  collectErrorMessages(cause, new Set()).filter(
    (message, index, allMessages) =>
      !isGenericErrorMessage(message) && allMessages.indexOf(message) === index,
  );

/** Why a command was refused, for agents and receipts: it may name ids an agent can use. */
export function userFacingDispatchErrorMessage(cause: unknown): string | undefined {
  return dispatchErrorMessages(cause).at(-1);
}

/** What an interrupt of a turn that has ended is refused with. */
const NOTHING_TO_INTERRUPT =
  /Run \S+ (?:is not (?:currently )?interruptible|has no active attempt to interrupt)|^No running provider turn found/;
const ALREADY_STOPPED = "The agent had already stopped.";
/** Current servers put that into words. Older ones sent the run error itself. */
export const isAlreadyStoppedMessage = (message: string): boolean =>
  message === ALREADY_STOPPED ||
  message === "Command produced no domain events." ||
  message === "Run is not interruptible." ||
  NOTHING_TO_INTERRUPT.test(message);

/**
 * Refusals a person meets when another window, or the agent, was faster. Phones already
 * installed recognize the two about answers by these exact words (`isClosedRuntimeRequestMessage`).
 */
const OVERTAKEN: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /No orchestration projection exists for thread|^Thread \S+ was not found/,
    "This chat is gone. It may have been deleted in another window.",
  ],
  [NOTHING_TO_INTERRUPT, ALREADY_STOPPED],
  [
    /(?:Run|Queued run|Queue target) \S+ is not queued/,
    "This message is no longer waiting. It was sent or removed.",
  ],
  [/Runtime request \S+ is (?!pending\b)[a-z_-]+\.$/, "This was already answered."],
  [/Runtime request \S+ (?:was not found|no longer exists)/, "This no longer needs an answer."],
  [/Checkpoint (?:scope )?\S+ was not found/, "This restore point is gone."],
  [/Checkpoint \S+ is \S+ and cannot be restored/, "This restore point cannot be used."],
  [
    /^A later turn came in before the rollback/,
    "A newer message is in this chat by now. Look at it, then try again.",
  ],
];

/** Refusals written for agents and logs, in words for the person who clicked. */
const REWORDED: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^Enabling a chat tool requires/,
    "This connection cannot turn on tools. Do it in the owner's own window.",
  ],
  [
    /^The reset time has passed/,
    "The limit has already reset. Send a message to go on with this chat.",
  ],
  [/^The thread is settled/, "This chat is settled. Un-settle it first, then try again."],
  [
    /^The provider limit changed before/,
    "The usage limit changed meanwhile. Look at the chat, then try again.",
  ],
  [/snooze wake time \S+ is not in the future/, "That time has already passed. Pick a later one."],
  [
    /no completed run to mark unread/,
    "This chat has no finished answer yet, so it cannot be marked unread.",
  ],
  [
    /^Background work still runs on the chat's previous account/,
    "This chat changed accounts, and its background work still runs on the old one. Press Stop to end that work, or pick the old account again, then send.",
  ],
  [
    /^Wait for background work or press Stop/,
    "Background work is still running. Wait for it or press Stop, then try again.",
  ],
  [
    /^Context compaction must run as a separate turn/,
    "The chat can only be compacted between turns. Wait until the agent is done, then try again.",
  ],
  [
    /^Signing out must run as a separate turn/,
    "You can only sign out between turns. Wait until the agent is done, then try again.",
  ],
  [
    /^Goal commands must run as a separate turn/,
    "The goal can only change between turns. Wait until the agent is done, then try again.",
  ],
  [
    /^Wait for context compaction to finish/,
    "The chat is being compacted. Wait until that is done, then try again.",
  ],
  [/^Wait for sign-out to finish/, "The agent is signing out. Wait until that is done."],
  [
    /^This turn can't be steered/,
    "The agent cannot take a message in the middle of this turn. Use Send now to interrupt it.",
  ],
  [
    /has no running turn that can be (?:steered|restarted)/,
    "The agent is not working any more. Send the message again.",
  ],
  [/^Another run is active on this thread/, "The agent is already working in this chat."],
  [
    /^Automatic completion deliveries cannot be/,
    "This is a subagent's result. It cannot be changed or moved.",
  ],
  [
    /^Queued messages cannot be reordered ahead of/,
    "A subagent's result goes first. Messages cannot be moved before it.",
  ],
  [/cannot be edited to an empty message/, "Write something first, or remove the message."],
  [
    /^No active provider thread exists for rollback|^Cannot roll back to checkpoint/,
    "There is no saved point to go back to here. Nothing was changed.",
  ],
  [
    /^Proposed plan \S+ (?:does not exist|is not active)/,
    "This plan is no longer open. It was replaced or already carried out.",
  ],
  [
    /^Proposed plan \S+ belongs to a different project/,
    "This plan belongs to another project, so it cannot be used here.",
  ],
  [
    /^The target provider instance is unavailable/,
    "This provider is not available right now. Pick another model.",
  ],
  [
    /^The thread transcript exceeds/,
    "This chat is too long to attach. Mention it in your message instead.",
  ],
  [/^Failed to read the question/, "The question could not be read. Try again."],
  [/^Thread \S+ already exists/, "This chat was already started. Look for it in the list."],
];
const MISSING_BASE_REF = /^Base ref "(.+)" does not resolve to a commit/;

/** Ids and words that only mean something inside the server. */
const INTERNAL =
  /\b[a-z][a-z-]*:[0-9a-z]*[0-9][\w:-]{6,}|\b[0-9a-f]{8}-[0-9a-f]{4}-|orchestration|projection|command readiness|\bstatement\b|SQLITE|Sql ?Error|store operation|domain events?|\bprovider (?:adapter|execution|instance|interrupt|restart|session|thread|turn)|\bnative\b|\bpersisted\b|\breceipt\b|\bids?\b|\bV2\b/i;

/** What the file system, the JavaScript engine or a library threw, never written for a person. */
const UNWORDED =
  /^[A-Z][A-Za-z]+: (?:FileSystem|Path|ChildProcess\w*)\.\w|^E[A-Z]{3,}\b|\b(?:undefined|null) \(reading |is not (?:a function|iterable|defined)$|^All fibers interrupted|^Schema validation failed|^Operation timed out after/;

/** What a person reads when the disk or the database would not take a change. */
export function plainStorageFailure(cause: unknown): string | undefined {
  if (isDiskFullError(cause))
    return "The disk of this computer is full, so this was not saved. Free some space, then try again.";
  if (isStorageUnavailable(cause))
    return "This computer could not save this right now. Try again in a moment.";
  return undefined;
}

/** Why a command failed, in words for the person who clicked; `fallback` when only internals are known. */
export function plainDispatchFailure(cause: unknown, fallback: string): string {
  const storage = plainStorageFailure(cause);
  if (storage !== undefined) return storage;
  for (const raw of dispatchErrorMessages(cause).toReversed()) {
    const message = raw.replace(/^Command \S+ was previously rejected: /, "");
    // An interrupt of an ended turn can be a no-op. A remote lead must distinguish
    // that refusal (including a saved receipt) from an unsuccessful write.
    if (
      message === "Command produced no domain events." &&
      Predicate.isObject(cause) &&
      cause.commandType === "run.interrupt"
    )
      return ALREADY_STOPPED;
    const known =
      OVERTAKEN.find(([pattern]) => pattern.test(message)) ??
      REWORDED.find(([pattern]) => pattern.test(message));
    if (known !== undefined) return known[1];
    const baseRef = MISSING_BASE_REF.exec(message)?.[1];
    if (baseRef !== undefined)
      return `The branch "${baseRef}" is not in this project. Pick another branch to start from.`;
    // In the app a chat goes by its title, never by its ID, and is never called a thread.
    const shown = message.replace(/^Thread \S+ (?=(?:is|has|was|changed)\b)/u, "This chat ");
    if (!INTERNAL.test(shown) && !UNWORDED.test(shown))
      return shown.replace(/\bthread(s?)\b/gu, "chat$1");
  }
  return fallback;
}
