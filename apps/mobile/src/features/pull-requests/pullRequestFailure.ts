import { PullRequestOperationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isOperationError = Schema.is(PullRequestOperationError);

/** Why an action failed, in the host's words: which operation reported it is only for the log. */
export function pullRequestFailureText(cause: unknown, fallback = "Try again."): string {
  if (isOperationError(cause)) return cause.detail;
  return cause instanceof Error ? cause.message : fallback;
}
