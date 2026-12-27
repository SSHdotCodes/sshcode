import {
  CommandId,
  isHelperThreadId,
  isProviderNativeSubagentThread,
  MessageId,
  OrchestrationV2DispatchCommandError,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { turnWait, turnWaitLabel } from "@t3tools/shared/chatControls";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import type { StartThreadTurnInput } from "./operations/commands.ts";
import { resolveChatStatus } from "./state/chatOrder.ts";
import { resolveComposerDispatchMode } from "./state/composerDispatch.ts";
import { threadKey } from "./state/entities.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./state/models.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./state/runtime.ts";
import { SUBAGENT_WAITS_ON_LEAD } from "./state/subagentDisplay.ts";
import { presentPendingBackgroundWork } from "./state/threadExecution.ts";
import { sortWorkingThreadsBySend } from "./state/threadInbox.ts";
import { subagentWaitsOn } from "./state/threadShell.ts";
import { remoteLinkPeerName, remoteThreadLinkEntries } from "./threadLinks.ts";

/**
 * When a message reaches its chat: at once, once the turn allows it (the agent may not take
 * messages midway), after the user has answered it, or by starting a new turn.
 */
export type BroadcastDelivery = "now" | "this-turn" | "after-answer" | "new-turn";

/** One chat or subagent a broadcast can go to. Flat, so two reads compare field by field. */
export interface BroadcastRecipient {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  /** The chat at the top of its team; its own key for a chat that leads itself. */
  readonly leadKey: string;
  /** Null when this client does not have the lead's row. */
  readonly leadTitle: string | null;
  readonly state: "working" | "waiting" | "needs-you";
  readonly stateLabel: string;
  readonly delivery: BroadcastDelivery;
  /** Someone else who sees this chat, or whose agent it talks with. */
  readonly sharedWith: string | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
}

/**
 * Agents whose adapter always takes a message during a turn. An ACP agent decides that for
 * itself when its session opens, which chat lists do not carry, so it is left out.
 */
const STEERED_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "grok",
  "muse",
  "opencode",
  "pi",
  "stepCode",
]);

type DriverOf = (
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
) => ProviderDriverKind | undefined;

/** What the chat is doing, or null when it is not one to send to: idle, finished, put away. */
function activityOf(
  thread: EnvironmentThreadShell,
): Pick<BroadcastRecipient, "state" | "stateLabel"> | null {
  const { source } = thread;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    source.movedTo !== undefined ||
    isHelperThreadId(thread.id) ||
    // The provider owns these conversations: nobody can write in them.
    isProviderNativeSubagentThread(source)
  )
    return null;
  // A question can outlive a subagent's run, and one for its lead is not the user's to answer.
  const isSubagent = thread.lineage.relationshipToParent === "subagent";
  const waitsOn = isSubagent
    ? subagentWaitsOn(source)
    : thread.hasPendingApprovals
      ? "approval"
      : thread.hasPendingUserInput
        ? "user_input"
        : null;
  if (waitsOn === "approval") return { state: "needs-you", stateLabel: "Needs your approval" };
  if (waitsOn === "user_input") {
    const forKey = source.pendingRuntimeRequest?.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX);
    return { state: "needs-you", stateLabel: forKey ? "Needs a key" : "Needs your answer" };
  }
  if (waitsOn === "lead") return { state: "waiting", stateLabel: SUBAGENT_WAITS_ON_LEAD };
  const status = resolveChatStatus({
    runtime: thread.runtime,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    // A subagent that needs the user has its own row; its lead can still be told something.
    pendingSubagentRequest: null,
  });
  if (status === "working") {
    const wait = turnWait(source);
    return wait === null
      ? { state: "working", stateLabel: "Working" }
      : { state: "waiting", stateLabel: turnWaitLabel(wait) };
  }
  if (status === "waiting") {
    const work = presentPendingBackgroundWork(thread.pendingBackgroundTasks);
    if (work === null || !work.waiting) return null;
    return {
      state: "waiting",
      stateLabel: work.title.startsWith("Waiting") ? work.title : `Waiting · ${work.title}`,
    };
  }
  // A usage limit would only stop the new turn again, and a chat that is idle until its
  // schedule runs has nothing to be told now.
  return null;
}

