import { GitManagerError, PullRequestOperationError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import { formatEnvironmentQueryError } from "./queryError.ts";

describe("formatEnvironmentQueryError", () => {
  it.each([
    new PullRequestOperationError({ operation: "detail", detail: "GitHub did not answer." }),
    new GitManagerError({
      operation: "resolvePullRequest",
      cwd: "/work/web",
      detail: "GitHub did not answer.",
    }),
    new Error("GitHub did not answer."),
  ])("says why, without the operation's name: $_tag", (error) => {
    expect(formatEnvironmentQueryError(Cause.fail(error))).toBe("GitHub did not answer.");
  });

  it("says nothing about a read that was stopped, and something about one without words", () => {
    expect(formatEnvironmentQueryError(Cause.interrupt())).toBeNull();
    expect(formatEnvironmentQueryError(Cause.fail(new Error("")))).toBe(
      "This computer did not answer.",
    );
  });
});
