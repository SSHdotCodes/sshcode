/**
 * The way back from a model or account picked by mistake in a started chat. It lasts until the
 * next message goes to the picked model, over any number of picks in between: picking the old
 * model again by hand can land on another account, so it is no way back by itself.
 */
import type { ModelSelection, RunId } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { create } from "zustand";

import { useComposerDraftStore } from "../composerDraftStore";

/** The models new chats start on, which a pick in a chat of one's own changes too. */
export const rememberedModels = () => {
  const { stickyModelSelectionByProvider, stickyOptionsByModelByProvider, stickyActiveProvider } =
    useComposerDraftStore.getState();
  return {
    stickyModelSelectionByProvider,
    stickyOptionsByModelByProvider,
    stickyActiveProvider,
  };
};
type RememberedModels = ReturnType<typeof rememberedModels>;

interface ModelPick {
  /** What the chat was on before this pick. */
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  /** The chat's newest run: a later one means the picked model already got a message. */
  readonly latestRunId: RunId | null;
  /** The picked model has no plan mode, so the pick turned it off. */
  readonly leftPlanMode: boolean;
  readonly rememberedBefore: RememberedModels;
}

export interface ModelSwitch extends ModelPick {
  readonly rememberedAfter: RememberedModels;
}

/** Captured when a pick is noted so a failed RPC can undo only that pick. */
export interface ModelPickReceipt {
  readonly previous: ModelSwitch | undefined;
  readonly after: ModelSwitch | undefined;
  readonly rememberedBefore: RememberedModels;
  readonly rememberedAfter: RememberedModels;
}

export const useModelSwitches = create<{ readonly byThreadKey: Record<string, ModelSwitch> }>(
  () => ({ byThreadKey: {} }),
);

export const sameModelAndAccount = (left: ModelSelection, right: ModelSelection): boolean =>
  left.instanceId === right.instanceId && left.model === right.model;

export function forgetModelSwitch(threadKey: string): void {
  useModelSwitches.setState(({ byThreadKey }) => {
    if (byThreadKey[threadKey] === undefined) return { byThreadKey };
    const { [threadKey]: _forgotten, ...rest } = byThreadKey;
    return { byThreadKey: rest };
  });
}

/** After an Undo that failed, unless the chat's model was picked again meanwhile. */
export function putBackModelSwitch(threadKey: string, modelSwitch: ModelSwitch): void {
  useModelSwitches.setState(({ byThreadKey }) => ({
    byThreadKey: { [threadKey]: modelSwitch, ...byThreadKey },
  }));
}

/** Call after the pick changed the remembered models. */
export function noteModelPick(threadKey: string, pick: ModelPick): ModelPickReceipt {
  const previous = useModelSwitches.getState().byThreadKey[threadKey];
  const earlier = previous?.latestRunId === pick.latestRunId ? previous : undefined;
  const from = earlier?.from ?? pick.from;
  const rememberedAfter = rememberedModels();
  if (sameModelAndAccount(from, pick.to)) {
    forgetModelSwitch(threadKey);
    return {
      previous,
      after: undefined,
      rememberedBefore: pick.rememberedBefore,
      rememberedAfter,
    };
  }
  const after: ModelSwitch = {
    from,
    to: pick.to,
    latestRunId: pick.latestRunId,
    leftPlanMode: pick.leftPlanMode || earlier?.leftPlanMode === true,
    rememberedBefore: earlier?.rememberedBefore ?? pick.rememberedBefore,
    rememberedAfter,
  };
  useModelSwitches.setState(({ byThreadKey }) => ({
    byThreadKey: {
      ...byThreadKey,
      [threadKey]: after,
    },
  }));
  return {
    previous,
    after,
    rememberedBefore: pick.rememberedBefore,
    rememberedAfter,
  };
}

/** Rolls back only the noted pick when its server update failed, unless a newer pick replaced it. */
export function revertModelPick(threadKey: string, receipt: ModelPickReceipt): void {
  if (useModelSwitches.getState().byThreadKey[threadKey] !== receipt.after) return;
  if (Equal.equals(rememberedModels(), receipt.rememberedAfter))
    useComposerDraftStore.setState(receipt.rememberedBefore);
  if (receipt.previous === undefined) forgetModelSwitch(threadKey);
  else
    useModelSwitches.setState(({ byThreadKey }) => ({
      byThreadKey: { ...byThreadKey, [threadKey]: receipt.previous! },
    }));
}

/**
 * Only a switch this window made, still on the picked model and account, before another turn runs.
 * A switch made by another window or by the app itself (balancing, limits, Auto) never shows Undo.
 */
export function isUndoableModelSwitch(
  noted: ModelSwitch | undefined,
  input: {
    readonly currentSelection: ModelSelection | undefined;
    readonly latestExecutedRunId: RunId | null;
    readonly isSending: boolean;
  },
): ModelSwitch | null {
  if (
    noted === undefined ||
    input.isSending ||
    noted.latestRunId !== input.latestExecutedRunId ||
    input.currentSelection === undefined ||
    sameModelAndAccount(noted.from, input.currentSelection) ||
    !sameModelAndAccount(noted.to, input.currentSelection)
  )
    return null;
  return noted;
}

/** Leaves the remembered models alone when another chat's pick changed them since. */
export function restoreRememberedModels({ rememberedBefore, rememberedAfter }: ModelSwitch): void {
  if (Equal.equals(rememberedModels(), rememberedAfter))
    useComposerDraftStore.setState(rememberedBefore);
}
