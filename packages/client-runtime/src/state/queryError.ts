import { PullRequestOperationError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

import { plainFailure } from "../errors/plainFailure.ts";
import { gitFailureDescription } from "./vcsAction.ts";

const isPullRequestOperationError = Schema.is(PullRequestOperationError);

/**
 * What a person reads when a page cannot load its data, or null when the read was only stopped.
 * Which operation failed, and in which folder, stays in the error's own message for the log.
 */
export function formatEnvironmentQueryError(cause: Cause.Cause<unknown>): string | null {
  if (Cause.hasInterruptsOnly(cause)) return null;
  const error = plainFailure(Cause.squash(cause));
  if (isPullRequestOperationError(error)) return error.detail;
  return error instanceof Error && error.message.trim().length > 0
    ? gitFailureDescription(error)
    : "This computer did not answer.";
}
