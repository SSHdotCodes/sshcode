import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-group-signal");

describe("t3code/no-raw-group-signal", () => {
  rule.valid(
    "allows the guarded helper and a signal to one process",
    `
      import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

      export function stop(pid: number) {
        signalProcessGroup(pid, "SIGTERM");
        process.kill(pid, "SIGTERM");
      }
    `,
  );

  rule.invalid(
    "reports a group signal, also through globalThis",
    `
      export function stop(child: { pid?: number }) {
        process.kill(-child.pid!, "SIGTERM");
        globalThis.process.kill(-child.pid!, "SIGKILL");
      }
    `,
    (output) => {
      assert.equal(output.match(/Use signalProcessGroup/g)?.length, 2);
    },
  );
});
