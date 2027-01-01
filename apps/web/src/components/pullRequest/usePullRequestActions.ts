import { useRouter } from "@tanstack/react-router";
import { useAtomCommand } from "~/state/use-atom-command";
/**
 * The actions a pull request offers, extracted from the detail panel so smaller surfaces — the
 * thread details panel's pull request row — perform them through the very same code. Two callers
 * running two copies of "merge" or "resolve in a thread" would drift apart one fix at a time;
 * these hooks are where that behavior lives, and the panels are only where it is rendered.
 */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  GitPreparePullRequestThreadResult,
  ScopedProjectRef,
  ThreadId,
  ProjectId,
  PullRequestAction,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestRef,
} from "@t3tools/contracts";
import { useCallback, useRef, useState } from "react";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useClientSettings, useEnvironmentSettings } from "~/hooks/useSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "~/logicalProject";
import { buildPhysicalToLogicalProjectKeyMap } from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";

import {
  type ComposerThreadDraftState,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { usePreparePullRequestThreadAction } from "~/lib/sourceControlActions";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { toastManager } from "../ui/toast";
import {
  OFF_HEAD_PULL_REQUEST_CHECKOUT_TOAST,
  pullRequestCheckoutFailedToast,
} from "./pullRequestCheckoutToast";
import {
  handoffPrompt,
  handoffReviewComments,
  readableFailure,
  refusedPostToast,
  unconfirmedPullRequestChange,
} from "./pullRequestDetail.logic";
import { pullRequestEntryKey, type EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import { playShowIfOn } from "../fun/shows";

/** Whether the user edited or made an explicit pick in a draft; ignores mount-time model seeding. */
function draftTouchedByUser(
  before: ComposerThreadDraftState | null,
  after: ComposerThreadDraftState | null,
): boolean {
  if (before === after || after === null) return false;
  return (
    after.prompt !== (before?.prompt ?? "") ||
    after.images.length !== (before?.images.length ?? 0) ||
    after.files.length !== (before?.files.length ?? 0) ||
    after.persistedAttachments.length !== (before?.persistedAttachments.length ?? 0) ||
    after.terminalContexts.length !== (before?.terminalContexts.length ?? 0) ||
    after.previewAnnotations.length !== (before?.previewAnnotations.length ?? 0) ||
    after.reviewComments.length !== (before?.reviewComments.length ?? 0) ||
    after.threadContexts.length !== (before?.threadContexts.length ?? 0) ||
    (after.modelSelectionExplicit === true && before?.modelSelectionExplicit !== true) ||
    (after.modelAccountPinned === true && before?.modelAccountPinned !== true) ||
    after.runtimeMode !== (before?.runtimeMode ?? null) ||
    after.interactionMode !== (before?.interactionMode ?? null)
  );
}

/** Resolve on demand so hidden quick actions do not rebuild the legacy project grouping. */
export function usePullRequestDefaultMergeMethodResolver(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
) {
  const projectDefault = useEnvironmentSettings(
    environmentId,
    (settings) =>
      resolveProjectSettings(settings, projectId ?? null).settings.pullRequestMergeMethod,
  );
  const legacyOverrides = useClientSettings((settings) => settings.pullRequestMergeMethodOverrides);
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return useCallback(() => {
    if (projectDefault != null) return projectDefault;
    if (Object.keys(legacyOverrides).length === 0) return undefined;
    const project = projects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    );
    if (!project) return undefined;
    // Duplicate sidebar rows borrow their logical group key from their siblings.
    const key =
      buildPhysicalToLogicalProjectKeyMap({
        projects,
        settings: grouping,
        primaryEnvironmentId,
      }).get(derivePhysicalProjectKey(project)) ??
      deriveLogicalProjectKeyFromSettings(project, grouping);
    return legacyOverrides[key];
  }, [
    projectDefault,
    projects,
    environmentId,
    projectId,
    grouping,
    primaryEnvironmentId,
    legacyOverrides,
  ]);
}

const ACTION_SUCCESS_LABELS: Record<PullRequestAction, string> = {
  merge: "Merge requested",
  ready: "Marked ready for review",
  draft: "Converted to draft",
  close: "Pull request closed",
  reopen: "Pull request reopened",
  "update-branch": "Branch updated with the base branch",
  "enable-auto-merge": "Auto-merge enabled",
  "disable-auto-merge": "Auto-merge disabled",
  revert: "Revert pull request opened",
  "delete-branch": "Branch deleted",
  "approve-workflows": "Workflows approved",
};

/** Said as the thing that did not happen, rather than as the operation that returned an error. */
export const ACTION_FAILURE_LABELS: Record<PullRequestAction, string> = {
  merge: "Could not merge this pull request",
  ready: "Could not mark this ready for review",
  draft: "Could not convert this to a draft",
  close: "Could not close this pull request",
  reopen: "Could not reopen this pull request",
  "update-branch": "Could not update this branch",
  "enable-auto-merge": "Could not turn on auto-merge",
  "disable-auto-merge": "Could not turn off auto-merge",
  revert: "Could not open a revert pull request",
  "delete-branch": "Could not delete this branch",
  "approve-workflows": "Could not approve workflows",
};

/** What to try, for the times the host says only that it refused. */
export const ACTION_FAILURE_HINTS: Record<PullRequestAction, string> = {
  merge:
    "The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.",
  ready: "The host refused it. Check that you have write access to this repository.",
  draft: "The host refused it. Check that you have write access to this repository.",
  close: "The host refused it. Check that you have write access, or that you opened it.",
  reopen:
    "The host refused it. Check that you have write access, and that the branch still exists.",
  // Said for the merge commit, which is what an update is unless a rebase was asked for. The
  // rebase has its own reasons to fail and its own sentence in the detail panel.
  "update-branch":
    "The host refused it. Check that you have write access to the branch — one from a fork also needs its author to allow edits from maintainers — and that it does not conflict with the base.",
  // The one refusal that is usually a repository setting rather than anything about this branch:
  // GitHub will not arm an auto-merge at all unless the repository has the feature switched on.
  "enable-auto-merge":
    "The host refused it. Check that this repository allows auto-merge, that you have write access, and that there is something left for it to wait on.",
  "disable-auto-merge":
    "The host refused it. Check that you have write access, and that the merge has not already happened.",
  revert:
    "The host refused it. Check that you have write access and that this pull request was merged on the host.",
  "delete-branch":
    "The host refused it. Check that you have write access to the source repository and that the branch has not moved since this page loaded.",
  "approve-workflows":
    "The host refused it. Check that you have Actions write access and that these workflow runs are still awaiting approval.",
};

/**
 * Runs one host action against a pull request, with the toasts every surface should say the same
 * way. `onSuccess` is where the caller re-reads whatever it is showing.
 */
export function usePullRequestActionRunner({
  environmentId,
  reference,
  onSuccess,
  onMergeRefused,
  headSha,
  resolveMergeMethod,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef | null;
  onSuccess?: (action: PullRequestAction) => void;
  /** Usually the pull request is no longer what the caller shows, so it reads it again. */
  onMergeRefused?: () => void;
  /** The head commit the caller shows. A merge takes that one, not one pushed since. */
  headSha?: string | undefined;
  /** Small surfaces resolve repository settings on the click, not for every visible row. */
  resolveMergeMethod?: (detail: PullRequestDetail) => PullRequestMergeMethod;
}) {
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, {
    reportFailure: false,
  });
  const [actionPending, setActionPending] = useState(false);
  const pendingRef = useRef(false);

  const perform = async (action: PullRequestAction, method?: PullRequestMergeMethod) => {
    if (pendingRef.current || reference === null) return;
    pendingRef.current = true;
    setActionPending(true);
    try {
      const result = await runAction({
        environmentId,
        input: {
          ...reference,
          action,
          ...(action === "merge" && headSha ? { expectedHeadSha: headSha } : {}),
          ...(method ? { mergeMethod: method } : resolveMergeMethod ? { resolveMergeMethod } : {}),
        },
      });
      if (result._tag === "Failure") {
        toastManager.add(
          refusedPostToast(ACTION_FAILURE_LABELS[action], result, ACTION_FAILURE_HINTS[action]),
        );
        if (action === "merge") onMergeRefused?.();
        return;
      }
      toastManager.add({ type: "success", title: ACTION_SUCCESS_LABELS[action] });
      if (action === "merge") playShowIfOn("merge-confetti");
      onSuccess?.(action);
    } finally {
      pendingRef.current = false;
      setActionPending(false);
    }
  };

  return { actionPending, perform };
}

