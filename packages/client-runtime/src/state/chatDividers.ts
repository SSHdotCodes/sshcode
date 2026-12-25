/**
 * What the lines between a chat's messages say: a stopped turn, a model switch, a handoff, a
 * fork. Every client draws them its own way and takes the words and the tone from here.
 *
 * @module chatDividers
 */
import {
  AGENT_MODEL_NOTICE_PREFIX,
  MOVE_NOTICE_PREFIX,
  ASSISTANT_TURN_FRAMING_NOTICE_PREFIX,
  SUBAGENTS_MOVED_NOTICE_PREFIX,
  type ModelSelection,
  type OrchestrationV2HandoffBriefSource,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";

import { shortModelName } from "../composerModelDisplay.ts";
import { resolveModelSwitchChange, type HandoffEndpoints } from "../handoff.ts";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";

export interface RunStop {
  readonly reason: string;
  /** The interrupt only moved the work to another account. */
  readonly forAccountMove: boolean;
}

/** The Stop that asked for each run's interrupt. The latest request of a run wins. */
export function runStops(items: Iterable<OrchestrationV2TurnItem>): ReadonlyMap<RunId, RunStop> {
  const stops = new Map<RunId, RunStop>();
  for (const item of items) {
    if (item.type === "run_interrupt_request" && item.runId !== null)
      stops.set(item.runId, {
        reason: item.message,
        forAccountMove: item.forAccountMove === true,
      });
  }
  return stops;
}

// The server's reason when a Stop gave none; the user's own Stop button sends none.
const DEFAULT_STOP_REASON = "Interrupt requested";

/**
 * The marker at the end of an interrupted run. A Stop (the user's, or an agent's) is routine:
 * one quiet "Stopped", with the stop's reason only when it gave one. A run cut short without
 * a Stop keeps the red treatment.
 */
export function interruptMarkerPresentation(
  stopReason: string | undefined,
  forAccountMove = false,
): {
  readonly label: string;
  readonly detail: string | null;
  readonly tone: "neutral" | "danger";
} {
  if (stopReason === undefined) return { label: "Run interrupted", detail: null, tone: "danger" };
  const reason = stopReason.trim();
  return {
    // An account move pauses the provider and carries the work on, so it is no Stop.
    label: forAccountMove ? "Switching account" : "Stopped",
    detail: reason === "" || reason === DEFAULT_STOP_REASON ? null : reason,
    tone: "neutral",
  };
}

/** What the lines read of an account. */
type DividerProvider = Pick<ServerProvider, "instanceId" | "driver" | "displayName" | "models">;

/** "Opus 5.5 → Sonnet 5.5 Medium", naming only what changed. Null when nothing visible did. */
export function modelSwitchLabel(
  modelSwitch: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<DividerProvider>,
): string | null {
  const change = resolveModelSwitchChange(modelSwitch, providers);
  if (change === null) return null;
  const describe = (selection: ModelSelection, effort: string | undefined) => {
    const model = providers
      .find((candidate) => candidate.instanceId === selection.instanceId)
      ?.models.find((candidate) => candidate.slug === selection.model);
    const name = model ? shortModelName(model) : selection.model;
    return [change.modelChanged ? name : null, effort].filter(Boolean).join(" ");
  };
  const { from, to } = modelSwitch;
  return `${describe(from, change.effort?.from)} → ${describe(to, change.effort?.to)}`;
}

/** One side of a handoff: its model, or its account when no model was recorded. */
export function handoffModelLabel(
  providers: ReadonlyArray<DividerProvider>,
  instanceId: string,
  model: string | undefined,
): string {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const slug = model?.trim();
  if (!slug) return provider ? resolveProviderInstanceDisplayName(provider) : instanceId;
  const known = provider?.models.find((candidate) => candidate.slug === slug);
  return known ? shortModelName(known) : slug;
}

/** One side as its handoff names it: with its account when another side runs the same model. */
export function handoffSideLabel(
  providers: ReadonlyArray<DividerProvider>,
  side: HandoffEndpoints["from"][number],
  endpoints: HandoffEndpoints,
): string {
  const label = handoffModelLabel(providers, side.instanceId, side.model);
  const provider = providers.find((candidate) => candidate.instanceId === side.instanceId);
  const twin = [...endpoints.from, endpoints.to].some(
    (other) =>
      other.instanceId !== side.instanceId &&
      handoffModelLabel(providers, other.instanceId, other.model) === label,
  );
  if (!twin) return label;
  const account = provider ? resolveProviderInstanceDisplayName(provider) : side.instanceId;
  return account === label ? label : `${label} on ${account}`;
}

/** A handoff in one line of text: "Opus 5.5, Sol 6 → Gemini 4 with a brief from Haiku 5.5". */
export function handoffSummary(
  endpoints: HandoffEndpoints,
  providers: ReadonlyArray<DividerProvider>,
  brief?: OrchestrationV2HandoffBriefSource,
): string {
  const from = endpoints.from
    .map((side) => handoffSideLabel(providers, side, endpoints))
    .join(", ");
  const to = handoffSideLabel(providers, endpoints.to, endpoints);
  const by = brief
    ? ` with a brief from ${handoffModelLabel(providers, brief.providerInstanceId, brief.model)}`
    : "";
  return (from ? `${from} → ` : "") + to + by;
}

export type HandoffBriefChoice = "leaving" | "chosen" | "off";

/**
 * Who writes the brief for a handoff that has not been sent yet, and what each choice is
 * called. The choice is the environment's setting, so it holds for every later switch too.
 */
export function handoffBriefWriter(
  settings: Pick<ServerSettings, "handoffBriefEnabled" | "handoffBriefModelSelection">,
  leaving: { readonly instanceId: ProviderInstanceId; readonly model?: string | undefined },
  providers: ReadonlyArray<DividerProvider>,
) {
  const chosen = settings.handoffBriefModelSelection;
  const leavingLabel = handoffModelLabel(providers, leaving.instanceId, leaving.model);
  const chosenLabel =
    chosen === null ? null : handoffModelLabel(providers, chosen.instanceId, chosen.model);
  const choice: HandoffBriefChoice = !settings.handoffBriefEnabled
    ? "off"
    : chosen === null
      ? "leaving"
      : "chosen";
  const choices: ReadonlyArray<{ readonly id: HandoffBriefChoice; readonly label: string }> = [
    { id: "leaving", label: `Written by ${leavingLabel}` },
    ...(chosenLabel === null
      ? []
      : [{ id: "chosen" as const, label: `Written by ${chosenLabel}` }]),
    { id: "off", label: "No brief, history only" },
  ];
  return {
    choice,
    label: choice === "off" ? "no brief" : `brief by ${chosenLabel ?? leavingLabel}`,
    choices,
  };
}

/** The setting change that makes a brief choice. A chosen writer is kept while briefs are off. */
export function handoffBriefPatch(
  choice: HandoffBriefChoice,
): Partial<Pick<ServerSettings, "handoffBriefEnabled" | "handoffBriefModelSelection">> {
  if (choice === "off") return { handoffBriefEnabled: false };
  return choice === "leaving"
    ? { handoffBriefEnabled: true, handoffBriefModelSelection: null }
    : { handoffBriefEnabled: true };
}

const DIVIDER_NOTICES = [
  "terminal:",
  AGENT_MODEL_NOTICE_PREFIX,
  MOVE_NOTICE_PREFIX,
  SUBAGENTS_MOVED_NOTICE_PREFIX,
  ASSISTANT_TURN_FRAMING_NOTICE_PREFIX,
];

/** Whether a system notice, by its id, reads in full between rules instead of as a work row. */
export function noticeIsDivider(itemId: string): boolean {
  return DIVIDER_NOTICES.some((prefix) => itemId.startsWith(prefix));
}

/** Which way a fork went, and the chat on its other side. */
export function forkPresentation(item: Extract<OrchestrationV2TurnItem, { type: "fork" }>): {
  readonly label: string;
  readonly actionLabel: string;
  readonly threadId: ThreadId;
} {
  return item.source.type === "run"
    ? {
        label: "Forked from conversation",
        actionLabel: "Open source conversation",
        threadId: item.source.threadId,
      }
    : { label: "Conversation fork", actionLabel: "Open fork", threadId: item.targetThreadId };
}