function deliveryOf(
  thread: EnvironmentThreadShell,
  state: BroadcastRecipient["state"],
  driverOf: DriverOf,
): BroadcastDelivery {
  if (!threadRuntimeIsActive(thread.runtime)) return "new-turn";
  if (state === "needs-you") return "after-answer";
  const driver = driverOf(
    thread.environmentId,
    thread.source.activeRunProviderInstanceId ?? thread.providerInstanceId,
  );
  return driver !== undefined && STEERED_DRIVERS.has(driver) ? "now" : "this-turn";
}

function sharedWith(thread: EnvironmentThreadShell): string | null {
  const names = remoteThreadLinkEntries(thread)
    .filter(({ remote }) => remote.state === "active" && remote.audience === "other")
    .map(({ remote }) => remoteLinkPeerName(remote));
  if (names.length === 0) return null;
  return names.length === 1 ? names[0]! : `${names[0]!} and ${names.length - 1} more`;
}

/** Whether a chat is still working or waiting, so a message would not wake a finished one. */
export function isBroadcastable(thread: EnvironmentThreadShell | null): boolean {
  return thread !== null && activityOf(thread) !== null;
}

/**
 * Everyone a broadcast can reach, each lead right before its subagents, the chat the user wrote
 * in last first. With `lead`, only the subagents below that chat.
 */
export function broadcastRecipients(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly lead: ScopedThreadRef | null;
  /** False for a computer that is not connected or that this client may only watch. */
  readonly canSend: (environmentId: EnvironmentId) => boolean;
  readonly driverOf: DriverOf;
}): ReadonlyArray<BroadcastRecipient> {
  const active = input.threads.flatMap((thread) => {
    const activity = activityOf(thread);
    return activity !== null && input.canSend(thread.environmentId) ? [{ thread, activity }] : [];
  });
  if (active.length === 0) return [];
  const byKey = new Map(
    input.threads.map((thread) => [
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread,
    ]),
  );
  /** The keys of the chats above one, nearest first. */
  const above = (thread: EnvironmentThreadShell): ReadonlyArray<string> => {
    const keys: string[] = [];
    let current: EnvironmentThreadShell | undefined = thread;
    while (current?.lineage.relationshipToParent === "subagent") {
      const { lineage, environmentId }: EnvironmentThreadShell = current;
      if (lineage.parentThreadId === null) break;
      const parentKey = threadKey({
        environmentId: lineage.parentEnvironmentId ?? environmentId,
        threadId: lineage.parentThreadId,
      });
      if (keys.includes(parentKey)) break;
      keys.push(parentKey);
      current = byKey.get(parentKey);
      // An idle subagent in between is left out of chat lists; the root is always there.
      if (current === undefined && lineage.parentEnvironmentId === undefined) {
        const rootKey = threadKey({ environmentId, threadId: lineage.rootThreadId });
        if (rootKey !== parentKey && byKey.has(rootKey)) keys.push(rootKey);
      }
    }
    return keys;
  };
  const scope = input.lead === null ? null : threadKey(input.lead);
  const teams = new Map<
    string,
    { lead: EnvironmentThreadShell | undefined; members: BroadcastRecipient[] }
  >();
  for (const { thread, activity } of active) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    const parents = above(thread);
    if (scope !== null && !parents.includes(scope)) continue;
    const leadKey = parents.at(-1) ?? key;
    const lead = byKey.get(leadKey);
    const team = teams.get(leadKey) ?? { lead, members: [] };
    teams.set(leadKey, team);
    const recipient: BroadcastRecipient = {
      key,
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      leadKey,
      leadTitle: lead?.title ?? null,
      ...activity,
      delivery: deliveryOf(thread, activity.state, input.driverOf),
      sharedWith: sharedWith(thread),
      providerInstanceId: thread.runtime?.providerInstanceId ?? thread.providerInstanceId,
      model: thread.modelSelection.model,
    };
    if (key === leadKey) team.members.unshift(recipient);
    else team.members.push(recipient);
  }
  const leads = sortWorkingThreadsBySend(
    [...teams.values()].flatMap((team) => (team.lead === undefined ? [] : [team.lead])),
  );
  const ordered = [
    ...leads.map((lead) => threadKey({ environmentId: lead.environmentId, threadId: lead.id })),
    ...[...teams].flatMap(([key, team]) => (team.lead === undefined ? [key] : [])),
  ];
  return ordered.flatMap((key) => teams.get(key)!.members);
}

