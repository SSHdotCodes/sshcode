import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { runScheduleOnce } from "./sendOnce";

afterEach(() => void vi.useRealTimers());

it("runs a schedule again the next day although an earlier Run now got no answer", async () => {
  vi.useFakeTimers();
  const environmentId = EnvironmentId.make("mac");
  const lost = AsyncResult.failure(
    Cause.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "No answer." })),
  );
  const press = async () => {
    const run = vi.fn(async (_input: { readonly commandId?: string }) => lost);
    await runScheduleOnce(environmentId, ScheduledTaskId.make("nightly"), run);
    return run.mock.calls[0]![0].commandId;
  };
  const first = await press();
  expect(await press()).toBe(first);
  vi.advanceTimersByTime(24 * 60 * 60_000);
  expect(await press()).not.toBe(first);
});
