// @effect-diagnostics nodeBuiltinImport:off - Goes through the same agent the link uses.
import * as NodeHttps from "node:https";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { createPinnedLookup } from "./publicAddresses.ts";

// Such an address fails at once, as every address does on a computer without a network.
it.live("a request to a pinned address reports that it cannot get there", () =>
  Effect.gen(function* () {
    const agent = new NodeHttps.Agent({
      lookup: createPinnedLookup([{ address: "255.255.255.255", family: 4 }]),
      autoSelectFamily: true,
      servername: "other.example",
    });
    const failure = yield* Effect.callback<Error>((resume) => {
      NodeHttps.request({ hostname: "other.example", agent }, () => {})
        .on("error", (error) => resume(Effect.succeed(error)))
        .end();
    });
    assert.instanceOf(failure, Error);
    agent.destroy();
  }),
);
