import { shellSnapshotResponse } from "./http.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";

it.live("lets another request through while writing a large UTF-8 chat list in one HTTP body", () =>
  Effect.gen(function* () {
    const snapshot = {
      ...v2ShellSnapshot,
      threads: Array.from({ length: 1100 }, (_, index) => ({
        ...v2ThreadShell,
        title: `"Quoted" title 🚀 \u2028 \ud800 \n ${index}`,
        unused: undefined,
      })),
      decorationCursor: { epoch: "example", revision: 12 },
    };
    const reference = yield* HttpServerResponse.json(snapshot);
    assert.strictEqual(reference.body._tag, "Uint8Array");
    let answered = false;
    setImmediate(() => {
      answered = true;
    });
    const response = yield* shellSnapshotResponse(snapshot);
    assert.isTrue(answered);
    assert.deepEqual(response.headers, reference.headers);
    if (response.body._tag !== "Uint8Array" || reference.body._tag !== "Uint8Array")
      return assert.fail("Expected a compressible response");
    assert.isTrue(Buffer.from(response.body.body).equals(reference.body.body));
  }),
);
