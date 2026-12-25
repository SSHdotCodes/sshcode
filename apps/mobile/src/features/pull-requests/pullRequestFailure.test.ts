import { PullRequestOperationError } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { pullRequestFailureText } from "./pullRequestFailure";

it("shows the host's reason without the operation that reported it", () => {
  const refused = new PullRequestOperationError({
    operation: "runAction",
    detail: "Head branch was modified. Review and try the merge again.",
  });
  expect(pullRequestFailureText(refused)).toBe(
    "Head branch was modified. Review and try the merge again.",
  );
  expect(pullRequestFailureText(new Error("Offline."))).toBe("Offline.");
  expect(pullRequestFailureText("no answer")).toBe("Try again.");
});
