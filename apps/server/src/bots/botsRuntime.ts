import type {
  BotMemoryEntry,
  BotPermissions,
  BotsError,
  BotWatch,
  BotWatchEvent,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

/**
 * What the rest of the server reads about Bots without depending on BotService: whether any
 * bot exists (so other chats get `message_bot`), each bot chat's permissions, and the hooks
 * BotService registers for paused routines and tool calls. Everything reads "no bots" until
 * BotService starts, and while Bots are off.
 */
interface BotThreadInfo {
  readonly permissions: BotPermissions;
}

let active = false;
let threads: ReadonlyMap<string, BotThreadInfo> = new Map();

export function setBotThreads(next: {
  readonly active: boolean;
  readonly threads: ReadonlyMap<string, BotThreadInfo>;
}) {
  active = next.active;
  threads = next.active ? next.threads : new Map();
}

/** On with at least one bot. */
export const botsActive = () => active;

export function botThreadInfo(threadId: string | undefined): BotThreadInfo | undefined {
  return threadId === undefined ? undefined : threads.get(threadId);
}

/** The tools a bot without "Manage chats" cannot see or call. */
export const MANAGE_CHAT_TOOLS: ReadonlySet<string> = new Set([
  "create_threads",
  "t3_thread_send",
  "t3_thread_update",
  "t3_thread_interrupt",
  "t3_workflow_stop",
  "t3_thread_organize",
  "t3_queue",
]);

/** Tools only a bot's own chat sees. */
export const BOT_CHAT_TOOLS: ReadonlySet<string> = new Set([
  "bot_memory",
  "watch_chats",
  "unwatch_chats",
]);

export const MESSAGE_BOT_TOOL = "message_bot";

export interface ThreadLinkAndLineageCheck {
  readonly isLive: (threadId: string) => boolean;
  readonly isLinked: (threadId: string) => boolean;
  readonly lineageOf: (threadId: string) =>
    | {
        readonly parentThreadId: string | null;
        readonly relationshipToParent: string | null;
        readonly parentEnvironmentId?: string | undefined;
      }
    | undefined;
}

// Credential streams and unused grants must follow the same synchronous
// privacy index as the tools. No database lookup or timer per request.
const privacyListeners = new Set<() => void>();
export function onChatPrivacyChange(listener: () => void) {
  privacyListeners.add(listener);
  return () => {
    privacyListeners.delete(listener);
  };
}
export function chatPrivacyChanged() {
  for (const notify of privacyListeners) notify();
}

let threadLinkCheck: ThreadLinkAndLineageCheck | null = null;
export function registerThreadLinkAndLineageCheck(check: ThreadLinkAndLineageCheck | null) {
  threadLinkCheck = check;
  chatPrivacyChanged();
}

export function unregisterThreadLinkAndLineageCheck(check: ThreadLinkAndLineageCheck) {
  if (threadLinkCheck === check) {
    threadLinkCheck = null;
    chatPrivacyChanged();
  }
}

/**
 * The chats a subagent works for on this computer, nearest first. A fork is its own chat, and a
 * lead on the other computer is not here. Empty until the index is ready.
 */
export function localLeads(threadId: string): string[] {
  const leads: string[] = [];
  let current = threadId;
  while (leads.length < 63) {
    const lineage = threadLinkCheck?.lineageOf(current);
    const parent = lineage?.parentThreadId;
    if (
      !parent ||
      lineage?.relationshipToParent !== "subagent" ||
      lineage.parentEnvironmentId !== undefined ||
      parent === threadId ||
      leads.includes(parent) ||
      !threadLinkCheck?.isLive(parent)
    )
      break;
    leads.push(parent);
    current = parent;
  }
  return leads;
}

/** Hides message_bot for linked chats and their local subagents during tool discovery. */
export function isChatLinkedForBot(threadId: string): boolean {
  if (threadLinkCheck === null) return false;
  let current: string = threadId;
  let viaSubagents = true;
  for (let depth = 0; depth < 64; depth++) {
    if (viaSubagents && threadLinkCheck?.isLinked(current) === true) return true;
    const lineage = threadLinkCheck?.lineageOf(current);
    if (
      lineage === undefined ||
      lineage.parentThreadId === null ||
      lineage.parentEnvironmentId !== undefined
    ) {
      return false;
    }
    viaSubagents &&= lineage.relationshipToParent === "subagent";
    current = lineage.parentThreadId;
  }
  return true;
}

/** During startup and shutdown the link index cannot confirm a revocation. */
export const chatPrivacyKnown = () => threadLinkCheck !== null;

/** Keep credentials out of linked sessions and their descendants. */
export function privateToolChat(threadId: string | null) {
  return privateCommandChat(threadId);
}

/** A command only can use a separately verified remote subagent edge.
 * All other credentials and tools still require strictly local ancestry. */
export function privateCommandChat(
  threadId: string | null,
  peer?: { child: string; parent: string; environment: string },
) {
  const index = threadLinkCheck;
  if (!threadId || !index) return false;
  let current = threadId;
  for (let depth = 0; depth < 64; depth++) {
    if (!index.isLive(current) || index.isLinked(current)) return false;
    const lineage = index.lineageOf(current);
    // A paired server cannot attest to a remote parent's current privacy
    // from a local snapshot. A missing local parent is not a new root.
    if (lineage?.parentEnvironmentId !== undefined)
      return (
        !!peer &&
        current === peer.child &&
        lineage.parentThreadId === peer.parent &&
        lineage.parentEnvironmentId === peer.environment &&
        lineage.relationshipToParent === "subagent"
      );
    if (!lineage?.parentThreadId) return !peer;
    current = lineage.parentThreadId;
  }
  return false;
}

/** Whether a tool is listed for this caller, as far as Bots decide. Undefined defers to the rest. */
export function botToolVisible(
  name: string,
  scope: Pick<McpInvocationScope, "thread"> | undefined,
): boolean | undefined {
  const threadId = scope?.thread?.threadId;
  if (name === MESSAGE_BOT_TOOL) {
    return (
      active && threadId !== undefined && !threads.has(threadId) && !isChatLinkedForBot(threadId)
    );
  }
  if (BOT_CHAT_TOOLS.has(name)) return botThreadInfo(threadId) !== undefined;
  if (MANAGE_CHAT_TOOLS.has(name)) {
    const bot = botThreadInfo(threadId);
    return bot === undefined || bot.permissions.manageChats ? undefined : false;
  }
  return undefined;
}

/** A bot with "Use subagents" off has subagents off in its chat. */
export function botAllowsSubagents(threadId: string): boolean {
  return threads.get(threadId)?.permissions.startSubagents ?? true;
}

type RoutineGate = (threadId: string, prompt: string) => Effect.Effect<boolean, BotsError>;
let routineGate: RoutineGate | null = null;

export function registerBotRoutineGate(gate: RoutineGate | null) {
  routineGate = gate;
}

/** True when the routine's chat is a paused bot, which holds it instead. */
export const holdBotRoutine = (threadId: string, prompt: string) =>
  routineGate === null ? null : routineGate(threadId, prompt);

/** A refusal message for a tool call, or undefined to let it run. */
type ToolGuard = (
  scope: McpInvocationScope,
  toolName: string,
  payload: unknown,
) => Effect.Effect<string | undefined>;
let toolGuard: ToolGuard | null = null;

export function registerBotToolGuard(guard: ToolGuard | null) {
  toolGuard = guard;
}

export function guardBotToolCall(scope: McpInvocationScope, toolName: string, payload: unknown) {
  if (toolGuard === null || botThreadInfo(scope.thread?.threadId) === undefined) return null;
  return toolGuard(scope, toolName, payload);
}

/** What the bot MCP tools call; BotService registers it while it runs. */
export interface BotTools {
  readonly memory: (
    botThreadId: ThreadId,
    input: {
      readonly add?: string | undefined;
      readonly replace?: { readonly id: string; readonly text: string } | undefined;
      readonly remove?: string | undefined;
    },
  ) => Effect.Effect<ReadonlyArray<BotMemoryEntry>, BotsError>;
  readonly watch: (
    botThreadId: ThreadId,
    input: {
      readonly threadIds: ReadonlyArray<string>;
      readonly events?: ReadonlyArray<BotWatchEvent> | undefined;
      readonly until?: string | undefined;
    },
  ) => Effect.Effect<ReadonlyArray<BotWatch & { readonly title: string }>, BotsError>;
  readonly unwatch: (
    botThreadId: ThreadId,
    threadIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<BotWatch & { readonly title: string }>, BotsError>;
  readonly messageBot: (
    fromThreadId: ThreadId,
    input: {
      readonly text: string;
      readonly bot?: string | undefined;
      readonly urgent?: boolean | undefined;
    },
  ) => Effect.Effect<
    { readonly bot: string; readonly delivery: "now" | "soon" | "held" },
    BotsError
  >;
}

let tools: BotTools | null = null;

export function registerBotTools(next: BotTools | null) {
  tools = next;
}

export const botTools = () => tools;

let showCard = false;

/** Set from the registered MCP tools: bot instructions mention cards only when they exist. */
export function setShowCardAvailable(value: boolean) {
  showCard = value;
}

export const showCardAvailable = () => showCard;

/** For tests. */
export function resetBotsRuntimeForTests() {
  active = false;
  threads = new Map();
  threadLinkCheck = null;
  routineGate = null;
  toolGuard = null;
  tools = null;
  showCard = false;
}