/** Queue a close sweep through the same environment lanes as individual actions. */
export function usePullRequestCloseBatch(onClosed: (entry: EnvironmentPullRequestEntry) => void) {
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, { reportFailure: false });
  const pending = useRef(new Set<string>());
  const [closingKeys, setClosingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const close = useCallback(
    async (entries: readonly EnvironmentPullRequestEntry[]) => {
      const batch = entries.filter((entry) => {
        const key = pullRequestEntryKey(entry);
        // The sweep only gathers rows whose host can close them, so state is all that is left.
        if (entry.state !== "open" || pending.current.has(key)) return false;
        pending.current.add(key);
        return true;
      });
      if (batch.length === 0) return;
      setClosingKeys(new Set(pending.current));
      let closed = 0;
      let unconfirmed = 0;
      const failures: { readonly shown: string; readonly hidden: string }[] = [];
      await Promise.all(
        batch.map(async (entry) => {
          try {
            const result = await runAction({
              environmentId: entry.environmentId,
              input: {
                projectId: entry.projectId,
                host: entry.host,
                repository: entry.repository,
                number: entry.number,
                action: "close",
              },
            });
            if (result._tag === "Failure") {
              if (unconfirmedPullRequestChange(result)) {
                unconfirmed++;
                const shown = `#${entry.number}: No reply. Check before trying again.`;
                failures.push({ shown, hidden: shown });
                return;
              }
              throw squashAtomCommandFailure(result);
            }
            closed++;
            onClosed(entry);
          } catch (failure) {
            failures.push({
              shown: `#${entry.number}: ${readableFailure(failure, ACTION_FAILURE_HINTS.close)}`,
              hidden: `#${entry.number}: Could not close.`,
            });
          } finally {
            pending.current.delete(pullRequestEntryKey(entry));
            setClosingKeys(new Set(pending.current));
          }
        }),
      );
      const describe = (which: "shown" | "hidden") =>
        failures
          .slice(0, 3)
          .map((failure) => failure[which])
          .join("\n");
      toastManager.add({
        type: failures.length > unconfirmed ? "error" : unconfirmed > 0 ? "warning" : "success",
        title:
          unconfirmed > 0
            ? `${closed} of ${batch.length} confirmed closed`
            : failures.length > 0
              ? `Closed ${closed} of ${batch.length} pull requests`
              : `Closed ${closed} pull request${closed === 1 ? "" : "s"}`,
        ...(failures.length > 0
          ? {
              description: describe("shown"),
              data: { whenNamesHidden: { description: describe("hidden") } },
            }
          : {}),
      });
    },
    [onClosed, runAction],
  );
  return { close, closingKeys };
}

