import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { AtomCommandResult } from "./runtime.ts";
import { makeSendOnce } from "./sendOnce.ts";

const lost = AsyncResult.failure(
  Cause.fail(
    new EnvironmentRpcUnavailableError({
      environmentId: EnvironmentId.make("mac"),
      message: "The computer did not answer.",
    }),
  ),
);
const refused = AsyncResult.failure(Cause.fail(new Error("GitHub is unavailable.")));
const sent = AsyncResult.success(undefined);

/** Sends `words` once for every answer and returns the ids the server saw. */
function outbox() {
  let made = 0;
  const sendOnce = makeSendOnce(() => `id-${++made}`);
  return async (
    words: readonly unknown[],
    ...answers: ReadonlyArray<AtomCommandResult<unknown, unknown>>
  ) => {
    const ids: string[] = [];
    for (const answer of answers)
      await sendOnce(words, async (id) => {
        ids.push(id);
        return answer;
      });
    return ids;
  };
}

it("keeps the id until the server answers, whatever it says", async () => {
  const send = outbox();
  expect(await send(["a"], lost, lost, sent, sent)).toEqual(["id-1", "id-1", "id-1", "id-2"]);
  expect(await send(["a"], refused, sent)).toEqual(["id-3", "id-4"]);
  expect(await send(["a"], AsyncResult.failure(Cause.interrupt()), sent)).toEqual(["id-5", "id-5"]);
});

it("keeps other words apart", async () => {
  const send = outbox();
  expect(await send(["a"], lost)).toEqual(["id-1"]);
  expect(await send(["b"], sent)).toEqual(["id-2"]);
  expect(await send(["a"], sent)).toEqual(["id-1"]);
});
