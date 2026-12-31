import { type ModelSelection, ProviderInstanceId, RunId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  forgetModelSwitch,
  isUndoableModelSwitch,
  noteModelPick,
  putBackModelSwitch,
  rememberedModels,
  restoreRememberedModels,
  revertModelPick,
  useModelSwitches,
} from "./modelSwitchUndo";

const selection = (account: string, model: string, effort?: string) =>
  createModelSelection(
    ProviderInstanceId.make(account),
    model,
    effort === undefined ? undefined : [{ id: "effort", value: effort }],
  );
const opusOnWork = selection("work", "opus", "xhigh");
const opusOnPersonal = selection("personal", "opus", "medium");
const astra = selection("codex", "astra");
const chat = "computer:chat";
const firstRun = RunId.make("run-1");

const noted = () => useModelSwitches.getState().byThreadKey[chat];
/** A pick the way the chat does it: note it once the remembered models changed. */
const pick = (
  from: ModelSelection,
  to: ModelSelection,
  { latestRunId = firstRun, leftPlanMode = false } = {},
) => {
  const rememberedBefore = rememberedModels();
  useComposerDraftStore.getState().setStickyModelSelection(to);
  noteModelPick(chat, { from, to, latestRunId, leftPlanMode, rememberedBefore });
};

beforeEach(() => {
  useModelSwitches.setState({ byThreadKey: {} });
  useComposerDraftStore.setState({
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
  useComposerDraftStore.getState().setStickyModelSelection(opusOnWork);
});

describe("the way back from a wrong model", () => {
  it("still leads to the first account after picking the old model again by hand", () => {
    pick(opusOnWork, astra);
    pick(astra, opusOnPersonal);
    expect(noted()?.from).toEqual(opusOnWork);
  });

  it("ends when the chat is back on the same model and account", () => {
    pick(opusOnWork, astra);
    pick(astra, selection("work", "opus", "low"));
    expect(noted()).toBeUndefined();
  });

  it("is not offered for another effort of the same model", () => {
    pick(opusOnWork, selection("work", "opus", "low"));
    expect(noted()).toBeUndefined();
  });

  it("starts anew once a message went to the picked model", () => {
    pick(opusOnWork, astra, { leftPlanMode: true });
    pick(astra, opusOnPersonal, { latestRunId: RunId.make("run-2") });
    expect(noted()).toMatchObject({ from: astra, leftPlanMode: false });
  });

  it("remembers that a model on the way had no plan mode", () => {
    pick(opusOnWork, astra, { leftPlanMode: true });
    pick(astra, opusOnPersonal);
    expect(noted()?.leftPlanMode).toBe(true);
  });

  it("comes back after a failed undo, unless another model was picked meanwhile", () => {
    pick(opusOnWork, astra);
    const wrong = noted()!;
    forgetModelSwitch(chat);
    putBackModelSwitch(chat, wrong);
    expect(noted()).toBe(wrong);
    forgetModelSwitch(chat);
    pick(astra, opusOnPersonal);
    putBackModelSwitch(chat, wrong);
    expect(noted()?.from).toEqual(astra);
  });
});

describe("the model new chats start on", () => {
  it("goes back over all picks, with its options", () => {
    const before = rememberedModels();
    pick(opusOnWork, astra);
    pick(astra, opusOnPersonal);
    pick(opusOnPersonal, selection("personal", "opus", "high"));
    restoreRememberedModels(noted()!);
    expect(rememberedModels()).toEqual(before);
  });

  it("stays when another chat changed it since", () => {
    pick(opusOnWork, astra);
    const wrong = noted()!;
    useComposerDraftStore.getState().setStickyModelSelection(opusOnPersonal);
    restoreRememberedModels(wrong);
    expect(rememberedModels().stickyActiveProvider).toBe("personal");
  });

  it("does not offer Undo when another window or the app switched to a different model", () => {
    pick(opusOnWork, astra);
    expect(
      isUndoableModelSwitch(noted(), {
        currentSelection: astra,
        latestExecutedRunId: firstRun,
        isSending: false,
      }),
    ).toBe(noted());
    // App balancing / usage-limit switch / another window moves the chat to opusOnPersonal.
    expect(
      isUndoableModelSwitch(noted(), {
        currentSelection: opusOnPersonal,
        latestExecutedRunId: firstRun,
        isSending: false,
      }),
    ).toBeNull();
    // Sending a message immediately hides Undo even before the server echoes the new run.
    expect(
      isUndoableModelSwitch(noted(), {
        currentSelection: astra,
        latestExecutedRunId: firstRun,
        isSending: true,
      }),
    ).toBeNull();
  });

  it("restores the prior undo and new-chat default if a second pick fails, without clobbering a newer pick", () => {
    const beforeAll = rememberedModels();
    const firstReceipt = noteModelPick(chat, {
      from: opusOnWork,
      to: astra,
      latestRunId: firstRun,
      leftPlanMode: false,
      rememberedBefore: beforeAll,
    });
    useComposerDraftStore.getState().setStickyModelSelection(astra);
    // Re-capture after sticky change via the real order (sticky first, then noteModelPick).
    useModelSwitches.setState({ byThreadKey: {} });
    useComposerDraftStore.setState(beforeAll);
    const before1 = rememberedModels();
    useComposerDraftStore.getState().setStickyModelSelection(astra);
    const r1 = noteModelPick(chat, {
      from: opusOnWork,
      to: astra,
      latestRunId: firstRun,
      leftPlanMode: false,
      rememberedBefore: before1,
    });
    const after1 = rememberedModels();
    useComposerDraftStore.getState().setStickyModelSelection(opusOnPersonal);
    const r2 = noteModelPick(chat, {
      from: astra,
      to: opusOnPersonal,
      latestRunId: firstRun,
      leftPlanMode: false,
      rememberedBefore: after1,
    });
    // Pick 2 fails: Undo back to opusOnWork (from Pick 1) stays, and new-chat default returns to astra.
    revertModelPick(chat, r2);
    expect(noted()).toMatchObject({ from: opusOnWork, to: astra });
    expect(rememberedModels()).toEqual(after1);
    // An older stale failure (firstReceipt) must not wipe out the live switch.
    revertModelPick(chat, firstReceipt);
    expect(noted()).toMatchObject({ from: opusOnWork, to: astra });
    // If Pick 1 itself failed with no prior switch, Undo clears and defaults return to before1.
    revertModelPick(chat, r1);
    expect(noted()).toBeUndefined();
    expect(rememberedModels()).toEqual(before1);
  });
});
