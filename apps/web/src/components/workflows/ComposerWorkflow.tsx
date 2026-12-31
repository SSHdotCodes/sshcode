import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import type {
  EnvironmentId,
  ThreadId,
  WorkflowDefinition,
  WorkflowId,
  WorkflowStartRequest,
  WorkflowStartResult,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { WorkflowIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";

import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { ComposerBanner } from "../chat/ComposerBanner";
import type { ComposerCommandItem } from "../chat/ComposerCommandMenu";
import { ListState } from "../ui/list-state";
import { toastManager } from "../ui/toast";
import { useWorkflowCommands, useWorkflowsState, type WorkflowResult } from "./useWorkflows";
import { isAgent } from "./workflowGraph";
import { useWorkflowModelCatalog } from "./workflowModels";

/**
 * `/workflow` in a chat composer: pick a workflow, see it as a chip, and the
 * next send starts a run on that task instead of a normal turn. Keys are
 * composer draft target keys.
 */
interface PendingWorkflow {
  readonly workflowId: WorkflowId;
  readonly name: string;
  readonly updatedAt: string;
}

const useComposerWorkflowStore = create<{
  readonly pending: Readonly<Record<string, PendingWorkflow>>;
  readonly pickerFor: string | null;
  readonly setPending: (key: string, workflow: PendingWorkflow | null) => void;
  readonly setPickerFor: (key: string | null) => void;
}>((set) => ({
  pending: {},
  pickerFor: null,
  setPending: (key, workflow) =>
    set((state) => {
      const pending = { ...state.pending };
      if (workflow) pending[key] = workflow;
      else delete pending[key];
      return { pending };
    }),
  setPickerFor: (pickerFor) => set({ pickerFor }),
}));

/** `@` suggestions: workflows whose name contains every typed word, newest first. */
export function matchComposerWorkflowItems(
  workflows: ReadonlyArray<WorkflowDefinition>,
  query: string,
): ComposerCommandItem[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [];
  return workflows
    .filter((workflow) => words.every((word) => workflow.name.toLowerCase().includes(word)))
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 5)
    .map((workflow) => {
      const agents = workflow.nodes.filter((node) => node.kind === "agent").length;
      return {
        id: `workflow:${workflow.id}`,
        type: "workflow" as const,
        workflowId: workflow.id,
        updatedAt: workflow.updatedAt,
        label: workflow.name,
        description: `Workflow · ${agents} ${agents === 1 ? "agent" : "agents"}`,
      };
    });
}

/** Attach a workflow to a composer, as picking it from `/workflow` or `@` does. */
export function setComposerWorkflow(key: string, workflow: PendingWorkflow) {
  useComposerWorkflowStore.getState().setPending(key, workflow);
}

export function openComposerWorkflowPicker(key: string) {
  useComposerWorkflowStore.getState().setPickerFor(key);
}

export function useComposerWorkflow(key: string) {
  const pending = useComposerWorkflowStore((state) => state.pending[key] ?? null);
  const pickerOpen = useComposerWorkflowStore((state) => state.pickerFor === key);
  return { pending, pickerOpen };
}

export function ComposerWorkflowPicker({
  environmentId,
  targetKey,
  anchor,
  onPicked,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  /** Any part of the message box the list belongs to; keys typed elsewhere are not for the list. */
  readonly anchor: HTMLElement | null;
  readonly onPicked: () => void;
}) {
  const { state, loading } = useWorkflowsState(environmentId);
  const privateLabel = usePrivacyLabel();
  const { describe } = useWorkflowModelCatalog(environmentId);
  const navigate = useNavigate();
  const listRef = useRef<HTMLDivElement>(null);
  const workflows = useMemo(
    () => state.workflows.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [state.workflows],
  );
  const [activeId, setActiveId] = useState(workflows[0]?.id);
  if (activeId === undefined && workflows[0]) setActiveId(workflows[0].id);
  const active = workflows.findIndex((workflow) => workflow.id === activeId);
  const close = useCallback(() => useComposerWorkflowStore.getState().setPickerFor(null), []);
  const pick = useCallback(
    (index: number) => {
      const workflow = workflows[index];
      if (!workflow) return;
      const store = useComposerWorkflowStore.getState();
      store.setPending(targetKey, {
        workflowId: workflow.id,
        name: workflow.name,
        updatedAt: workflow.updatedAt,
      });
      store.setPickerFor(null);
      onPicked();
    },
    [onPicked, targetKey, workflows],
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || !(event.target instanceof Node)) return;
      const inList = listRef.current?.contains(event.target) === true;
      const inComposer =
        event.target === document.body ||
        anchor?.closest('[data-chat-composer-form="true"]')?.contains(event.target) === true;
      if (!inList && !inComposer) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        if (workflows.length === 0) return;
        const next =
          active < 0
            ? step === 1
              ? 0
              : workflows.length - 1
            : (active + step + workflows.length) % workflows.length;
        setActiveId(workflows[next]?.id);
        listRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
      } else if (event.key === "Enter" && !inList) {
        event.preventDefault();
        event.stopPropagation();
        pick(active);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, anchor, close, pick, workflows]);

  return (
    <ComposerBanner.Surface className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)">
      <div
        ref={listRef}
        role="listbox"
        aria-label="Workflows"
        className="flex max-h-72 flex-col overflow-y-auto p-1.5"
      >
        {workflows.length === 0 ? (
          loading ? (
            <ListState loading size="compact" title="Loading workflows…" />
          ) : (
            <p className="px-3.5 pt-2 pb-5 text-xs text-secondary-label">
              No workflows yet.{" "}
              <button
                type="button"
                className="underline underline-offset-2 hover:text-foreground"
                onClick={() => {
                  close();
                  void navigate({ to: "/workflows" });
                }}
              >
                Draw one
              </button>
            </p>
          )
        ) : (
          workflows.map((workflow, index) => {
            const agents = workflow.nodes.filter(isAgent);
            const lead = agents.find((node) => node.id === workflow.rootNodeId);
            return (
              <button
                key={workflow.id}
                type="button"
                role="option"
                aria-selected={index === active}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm",
                  index === active && "bg-accent",
                )}
                // Not on enter: the arrow keys scroll rows under a resting pointer.
                onMouseMove={() => setActiveId(workflow.id)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(index)}
              >
                <WorkflowIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">
                  {privateLabel("Task", workflow.name, workflow.name)}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {lead?.model ? `${describe(lead.model)?.name ?? lead.model.model} leads · ` : ""}
                  {agents.length === 1 ? "1 box" : `${agents.length} boxes`}
                </span>
              </button>
            );
          })
        )}
      </div>
    </ComposerBanner.Surface>
  );
}

