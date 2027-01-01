import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { AtomCommandResult } from "./runtime.ts";
import { EnvironmentNotRegisteredError } from "../connection/registry.ts";
import { isUnconfirmed, makeSendOnce } from "./sendOnce.ts";

const lost = AsyncResult.failure(
  Cause.fail(
    new EnvironmentRpcUnavailableError({
      environmentId: EnvironmentId.make("mac"),
      message: "The computer did not answer.",
    }),
  ),
);
const notSent = AsyncResult.failure(
  Cause.fail(
    new EnvironmentRpcUnavailableError({
      environmentId: EnvironmentId.make("mac"),
      message: "Mac was not connected.",
      notSent: true,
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

it("tells a lost answer from a request that never left, without letting go of an earlier id", async () => {
  expect([lost, AsyncResult.failure(Cause.interrupt())].map(isUnconfirmed)).toEqual([true, true]);
  const removed = new EnvironmentNotRegisteredError({ environmentId: EnvironmentId.make("mac") });
  expect(
    [notSent, AsyncResult.failure(Cause.fail(removed)), refused, sent].map(isUnconfirmed),
  ).toEqual([false, false, false, false]);
  // The first try can have arrived, whatever became of the second.
  expect(await outbox()(["a"], lost, notSent, sent)).toEqual(["id-1", "id-1", "id-1"]);
});

it("keeps other words apart", async () => {
  const send = outbox();
  expect(await send(["a"], lost)).toEqual(["id-1"]);
  expect(await send(["b"], sent)).toEqual(["id-2"]);
  expect(await send(["a"], sent)).toEqual(["id-1"]);
});

it("keeps the id of words that are still on their way, whichever try is answered", async () => {
  let made = 0;
  const sendOnce = makeSendOnce(() => `id-${++made}`);
  const press = () => {
    let id = "";
    let answer!: (result: AtomCommandResult<unknown, unknown>) => void;
    const done = sendOnce(["a"], (sentAs) => {
      id = sentAs;
      return new Promise<AtomCommandResult<unknown, unknown>>((resolve) => (answer = resolve));
    });
    return {
      id,
      answer: (result: AtomCommandResult<unknown, unknown>) => {
        answer(result);
        return done;
      },
    };
  };
  // The page was left and opened again before the answer, with the words still in its box.
  const first = press();
  const second = press();
  expect([first.id, second.id]).toEqual(["id-1", "id-1"]);
  await first.answer(sent);
  await second.answer(lost);
  const third = press();
  expect(third.id, "the first try was answered").toBe("id-2");
  const fourth = press();
  await third.answer(lost);
  expect(press().id).toBe("id-2");
  await fourth.answer(sent);
  expect(press().id, "the later try was answered").toBe("id-3");
});

afterEach(() => void vi.useRealTimers());

it("takes the same words for something new once they are no longer remembered", async () => {
  vi.useFakeTimers();
  let made = 0;
  const sendOnce = makeSendOnce(() => `id-${++made}`, undefined, 60_000);
  const press = async (answer: AtomCommandResult<unknown, unknown>) => {
    let seen = "";
    await sendOnce(["run now"], async (id) => {
      seen = id;
      return answer;
    });
    return seen;
  };
  expect(await press(lost)).toBe("id-1");
  vi.advanceTimersByTime(50_000);
  expect(await press(lost)).toBe("id-1");
  vi.advanceTimersByTime(50_000);
  expect(await press(lost)).toBe("id-1");
  vi.advanceTimersByTime(61_000);
  expect(await press(sent)).toBe("id-2");
});

it("a late answer to an earlier run cannot extend the next run's retry window", async () => {
  vi.useFakeTimers();
  let made = 0;
  const send = makeSendOnce(() => String(++made), undefined, 60_000);
  const words = ["run now"];
  const first = Promise.withResolvers<typeof sent>();
  const late = send(words, () => first.promise);
  // A repeat press already got the first run's answer.
  await send(words, async () => sent);
  const ids: string[] = [];
  const unanswered = () =>
    send(words, async (id) => {
      ids.push(id);
      return lost;
    });
  await unanswered();
  await unanswered();
  first.resolve(sent);
  await late;
  vi.advanceTimersByTime(61_000);
  await unanswered();
  expect(ids).toEqual(["2", "2", "3"]);
});
