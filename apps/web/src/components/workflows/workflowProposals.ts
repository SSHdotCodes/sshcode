import type { EnvironmentId, WorkflowDefinition } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useSyncExternalStore } from "react";
import { forgetKeptState } from "../../hooks/useKeptState";
import type { useWorkflowCommands, WorkflowResult } from "./useWorkflows";
import { stampAfter } from "./workflowGraph";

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

export class WorkflowDrawing {
  doc: WorkflowDefinition;
  private saved: WorkflowDefinition;
  private remote: WorkflowDefinition;
  stamp: string;
  conflict: WorkflowDefinition | null = null;
  private lastSent?: string;
  // Undo can bring this name back after a manual rename. The computer may name it again.
  private computerName = "Untitled workflow";
  private readonly sent = new Map<string, { doc: WorkflowDefinition; autoName: boolean }>();
  private refused = false;
  private failures = 0;
  private reported = false;
  private reportedRenameConflict = false;
  private listed = true;
  private online = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending: Promise<boolean> | undefined;
  private stop: (() => void) | undefined;
  private listener: ((replace: boolean) => void) | undefined;
  private past: WorkflowDefinition[] = [];
  private future: WorkflowDefinition[] = [];

  constructor(
    readonly key: string,
    initial: WorkflowDefinition,
    private readonly mutate: ReturnType<typeof useWorkflowCommands>["mutate"],
    private readonly report: (message: string) => void,
  ) {
    this.saved = this.doc = this.remote = initial;
    this.stamp = initial.updatedAt;
  }

  get dirty() {
    return this.doc !== this.saved || this.sent.size > 0 || !!this.conflict || this.refused;
  }

  get pendingSave() {
    if (!this.dirty) return null;
    return this.failures > 0 || this.refused ? "failed" : "pending";
  }

  view() {
    return {
      doc: this.doc,
      conflict: this.conflict,
      saveState: !this.dirty
        ? "saved"
        : this.online && !this.failures && (this.timer || this.sending)
          ? "saving"
          : "error",
      historyDepth: { past: this.past.length, future: this.future.length },
    };
  }

  open(listener: (replace: boolean) => void) {
    unsavedDrawings.set(this.key, this);
    let shown: ReturnType<WorkflowDrawing["view"]> | undefined;
    this.listener = (replace) => {
      const next = this.view();
      if (
        next.doc === shown?.doc &&
        next.saveState === shown.saveState &&
        next.historyDepth.past === shown.historyDepth.past &&
        next.historyDepth.future === shown.historyDepth.future &&
        Equal.equals(next.conflict, shown.conflict)
      )
        return;
      shown = next;
      listener(replace);
    };
    return () => {
      this.listener = undefined;
      void this.save();
      this.publish();
    };
  }

  private publish(replace = false) {
    this.listener?.(replace);
    if (!this.listener && !this.dirty && this.remote.updatedAt === this.stamp) return this.forget();
    for (const listener of listeners) listener();
  }

  forget() {
    clearTimeout(this.timer);
    this.stop?.();
    if (unsavedDrawings.get(this.key) !== this) return;
    unsavedDrawings.delete(this.key);
    for (const listener of listeners) listener();
  }

  remember(doc: WorkflowDefinition) {
    this.past = [...this.past.slice(-99), doc];
    this.future = [];
  }
  recordStep = () => this.remember(this.doc);
  undo = () => this.step(this.past, this.future);
  redo = () => this.step(this.future, this.past);
  private step(from: WorkflowDefinition[], to: WorkflowDefinition[]) {
    const next = from.pop();
    if (!next) return;
    to.push(this.doc);
    this.edit(next, true);
  }

  edit(next: WorkflowDefinition, replace = false) {
    this.doc = next;
    this.schedule(replace);
  }

  private schedule(replace = false) {
    clearTimeout(this.timer);
    this.timer =
      this.online && this.dirty && !this.conflict
        ? setTimeout(() => void this.save(), 600)
        : undefined;
    this.publish(replace);
  }

  // Automatic naming keeps the stamp. Carry it through edits and Undo, leaving typed names alone.
  private takeName(name: string) {
    const before = this.saved;
    if (before.name === name) return;
    this.computerName = name;
    this.saved = { ...before, name };
    const rename = (doc: WorkflowDefinition) =>
      doc === before ? this.saved : doc.name === before.name ? { ...doc, name } : doc;
    this.doc = rename(this.doc);
    this.past = this.past.map(rename);
    this.future = this.future.map(rename);
  }

  private accept(doc: WorkflowDefinition, stamp: string) {
    this.saved = doc;
    this.stamp = stamp;
    this.listed = this.remote.updatedAt === stamp;
    this.refused = false;
    this.failures = 0;
    this.reported = false;
    this.reportedRenameConflict = false;
    // The list may still deliver a later save whose reply was lost.
    if (stamp !== this.lastSent && this.sent.has(stamp)) {
      for (const key of this.sent.keys()) if (key <= stamp) this.sent.delete(key);
    } else this.sent.clear();
    this.conflict = null;
  }

  disconnect(environmentId: EnvironmentId) {
    if (this.online && this.key === `${environmentId}:${this.doc.id}`)
      this.receive(this.remote, false);
  }

