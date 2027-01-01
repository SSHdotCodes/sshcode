import { assert, it } from "@effect/vitest";

import {
  sourceBranch,
  sourceControlRefFromInput,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it("normalizes control characters and bounds error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(`  owner/repo\n\t${"x".repeat(300)}  `),
    `owner/repo ${"x".repeat(245)}`,
  );
});

it("keeps Unicode spaces in a branch with or without a fork owner", () => {
  const refName = "\u00a0feature/one\u2028two\u00a0";
  const input = { headSelector: ` owner:${refName}\n` };
  assert.deepStrictEqual(sourceControlRefFromInput(input), { owner: "owner", refName });
  assert.strictEqual(sourceBranch(input), refName);
  assert.strictEqual(sourceBranch({ headSelector: ` ${refName}\n` }), refName);
});