export interface PullRequestThreadTask {
  prompt: string;
  reviewComments?: ReadonlyArray<ReviewCommentContext>;
}

/** Ask adds the pull request alone. Explain adds a suggested question as well. */
export function showQuestionDraftToast(prompt: string) {
  toastManager.add({
    type: "success",
    title: "Added to the composer",
    description:
      prompt.length > 0
        ? "Review the question, then send it."
        : "Type your question about the pull request, then send it.",
  });
}

/** A second New chat would open a different draft as soon as the reader typed in the first. */
export function checkoutForDraft(
  project: ScopedProjectRef,
  opened: { draftId: DraftId; threadId: ThreadId },
) {
  const { getDraftSession, setDraftThreadContext } = useComposerDraftStore.getState();
  const before = getDraftSession(opened.draftId);
  return (checkout: GitPreparePullRequestThreadResult, localWorktree: string | null) => {
    const current = getDraftSession(opened.draftId);
    if (!before || !current || current.promotedTo || current.threadId !== opened.threadId)
      return false;
    // An open draft also changes by itself: it gets the base of its new worktree, follows the
    // project's branch, and can be balanced onto another computer. Only a pick makes it "manual".
    const picked = current.environmentSelection === "manual";
    const moved =
      current.environmentId !== project.environmentId || current.projectId !== project.projectId;
    const branchPicked =
      current.branch !== before.branch &&
      current.branch !== checkout.branch &&
      picked &&
      // After an earlier pick the app's own changes say "manual" too, but never replace a base.
      (before.environmentSelection !== "manual" ||
        (before.branch !== null && current.envMode === "worktree"));
    if (
      (moved && picked) ||
      branchPicked ||
      (!moved && current.worktreePath !== before.worktreePath) ||
      current.envMode !== before.envMode
    )
      return false;
    setDraftThreadContext(opened.draftId, {
      projectRef: project,
      branch: checkout.branch,
      worktreePath: checkout.worktreePath ?? localWorktree,
      envMode: checkout.worktreePath === null ? "local" : "worktree",
    });
    return true;
  };
}