/** A recipient in the open dialog. One that finishes there keeps its place and says so. */
export interface BroadcastRow {
  readonly recipient: BroadcastRecipient;
  readonly finished: boolean;
}

function sameRecipient(left: BroadcastRecipient, right: BroadcastRecipient): boolean {
  return (Object.keys(right) as Array<keyof BroadcastRecipient>).every(
    (field) => left[field] === right[field],
  );
}

/**
 * The rows after an update: everyone listed keeps their place, whoever finished says so, and
 * whoever started since joins their lead's rows. Unchanged rows, or the whole list, stay the
 * same objects, so an update redraws only what it touched.
 */
export function nextBroadcastRows(
  previous: ReadonlyArray<BroadcastRow>,
  recipients: ReadonlyArray<BroadcastRecipient>,
): ReadonlyArray<BroadcastRow> {
  const arrived = new Map(recipients.map((recipient) => [recipient.key, recipient]));
  let changed = false;
  const rows = previous.map((row): BroadcastRow => {
    const recipient = arrived.get(row.recipient.key);
    arrived.delete(row.recipient.key);
    if (recipient === undefined) {
      if (row.finished) return row;
      changed = true;
      return { recipient: row.recipient, finished: true };
    }
    if (!row.finished && sameRecipient(row.recipient, recipient)) return row;
    changed = true;
    return { recipient, finished: false };
  });
  for (const recipient of arrived.values()) {
    changed = true;
    const { key, leadKey } = recipient;
    const place =
      key === leadKey
        ? rows.findIndex((row) => row.recipient.leadKey === leadKey)
        : rows.findLastIndex((row) => row.recipient.leadKey === leadKey) + 1 || -1;
    rows.splice(place === -1 ? rows.length : place, 0, { recipient, finished: false });
  }
  return changed ? rows : previous;
}

/**
 * What the user ticked by hand. The newest pick wins, and it also covers who starts later: after
 * "None", or after a team was unticked, a new subagent does not slip in ticked.
 */
export interface BroadcastChoices {
  readonly everyone: boolean | null;
  /** Subagents of a lead, by its key. */
  readonly teams: ReadonlyMap<string, boolean>;
  readonly recipients: ReadonlyMap<string, boolean>;
}

export const NO_BROADCAST_CHOICES: BroadcastChoices = {
  everyone: null,
  teams: new Map(),
  recipients: new Map(),
};

/**
 * A chat that needs the user starts unticked: a message can't answer it. So does one that someone
 * else sees: what is meant for the user's own agents should not reach them by accident.
 */
export function isBroadcastTicked(row: BroadcastRow, choices: BroadcastChoices): boolean {
  if (row.finished) return false;
  const { key, leadKey, state, sharedWith } = row.recipient;
  return (
    choices.recipients.get(key) ??
    (key === leadKey ? undefined : choices.teams.get(leadKey)) ??
    choices.everyone ??
    (state !== "needs-you" && sharedWith === null)
  );
}

export const tickEveryone = (everyone: boolean): BroadcastChoices => ({
  ...NO_BROADCAST_CHOICES,
  everyone,
});

export const tickRecipient = (
  choices: BroadcastChoices,
  key: string,
  ticked: boolean,
): BroadcastChoices => ({
  ...choices,
  recipients: new Map(choices.recipients).set(key, ticked),
});

export function tickTeam(
  choices: BroadcastChoices,
  team: Pick<BroadcastTeam, "leadKey" | "subagents">,
  ticked: boolean,
): BroadcastChoices {
  const recipients = new Map(choices.recipients);
  for (const row of team.subagents) recipients.delete(row.recipient.key);
  return { ...choices, teams: new Map(choices.teams).set(team.leadKey, ticked), recipients };
}

