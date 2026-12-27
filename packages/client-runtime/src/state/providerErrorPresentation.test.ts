import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  providerErrorDetails,
  providerErrorPresentation,
  providerFailureLabel,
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
