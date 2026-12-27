import { sendComparisonFollowUp } from "@t3tools/client-runtime/state/model-comparison";
import {
  type ChatTabsCommand,
  type MessageId,
  type ModelComparison,
  type ModelSelection,
  OrchestrationV2DispatchCommandError,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { normalizeModelSlug } from "@t3tools/shared/model";
import type { AnyRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { newMessageId } from "../lib/utils";
import { getAppModelOptionsForInstance } from "../modelSelection";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { buildThreadRouteParams } from "../threadRoutes";
import { getComposerProviderState } from "./chat/composerProviderState";
import { resolveModelPickerSelectedModel } from "./chat/ModelPickerContent";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { buildTraitsTriggerDisplay, getTraitsSectionVisibility } from "./chat/TraitsPicker";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Resolve the same instance-scoped model name and traits as the composer picker. */
export function comparisonModelPresentation(input: {
  provider: ServerProvider | undefined;
  selection: ModelSelection;
  settings: UnifiedSettings;
}) {
  const { provider, selection } = input;
  if (!provider || provider.instanceId !== selection.instanceId) {
    return { name: selection.model, traits: null };
  }
  const entry = deriveProviderInstanceEntries([provider])[0]!;
  const models = getAppModelOptionsForInstance(input.settings, entry, selection.model);
  const model = models.some((option) => option.slug === selection.model)
    ? selection.model
    : (normalizeModelSlug(selection.model, provider.driver) ?? selection.model);
  const named =
    resolveModelPickerSelectedModel({
      driverKind: provider.driver,
      model,
      options: models,
    }) ??
    resolveModelPickerSelectedModel({
      driverKind: provider.driver,
      model,
      options: provider.models,
    });
  const planModeEnabled = input.settings.planModeEnabled;
  const state = getComposerProviderState({
    provider: provider.driver,
    model,
    models: provider.models,
    modelOptions: selection.options,
    planModeEnabled,
  });
  const traits = getTraitsSectionVisibility({
    provider: provider.driver,
    model,
    models: provider.models,
    prompt: "",
    modelOptions: state.modelOptionsForDispatch,
    allowPromptInjectedEffort: false,
    planModeEnabled,
  });
  return {
    name: (named && getTriggerDisplayModelName(named).trim()) || selection.model,
    traits: traits.hasAnyControls
      ? buildTraitsTriggerDisplay({
          provider: provider.driver,
          descriptors: traits.descriptors,
          primarySelectDescriptorId: traits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: false,
          modelSelection: selection,
        })
      : null,
  };
}

/**
 * Groups compared chats before they start, so a window that reloads meanwhile leaves none loose.
 * A computer that only groups chats it has gets the group once they started.
 */
export async function startCompared(input: {
  readonly comparison: ModelComparison;
  readonly update: (command: ChatTabsCommand) => Promise<boolean>;
  /** The chats that started, in order, and whether another may have without saying so. */
  readonly start: () => Promise<{
    readonly started: ReadonlyArray<ThreadId>;
    readonly uncertain: boolean;
  }>;
}): Promise<{ readonly started: ReadonlyArray<ThreadId>; readonly grouped: boolean }> {
  const { comparison, update } = input;
  const early = await update({ action: "compare", comparison });
  const { started, uncertain } = await input.start();
  if (started.length >= 2) {
    const grouped =
      early ||
      (await update({ action: "compare", comparison: { ...comparison, threadIds: [...started] } }));
    return { started, grouped };
  }
  // One chat compares with nothing.
  if (early && !uncertain && started[0] !== undefined) {
    await update({
      action: "continue-comparison",
      comparisonId: comparison.id,
      threadId: started[0],
    });
  }
  return { started, grouped: false };
}

/**
 * Shows a chat that took a while to be ready. Someone who went to another chat meanwhile stays
 * there and can open it.
 */
export function arriveAtChat(
  router: Pick<AnyRouter, "state" | "navigate">,
  sentFrom: string,
  chat: ScopedThreadRef,
  title: string,
) {
  const open = () =>
    void router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(chat) });
  if (router.state.location.pathname === sentFrom) return open();
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title,
      actionProps: { children: "Open", onClick: open },
    }),
  );
}

/** Shows a comparison once all its chats started, which can take as long as their worktrees do. */
export function arriveAtComparison(
  router: Pick<AnyRouter, "state" | "navigate">,
  sentFrom: string,
  chat: ScopedThreadRef,
) {
  arriveAtChat(router, sentFrom, chat, "Comparison started");
}

interface FollowUpMessage {
  readonly messageId: MessageId;
  readonly createdAt: string;
}

/** A follow-up not every compared chat has yet. */
interface ComparisonFollowUp {
  readonly text: string;
  readonly sending: boolean;
  /** Reuse a message id whenever the first attempt could have reached the chat. */
  readonly missing: ReadonlyMap<ThreadId, FollowUpMessage>;
  readonly error: string | null;
}

/** Kept outside the view: the person may look at another chat before trying again. */
export const useComparisonFollowUps = create<
  Readonly<Record<string, ComparisonFollowUp | undefined>>
>(() => ({}));

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

/** Sends a follow-up to every compared chat, or only to those an earlier try did not reach. */
export async function sendFollowUpToCompared<
  M extends { readonly id: ThreadId; readonly modelSelection: Pick<ModelSelection, "model"> },
>(input: {
  readonly key: string;
  readonly text: string;
  readonly members: ReadonlyArray<M>;
  readonly send: (member: M, message: FollowUpMessage) => Promise<void>;
}): Promise<boolean> {
  const { key, text, members } = input;
  const earlier = useComparisonFollowUps.getState()[key];
  if (earlier?.sending || members.length === 0) return false;
  const createdAt = new Date().toISOString();
  const missing =
    earlier?.text === text
      ? earlier.missing
      : new Map(members.map(({ id }) => [id, { messageId: newMessageId(), createdAt }]));
  useComparisonFollowUps.setState({ [key]: { text, sending: true, missing, error: null } });
  const retry = new Map(missing);
  const results = await sendComparisonFollowUp(
    members.filter(({ id }) => missing.has(id)),
    async (member) => {
      const message = missing.get(member.id)!;
      try {
        await input.send(member, message);
      } catch (error) {
        // A refused command always replays its refusal. Its id comes from the message id.
        if (isDispatchError(error) && error.notAccepted === true)
          retry.set(member.id, { ...message, messageId: newMessageId() });
        throw error;
      }
    },
  );
  const errors: string[] = [];
  for (const { member, error } of results) {
    if (error === null) retry.delete(member.id);
    else errors.push(`${member.modelSelection.model}: ${error}`);
  }
  if (results.length < missing.size)
    errors.push("A compared chat is unavailable. Try again when it returns.");
  useComparisonFollowUps.setState({
    [key]: retry.size
      ? { text, sending: false, missing: retry, error: errors.join("\n") }
      : undefined,
  });
  return retry.size === 0;
}