export interface BroadcastTeam {
  readonly leadKey: string;
  readonly leadTitle: string | null;
  /** Null when the lead itself is not one to send to. */
  readonly lead: BroadcastRow | null;
  readonly subagents: ReadonlyArray<BroadcastRow>;
}

export function broadcastTeams(rows: ReadonlyArray<BroadcastRow>): ReadonlyArray<BroadcastTeam> {
  const teams = new Map<
    string,
    { leadTitle: string | null; lead: BroadcastRow | null; subagents: BroadcastRow[] }
  >();
  for (const row of rows) {
    const { key, leadKey, leadTitle } = row.recipient;
    const team = teams.get(leadKey) ?? { leadTitle, lead: null, subagents: [] };
    teams.set(leadKey, team);
    if (key === leadKey) team.lead = row;
    else team.subagents.push(row);
  }
  return Array.from(teams, ([leadKey, team]) => ({ leadKey, ...team }));
}

/** Up to this many rows a team shows its subagents; a longer list starts folded and calm. */
export const BROADCAST_UNFOLDED_UP_TO = 8;

export type BroadcastListRow =
  | {
      readonly kind: "chat";
      readonly key: string;
      readonly row: BroadcastRow;
      /** How far in it stands: a subagent below its lead's row and its team's row. */
      readonly depth: 0 | 2;
    }
  | { readonly kind: "team"; readonly key: string; readonly team: BroadcastTeam };

/** What the list draws: each lead, its team's row, and the team's subagents while it is open. */
export function broadcastListRows(
  rows: ReadonlyArray<BroadcastRow>,
  /** From a lead's own menu every row is one of its subagents, so there is nothing to fold. */
  oneTeam: boolean,
  isOpen: (leadKey: string) => boolean,
): ReadonlyArray<BroadcastListRow> {
  const chat = (row: BroadcastRow, depth: 0 | 2): BroadcastListRow => ({
    kind: "chat",
    key: row.recipient.key,
    row,
    depth,
  });
  return broadcastTeams(rows).flatMap((team): ReadonlyArray<BroadcastListRow> => {
    if (oneTeam) return team.subagents.map((row) => chat(row, 0));
    return [
      ...(team.lead === null ? [] : [chat(team.lead, 0)]),
      ...(team.subagents.length === 0
        ? []
        : [{ kind: "team" as const, key: `team:${team.leadKey}`, team }]),
      ...(isOpen(team.leadKey) ? team.subagents.map((row) => chat(row, 2)) : []),
    ];
  });
}

/** A team's row: "3 subagents", how many of the active ones are ticked, and who needs the user. */
export function broadcastTeamWords(team: BroadcastTeam, choices: BroadcastChoices) {
  const active = team.subagents.filter((row) => !row.finished);
  // Those that finished meanwhile stay in their place but no longer count.
  const count = active.length || team.subagents.length;
  const ticked = active.filter((row) => isBroadcastTicked(row, choices)).length;
  const needsYou = active.filter((row) => row.recipient.state === "needs-you").length;
  return {
    active: active.length,
    ticked,
    name: `${count} ${count === 1 ? "subagent" : "subagents"}`,
    tickedLabel: ticked === active.length ? null : `${ticked} ticked`,
    needsYouLabel: needsYou === 0 ? null : `${needsYou} ${needsYou === 1 ? "needs" : "need"} you`,
  };
}

/** What a broadcast to everyone, or to one lead's subagents, is called. */
export const broadcastWords = (oneTeam: boolean) => ({
  title: oneTeam ? "Message all subagents" : "Broadcast a message",
  placeholder: "Write once, send to all of them",
  empty: oneTeam ? "No subagent is working" : "No agent is working or waiting",
  finished: "Finished",
});

const DELIVERY_WORDS: Record<BroadcastDelivery, readonly [one: string, many: string]> = {
  now: ["gets it now", "get it now"],
  "this-turn": [
    "gets it after this turn, or sooner if its agent can take it",
    "get it after this turn, or sooner if their agent can take it",
  ],
  "after-answer": ["reads it once you’ve answered", "read it once you’ve answered"],
  "new-turn": ["starts a new turn", "start a new turn"],
};

/**
 * What sending does, by what the rows say the chats are doing:
 * "14 working: get it now. 3 waiting: start a new turn."
 */
