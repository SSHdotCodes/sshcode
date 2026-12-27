import type { AnyRouter } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { checkoutFailure } from "../checkoutFailure";
import type * as Cause from "effect/Cause";

export const OFF_HEAD_PULL_REQUEST_CHECKOUT_TOAST = {
  type: "warning",
  title: "Checked out, but not confirmed on the latest commit",
  description:
    "This checkout could not be confirmed at the pull request's latest commit, so its code may differ. Local commits or uncommitted work keep a checkout where it is.",
} as const;

export function pullRequestCheckoutFailedToast(
  result: { readonly cause: Cause.Cause<unknown> },
  environmentId: EnvironmentId,
  threadId: ThreadId,
  router: Pick<AnyRouter, "navigate">,
) {
  return {
    type: "error",
    title: "Could not prepare the pull request checkout",
    ...checkoutFailure(squashAtomCommandFailure(result), environmentId, threadId, router),
  } as const;
}
