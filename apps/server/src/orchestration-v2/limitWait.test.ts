import { CommandId, type OrchestrationV2Run, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { limitResumeComing } from "./limitWait.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-26T${time}:00.000Z`);
const limited = {
  id: RunId.make("run"),
  requestedAt: at("09:00"),
  completedAt: at("10:00"),
  autoResumeAtLimit: true,
} as OrchestrationV2Run;
const reset = "2026-12-26T11:00:00.000Z";
const armed = (requestId: string, extra = {}) => ({
  runId: limited.id,
  resetAt: reset,
  autoResume: true,
  snooze: false,
  requestId: CommandId.make(requestId),
  ...extra,
});
const comes = (input: Partial<Parameters<typeof limitResumeComing>[0]>) =>
  limitResumeComing({
    limited,
    pause: null,
    failureResetAt: reset,
    autoResume: true,
    leadManaged: false,
    now: at("10:01"),
    ...input,
  });

it("a resume comes while the setting or a person asks for it", () => {
  // Not armed yet: the failure was saved a moment ago.
  expect(comes({})).toBe(true);
  expect(comes({ autoResume: false })).toBe(false);
  expect(comes({ leadManaged: true })).toBe(false);
  // A wait for an earlier turn says nothing about this one.
  expect(comes({ pause: armed("limit-arm:x", { runId: RunId.make("earlier") }) })).toBe(true);

  expect(comes({ pause: armed("limit-arm:x") })).toBe(true);
  expect(comes({ pause: armed("limit-arm:x"), autoResume: false })).toBe(false);
  expect(comes({ pause: armed("by-hand"), autoResume: false })).toBe(true);
  expect(comes({ pause: armed("by-hand", { autoResume: false }) })).toBe(false);
  const delegated = { delegated: { resetAt: reset, planName: "Codex" } };
  expect(comes({ pause: armed("limit-arm:x", delegated), autoResume: false })).toBe(true);
});

it("a resume comes that was asked for after the turn failed", () => {
  const { autoResumeAtLimit: _, ...off } = limited;
  expect(comes({ limited: off })).toBe(true);
  expect(comes({ limited: off, now: at("11:01") })).toBe(false);
  expect(comes({ limited: off, autoResume: false })).toBe(false);
});

it("no resume comes for a reset that is unknown or was over when the turn failed", () => {
  expect(comes({ failureResetAt: undefined })).toBe(false);
  expect(comes({ failureResetAt: "soon" })).toBe(false);
  expect(comes({ failureResetAt: "2026-12-26T09:59:00.000Z" })).toBe(false);
});
