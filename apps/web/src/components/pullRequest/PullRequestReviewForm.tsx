import { useAtomCommand } from "~/state/use-atom-command";
/**
 * The review half of the floating composer: the summary and the verdict that sends it, together
 * with whatever line comments the review is holding. The count of those lives on the composer's
 * trigger and mode toggle, and each pending card can be dropped from the diff, so neither is
 * repeated here. The popover around it belongs to PullRequestComposer.
 */
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PullRequestOperationError,
  type EnvironmentId,
  type PullRequestRef,
  type PullRequestReviewVerdict,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { CheckIcon, MessageSquareIcon, XCircleIcon } from "lucide-react";
import { useState, type ReactNode, type RefObject } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { sendOnce } from "~/state/sendOnce";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { refusedPostToast } from "./pullRequestDetail.logic";
import {
  pullRequestReviewKey,
  usePendingReviewComments,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";

const VERDICTS: ReadonlyArray<{
  readonly value: PullRequestReviewVerdict;
  readonly label: string;
  readonly sent: string;
  readonly icon: ReactNode;
}> = [
  {
    value: "comment",
    label: "Comment",
    sent: "Review submitted",
    icon: <MessageSquareIcon className="size-3" />,
  },
  {
    value: "approve",
    label: "Approve",
    sent: "Pull request approved",
    icon: <CheckIcon className="size-3" />,
  },
  {
    value: "request-changes",
    label: "Request changes",
    sent: "Changes requested",
    icon: <XCircleIcon className="size-3" />,
  },
];

/** The host answered; a lost connection may not have reached it. */
const isRefusal = Schema.is(PullRequestOperationError);

export function PullRequestReviewForm({
  environmentId,
  reference,
  headSha,
  baseBranch,
  verdicts,
  requestChangesSummaryRequired,
  textareaRef,
  pending,
  onPendingChange,
  onSubmitted,
  onRefused,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  /** The commit the page shows, which is the one the review is about. */
  headSha: string | undefined;
  baseBranch?: string;
  verdicts: ReadonlyArray<PullRequestReviewVerdict>;
  requestChangesSummaryRequired: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  pending: boolean;
  onPendingChange: (pending: boolean) => void;
  onSubmitted: () => void;
  onRefused: () => void;
}) {
  const [choice, setChoice] = useState<{
    value: PullRequestReviewVerdict;
    headSha: string | undefined;
    baseBranch: string | undefined;
  } | null>(null);
  const comments = usePendingReviewComments(reference);
  const reviewKey = pullRequestReviewKey(reference);
  // The panel stays mounted while the selected pull request changes. Keeping summaries beside
  // the keyed line-comment drafts makes the selected pull request's body correct on the first
  // render, before an effect could reset state left behind by the previous one.
  const body = usePullRequestReviewStore((store) => store.summaries[reviewKey] ?? "");
  const removeComments = usePullRequestReviewStore((store) => store.removeComments);
  const setSummary = usePullRequestReviewStore((store) => store.setSummary);
  const clearSummary = usePullRequestReviewStore((store) => store.clearSummary);
  const submitReview = useAtomCommand(pullRequestEnvironment.submitReview, {
    reportFailure: false,
  });

  const offered = VERDICTS.filter((verdict) => verdicts.includes(verdict.value));
  // A refresh can change the comparison under an open review. Keep the words, but
  // do not submit a verdict on different code or silently turn it into a comment.
  const needsChoice =
    choice !== null &&
    choice.value !== "comment" &&
    (choice.headSha !== headSha || choice.baseBranch !== baseBranch);
  const selectedVerdict = needsChoice
    ? undefined
    : choice === null
      ? offered[0]
      : offered.find((verdict) => verdict.value === choice.value);

  // Line numbers count in the commit they were read in, so comments written before a push are sent
  // for that commit and the host carries them over. An approval is about what is there now.
  const [refusedSha, setRefusedSha] = useState<string | null>(null);
  const reviewedSha = (verdict: PullRequestReviewVerdict) => {
    const written = new Set(comments.map((comment) => comment.headSha ?? headSha));
    const [only] = written;
    return verdict === "approve" || written.size !== 1 || only === refusedSha ? headSha : only;
  };

  const submit = async (verdict: (typeof VERDICTS)[number]) => {
    if (pending) return;
    const commit = reviewedSha(verdict.value);
    const submittedBody = body;
    const submittedComments = comments;
    const review = {
      verdict: verdict.value,
      body: submittedBody,
      comments: submittedComments,
    };
    onPendingChange(true);
    // Approving the next push is another approval, not the one whose answer was lost.
    const words = [environmentId, reference, review, verdict.value === "approve" ? commit : null];
    // An edit can happen in a reopened form and end with the very same words.
    let edited = false;
    const stopWatching = usePullRequestReviewStore.subscribe((current, previous) => {
      if (current.summaries[reviewKey] !== previous.summaries[reviewKey]) edited = true;
    });
    const result = await sendOnce(words, (clientRequestId) =>
      submitReview({
        environmentId,
        input: { ...reference, clientRequestId, ...(commit ? { headSha: commit } : {}), ...review },
      }),
    ).finally(stopWatching);
    onPendingChange(false);
    if (result._tag === "Failure") {
      // The draft is kept: whatever went wrong, retyping the review is not the answer.
      toastManager.add(refusedPostToast("The review could not be submitted", result));
      // A commit that a force push removed takes no review; the next try is for the one on the page.
      if (isRefusal(squashAtomCommandFailure(result))) setRefusedSha(commit ?? null);
      onRefused();
      return;
    }
    // More remarks may have been added while the host was accepting this snapshot. Leave those,
    // and any summary revised in the meantime, ready for the next review.
    removeComments(
      reviewKey,
      submittedComments.map((comment) => comment.id),
    );
    if (!edited) clearSummary(reviewKey, submittedBody);
    setChoice(null);
    toastManager.add({ type: "success", title: verdict.sent });
    onSubmitted();
  };

  // Forgejo requires a summary when requesting changes, even with inline comments.
  const canSubmit = (verdict: PullRequestReviewVerdict, summary: string) =>
    verdict === "request-changes" && requestChangesSummaryRequired
      ? summary.trim().length > 0
      : verdict === "approve" || summary.trim().length > 0 || comments.length > 0;
  const disabled =
    pending || selectedVerdict === undefined || !canSubmit(selectedVerdict.value, body);
  const submitSelected = () => {
    if (!disabled && selectedVerdict !== undefined) void submit(selectedVerdict);
  };
  // The placeholder asks for exactly what the submit button is waiting on.
  const placeholder =
    selectedVerdict === undefined || canSubmit(selectedVerdict.value, "")
      ? "Summarize your review (optional)"
      : selectedVerdict.value === "request-changes" && requestChangesSummaryRequired
        ? "Summarize your review (required to request changes)"
        : "Summarize your review or add line comments";

  return (
    <>
      <Textarea
        ref={textareaRef}
        rows={3}
        value={body}
        placeholder={placeholder}
        aria-label="Review summary"
        onChange={(event) => setSummary(reviewKey, event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey &&
            !event.altKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) submitSelected();
          }
        }}
      />
      <div className="mt-2 flex justify-end gap-2">
        {offered.length > 1 || selectedVerdict === undefined ? (
          <Select
            value={selectedVerdict?.value ?? null}
            disabled={pending}
            onValueChange={(value) => {
              if (value !== null) setChoice({ value, headSha, baseBranch });
            }}
          >
            <SelectTrigger size="xs" className="mr-auto w-auto min-w-0" aria-label="Review verdict">
              <span className="flex items-center gap-1.5">
                {selectedVerdict?.icon}
                {selectedVerdict?.label ?? "Choose verdict"}
              </span>
            </SelectTrigger>
            <SelectPopup side="top" alignItemWithTrigger={false}>
              {offered.map((verdict) => (
                <SelectItem key={verdict.value} value={verdict.value}>
                  <span className="flex items-center gap-1.5">
                    {verdict.icon}
                    {verdict.label}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        <Button size="xs" disabled={disabled} onClick={submitSelected}>
          {pending ? "Submitting…" : "Submit review"}
        </Button>
      </div>
    </>
  );
}
