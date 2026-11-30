import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-plaintext-environment-io", {
  filename: "fixture.tsx",
});
const e2eRule = createOxlintRuleHarness("t3code/no-plaintext-environment-io", {
  filename: "fixture.ts",
  ruleOptions: [{ bufferedAmount: true }],
});

describe("t3code/no-plaintext-environment-io review 1 bypasses", () => {
  rule.invalid(
    "reports allow-same-origin in a template literal sandbox attribute",
    "const el = <iframe src={src} sandbox={`allow-scripts allow-same-origin`} />;",
  );
  rule.invalid(
    "reports sandbox={undefined} (disables iframe sandboxing at runtime)",
    "const el = <iframe src={src} sandbox={undefined} />;",
  );
  rule.invalid("reports bare open(blobUrl) without window.", "open(blobUrl, '_blank');");
  rule.invalid("reports navigator.sendBeacon()", "navigator.sendBeacon(url, payload);");
  rule.invalid("reports FileSystem.uploadAsync()", "await FileSystem.uploadAsync(url, fileUri);");
  rule.invalid(
    "reports concatenated http:// + .e2e.invalid string",
    'const base = "http://" + label + ".e2e.invalid/api";',
  );
  e2eRule.invalid(
    "reports destructured bufferedAmount in E2E client code",
    "const { bufferedAmount } = ws; if (bufferedAmount > 0) wait();",
  );
});
