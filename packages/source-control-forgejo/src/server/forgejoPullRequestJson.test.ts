import { assert, it } from "@effect/vitest";

import { forgejoChecks, forgejoReview } from "./forgejoPullRequestJson.ts";

it("reads a skipped or warning status as finished, not as still running", () => {
  const checks = forgejoChecks(
    ["pending", "success", "failure", "error", "skipped", "warning"].map((status) => ({
      context: status,
      status,
      description: null,
      target_url: null,
      updated_at: "2026-07-01T00:00:00Z",
    })),
  );
  assert.deepStrictEqual(Object.fromEntries(checks.map((check) => [check.name, check.status])), {
    pending: "pending",
    success: "success",
    failure: "failure",
    error: "failure",
    skipped: "skipped",
    warning: "neutral",
  });
});

it("no longer counts a verdict that was dismissed", () => {
  const review = {
    id: 8,
    body: "",
    user: null,
    submitted_at: "2026-07-01T00:00:00Z",
    comments_count: 0,
  };
  const stateOf = (state: string, dismissed: boolean) =>
    forgejoReview({ ...review, state, dismissed }).reviewState;
  assert.strictEqual(stateOf("APPROVED", false), "APPROVED");
  assert.strictEqual(stateOf("APPROVED", true), "DISMISSED");
  assert.strictEqual(stateOf("REQUEST_CHANGES", true), "DISMISSED");
  assert.strictEqual(stateOf("COMMENT", true), "COMMENTED");
});