export function broadcastSummary(recipients: ReadonlyArray<BroadcastRecipient>): string {
  const shared = recipients.filter((recipient) => recipient.sharedWith !== null).length;
  const deliveries = (Object.keys(DELIVERY_WORDS) as BroadcastDelivery[]).flatMap((delivery) => {
    const group = recipients.filter((recipient) => recipient.delivery === delivery);
    if (group.length === 0) return [];
    const count = (state: BroadcastRecipient["state"], word: string) => {
      const found = group.filter((recipient) => recipient.state === state).length;
      return found === 0 ? [] : [`${found} ${word}`];
    };
    const who = [
      ...count("working", "working"),
      ...count("waiting", "waiting"),
      ...count("needs-you", group.length === 1 ? "needs you" : "need you"),
    ].join(" and ");
    return [`${who}: ${DELIVERY_WORDS[delivery][group.length === 1 ? 0 : 1]}.`];
  });
  if (shared > 0) deliveries.push(`${shared} ${shared === 1 ? "is" : "are"} shared.`);
  return deliveries.join(" ");
}

/** Beside a chat that someone else sees. */
export const broadcastSharedLabel = (name: string | null) =>
  name === null ? "Shared" : `Shared with ${name}`;

const BROADCAST_MESSAGE_ID = /^broadcast:(\d+):/u;

/** How many chats got the broadcast a message belongs to, or null for any other message. */
export function broadcastRecipientCount(messageId: string): number | null {
  const count = Number(BROADCAST_MESSAGE_ID.exec(messageId)?.[1]);
  return Number.isInteger(count) && count > 0 ? count : null;
}

/** What a message says under it when it went to more than its own chat. */
export function broadcastSentLine(messageId: string): string | null {
  const count = broadcastRecipientCount(messageId);
  return count === null || count === 1 ? null : `Sent to ${count} chats`;
}

/** A chat in a broadcast that is on its way. */
export type BroadcastTarget = Pick<
  BroadcastRecipient,
  "key" | "environmentId" | "threadId" | "title" | "providerInstanceId" | "model"
>;

export interface BroadcastResult {
  readonly sent: number;
  /** Finished before their message left, so they were not woken. */
  readonly finished: ReadonlyArray<BroadcastTarget>;
  readonly failed: ReadonlyArray<{ readonly target: BroadcastTarget; readonly reason: string }>;
}

export interface Broadcast {
  readonly text: string;
  /** Sends to everyone who does not have it yet. Called again while it runs, it is the same run. */
  readonly run: () => Promise<BroadcastResult>;
}

/** One chat's message of a broadcast. */
interface BroadcastSend {
  readonly target: BroadcastTarget;
  messageId: MessageId;
  /** How often the server refused it. Each try after a refusal takes a new command id. */
  refusals: number;
  /** The id in use went out before, and the server has not said what became of it. */
  unanswered: boolean;
  outcome: "sent" | "finished" | { readonly reason: string } | null;
}

const sendsOf = new WeakMap<Broadcast, ReadonlyArray<BroadcastSend>>();

/**
 * The same words sent again as a new broadcast. A chat whose answer was lost may have them
 * already, so its message keeps the id the server knows.
 */
function keepUnansweredIds(next: Broadcast, before: Broadcast) {
  const sends = sendsOf.get(before)?.filter((send) => send.unanswered) ?? [];
  const byChat = new Map(sends.map((send) => [send.target.key, send]));
  for (const send of sendsOf.get(next) ?? []) {
    const known = byChat.get(send.target.key);
    if (known === undefined) continue;
    send.messageId = known.messageId;
    send.refusals = known.refusals;
    send.unanswered = true;
  }
}

/** For each computer: quick with 150 chats, without a burst its server has to queue anyway. */
const SENDS_AT_ONCE = 8;

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

/** The server's word that it holds nothing under this id, so a new id cannot send it twice. */
const wasRefused = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return false;
  const error = squashAtomCommandFailure(result);
  return isDispatchError(error) && error.notAccepted === true;
};