/** What a hand-off needs to know about the pull request it is handing over. */
export type PullRequestHandoffDetail = Pick<
  PullRequestDetail,
  "projectId" | "workspaceRoot" | "url"
>;

/**
 * What the last hand-off wrote into each draft, kept outside React because the panel that wrote it
 * is closed by the time the next one opens. It is how a prompt the reader has since edited is told
 * apart from the one they were handed: only the sentence still exactly as written may be replaced.
 */
const lastHandoffPromptByDraft = new Map<DraftId, string>();

/**
 * The hand-offs from a pull request into a thread: a question that needs nothing checked out, and
 * a task that needs the branch under the agent's feet first. One `handoff` key holds them all to
 * one at a time, whatever surface pressed the button.
 */
export function usePullRequestHandoffs({
  environmentId,
  detail,
}: {
  environmentId: EnvironmentId;
  detail: PullRequestHandoffDetail | null;
}) {
  const router = useRouter();
  const newThread = useNewThreadHandler();
  const project = useProjects().find(
    (item) => item.id === detail?.projectId && item.environmentId === environmentId,
  );
  const localWorktree =
    detail?.workspaceRoot !== project?.workspaceRoot ? (detail?.workspaceRoot ?? null) : null;
  const prepareThread = usePreparePullRequestThreadAction({
    environmentId,
    cwd: detail?.workspaceRoot ?? null,
  });
  // Which handoff is preparing, keyed so a per-finding button can say "Preparing..." on itself
  // alone. One at a time whatever the key: they all check the same pull request out.
  const [handoff, setHandoff] = useState<string | null>(null);

  /**
   * Opens a thread on this project and leaves the task in its composer for the reader to send.
   *
   * Nothing is checked out: asking a question is not a reason to move somebody's working tree or
   * to make a worktree they did not ask for. The two hand-offs that do need the code call this
   * after preparing it, so there is one path from "a task" to "a thread holding it".
   */
  const openThreadWithTask = async (
    projectRef: ReturnType<typeof scopeProjectRef>,
    task: PullRequestThreadTask | null,
    opened?: { draftId: DraftId },
  ): Promise<{ draftId: DraftId } | null> => {
    const session =
      opened ??
      (await newThread(
        projectRef,
        localWorktree === null ? undefined : { worktreePath: localWorktree, envMode: "local" },
      ).then(
        (result) => result,
        () => null,
      ));
    if (session === null) return null;
    const store = useComposerDraftStore.getState();
    if (task === null) return session;
    // The latest press is the ask: it takes over what an earlier hand-off left, prompt and chips
    // both, rather than stacking a second one under the first. What the reader typed themselves
    // survives — the composer they are handed is not always a fresh one, and a prompt they have
    // since edited is theirs rather than the hand-off's.
    const draft = store.getComposerDraft(session.draftId);
    const existingComments = draft?.reviewComments ?? [];
    const prompt = handoffPrompt(
      {
        prompt: draft?.prompt ?? "",
        lastHandoffPrompt: lastHandoffPromptByDraft.get(session.draftId),
      },
      task.prompt,
    );
    // Remember the hand-off's own contribution, not the merged prompt: only that sentence is
    // this session's to take back next time, and the reader's text around it is not.
    lastHandoffPromptByDraft.set(session.draftId, task.prompt);
    store.setPrompt(session.draftId, prompt);
    store.setReviewComments(
      session.draftId,
      handoffReviewComments(existingComments, task.reviewComments ?? []),
    );
    return session;
  };

  /** A question about the change, which needs a thread and nothing else. */
  const startAsk = async (kind: string, task: PullRequestThreadTask) => {
    if (detail?.projectId === undefined || detail.workspaceRoot === undefined || handoff !== null)
      return;
    setHandoff(kind);
    const projectRef = scopeProjectRef(environmentId, detail.projectId);
    const opened = await openThreadWithTask(projectRef, task);
    setHandoff(null);
    if (opened === null) {
      toastManager.add({
        type: "error",
        title: "Could not open a chat",
        description: "Try again from the project, or open a chat first.",
      });
      return;
    }
    showQuestionDraftToast(task.prompt);
  };

  // Every handoff works the same way: check the pull request out into its own worktree, open a
  // thread there, and — when it carries a task — put that in the composer for the user to read
  // before sending. Checking out is the whole point of the ones that carry nothing.
  const startHandoff = async (
    kind: string,
    task: PullRequestThreadTask | null,
    // A worktree leaves whatever is open alone, which is why it is the default. Checking out in
    // the repository itself is what you want when the point is to run the thing where you
    // already work — and it moves the branch under everything else that is open there.
    mode: "worktree" | "local" = "worktree",
  ) => {
    if (detail?.projectId === undefined || detail.workspaceRoot === undefined || handoff !== null)
      return;
    setHandoff(kind);
    // The menu closes on the press and takes its "Preparing..." label with it, so this is the
    // only thing answering for the checkout. It carries no timeout of its own: a loading toast
    // never expires, and an explicit one would survive the update and pin the result on screen.
    const toastId = toastManager.add({
      type: "loading",
      title: "Preparing the pull request checkout…",
    });
    const projectRef = scopeProjectRef(environmentId, detail.projectId);
    const pressedAt = router.state.location;
    // The thread is opened before the checkout rather than after it, because the project's setup
    // script only runs for a checkout that knows which thread it is for — and a worktree with no
    // dependencies installed is not something anyone can test.
    const opened = await newThread(projectRef).then(
      (session) => session,
      () => null,
    );
    if (opened === null) {
      setHandoff(null);
      // Without a thread there is nowhere for the checkout to belong: its setup script would not
      // run and its task would have no composer to land in. Better to stop before touching the
      // working tree than to prepare a worktree nobody asked for.
      toastManager.update(toastId, {
        type: "error",
        title: "Could not open a chat for the checkout",
        description: "Try again from the project, or open a chat first.",
      });
      return;
    }
    const chat = router.state.location;
    const draft = useComposerDraftStore.getState().getComposerDraft(opened.draftId);
    const applyCheckout = checkoutForDraft(projectRef, opened);
    const prepared = await prepareThread.run({
      reference: detail.url,
      mode,
      threadId: opened.threadId,
    });
    if (prepared._tag === "Failure") {
      setHandoff(null);
      toastManager.update(
        toastId,
        pullRequestCheckoutFailedToast(prepared, environmentId, opened.threadId, router),
      );
      // The new chat holds nothing: the task and its comments are still where the button is.
      // Unless the reader moved on or typed there, go back to them.
      if (
        chat.pathname !== pressedAt.pathname &&
        router.state.location.pathname === chat.pathname &&
        !draftTouchedByUser(
          draft,
          useComposerDraftStore.getState().getComposerDraft(opened.draftId),
        )
      )
        router.history.replace(pressedAt.href);
      return;
    }
    if (!applyCheckout(prepared.value, localWorktree)) {
      setHandoff(null);
      // The checkout is on disk; only the thread failed to move onto it. Writing the task now
      // would send the agent at whatever the thread was already open on — which is the one
      // outcome worth stopping for, since it reads as success and is not.
      toastManager.update(toastId, {
        type: "error",
        title: "Checked out, but the chat changed",
        description: "Choose the checkout in the branch picker, then ask again.",
      });
      return;
    }
    // Released here whatever happened next: a loading toast never expires on its own, so leaving
    // this set would spin forever and lock every handoff behind it until a reload.
    setHandoff(null);
    // A worktree that was already there and had been worked in keeps whatever it holds, so the
    // thread opens on older code than the pull request carries. Said once, in place of the
    // success, because everything else about the handoff did happen.
    if (task === null) {
      toastManager.update(
        toastId,
        prepared.value.isOnPullRequestHead
          ? {
              type: "success",
              title: mode === "local" ? "Checked out here" : "Checked out",
              description:
                mode === "local"
                  ? "This repository is on the pull request's branch, with a chat open on it."
                  : "The pull request is in its own worktree, with a chat open on it.",
            }
          : OFF_HEAD_PULL_REQUEST_CHECKOUT_TOAST,
      );
      return;
    }
    await openThreadWithTask(projectRef, task, opened);
    toastManager.update(
      toastId,
      prepared.value.isOnPullRequestHead
        ? {
            type: "success",
            title: "Checkout ready",
            description: "Review the task in the draft for this checkout, then send it.",
          }
        : OFF_HEAD_PULL_REQUEST_CHECKOUT_TOAST,
    );
  };

  return { handoff, startAsk, startHandoff };
}
