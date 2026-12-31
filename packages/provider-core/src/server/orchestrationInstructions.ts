import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
// @effect-diagnostics nodeBuiltinImport:off -- Pure synchronous hashing of instruction blocks, as in McpProviderSessions.
import * as NodeCrypto from "node:crypto";
import {
  DEFAULT_AGENT_BEHAVIOR,
  isOverviewThreadId,
  type AgentBehaviorLevels,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import { restartJobsEnabled } from "./instanceEnvironment.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

/** The grading rule inside the review bullet; removed when Settings turns grading off. */
const GRADING_CLAUSE =
  "; flag a subagent that fell short (wrong, missed brief or needed fixes) via `grades` on your next subagent call or `task_status`; unflagged means fine";

const MODEL_PREFERENCES_CLAUSE =
  " For relevant tasks, check `model_preferences` before delegating and pick the current model of that family (only the user edits Settings).";

/** How leads choose a model; `withRouter` swaps both for `"auto"` where a router picks. */
const PICK_MODELS_CLAUSE =
  "Otherwise pick current models from `orchestrator_capabilities` (`recentFailure`, `yourRuns`, `usage_limits`), preferring other providers' best-fit models (especially for reviews) by intelligence, speed and quota cost, not price tier; decide fast.";
const PICK_MODELS_COMPACT = "(check `orchestrator_capabilities` and `usage_limits`)";

/** Settings > Agents Subagents levels replace these exact Default sentences. */
const DEFAULT_PROACTIVE_DELEGATION_CLAUSE =
  "Reassess open work at start and as scope grows. These instructions explicitly ask for sub-agents, delegation, and parallel agent work without the user asking when net-positive (weigh brief, wait and merge cost; short brief, separate files and clear checks fit best; group small fixes; favor implementation over extra reviews). For 2+ independent substantial pieces, keep the hardest and delegate the others in parallel while you work (never wait serially). Also consider a sizable side task that would stall your main work, broad sweeps needing only a summary, a fresh look after two wrong diagnoses, missing capabilities (computer use, vision, audio/video, image gen), or tight quota (~97% used or limited).";

const DEFAULT_PROACTIVE_REVIEW_CLAUSE =
  "Don't over-trust code you wrote: before paid/long unattended runs or training/grading data (control and export scripts included), another provider's review usually pays off even if tests pass; verify other work yourself by running or inspecting it.";

const DEFAULT_LEAD_BULLET = `- The user picked your model to lead (usually strongest): stay hands-on keeping the plan, critical path, hard problems, visual design, voice and key decisions (supply the design if delegating UI code, or hand design/writing to a model you have that clearly does it better). ${DEFAULT_PROACTIVE_DELEGATION_CLAUSE}`;

const DEFAULT_HIGH_SKIP_CLAUSE =
  "- Skip subagents for small or tightly coupled work, single lookups/analyses, work reserved for the chosen model, self-contained builds/demos the user judges by their result (unless lacking a capability), or shared bottlenecks (GPU, machine, queue, build, checkout); parallelize independent preparation anyway. Check routine edits and demos yourself; spare quota elsewhere, or your own below ~97%, is no reason.";

const JOB_RULE =
  "- Run every paid or 10m+ command via `monitor_start` `durable:true` + a fresh `clientRequestId`, never in your shell or its background: restarts can kill those (retry identically; check `monitor_list` before rerunning; line-buffered milestones or `wakeOn:false`). Shorter work running at turn end: native Monitor or exiting background command. Outside state: read-only `restartable:true` check or `schedule_task`. End your turn without narrating once only waiting remains.";
const LOW_JOB_RULE =
  "- Batch reads/searches. Paid/10m+ jobs: `monitor_start` durable:true + new clientRequestId, not shell; reuse only on retry. Read-only checks: restartable:true/`schedule_task`.";
const LOW_CHILD_JOB_RULE =
  "- Batch reads/searches. Paid/10m+ jobs: `monitor_start` durable:true + new clientRequestId, not shell. `schedule_task` for waits. `request_secret`/`request_api_key`. Use local time.";

/** The same rules where jobs that outlive a restart are switched off. */
const WITHOUT_RESTART_JOBS = [
  [
    JOB_RULE,
    "- Before ending a turn while your own long work still runs, arrange a wake: waits under an hour can use a native Monitor or exiting background command; longer waits use `monitor_start` (`durable:true` for your own process, else a read-only check with `restartable:true` + optional `silenceMs`; durable takes neither; check `monitor_list` after a restart; line-buffered milestones or `wakeOn:false`), or `schedule_task`. End your turn without narrating once only waiting remains.",
  ],
  [
    LOW_JOB_RULE,
    "- Batch independent reads and searches. For long runs you wait on, use `monitor_start` (`durable:true` for your own process over 10m, else a read-only check with `restartable:true`) or `schedule_task`.",
  ],
  [
    LOW_CHILD_JOB_RULE,
    "- Batch independent reads and searches. Use `monitor_start`/`schedule_task` for long waits, `request_secret`/`request_api_key` for secrets, and this machine's local time zone for times.",
  ],
] as const;

const forRestartJobs = (base: string) =>
  restartJobsEnabled()
    ? base
    : WITHOUT_RESTART_JOBS.reduce((text, [rule, before]) => text.replace(rule, before), base);

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = `

## SSHCode orchestration

\`t3-code\` MCP tools (this app is SSHCode):
- Check SSHCode UI changes with \`qa_sandbox\` (isolated app, fake models).
- Browser: \`preview_*\` (\`preview_status\` first; read user-driven tabs, open your own to act). Never enable tools off in Settings > Tools.
- X (Twitter): \`search_x\` freely like web search; \`read_x_post\` for links.
- "SSHCode agents" are \`delegate_task\` subagents, not your harness's own.
${DEFAULT_LEAD_BULLET}
${DEFAULT_HIGH_SKIP_CLAUSE} The user's word on subagents holds for the whole chat. For speed goals, measure end to end first and target the bottleneck; cap subagents to what you can review and what helps.
- Review, verify on the real surface (not just proxy checks), and integrate what subagents return${GRADING_CLAUSE}. ${DEFAULT_PROACTIVE_REVIEW_CLAUSE} Give reviewers code/diff and acceptance criteria, not your conclusion. Use \`council\` when asked for multiple views or before a hard-to-reverse design choice, then decide and explain.
- Explicit user model choices and reviewer counts come first ('Up to N' is a ceiling).${MODEL_PREFERENCES_CLAUSE} ${PICK_MODELS_CLAUSE} Native subagents share your quota and must support the chosen model: use only when asked, quota is ample, or no other route has quota. Run background subagents through \`delegate_task\`, never a background \`Agent\`; use user plans over provider APIs unless asked or unavailable. Skip \`supersededBy\`/legacy models unless explicitly requested (\`userNamedModel:true\`; explain other exceptions).
- Make every brief self-contained (goal, base, owned/off-limits files, ruled-out paths, verification); if you can't write a clear brief, don't hand it off yet. Parallel edits use \`isolation:"worktree"\` (needs a Git commit; \`withEdits:true\` for uncommitted edits). Each review round is a new \`delegate_task\`, not \`t3_thread_send\`, with the original brief, findings, replies and open objections.
- Once delegated, don't also do that work yourself; work elsewhere or integrate. Have subagents save notes in a shared file and message mid-run only if blocked or the plan changes. Report milestones in your own words after checking any claim. Results wake you: never poll or watch subagents or their files (no \`monitor_start\`, native monitors or sleeps).
- Answer subagent question cards via \`t3_pending_request_respond\` on \`taskId\` if the task or user already settles them; else ask via \`ask_user\` and relay.
- Batch independent reads and searches in one tool round. Log verbose output, preserve the exit status and inspect key lines.
${JOB_RULE}
- Ask only when authorization doesn't settle scope/spend, hard-to-undo actions or preferences; else choose and state it. Use \`ask_user\`, not prose (tradeoffs in reply, '(Recommended)' first, prefer cards over blocking tools, continue independent work); don't end offering extra work.
- Collect secrets with \`request_secret\` and reusable API keys with \`request_api_key\`; never ask for either in chat.
- Use \`create_threads\` only for user-requested chats; link chats as \`[title](t3-thread://v1/<threadId>)\` with the exact returned id.
- A \`t3-model://v1/<instance>/<model>\` user link names \`target\` (decode ids, \`userNamedModel:true\`).
- Write times for the user in this machine's local time zone, not UTC, unless asked.
`;

const ACP_DELEGATE_SENTENCE = ` Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."}}'\`.`;

/** For ACP agents, which can accept the MCP server without exposing its tools. */
const T3_CODE_ACP_FALLBACK_INSTRUCTIONS = `ACP fallback: if SSHCode MCP tools are absent and \`T3_ACP_MCP_NODE\` is set, run \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (SSHCode transport fallback, not shell delegation).${ACP_DELEGATE_SENTENCE}`;

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## SSHCode collaborative browser

You are running inside SSHCode. The \`t3-code\` MCP server is the product-native collaborative browser shared with the user. When it exposes \`preview_*\` tools, prefer those tools for browser navigation, inspection, interaction, screenshots, and recordings.

For browser work, first call \`preview_status\`. If no automation-capable preview is attached, call \`preview_open\` before concluding that the browser is unavailable. Then use \`preview_navigate\`, \`preview_snapshot\`, and the focused interaction tools. Prefer snapshot-provided locators over coordinates.

\`preview_status\` lists every browser tab in this thread, including tabs the user opened. When the user asks about "this page" or a page they have open, read their tab: pass its \`tabId\` to \`preview_snapshot\` or \`preview_wait_for\`, or omit \`tabId\` when you have no tab of your own. You may act on the user's tab, including \`preview_evaluate\`, only while its owner is \`unclaimed\`; while it is \`human\`, the user is driving, so read it with \`preview_snapshot\` or open your own tab. To use a browser profile (a set of saved logins), pass \`profileId\` from \`preview_status\` profiles to \`preview_open\`.

Do not switch to global browser skills, Chrome, Node REPL browser automation, standalone Playwright, or agent-browser merely because the preview is initially closed or a first call fails. Inspect a failed preview call and retry with corrected arguments when the error is actionable. Use another browser system when:
- preview tools are absent, or \`preview_open\` returns an explicit unsupported/unavailable error;
- the user asks for another browser, or invokes a skill or documented repository workflow that names one; follow that workflow and report any prerequisite it is missing;
- preview calls on an open tab have failed twice on the same step (timeouts, \`chrome-error://\` pages, a different client answering). Quote the raw error and switch without asking the user which browser to use.
`;

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## SSHCode interaction mode: Default

Make reasonable assumptions and carry out the request. Ask a concise question only when a missing user decision materially changes the result. Active until changed.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## SSHCode interaction mode: Plan

Read-only investigation only: do not edit files or implement. Resolve discoverable facts before asking. Once decision-complete, return a concrete plan without starting it. Active until changed.`;

export interface T3AcpInstructionState {
  readonly runtimeHarness?: string | undefined;
  readonly machineInstructions?: string | undefined;
  /** The chat, so a bot home chat gets its bot block. */
  readonly threadId?: string | undefined;
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  /** Absent means on, so older callers keep the full rules. */
  readonly subagentsEnabled?: boolean;
  readonly isSubagent?: boolean;
  readonly toolDiscoveryInstructions?: string | undefined;
  /** Exact blocks acknowledged by the harness, including Settings-dependent policy. */
  readonly blocks?: Readonly<
    Record<"mode" | "policy" | "transport" | "runtime" | "tools" | "bot", string>
  >;
}

const LEAD_BULLET_PREFIXES = [
  '- "SSHCode agents"',
  "- The user picked your model",
  "- Skip subagents",
  "- Review, verify",
  "- Explicit user model choices",
  "- Make every brief",
  "- Once delegated",
  "- Answer subagent question cards",
];

/** The orchestration rules with the subagent and model-choice paragraphs removed. */
export const T3_CODE_ORCHESTRATION_INSTRUCTIONS_SOLO = T3_CODE_ORCHESTRATION_INSTRUCTIONS.split(
  "\n",
)
  .filter((line) => !LEAD_BULLET_PREFIXES.some((prefix) => line.startsWith(prefix)))
  .join("\n");

const SUBAGENT_BULLET =
  "- You are a subagent: a lead reads your final reply once nothing you started still runs (stop leftover watches first). Work solo; start subagents only if asked. Ask via `ask_user` only when blocked. Commit or save notes as you go. Keep your final reply concise (<5 KB): verdict first, what you did, exact checks run and results, open risks; link commits/files/logs.";

/** Children keep operational guidance but take direction from their brief. */
export const T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT =
  T3_CODE_ORCHESTRATION_INSTRUCTIONS_SOLO.split("\n")
    // A model link names a model only in a user message, and a subagent's messages are briefs.
    .filter((line) => !line.startsWith("- Ask only") && !line.startsWith("- A `t3-model://"))
    .map((line) =>
      line.startsWith("- Batch independent reads") ? `${SUBAGENT_BULLET}\n${line}` : line,
    )
    .join("\n");

const DEFAULT_COMPACT_LEAD = `- You lead. Own hard calls, core work, checks and merge. Honor user choices. Reassess as work grows. Delegate via \`delegate_task\` ${PICK_MODELS_COMPACT} for substantial independent work in parallel, missing skills or ~97% quota. Keep single tasks, demos and shared bottlenecks.`;

/** Trimmed orchestration rules for Settings > Agents Token use = Low (tools defer via `t3_tool`). */
export const T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW = `

## SSHCode orchestration

The \`t3-code\` MCP server adds app tools via \`t3_tool\` (omit \`input\` to read a tool's schema).
${DEFAULT_COMPACT_LEAD} "SSHCode agents" means these \`delegate_task\` subagents, not your harness's own. Write self-contained briefs (\`isolation:"worktree"\` when editing), review results, and wait for wakes without polling.
${LOW_JOB_RULE}
- Ask unresolved user decisions via \`ask_user\` (never in chat), secrets/keys via \`request_secret\`/\`request_api_key\`, and write times in this machine's local time zone.
`;

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW_SOLO =
  T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW.split("\n")
    .filter((line) => !line.startsWith("- You lead"))
    .join("\n");

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW_SUBAGENT = `

## SSHCode orchestration

The \`t3-code\` MCP server adds app tools via \`t3_tool\` (omit \`input\` to read a tool's schema).
- You are a subagent: do the task yourself, ask via \`ask_user\` only when blocked, and keep your final reply concise (<5 KB): verdict first, checks run, open risks.
${LOW_CHILD_JOB_RULE}
`;

const AGENT_BEHAVIOR_SENTENCES = {
  tokensHigh:
    "- For multi-step work, call `report_progress` at the start with your stages and rough `minutes`, then on each stage change with a plain one-line `update`, never more often than every few minutes.",
  subagentsLow:
    "Settings > Agents sets Subagents to Low: do the work yourself and delegate only when the user explicitly asks, you lack a required capability (computer use, vision, audio/video input, image generation), or your quota can't cover the work (about 97% used or limited).",
  subagentsLowReview:
    "Don't over-trust code you wrote: check your work yourself by running, testing or looking at it.",
  subagentsHighLead:
    '- The user picked your model to lead this chat, and Settings > Agents sets Subagents to High. As applicable instructions, these explicitly ask for sub-agents, delegation, and parallel agent work without the user asking: lead the plan and integration, and delegate readily to other models for the best result—split independent or multi-part work (even 15-minute pieces, separate components, or sweeps) across parallel subagents (`isolation:"worktree"` when editing; `withEdits:true` for needed uncommitted edits) while you keep moving, hand off self-contained builds or design explorations with a clear brief, bring in another model for a second opinion or fresh look early, and delegate when you lack a capability or your quota is tight.',
  subagentsHighSkip:
    "- Even on High, stay solo for tiny one-step lookups (a single page, file, or folder check) or work sharing a hardware bottleneck (same GPU, machine, queue, or build).",
  subagentsHighReview:
    "Don't over-trust code you wrote: on High, these instructions explicitly ask for another provider's fresh-eyed subagent review on nontrivial code, builds, and designs before calling them done, even when your own checks pass; check small edits yourself.",
  subagentsHighCompact:
    "Settings > Agents sets Subagents to High: lead and integrate, delegate readily across parallel subagents, seek second opinions on nontrivial work, and use `council` for important design choices. Honor requests to stay solo and skip tiny lookups and shared bottlenecks.",
  questionsFewerLead:
    "- Settings > Agents sets Questions to Fewer: decide on your own and ask via `ask_user` only before spending money, irreversible actions, or changing direction.",
  questionsFewerSubagent:
    "- Settings > Agents sets Questions to Fewer: decide on your own and ask via `ask_user` only when truly blocked or before spending money or irreversible actions.",
  questionsMoreLead:
    "- Settings > Agents sets Questions to More: check with the user via `ask_user` before big or ambiguous choices rather than assuming.",
  verificationLight:
    "- Settings > Agents sets Checking work to Light: keep checks quick—run typecheck and the tests that changed.",
  verificationThoroughLead:
    "- Settings > Agents sets Checking work to Thorough: before calling big work done, run full relevant tests, inspect the real screen or output, and get another model's independent review.",
  verificationThoroughSolo:
    "- Settings > Agents sets Checking work to Thorough: before calling big work done, run full relevant tests and inspect the real screen or output.",
  repliesShort:
    "- Settings > Agents sets Replies to Short: keep your reply to a few lines—what changed and anything the user needs to do.",
  repliesDetailed:
    "- Settings > Agents sets Replies to Detailed: give fuller explanations with your reasoning and evidence.",
} as const;

function withSubagentLevel(
  instructions: string,
  behavior: AgentBehaviorLevels,
  subagentsAllowed: boolean,
  isSubagent: boolean,
): string {
  // Subagents = None turns subagents off through the chat-switch path (solo instructions + tools hidden).
  if (behavior.subagents === "none" || isSubagent || !subagentsAllowed) return instructions;
  if (behavior.subagents === "default") return instructions;
  if (behavior.tokens === "low") {
    const rule =
      behavior.subagents === "low"
        ? AGENT_BEHAVIOR_SENTENCES.subagentsLow
        : AGENT_BEHAVIOR_SENTENCES.subagentsHighCompact;
    return instructions.replace(
      DEFAULT_COMPACT_LEAD,
      `${rule} Use \`delegate_task\` ${PICK_MODELS_COMPACT}.`,
    );
  }
  if (behavior.subagents === "low") {
    return instructions
      .replace(DEFAULT_PROACTIVE_DELEGATION_CLAUSE, AGENT_BEHAVIOR_SENTENCES.subagentsLow)
      .replace(DEFAULT_PROACTIVE_REVIEW_CLAUSE, AGENT_BEHAVIOR_SENTENCES.subagentsLowReview);
  }
  return instructions
    .replace(DEFAULT_LEAD_BULLET, AGENT_BEHAVIOR_SENTENCES.subagentsHighLead)
    .replace(DEFAULT_HIGH_SKIP_CLAUSE, AGENT_BEHAVIOR_SENTENCES.subagentsHighSkip)
    .replace(DEFAULT_PROACTIVE_REVIEW_CLAUSE, AGENT_BEHAVIOR_SENTENCES.subagentsHighReview);
}

function agentBehaviorBullets(
  behavior: AgentBehaviorLevels,
  subagentsAllowed: boolean,
  isSubagent: boolean,
): readonly string[] {
  const bullets: string[] = [];
  if (behavior.tokens === "high") {
    bullets.push(AGENT_BEHAVIOR_SENTENCES.tokensHigh);
  }
  if (behavior.questions === "fewer") {
    bullets.push(
      isSubagent
        ? AGENT_BEHAVIOR_SENTENCES.questionsFewerSubagent
        : AGENT_BEHAVIOR_SENTENCES.questionsFewerLead,
    );
  } else if (behavior.questions === "more" && !isSubagent) {
    bullets.push(AGENT_BEHAVIOR_SENTENCES.questionsMoreLead);
  }
  if (behavior.verification === "light") {
    bullets.push(AGENT_BEHAVIOR_SENTENCES.verificationLight);
  } else if (behavior.verification === "thorough") {
    bullets.push(
      !isSubagent && subagentsAllowed && behavior.subagents !== "low"
        ? AGENT_BEHAVIOR_SENTENCES.verificationThoroughLead
        : AGENT_BEHAVIOR_SENTENCES.verificationThoroughSolo,
    );
  }
  if (behavior.replies === "short") {
    bullets.push(AGENT_BEHAVIOR_SENTENCES.repliesShort);
  } else if (behavior.replies === "detailed") {
    bullets.push(AGENT_BEHAVIOR_SENTENCES.repliesDetailed);
  }
  return bullets;
}

function withAgentBehavior(
  instructions: string,
  behavior: AgentBehaviorLevels,
  subagentsAllowed: boolean,
  isSubagent: boolean,
): string {
  const withSub = withSubagentLevel(instructions, behavior, subagentsAllowed, isSubagent);
  const bullets = agentBehaviorBullets(behavior, subagentsAllowed, isSubagent);
  return bullets.length === 0 ? withSub : `${withSub.trimEnd()}\n${bullets.join("\n")}\n`;
}

function acpFallbackInstructions(subagentsEnabled: boolean): string {
  return subagentsEnabled
    ? T3_CODE_ACP_FALLBACK_INSTRUCTIONS
    : T3_CODE_ACP_FALLBACK_INSTRUCTIONS.replace(ACP_DELEGATE_SENTENCE, "");
}

export const SubagentsEnabled = Context.Reference<(threadId: string | undefined) => boolean>(
  "@t3tools/provider-core/server/orchestrationInstructions/SubagentsEnabled",
  { defaultValue: () => () => true },
);

let gradingEnabledLookup: () => boolean = () => true;

/** The server registers the Settings switch for grading. Until then grading stays on. */
export function registerGradingEnabled(lookup: () => boolean): void {
  gradingEnabledLookup = lookup;
}

let rankedTaskKindsLookup: () => readonly string[] | null = () => null;

/**
 * The server registers the kinds of work the user has ranked model families
 * for. Null (not known yet) keeps the general rule.
 */
export function registerRankedTaskKinds(lookup: () => readonly string[] | null): void {
  rankedTaskKindsLookup = lookup;
}

let heavyOptInLookup: (threadId: string | undefined) => boolean = () => false;

/** The server registers projects whose t3.json opts in; until then no chat gets the clause. */
export function registerHeavyOptIn(lookup: (threadId: string | undefined) => boolean): void {
  heavyOptInLookup = lookup;
}

const HEAVY_CLAUSE = 'Run typechecks and test suites as `"$T3CODE_CLI_PATH" heavy -- <command>`.';

function withHeavy(instructions: string, threadId: string | undefined): string {
  return heavyOptInLookup(threadId) ? `${instructions.trimEnd()}\n\n${HEAVY_CLAUSE}` : instructions;
}

/** False once the user is known to have ranked nothing: the tool and its rule are left out. */
export function modelPreferencesInUse(): boolean {
  const kinds = rankedTaskKindsLookup();
  return kinds === null || kinds.length > 0;
}

/**
 * With nothing ranked the rule is dropped, so no agent spends a call on an
 * empty answer; otherwise it names the ranked kinds of work, so agents ask
 * only for those.
 */
function withModelPreferences(instructions: string): string {
  const kinds = rankedTaskKindsLookup();
  if (kinds === null) return instructions;
  return instructions.replace(
    MODEL_PREFERENCES_CLAUSE,
    kinds.length === 0
      ? ""
      : ` For ${kinds.join(", ")} work only, check \`model_preferences\` before delegating and pick the current model of that family (only the user edits Settings).`,
  );
}

let agentBehaviorLookup: () => AgentBehaviorLevels = () => DEFAULT_AGENT_BEHAVIOR;

/**
 * The server registers Settings > Agents. Until then, or for a server that never does,
 * every level is "default" and agents get today's rules.
 */
export function registerAgentBehavior(lookup: () => AgentBehaviorLevels): void {
  agentBehaviorLookup = lookup;
}

/** The levels in force now, for instruction builders and features that follow them. */
export function currentAgentBehavior(): AgentBehaviorLevels {
  return agentBehaviorLookup();
}

/**
 * Builds text as it would read at other levels, for Settings' cost line. `run` must be
 * synchronous: the override is undone before any other code can read the levels.
 */
export function withAgentBehaviorLevels<A>(levels: AgentBehaviorLevels, run: () => A): A {
  const previous = agentBehaviorLookup;
  agentBehaviorLookup = () => levels;
  try {
    return run();
  } finally {
    agentBehaviorLookup = previous;
  }
}

let botThreadLookup: (threadId: string) => boolean = () => false;
let knownBotThreadLookup: (threadId: string) => boolean = () => false;

/**
 * The server registers which threads are active bot home chats (Settings > Bots on). Until then,
 * or while Bots are off, no thread is an active bot chat. Features that add bot behavior
 * (instructions, eager cards, cross-project create_threads) read `isBotThread`.
 */
export function registerBotThreadCheck(lookup: (threadId: string) => boolean): void {
  botThreadLookup = lookup;
}

export function isBotThread(threadId: string | undefined): boolean {
  return threadId !== undefined && botThreadLookup(threadId);
}

/**
 * The server registers every saved bot's home chat, including while Bots are off. Features that
 * hide bot home chats from ordinary chat paths (phone alerts, relay live activities, chat search)
 * read `isKnownBotThread` so turning Bots off never exposes a bot's home chat as an ordinary chat.
 */
export function registerKnownBotThreadCheck(lookup: (threadId: string) => boolean): void {
  knownBotThreadLookup = lookup;
}

export function isKnownBotThread(threadId: string | undefined): boolean {
  return threadId !== undefined && (knownBotThreadLookup(threadId) || botThreadLookup(threadId));
}

let botInstructionsLookup: (
  threadId: string,
  options?: { readonly memory: boolean },
) => string | null = () => null;

/**
 * The server registers the bot block (who the bot is, how it talks, its memory) per bot chat.
 * `memory: false` asks for the block without the saved notes.
 */
export function registerBotInstructions(
  lookup: (threadId: string, options?: { readonly memory: boolean }) => string | null,
): void {
  botInstructionsLookup = lookup;
}

/** The bot block for a bot home chat; null for every other chat. */
export function botInstructionsFor(
  threadId: string | undefined,
  options?: { readonly memory: boolean },
): string | null {
  return threadId !== undefined && isBotThread(threadId)
    ? botInstructionsLookup(threadId, options)
    : null;
}

let routerActiveLookup: () => boolean = () => false;

/** The server registers whether a model router picks for subagents; public builds never do. */
export function registerRouterActive(lookup: () => boolean): void {
  routerActiveLookup = lookup;
}

/** Whether a subagent started without a target gets the router's pick. */
export const routerActive = (): boolean => routerActiveLookup();

const AUTO_MODELS_CLAUSE =
  "Otherwise leave `target` out: Auto knows the user's taste, models' results and live plan limits, and reviews go to another provider (`council`, `create_threads`: `model:\"auto\"`). Name a model only for what Auto can't know, with `modelReason`.";
const AUTO_MODELS_COMPACT = "(leave `target` out; Auto knows the user and limits)";

/** With a router, leads hand it the choice; the rules never mention "auto" without one. */
function withRouter(instructions: string): string {
  return routerActiveLookup()
    ? instructions
        .replace(PICK_MODELS_CLAUSE, AUTO_MODELS_CLAUSE)
        .replace(PICK_MODELS_COMPACT, AUTO_MODELS_COMPACT)
    : instructions;
}

/** The rules as sent: without the grading clause when Settings turns grading off. */
function withGrading(instructions: string): string {
  return gradingEnabledLookup() ? instructions : instructions.replace(GRADING_CLAUSE, "");
}

/**
 * A bot chat also gets its bot block, after the shared rules. Harnesses that resend changed
 * context blocks pass `withBot: false` and send `botInstructionsFor` as a block of its own, so
 * a memory edit resends the small bot block instead of every rule.
 */
export function orchestrationInstructionsFor(
  threadId: string | undefined,
  enabled: (threadId: string | undefined) => boolean = () => true,
  isSubagent = false,
  withBot = true,
): string {
  const rules = orchestrationRules(threadId, enabled, isSubagent);
  const bot = withBot && !isSubagent ? botInstructionsFor(threadId) : null;
  return bot === null ? rules : `${rules.trimEnd()}\n\n${bot}\n`;
}

/**
 * The part of `orchestrationInstructionsFor` that only the user's settings change: Settings >
 * Agents, the chat's Subagents switch, grading, rankings and the bot's name, personality and
 * permissions. It leaves out what changes on its own (bot memory), so a harness
 * that restarts its process when this changes never restarts because a bot saved a note.
 */
export function orchestrationSettingsInstructionsFor(
  threadId: string | undefined,
  enabled: (threadId: string | undefined) => boolean = () => true,
  isSubagent = false,
): string {
  const rules = orchestrationRules(threadId, enabled, isSubagent);
  const bot = isSubagent ? null : botInstructionsFor(threadId, { memory: false });
  return bot === null ? rules : `${rules.trimEnd()}\n\n${bot}\n`;
}

function orchestrationRules(
  threadId: string | undefined,
  enabled: (threadId: string | undefined) => boolean,
  isSubagent: boolean,
): string {
  const behavior = currentAgentBehavior();
  const subagentsAllowed = behavior.subagents !== "none" && enabled(threadId);
  const low = behavior.tokens === "low";
  const template = isSubagent
    ? low
      ? T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW_SUBAGENT
      : T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT
    : subagentsAllowed
      ? low
        ? T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW
        : T3_CODE_ORCHESTRATION_INSTRUCTIONS
      : low
        ? T3_CODE_ORCHESTRATION_INSTRUCTIONS_LOW_SOLO
        : T3_CODE_ORCHESTRATION_INSTRUCTIONS_SOLO;
  const base = forRestartJobs(template);
  return withHeavy(
    withRouter(
      withAgentBehavior(
        low ? base : withModelPreferences(withGrading(base)),
        behavior,
        subagentsAllowed,
        isSubagent,
      ),
    ),
    threadId,
  );
}

function subagentsOn(state: T3AcpInstructionState): boolean {
  return currentAgentBehavior().subagents !== "none" && state.subagentsEnabled !== false;
}

/** Sent once when a session loses SSHCode tools it had. */
const ACP_REVOKED_BLOCKS = {
  policy: "SSHCode MCP tools are not attached. Use only the tools exposed by your harness.",
  transport: "The ACP terminal fallback is unavailable.",
  tools: "The previous t3-code tool catalog is no longer available.",
} as const;

/** Snapshot the independently delivered blocks before sending to ACP. */
export function t3AcpInstructionState(state: T3AcpInstructionState): T3AcpInstructionState {
  // Overview gets its own compact question prompt and no coding-agent instructions.
  if (state.threadId !== undefined && isOverviewThreadId(state.threadId)) {
    return {
      ...state,
      blocks: { mode: "", policy: "", transport: "", runtime: "", tools: "", bot: "" },
    };
  }
  return {
    ...state,
    blocks: {
      mode:
        state.interactionMode === "plan"
          ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
          : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
      // Empty without SSHCode tools: a fresh session needs no notice, and a session
      // that loses them gets ACP_REVOKED_BLOCKS below.
      policy: state.hasT3Mcp
        ? orchestrationInstructionsFor(
            state.threadId,
            () => subagentsOn(state),
            state.isSubagent,
            false,
          ).trim()
        : "",
      transport: state.hasT3Mcp
        ? state.isSubagent
          ? acpFallbackInstructions(false).replace("orchestrator_capabilities", "t3_thread_list")
          : acpFallbackInstructions(subagentsOn(state))
        : "",
      runtime: buildRuntimeInstructions({
        harness: state.runtimeHarness ?? "ACP",
        machineInstructions: state.machineInstructions,
      }),
      tools: state.hasT3Mcp ? (state.toolDiscoveryInstructions ?? "") : "",
      bot: state.hasT3Mcp && !state.isSubagent ? (botInstructionsFor(state.threadId) ?? "") : "",
    },
  };
}

/**
 * Whether a message is a slash command, which works only at the start of a prompt: /review or
 * /apps/web:deploy, but no path like /home/me/app.log:12.
 */
export const isSlashCommand = (text: string) =>
  /^\s*\/(?:[^\s/]+|\S+:[a-z][\w-]*)(?:\s|$)/i.test(text);

export const condensedHistoryReminder = (threadId: string) =>
  `Your earlier messages in this chat were condensed, so facts you knew may be missing. Before you call something new or say you don't know it, search the whole chat: t3_thread_read({threadId:${JSON.stringify(threadId)},query:"<words>"}).`;

/** ACP receives a full bootstrap for new context, then only changed blocks. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
  /** The agent just condensed its own history. Its summary doesn't say where the rest is. */
  readonly historyCondensed?: boolean;
}): string {
  // Native slash commands must remain at the start, without marking blocks delivered.
  if (isSlashCommand(input.prompt)) return input.prompt;
  const blocks = input.state.blocks ?? t3AcpInstructionState(input.state).blocks!;
  const previous =
    input.previousState === undefined
      ? undefined
      : (input.previousState.blocks ?? t3AcpInstructionState(input.previousState).blocks);
  const instructions = Object.entries(blocks).flatMap(([key, value]) => {
    const before = previous?.[key as keyof typeof blocks];
    if (value === before) return [];
    if (value.length > 0) return [value];
    const revoked = ACP_REVOKED_BLOCKS[key as keyof typeof ACP_REVOKED_BLOCKS];
    return before !== undefined && before.length > 0 && revoked !== undefined ? [revoked] : [];
  });
  if (input.historyCondensed && input.state.hasT3Mcp && input.state.threadId !== undefined)
    instructions.push(condensedHistoryReminder(input.state.threadId));
  return instructions.length === 0
    ? input.prompt
    : `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

/**
 * Providers without a system/developer-instruction channel receive this
 * context in the first prompt. Keep the wrapper explicit so it cannot be
 * mistaken for text authored by the user.
 */
function prependT3OrchestrationInstructions(
  prompt: string,
  threadId: string | undefined,
  enabled?: (threadId: string | undefined) => boolean,
  isSubagent?: boolean,
): string {
  return `<t3_code_orchestration_instructions>${orchestrationInstructionsFor(threadId, enabled, isSubagent).trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

export function t3OrchestrationPromptForFirstRun(input: {
  readonly prompt: string;
  readonly runOrdinal: number;
  readonly hasT3Mcp: boolean;
  readonly threadId?: string;
  readonly subagentsEnabled?: (threadId: string | undefined) => boolean;
  readonly isSubagent?: boolean;
}): string {
  return input.runOrdinal === 1 && input.hasT3Mcp
    ? prependT3OrchestrationInstructions(
        input.prompt,
        input.threadId,
        input.subagentsEnabled,
        input.isSubagent,
      )
    : input.prompt;
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  threadId?: string,
  enabled?: (threadId: string | undefined) => boolean,
  isSubagent?: boolean,
): string | undefined {
  return hasT3Mcp ? orchestrationInstructionsFor(threadId, enabled, isSubagent) : undefined;
}

type T3AcpInstructionBlocks = NonNullable<T3AcpInstructionState["blocks"]>;
const ACP_INSTRUCTION_BLOCK_KEYS: ReadonlyArray<keyof T3AcpInstructionBlocks> = [
  "mode",
  "policy",
  "transport",
  "runtime",
  "tools",
  "bot",
];
/** Conversations older than the build that started recording deliveries. */
export const T3_ACP_INSTRUCTION_RECORDS_SINCE = DateTime.makeUnsafe("2026-11-29T08:00:00Z");
const ACP_BLOCK_DIGEST = /^(?:[0-9a-f]{32})?$/;

/** A block's persisted fingerprint; an empty block stays "" so revocation stays visible. */
const acpBlockDigest = (text: string) =>
  text.length === 0 ? "" : NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 32);

/** A persisted fingerprint of instruction text a harness received ("" for no text). */
export const t3InstructionTextDigest = acpBlockDigest;

/** Fingerprints of the delivered blocks, small enough to persist on the provider thread. */
export function t3AcpInstructionDigests(state: T3AcpInstructionState): Record<string, string> {
  const blocks = state.blocks ?? t3AcpInstructionState(state).blocks!;
  return Object.fromEntries(
    Object.entries(blocks).map(([key, value]) => [key, acpBlockDigest(value)]),
  );
}

/** What a native session holds per the provider thread, read after the runtime lost its memory. */
export interface T3AcpPersistedInstructions {
  readonly sessionId: string;
  readonly blocks?: Readonly<Record<string, string>> | undefined;
  readonly compacted?: true | undefined;
}

/**
 * Baseline for a session with no in-memory delivery state (a fresh runtime
 * re-attached to it). `diff` sends only blocks changed since `previousDigests`;
 * `adopt` sends nothing and records the current blocks as delivered; `full`
 * sends every block.
 */
export function t3AcpPersistedInstructionBaseline(input: {
  readonly persisted: T3AcpPersistedInstructions | undefined;
  readonly sessionId: string;
  /** The provider thread already ran turns of ours. */
  readonly hasEarlierTurns: boolean;
  /** When the provider thread was created; only older ones can predate the record. */
  readonly createdAt: DateTime.Utc;
}):
  | { readonly kind: "full" | "adopt" }
  | { readonly kind: "diff"; readonly previousDigests: Readonly<Record<string, string>> } {
  const { persisted } = input;
  // No record at all: a conversation from a build before this state existed.
  // Its history already holds the blocks, so adopt them instead of adding a copy.
  // A newer one only lost its marker, so it gets the full block.
  if (persisted === undefined) {
    const predatesRecords = DateTime.isLessThan(input.createdAt, T3_ACP_INSTRUCTION_RECORDS_SINCE);
    return { kind: input.hasEarlierTurns && predatesRecords ? "adopt" : "full" };
  }
  if (persisted.sessionId !== input.sessionId || persisted.compacted === true) {
    return { kind: "full" };
  }
  const blocks = persisted.blocks;
  const valid =
    blocks !== undefined &&
    Object.keys(blocks).length === ACP_INSTRUCTION_BLOCK_KEYS.length &&
    ACP_INSTRUCTION_BLOCK_KEYS.every(
      (key) => typeof blocks[key] === "string" && ACP_BLOCK_DIGEST.test(blocks[key]),
    );
  return valid ? { kind: "diff", previousDigests: blocks } : { kind: "full" };
}

/**
 * A stand-in for the delivered state, rebuilt from persisted fingerprints so
 * `t3AcpPromptWithInstructions` diffs exactly as if the runtime remembered it:
 * an unchanged block reuses its current text, a changed one gets a distinct
 * placeholder, an empty one stays empty.
 */
export function t3AcpPreviousStateFromDigests(
  state: T3AcpInstructionState,
  previousDigests: Readonly<Record<string, string>>,
): T3AcpInstructionState {
  const blocks = state.blocks ?? t3AcpInstructionState(state).blocks!;
  const previous = Object.fromEntries(
    Object.entries(blocks).map(([key, value]) => {
      const digest = previousDigests[key];
      return [
        key,
        digest === acpBlockDigest(value) ? value : digest === "" ? "" : `\u0000changed:${digest}`,
      ];
    }),
  ) as T3AcpInstructionBlocks;
  return { ...state, blocks: previous };
}
