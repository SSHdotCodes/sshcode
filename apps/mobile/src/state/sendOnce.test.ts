import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

let ids = 0;
vi.mock("../lib/uuid", () => ({ uuidv4: () => `id-${++ids}` }));

import { runScheduleOnce } from "./sendOnce";

afterEach(() => vi.useRealTimers());

it("runs a schedule once for a press repeated right after a lost answer, and again later", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-24T09:00:00Z") });
  const lost = AsyncResult.failure(
    Cause.fail(new ConnectionTransientError({ reason: "timeout", detail: "No answer." })),
  );
  const press = async () => {
    let sent: string | undefined;
    await runScheduleOnce(
      EnvironmentId.make("mac"),
      ScheduledTaskId.make("task"),
      async (input) => {
        sent = input.commandId;
        return lost;
      },
    );
    return sent;
  };
  const first = await press();
  expect(await press()).toBe(first);
  vi.setSystemTime(new Date("2026-12-24T18:00:00Z"));
  expect(await press()).not.toBe(first);
});
