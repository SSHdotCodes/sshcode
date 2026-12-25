import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/respect-reduced-motion", {
  filename: "fixture.tsx",
});

describe("t3code/respect-reduced-motion", () => {
  rule.valid(
    "allows animations that stop under reduced motion",
    `const el = <><i className="size-3 motion-safe:animate-spin" /><i className="animate-pulse motion-reduce:animate-none" /></>;`,
  );

  rule.valid(
    "allows a scroll that asks first",
    `el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth" });`,
  );

  rule.invalid(
    "reports an endless animation",
    `const el = <i className={cn("size-3", busy && "animate-spin")} />;`,
    (output) => {
      assert.match(output, /ignores reduced motion/);
    },
  );

  rule.invalid("reports it behind another variant", `const pulse = "hover:animate-pulse";`);

  rule.invalid(
    "reports a scroll that is always smooth",
    `el.scrollIntoView({ block: "start", behavior: "smooth" });`,
    (output) => {
      assert.match(output, /scroll ignores reduced motion/);
    },
  );
});
