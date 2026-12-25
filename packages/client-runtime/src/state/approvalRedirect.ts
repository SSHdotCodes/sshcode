import type { RuntimeRequestId } from "@t3tools/contracts";

import type { ThreadPendingApproval } from "./threadRequests.ts";

/** Stands at the message field while sending would decline the waiting approval. */
export const APPROVAL_REDIRECT_HINT = "Sending a message declines the approval.";

/** What the empty message field says while an approval waits: one that can be declined, or not. */
export const SAY_INSTEAD_OF_APPROVING = "Say what to do instead";
export const ANSWER_APPROVAL_FIRST = "Answer the approval above first";
/** The web's composer picks one itself: a call there costs the memo of its controls. */
export const approvalRedirectPlaceholder = (canDecline: boolean) =>
  canDecline ? SAY_INSTEAD_OF_APPROVING : ANSWER_APPROVAL_FIRST;

/** A request that came up between the tap on Send and the message going out. */
export const REQUEST_BEFORE_SEND = "A request needs your attention. Send again after reviewing it.";

function canDeclineApproval(approval: ThreadPendingApproval): boolean {
  return (
    approval.responseCapability === "live" &&
    (approval.options === undefined ||
      approval.options.some((option) => option.decision === "decline"))
  );
}

/** Keep question flows and queued edits distinct from an approval redirect. */
export function composerApprovalState(input: {
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly approvalShown: boolean;
  readonly hasQuestion: boolean;
  readonly editingQueuedMessage: boolean;
}) {
  return {
    editorBlocked: input.approvalShown && input.hasQuestion,
    redirectsOnSend:
      input.approvals.length > 0 && !input.hasQuestion && !input.editingQueuedMessage,
    canDecline: input.approvals.every(canDeclineApproval),
  };
}

interface RedirectState {
  readonly threadKey: string | null;
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly responding: ReadonlyArray<RuntimeRequestId>;
  readonly blockingRequest: boolean;
  readonly draftFingerprint: string;
  readonly pendingDraftWork: boolean;
}

type RedirectResult = "ready" | "approval-failed" | "changed" | "blocked";

/** Why a message stayed in its composer. */
export const approvalRedirectProblem = (result: Exclude<RedirectResult, "ready">) =>
  result === "approval-failed"
    ? "Could not decline the approval. Your message was not sent."
    : result === "blocked"
      ? "Finish the pending request before sending."
      : "The draft or approval changed. Send again.";

/** Decline only approvals present when Send was pressed; recheck state around every await. */
export async function prepareApprovalRedirect(input: {
  readonly threadKey: string;
  readonly approvalIds: ReadonlyArray<RuntimeRequestId>;
  readonly draftFingerprint: string;
  readonly readState: () => RedirectState;
  readonly respond: (id: RuntimeRequestId) => Promise<{ readonly _tag: string } | undefined>;
}): Promise<RedirectResult> {
  const originalIds = new Set(input.approvalIds);
  const check = (): RedirectResult => {
    const state = input.readState();
    if (state.threadKey !== input.threadKey || state.blockingRequest) return "blocked";
    if (state.approvals.some((approval) => !originalIds.has(approval.requestId))) return "changed";
    if (state.pendingDraftWork || state.draftFingerprint !== input.draftFingerprint)
      return "changed";
    if (state.approvals.some((approval) => state.responding.includes(approval.requestId)))
      return "blocked";
    if (state.approvals.some((approval) => !canDeclineApproval(approval))) return "approval-failed";
    return "ready";
  };
  if (input.approvalIds.length === 0) {
    const state = input.readState();
    return state.threadKey !== input.threadKey || state.blockingRequest
      ? "blocked"
      : state.approvals.length > 0 ||
          state.pendingDraftWork ||
          state.draftFingerprint !== input.draftFingerprint
        ? "changed"
        : "ready";
  }
  let status = check();
  if (status !== "ready") return status;
  for (const id of input.approvalIds) {
    if (!input.readState().approvals.some((approval) => approval.requestId === id)) continue;
    try {
      if ((await input.respond(id))?._tag !== "Success") return "approval-failed";
    } catch {
      return "approval-failed";
    }
    status = check();
    if (status !== "ready") return status;
  }
  return "ready";
}