  receive(remote: WorkflowDefinition, online: boolean) {
    const changed = this.online !== online;
    this.online = online;
    if (!online) this.stop?.();
    const stamp = remote.updatedAt;
    const wentBack = stamp < this.remote.updatedAt;
    this.remote = remote;
    if (
      stamp === this.stamp &&
      Equal.equals(remote, { ...this.saved, updatedAt: stamp, name: remote.name })
    ) {
      this.listed = true;
      this.takeName(remote.name);
      if (this.conflict) {
        // The other edit was undone while the question was open.
        this.conflict = null;
        this.reportedRenameConflict = false;
        this.schedule();
        return;
      }
    } else if (stamp > this.stamp || this.listed || wentBack) {
      // Until the list has echoed our last save it can lag behind. After that even a restored
      // older copy is authoritative.
      // Two windows can pick the same millisecond. Match the drawing too, even after a retry.
      const sent = this.sent.get(stamp);
      if (
        sent &&
        (sent.autoName || remote.name === sent.doc.name) &&
        Equal.equals(remote, { ...sent.doc, updatedAt: stamp, name: remote.name })
      ) {
        this.stop?.();
        this.accept(sent.doc, stamp);
        this.takeName(remote.name);
        this.schedule();
        return;
      }
      if (Equal.equals(remote, { ...this.doc, updatedAt: stamp })) {
        this.stop?.();
        this.accept(this.doc, stamp);
        this.schedule();
        return;
      }
      if (this.dirty || this.sending) {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.conflict = remote;
        this.stop?.();
        this.publish();
      } else this.load(remote);
      return;
    }
    if (changed) this.schedule();
    else this.publish();
  }

  private load(doc: WorkflowDefinition) {
    this.recordStep();
    this.accept(doc, doc.updatedAt);
    this.edit(doc, true);
  }

  resolveConflict = (keep: "theirs" | "mine") => {
    const theirs = this.conflict;
    if (!theirs) return;
    if (keep === "theirs") this.load(theirs);
    else {
      this.accept(theirs, theirs.updatedAt);
      this.publish();
      void this.save();
    }
  };

  // A refused write and the list showing the other copy can arrive in either order.
  reportRenameConflict(report: (message: string) => void) {
    if (!this.conflict && !this.refused) return false;
    if (!this.reportedRenameConflict) {
      this.reportedRenameConflict = true;
      report("This workflow was changed somewhere else. Open it to choose which version to keep.");
    }
    return true;
  }

  // A visit, a debounce and a quit can all want the same save. Only one sends.
  save() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty || !this.online || this.conflict) return Promise.resolve(!this.dirty);
    if (!this.sending) {
      this.sending = this.drain();
      this.publish();
    }
    return this.sending;
  }

  private async drain() {
    while (this.dirty && this.online && !this.conflict && unsavedDrawings.get(this.key) === this) {
      const doc = this.doc;
      // Retrying the same drawing needs only one entry, even through a long outage.
      const retry = this.lastSent && this.sent.get(this.lastSent)?.doc === doc;
      const updatedAt = retry ? this.lastSent! : stampAfter(this.stamp, this.lastSent);
      this.lastSent = updatedAt;
      this.sent.set(updatedAt, {
        doc,
        autoName: doc.name === this.saved.name || doc.name === this.computerName,
      });
      const result = await this.write({ ...doc, updatedAt });
      this.stop = undefined;
      if (unsavedDrawings.get(this.key) !== this || this.conflict) break;
      if (!this.sent.has(updatedAt)) continue; // The list answered first.
      if (result?.ok) this.accept(doc, updatedAt);
      else {
        if (result?.changed) {
          if (!retry) this.sent.delete(updatedAt);
          // A restore can replace a save before it ever appears in the list. Let a
          // delayed list catch up through one retry before asking which to keep.
          if (this.refused) this.listed = true;
          this.refused = true;
          this.receive(this.remote, this.online);
        } else if (result && !result.interrupted && !this.reported) {
          this.reported = true;
          this.report(result.message);
        }
        if (this.doc === doc) {
          if (this.online && !this.conflict) {
            clearTimeout(this.timer);
            const delay = [5_000, 15_000][this.failures++] ?? 60_000;
            this.timer = setTimeout(() => void this.save(), delay);
          }
          break;
        }
      }
    }
    this.sending = undefined;
    this.publish();
    return !this.dirty;
  }

  private write(workflow: WorkflowDefinition) {
    return new Promise<WorkflowResult<void> | null>((resolve) => {
      const finish = (answer: WorkflowResult<void> | null) => {
        clearTimeout(timeout);
        resolve(answer);
      };
      this.stop = () => finish(null);
      const timeout = setTimeout(this.stop, 30_000);
      this.mutate({ type: "save", workflow, expectedUpdatedAt: this.stamp }).then(
        finish,
        this.stop,
      );
    });
  }
}

/** A card and the editor can save the same drawing before the list has caught up. */
export async function renameWorkflow(
  environmentId: EnvironmentId,
  shown: WorkflowDefinition,
  name: string,
  mutate: ReturnType<typeof useWorkflowCommands>["mutate"],
  report: (message: string) => void,
  stillShown = true,
) {
  const key = `${environmentId}:${shown.id}`;
  const drawing = unsavedDrawings.get(key) ?? new WorkflowDrawing(key, shown, mutate, report);
  if (drawing.reportRenameConflict(report)) return false;
  if (!stillShown || drawing.stamp !== shown.updatedAt) {
    // The name is still in the input and has not been added to the drawing.
    report("This workflow changed somewhere else. Your edit is still in Rename.");
    return false;
  }
  unsavedDrawings.set(key, drawing);
  drawing.recordStep();
  drawing.edit({ ...drawing.doc, name });
  drawing.receive(shown, true);
  const saved = await drawing.save();
  if (!saved) drawing.reportRenameConflict(report);
  return saved;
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