function failureReason(result: AtomCommandResult<unknown, unknown>): string {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    if (error instanceof Error && error.message.trim() !== "") return error.message.trim();
  }
  // A lost answer says nothing about the message: it can have arrived.
  return wasRefused(result)
    ? "It was not accepted."
    : "No answer. Trying again won't send it twice.";
}

/**
 * One message to many chats, at most once to each. A chat keeps its message and command id for
 * as long as this broadcast lives: a try without an answer can have arrived, and the server knows
 * the repeat by its id. It answers a refused id with the same refusal for good, so only then does
 * the next try take a new one.
 */
export function createBroadcast(input: {
  readonly text: string;
  readonly targets: ReadonlyArray<BroadcastTarget>;
  readonly newId: () => string;
  /** The chat as it is now, null once it is gone. */
  readonly readThread: (ref: ScopedThreadRef) => EnvironmentThreadShell | null;
  readonly send: (command: {
    readonly environmentId: EnvironmentId;
    readonly input: StartThreadTurnInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Broadcast {
  const id = input.newId();
  const text = input.text.trim();
  const active = (target: BroadcastTarget) => {
    const thread = input.readThread(target);
    return isBroadcastable(thread) ? thread : null;
  };
  const targets = [...new Map(input.targets.map((target) => [target.key, target])).values()];
  const count = targets.filter((target) => active(target) !== null).length;
  const entries = targets.map((target, index): BroadcastSend => ({
    target,
    messageId: MessageId.make(`broadcast:${count}:${id}:${index}`),
    refusals: 0,
    unanswered: false,
    outcome: null,
  }));

  const dispatch = async (entry: BroadcastSend) => {
    const thread = active(entry.target);
    if (thread === null) return null;
    entry.unanswered = true;
    const result = await input.send({
      environmentId: entry.target.environmentId,
      input: {
        commandId: CommandId.make(
          `${entry.messageId}${entry.refusals === 0 ? "" : `:${entry.refusals}`}`,
        ),
        threadId: entry.target.threadId,
        message: { messageId: entry.messageId, role: "user", text, attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        // The server queues a steer that the turn cannot take.
        dispatchMode: resolveComposerDispatchMode({
          running: threadRuntimeIsActive(thread.runtime),
          alternateModifier: false,
        }),
      },
    });
    if (wasRefused(result)) {
      entry.refusals += 1;
      entry.unanswered = false;
    }
    return result;
  };

  const deliver = async (entry: BroadcastSend) => {
    const repeats = entry.unanswered;
    let result = await dispatch(entry);
    // The chat can finish while we ask what became of the first try. Check it again on a refusal.
    if (repeats && result !== null && wasRefused(result)) result = await dispatch(entry);
    entry.outcome =
      result === null
        ? "finished"
        : result._tag === "Success"
          ? "sent"
          : { reason: failureReason(result) };
  };

  const runOnce = async (): Promise<BroadcastResult> => {
    const waiting = entries.filter(
      (entry) => entry.outcome !== "sent" && entry.outcome !== "finished",
    );
    const sendNext = async (line: BroadcastSend[]) => {
      for (let entry = line.shift(); entry !== undefined; entry = line.shift())
        await deliver(entry);
    };
    // A send waits minutes for a computer that is away, so nobody elsewhere stands behind it.
    const computers = new Set(waiting.map((entry) => entry.target.environmentId));
    await Promise.all(
      [...computers].flatMap((environmentId) => {
        const line = waiting.filter((entry) => entry.target.environmentId === environmentId);
        return Array.from({ length: SENDS_AT_ONCE }, () => sendNext(line));
      }),
    );
    return {
      sent: entries.filter((entry) => entry.outcome === "sent").length,
      finished: entries.flatMap((entry) => (entry.outcome === "finished" ? [entry.target] : [])),
      failed: entries.flatMap(({ target, outcome }) =>
        outcome !== null && typeof outcome === "object" ? [{ target, reason: outcome.reason }] : [],
      ),
    };
  };

  let running: Promise<BroadcastResult> | null = null;
  const broadcast: Broadcast = {
    text,
    run: () =>
      (running ??= runOnce().finally(() => {
        running = null;
      })),
  };
  sendsOf.set(broadcast, entries);
  return broadcast;
}

/** `Skipped “Fix login”: it had finished.` for the toast, or null when nobody was. */
export function broadcastSkippedLine(titles: ReadonlyArray<string>): string | null {
  if (titles.length === 0) return null;
  const named = titles.slice(0, 3).map((title) => `“${title}”`);
  const more = titles.length - named.length;
  const parts = more > 0 ? [...named, `${more} more`] : named;
  const list =
    parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
  return `Skipped ${list}: ${titles.length === 1 ? "it" : "they"} had finished.`;
}

/** Everything that can be ticked in an open list, and what the text around it says. */
export function broadcastStanding(input: {
  readonly rows: ReadonlyArray<BroadcastRow>;
  readonly choices: BroadcastChoices;
  readonly oneTeam: boolean;
  readonly text: string;
  readonly run: BroadcastRequest["run"];
}) {
  const active = input.rows.filter((row) => !row.finished);
  const ticked = active.filter((row) => isBroadcastTicked(row, input.choices));
  const result = input.run?.result ?? null;
  const sending = input.run !== null && result === null;
  const sent = result !== null && result.failed.length === 0;
  return {
    active,
    ticked,
    sending,
    /** Everyone has it: only a dialog that says so itself is still open. */
    sent,
    canSend:
      !sending && !sent && (result !== null || (input.text.trim() !== "" && ticked.length > 0)),
    count: `${ticked.length} of ${active.length} ${input.oneTeam ? "subagents" : "chats and subagents"}`,
    summary: sent
      ? ""
      : result !== null
        ? `${result.sent === 0 ? "Sent to none" : `Sent to ${result.sent}`}. ${result.failed.length} may not have it.`
        : ticked.length > 0
          ? broadcastSummary(ticked.map((row) => row.recipient))
          : active.length > 0
            ? "Tick at least one."
            : "They have all finished.",
    sendLabel: sent
      ? `Sent to ${result.sent}`
      : result !== null
        ? "Try again"
        : sending
          ? "Sending…"
          : ticked.length > 0
            ? `Send to ${ticked.length}`
            : "Send",
  };
}

export interface BroadcastRequest {
  /** Null for everyone on every connected computer, otherwise only this chat's subagents. */
  readonly lead: ScopedThreadRef | null;
  /**
   * Set once sent. Without a result it is on its way. A result shown here has failures, or the
   * dialog says itself that it was sent.
   */
  readonly run: { readonly broadcast: Broadcast; readonly result: BroadcastResult | null } | null;
}

/** How a broadcast went, for the notice that outlives its dialog. */
export interface BroadcastNotice {
  readonly tone: "sent" | "nothing" | "failed";
  readonly title: string;
  readonly detail: string | null;
  /** Brings the dialog back with those who may not have it. */
  readonly show: (() => void) | null;
}

export interface BroadcastDrafts {
  get(key: string): string | undefined;
  set(key: string, text: string): void;
  delete(key: string): void;
}

/**
 * The one open broadcast of an app: what was typed, what is on its way and how it went. The app
 * keeps the request where its dialog can watch it.
 */
export function createBroadcastDesk(input: {
  readonly read: () => BroadcastRequest | null;
  readonly write: (request: BroadcastRequest | null) => void;
  readonly notify: (notice: BroadcastNotice) => void;
  /** The open dialog shows that it was sent and closes itself, in place of a notice. */
  readonly dialogSaysSent?: boolean;
  /** Where what was typed is kept. In memory when absent. */
  readonly drafts?: BroadcastDrafts;
}) {
  const drafts: BroadcastDrafts = input.drafts ?? new Map<string, string>();
  const draftKey = (lead: ScopedThreadRef | null) => (lead === null ? "" : threadKey(lead));
  /** The broadcast nobody was heard to get, while its words are back in the box unchanged. */
  const givenBack = new Map<string, Broadcast>();
  const setDraft = (lead: ScopedThreadRef | null, text: string) => {
    const key = draftKey(lead);
    if (givenBack.get(key)?.text !== text.trim()) givenBack.delete(key);
    if (text === "") drafts.delete(key);
    else drafts.set(key, text);
  };
  const draft = (lead: ScopedThreadRef | null) => drafts.get(draftKey(lead)) ?? "";
  return {
    open: (lead: ScopedThreadRef | null) => input.write({ lead, run: null }),
    close: () => input.write(null),
    /** What was typed and not sent. Closing the dialog does not lose it. */
    draft,
    setDraft,
    /**
     * Sends the open dialog's broadcast, or tries its failures again, and reports how it went.
     * The dialog can be closed meanwhile: then the notice says what failed and brings it back.
     */
    run: async (
      broadcast: Broadcast,
      titleOf: (target: BroadcastTarget) => string,
    ): Promise<void> => {
      const request = input.read();
      // A second click can land before the dialog has redrawn.
      if (request === null || (request.run !== null && request.run.result === null)) return;
      const { lead } = request;
      const sending: BroadcastRequest = { lead, run: { broadcast, result: null } };
      const before = givenBack.get(draftKey(lead));
      if (before?.text === broadcast.text) keepUnansweredIds(broadcast, before);
      input.write(sending);
      // It can take minutes. A dialog opened again meanwhile must not offer the same words again.
      if (draft(lead).trim() === broadcast.text.trim()) setDraft(lead, "");
      const result = await broadcast.run();
      if (result.sent === 0 && draft(lead) === "") {
        givenBack.set(draftKey(lead), broadcast);
        setDraft(lead, broadcast.text);
      }
      const isOpen = input.read() === sending;
      if (result.failed.length > 0) {
        const show = () => input.write({ lead, run: { broadcast, result } });
        if (isOpen) return show();
        input.notify({
          tone: "failed",
          title: `${result.failed.length} of ${result.sent + result.failed.length} may not have your message`,
          detail: null,
          show,
        });
        return;
      }
      if (isOpen && result.sent > 0 && input.dialogSaysSent)
        return input.write({ lead, run: { broadcast, result } });
      if (isOpen) input.write(null);
      input.notify({
        tone: result.sent > 0 ? "sent" : "nothing",
        title: result.sent > 0 ? `Sent to ${result.sent}` : "Nothing sent",
        detail: broadcastSkippedLine(result.finished.map(titleOf)),
        show: null,
      });
    },
  };
}

type ReadAtom = <A>(atom: Atom.Atom<A>) => A;

/** Who an app's broadcast can reach, from the chats, computers and grants it already follows. */
export function createBroadcastAtoms(app: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  /** Whether this client may write in that computer's chats. */
  readonly canOperate: (get: ReadAtom, environmentId: EnvironmentId) => boolean;
}) {
  const recipients = (
    get: ReadAtom,
    lead: ScopedThreadRef | null,
    computers: ReadonlySet<EnvironmentId>,
  ) => {
    const configs = get(app.serverConfigsAtom);
    const allowed = new Set(
      [...computers].filter((environmentId) => app.canOperate(get, environmentId)),
    );
    return broadcastRecipients({
      threads: get(app.threadShellsAtom),
      lead,
      canSend: (environmentId) => allowed.has(environmentId),
      driverOf: (environmentId, instanceId) =>
        configs.get(environmentId)?.providers.find((provider) => provider.instanceId === instanceId)
          ?.driver,
    });
  };
  return {
    /**
     * The rows of one open dialog, kept up to date. Make one per dialog: it remembers who it
     * listed.
     */
    createRowsAtom: (lead: ScopedThreadRef | null): Atom.Atom<ReadonlyArray<BroadcastRow>> => {
      let rows: ReadonlyArray<BroadcastRow> = [];
      // A computer that drops out meanwhile did not finish its chats. Sending says it is away.
      const computers = new Set<EnvironmentId>();
      return Atom.make((get) => {
        for (const environmentId of get(app.connectedEnvironmentIdsAtom))
          computers.add(environmentId);
        rows = nextBroadcastRows(rows, recipients(get, lead, computers));
        return rows;
      }).pipe(Atom.withLabel("broadcast-rows"));
    },
    /** Whether a chat has subagents to message now, for its menus. */
    hasSubagentsToMessage: (get: ReadAtom, lead: ScopedThreadRef): boolean =>
      recipients(get, lead, new Set(get(app.connectedEnvironmentIdsAtom))).length > 0,
  };
}
