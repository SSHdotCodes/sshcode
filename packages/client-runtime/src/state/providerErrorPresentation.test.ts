import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  providerErrorDetails,
  providerErrorPresentation,
  providerFailureLabel,
  providerFailureText,
  providerRetryLabel,
} from "./providerErrorPresentation.ts";

type ErrorItem = Extract<OrchestrationV2TurnItem, { type: "error" }>;
const failure = { class: "provider_error", message: "Overloaded.", code: null, retryable: true };
const error = (fields: object) =>
  ({ type: "error", status: "failed", title: null, failure, ...fields }) as unknown as ErrorItem;

it("names retries by how far they got", () => {
  const retry = { attempt: 2, maxAttempts: 10, retryDelayMs: 1_500 };
  expect(providerErrorPresentation(error({ status: "running", retry }))).toEqual({
    label: "Retrying provider (2/10)",
    detail: "Overloaded. Waiting 1.5s before retry.",
  });
  expect(providerErrorPresentation(error({ status: "completed", retry })).label).toBe(
    "Provider recovered (2/10 retries)",
  );
  expect(providerErrorPresentation(error({ status: "cancelled", retry })).label).toBe(
    "Provider retry stopped (2/10)",
  );
});

it("writes the retry clock in the viewer's own format without naming a zone", () => {
  const retryAt = "2026-03-09T10:05:00.000Z";
  const now = Date.parse(retryAt) - 60_000;
  expect(providerRetryLabel(retryAt, now, () => "06:05")).toBe("Trying again at 06:05");
  expect(providerRetryLabel(retryAt, now)).toMatch(/^Trying again at /);
  expect(providerRetryLabel(retryAt, now)).not.toContain("ET");
  expect(providerRetryLabel(retryAt, now + 120_000)).toBe("Trying again");
  const scheduled = error({
    automaticProviderRetry: { attempt: 1, status: "scheduled", scheduledAt: retryAt },
  });
  expect(providerFailureText(scheduled, () => "06:05:00")).toContain(
    "Retrying the same model at 06:05:00.",
  );
});

it("heads a failed turn with its own title, or with the limit it hit", () => {
  expect(providerFailureLabel(error({}), null)).toBe("Provider error");
  expect(providerFailureLabel(error({ title: "Workspace preparation failed" }), null)).toBe(
    "Workspace preparation failed",
  );
  const limit = { ...failure, class: "usage_limit", message: "Weekly limit reached." };
  expect(providerFailureLabel(error({ failure: limit }), "3:00 PM")).toBe(
    "Weekly limit reached. Try again after 3:00 PM.",
  );
  expect(
    providerFailureLabel(error({ failure: { ...limit, summary: "Opus is used up." } }), null),
  ).toBe("Opus is used up.");
});

it("does not repeat a heading that says what is wrong with the account", () => {
  const title = "Budget exhausted. Add credits or raise the spending limit.";
  const summary = "The credit balance blocked this turn, so add credits.";
  const billing = { ...failure, class: "billing_error", message: "HTTP 402", summary };
  expect(providerFailureText(error({ title, failure: billing }))).toBeNull();
  // An older row has no heading of its own.
  expect(providerFailureText(error({ failure: billing }))).toBe(summary);
  expect(providerFailureText(error({ title, failure: { ...billing, summary: undefined } }))).toBe(
    "HTTP 402",
  );
  expect(providerFailureText(error({ failure: { ...failure, summary: "Try again." } }))).toBe(
    "Try again.",
  );
});

it("does not advise waiting for a reset that predated the refusal", () => {
  const limit = {
    ...failure,
    class: "usage_limit",
    message: "Usage limit reached.",
    resetAt: "2026-11-28T11:59:00.000Z",
  };
  const completedAt = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
  expect(providerFailureLabel(error({ failure: limit, completedAt }), "11:59 AM")).toBe(
    limit.message,
  );
});

it("offers error details only when they hold more than the row", () => {
  const ended = { ...failure, class: "transport_error", message: "Codex exited unexpectedly." };
  const details = (fields: object) => providerErrorDetails(error({ failure: fields }).failure);
  expect(details(ended)).toBeUndefined();
  expect(
    details({ ...ended, summary: "Codex exited unexpectedly. Try again to go on." }),
  ).toBeUndefined();
  expect(details({ ...ended, message: "HTTP 401", summary: "Sign in again." })).toBe("HTTP 401");
});
