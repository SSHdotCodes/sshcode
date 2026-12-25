import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { gitFailureDescription } from "@t3tools/client-runtime/state/vcs";
import type * as Cause from "effect/Cause";

export const OFF_HEAD_PULL_REQUEST_CHECKOUT_TOAST = {
  type: "warning",
  title: "Checked out, but not confirmed on the latest commit",
  description:
    "This checkout could not be confirmed at the pull request's latest commit, so its code may differ. Local commits or uncommitted work keep a checkout where it is.",
} as const;

/**
 * A failed checkout, with the server's reason: that the branch is already checked out in the main
 * repository, say. That sentence is the only way out of the failure.
 */
export function pullRequestCheckoutFailedToast(result: { readonly cause: Cause.Cause<unknown> }) {
  return {
    type: "error",
    title: "Could not prepare the pull request checkout",
    description: gitFailureDescription(squashAtomCommandFailure(result)),
  } as const;
}