export function ComposerWorkflowChip({
  targetKey,
  workflow,
}: {
  readonly targetKey: string;
  readonly workflow: PendingWorkflow;
}) {
  const name = usePrivacyLabel()("Task", workflow.name, workflow.name);
  return (
    <span className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-muted/40 pr-1 pl-2 text-xs">
      <WorkflowIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="text-muted-foreground">Workflow</span>
      <span className="truncate font-medium">{name}</span>
      <button
        type="button"
        aria-label={`Don't use ${name}`}
        className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => useComposerWorkflowStore.getState().setPending(targetKey, null)}
      >
        <XIcon className="size-3.5" />
      </button>
    </span>
  );
}

/** Composers whose workflow is starting; a second Send joins that start. */
const starting = new Set<string>();

/** What keeps a draft from being a workflow's task, in the user's words. */
export function composerWorkflowProblem(target: ComposerThreadTarget, name: string): string | null {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  if (!draft?.prompt.trim()) return `Describe the task for ${name}.`;
  if (composerDraftHasUserContent({ ...draft, prompt: "" }))
    return "A workflow takes text only. Remove attachments and context first.";
  const session = typeof target === "string" ? store.getDraftThread(target) : null;
  if (session?.envMode === "worktree" || session?.worktreePath)
    return 'A workflow can\'t run in a worktree. Choose "Current checkout" for this chat first.';
  return null;
}

/**
 * Starts the picked workflow with the prompt as its task. A chat on the server leads the run; a
 * new draft's run gets its own lead chat in the draft's project. Null when nothing was started.
 */
export async function startPendingWorkflow(
  input: {
    readonly targetKey: string;
    readonly target: ComposerThreadTarget;
    readonly chatThreadId: ThreadId | null;
  },
  start: (request: WorkflowStartRequest) => Promise<WorkflowResult<WorkflowStartResult>>,
) {
  const pending = useComposerWorkflowStore.getState().pending[input.targetKey];
  const drafts = useComposerDraftStore.getState();
  const prompt = drafts.getComposerDraft(input.target)?.prompt ?? "";
  if (!pending || !prompt.trim() || starting.has(input.targetKey)) return null;
  const projectId = input.chatThreadId ? undefined : drafts.getDraftThread(input.target)?.projectId;
  starting.add(input.targetKey);
  // The next task can have the very same words. A new model or account is no new task.
  let edited = false;
  const stopWatching = useComposerDraftStore.subscribe((store) => {
    if ((store.getComposerDraft(input.target)?.prompt ?? "") !== prompt) edited = true;
  });
  try {
    const result = await start({
      workflowId: pending.workflowId,
      expectedUpdatedAt: pending.updatedAt,
      task: prompt.trim(),
      ...(input.chatThreadId ? { chatThreadId: input.chatThreadId } : {}),
      ...(projectId ? { projectId } : {}),
    });
    const workflows = useComposerWorkflowStore.getState();
    const samePick = workflows.pending[input.targetKey] === pending;
    const sameDraft = samePick && !edited;
    if (result.ok && samePick) workflows.setPending(input.targetKey, null);
    if (result.ok && sameDraft) useComposerDraftStore.getState().setPrompt(input.target, "");
    return { name: pending.name, result, sameDraft };
  } finally {
    stopWatching();
    starting.delete(input.targetKey);
  }
}

export function useStartComposerWorkflow(environmentId: EnvironmentId) {
  const commands = useWorkflowCommands(environmentId);
  const router = useRouter();
  return useCallback(
    async (input: Parameters<typeof startPendingWorkflow>[0]) => {
      const requestedFrom = router.state.location.href;
      const started = await startPendingWorkflow(input, commands.start);
      if (!started) return;
      const { name, result } = started;
      if (!result.ok) {
        if (!result.interrupted) {
          toastManager.add({
            type: "error",
            title: `Couldn't start ${name}`,
            description: result.issues[0]?.message ?? result.message,
          });
        }
      } else if (
        started.sameDraft &&
        !input.chatThreadId &&
        router.state.location.href === requestedFrom
      ) {
        // Whoever opened another chat meanwhile stays there; the run is in the lists.
        void router.navigate({
          to: "/workflows/$environmentId/runs/$runId",
          params: { environmentId, runId: result.value.runId },
        });
      }
    },
    [commands, environmentId, router],
  );
}
