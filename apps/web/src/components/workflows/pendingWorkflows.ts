import type { EnvironmentId, WorkflowDefinition, WorkflowsState } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { keptTextTarget } from "../../hooks/useKeptText";
import { forgetKeptState } from "../../hooks/useKeptState";
import type { WorkflowDrawing } from "./workflowProposals";

/** Kept while open, until saved, and until that save appears in the list. */
export const unsavedDrawings = new Map<string, WorkflowDrawing>();

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

// Only the renderer needs names. Never include them in desktop update telemetry.
export function usePendingWorkflows(waiting: boolean) {
  return useSyncExternalStore(subscribe, () => {
    if (!waiting) return null;
    let name = "";
    let count = 0;
    for (const drawing of unsavedDrawings.values()) {
      if (!drawing.dirty) continue;
      count++;
      name = drawing.doc.name;
    }
    return count === 1 ? name : count || null;
  });
}

export function usePendingSave(environmentId: EnvironmentId, id: WorkflowDefinition["id"]) {
  const key = `${environmentId}:${id}`;
  return useSyncExternalStore(subscribe, () => unsavedDrawings.get(key)?.pendingSave ?? null);
}

export function notifyPendingWorkflows() {
  for (const listener of listeners) listener();
}

const hasUnsavedWorkflows = () => [...unsavedDrawings.values()].some((drawing) => drawing.dirty);
if (typeof window !== "undefined") {
  const commitFocusedField = () => {
    const field = document.activeElement;
    if (field instanceof HTMLElement && field.closest("[data-workflow-editor]")) field.blur();
  };
  if (window.desktopBridge === undefined)
    window.addEventListener?.("beforeunload", (event) => {
      commitFocusedField();
      if (hasUnsavedWorkflows()) event.preventDefault();
    });
  window.addEventListener?.("t3code:check-unsaved-workflows", (event) => {
    if (hasUnsavedWorkflows()) event.preventDefault();
  });
  window.addEventListener?.("t3code:flush-pending-storage", (event) => {
    if (!(event instanceof CustomEvent) || !event.detail?.waitUntil) return;
    if (event.detail.quitting) commitFocusedField();
    event.detail.hasUnsavedWorkflows = hasUnsavedWorkflows;
    for (const drawing of unsavedDrawings.values()) event.detail.waitUntil(drawing.save());
  });
}

/** Only a complete list can retire drafts, including those still being saved. */
export function forgetMissingWorkflowProposals(
  environmentId: EnvironmentId,
  workflows: ReadonlyArray<WorkflowDefinition>,
  canEdit = false,
) {
  for (const [key, drawing] of unsavedDrawings) {
    if (key !== `${environmentId}:${drawing.doc.id}`) continue;
    const remote = workflows.find((workflow) => workflow.id === drawing.doc.id);
    if (remote) drawing.receive(remote, canEdit);
    else drawing.forget();
  }
  const prefixes = [
    `workflow-compiling:${environmentId}:`,
    `workflow-proposal:${environmentId}:`,
    `workflow-rename:${environmentId}:`,
  ];
  forgetKeptState((key) => {
    const prefix = prefixes.find((start) => key.startsWith(start));
    if (prefix === undefined) return false;
    const id = key.slice(prefix.length);
    return !workflows.some((workflow) => workflow.id === id);
  });
}

/** A run can outlive its workflow, but Run again needs both. Use only the full list. */
export function forgetMissingWorkflowTexts(
  environmentId: EnvironmentId,
  state: WorkflowsState,
): void {
  const prompt = keptTextTarget(`workflow-prompt:${environmentId}:`);
  const start = keptTextTarget(`workflow-start:${environmentId}:`);
  const again = keptTextTarget(`workflow-rerun:${environmentId}:`);
  const missing = (id: string) => !state.workflows.some((workflow) => workflow.id === id);
  const obsolete = (key: string) => {
    if (key.startsWith(prompt)) return missing(key.slice(prompt.length));
    if (key.startsWith(start)) return missing(key.slice(start.length));
    if (!key.startsWith(again)) return false;
    const id = key.slice(again.length);
    const run = state.runs.find((run) => run.id === id);
    return !run || missing(run.workflowId);
  };
  const store = useComposerDraftStore.getState();
  for (const key of Object.keys(store.draftsByThreadKey)) {
    if (obsolete(key)) store.clearDraftThread(DraftId.make(key));
  }
}
