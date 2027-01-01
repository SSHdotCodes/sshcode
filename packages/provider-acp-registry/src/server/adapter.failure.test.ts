import { describe, expect, it } from "vite-plus/test";
import * as AcpErrors from "effect-acp/errors";
import { acpRegistryPromptFailure } from "./adapter.ts";

describe("ACP account failures", () => {
  it.each([
    ["devin", -32010, "Request rejected", "usage_limit"],
    ["devin", -32010, "Connection error, send a message to continue retrying", "transport_error"],
    ["mistral-vibe", -32603, "HTTP 402: Vibe budget exhausted", "usage_limit"],
    ["mistral-vibe", -32603, "Error response 402: Payment Required", "billing_error"],
    [
      "mistral-vibe",
      -31001,
      "Rate limit exceeded for mistral (model: mistral-vibe-cli-latest).",
      "usage_limit",
    ],
    ["mistral-vibe", -32603, "Your monthly spending limit has been reached", "billing_error"],
    ["kimi", -32603, "Insufficient balance. Please recharge your account.", "billing_error"],
    [
      "kimi",
      -32603,
      "The model is not available for your current subscription",
      "subscription_error",
    ],
    ["kimi", -32603, "Your subscription does not include this model", "subscription_error"],
    ["kimi", -32000, "Login needed", "authentication_error"],
    [
      "kimi",
      -32000,
      "Authentication required: 403 Your current subscription does not have access to Kimi Code right now. Upgrade your plan to keep coding with Kimi Code: https://www.kimi.com/code/",
      "subscription_error",
    ],
    ["kimi", -32603, "Not logged in. Please login first.", "authentication_error"],
    ["any-agent", -32603, "Permission denied", "permission_error"],
    ["any-agent", -32603, "Internal error", "provider_error"],
  ] as const)("%s maps %s / %s", (agent, code, errorMessage, kind) => {
    const failure = acpRegistryPromptFailure(
      agent,
      new AcpErrors.AcpRequestError({ code, errorMessage }),
    );
    expect(failure.class).toBe(kind);
    expect(failure.message).toBe(errorMessage);
    expect(failure.code).toBe(String(code));
    if (kind === "transport_error") expect(failure.retryable).toBe(true);
    else if (kind !== "provider_error") expect(failure.retryable).toBe(false);
  });

  // Recorded from MiniMax Code 0.9.2 on a server that answers with these errors.
  it.each([
    ["401 login fail: auth info not found (1004)", "authentication_error"],
    [
      '401 {"base_resp":{"status_code":1004,"status_msg":"login fail: auth info not found"}}',
      "authentication_error",
    ],
    ["402 insufficient balance (1008)", "billing_error"],
    [
      "429 usage limit exceeded, 5-hour usage limit reached for Token Plan Max (2056)",
      "usage_limit",
    ],
    ["Connection error.", "transport_error"],
    ["terminated", "provider_error"],
  ] as const)("drops MiniMax Code's wrapping around %s", (reason, kind) => {
    const failure = acpRegistryPromptFailure(
      "minimax-code",
      new AcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: `Internal error: MiniMax Code Runtime failed: BYOK provider minimax_api upstream error: ${reason}`,
      }),
    );
    expect(failure.message).toBe(reason);
    expect(failure.class).toBe(kind);
    expect(failure.summary).toBeDefined();
  });

  it("reads the reason MiniMax Code hands on as JSON", () => {
    const reason = "Model declined the request (stop_reason: refusal; category: cyber): Flagged.";
    const failure = acpRegistryPromptFailure(
      "minimax-code",
      new AcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: `Internal error: MiniMax Code Runtime failed: BYOK upstream error: ${JSON.stringify({ errorCode: 50113, message: `BYOK provider minimax_api upstream error: ${reason}`, errorSource: "byok_upstream", errorDetail: reason, errorProviderId: "minimax_api" })}`,
      }),
    );
    expect(failure).toMatchObject({ message: reason, retryable: false });
  });

  it.each([
    ["Your limit will reset in 6 seconds (at 22:21 UTC).", "2026-12-01T22:20:44.918Z"],
    ["Your limit will reset in 0 seconds (at 22:21 UTC).", undefined],
    ["Please switch to a different model.", undefined],
  ])("records a future reset from the provider's countdown: %s", (detail, resetAt) => {
    const failure = acpRegistryPromptFailure(
      "devin",
      new AcpErrors.AcpRequestError({
        code: -32010,
        errorMessage: `Reached request rate limit. ${detail}`,
      }),
      false,
      Date.parse("2026-12-01T22:20:38.918Z"),
    );
    expect(failure.resetAt).toBe(resetAt);
  });

  it.each([
    [
      "custom rejected your API key, so the model can't be reached. Update it in Settings › Providers, or run `hermes setup` in a terminal.\n\nProvider said: HTTP 401: Incorrect API key provided: sk-fake.\n\nYour request was not processed. Send it again if you still want me to carry it out.",
      "HTTP 401: Incorrect API key provided: sk-fake.",
      "authentication_error",
    ],
    [
      "Billing or credits exhausted: HTTP 429: You exceeded your current quota, please check your plan and billing details.\n\nCustom reported that billing is exhausted for fake-model.\n\nYour request was not processed. Send it again if you still want me to carry it out.",
      "Billing or credits exhausted: HTTP 429: You exceeded your current quota, please check your plan and billing details.",
      "usage_limit",
    ],
    [
      "Model 'fake-model' isn't available on custom.\n\nProvider said: HTTP 404: The model `fake-model` does not exist or you do not have access to it.",
      "HTTP 404: The model `fake-model` does not exist or you do not have access to it.",
      "provider_error",
    ],
    [
      "Something else went wrong.",
      "Hermes could not finish this turn. Its last message says why.",
      "provider_error",
    ],
    [undefined, "Hermes could not finish this turn, so try again.", "provider_error"],
  ])("shows Hermes's reason instead of its admitted_turn_failed: %s", (reply, message, kind) => {
    const failure = acpRegistryPromptFailure(
      "local",
      new AcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal error",
        data: { details: "admitted_turn_failed" },
      }),
      false,
      undefined,
      reply,
    );
    expect(failure.message).toBe(message);
    expect(failure.class).toBe(kind);
  });

  it.each([
    ["streaming", "stream_drop", "Details: Connection reset by peer"],
    ["provider", "rate_limit", "Provider said: HTTP 429. Limit resets at 2027-01-01T04:12:00Z"],
  ])("does not retry a Hermes %s error once tools may have run", (layer, code, reply) => {
    const failure = acpRegistryPromptFailure(
      "local",
      new AcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal error",
        data: {
          details: "admitted_turn_failed",
          error_surface: { layer, code, retryable: false, tools_may_have_run: true },
        },
      }),
      false,
      undefined,
      reply,
    );
    expect(failure.retryable).toBe(false);
    expect(failure.resetAt).toBeUndefined();
    expect(failure.summary ?? failure.message).toContain("Check what ran");
  });

  describe("Hermes ACP error_surface", () => {
    const now = Date.parse("2026-12-31T21:00:00Z");
    const reset = now / 1000 + 90.5;
    const fail = (surface: Record<string, unknown>, reply?: string) =>
      acpRegistryPromptFailure(
        "hermes",
        new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: "Internal error",
          data: { details: "admitted_turn_failed", error_surface: surface },
        }),
        false,
        now,
        reply,
      );

    it.each([
      ["billing", "usage_window"],
      ["provider", "rate_limit"],
    ])("uses the %s reset time when the reply gives no reason", (layer, code) => {
      const failure = fail({ layer, code, retryable: true, resets_at: reset });
      expect(failure).toMatchObject({
        class: "usage_limit",
        resetAt: "2026-12-31T21:01:30.500Z",
        retryable: false,
      });
    });

    it.each([
      ["billing", "usage_window", false],
      ["provider", "rate_limit", false],
      ["provider", "rate_limit", true],
    ] as const)(
      "explains the %s limit when Hermes withholds its reset (%s, tools %s)",
      (layer, code, tools) => {
        const failure = fail({ layer, code, retryable: !tools, tools_may_have_run: tools });
        expect(failure).toMatchObject({ class: "usage_limit", retryable: false });
        expect(failure.resetAt).toBeUndefined();
        const shown = failure.summary ?? failure.message;
        expect(shown).toContain("limit");
        expect(shown).toContain("The reset time is not known.");
        if (tools) expect(shown).toContain("Check what ran");
      },
    );

    it("keeps an exhausted balance separate from a usage window", () => {
      const failure = fail(
        { layer: "billing", code: "billing", retryable: false },
        "Provider said: HTTP 429: insufficient balance.",
      );
      expect(failure.class).toBe("billing_error");
      expect(failure.resetAt).toBeUndefined();
    });

    it.each([undefined, null, "later", now / 1000, now, 1e30])(
      "does not invent a reset from %s",
      (resets_at) => {
        const failure = fail({
          layer: "billing",
          code: "usage_window",
          retryable: true,
          resets_at,
        });
        expect(failure.class).toBe("usage_limit");
        expect(failure.resetAt).toBeUndefined();
      },
    );

    it("never schedules a reset Hermes says cannot be retried", () => {
      const failure = fail({
        layer: "provider",
        code: "rate_limit",
        retryable: false,
        resets_at: reset,
      });
      expect(failure.class).toBe("usage_limit");
      expect(failure.resetAt).toBeUndefined();
    });

    it("preserves the reply fallback for unknown codes", () => {
      expect(
        fail(
          { layer: "provider", code: "other", resets_at: reset },
          "Details: A provider refused this.",
        ),
      ).toMatchObject({
        class: "provider_error",
        message: "A provider refused this.",
      });
    });
  });

  it.each([
    [
      "You've used your weekly included Vibe usage · resets Mon 09:00 UTC. Enable pay-as-you-go at admin.mistral.ai to keep going.",
      undefined,
      "usage_limit",
      "2026-12-28T09:00:00.000Z",
    ],
    // The weekday of the refusal itself: later today, or a week from now.
    [
      "Vibe usage is used up · resets Thu 21:00 UTC.",
      undefined,
      "usage_limit",
      "2026-12-24T21:00:00.000Z",
    ],
    [
      "Vibe usage is used up · resets Thu 20:00 UTC.",
      undefined,
      "usage_limit",
      "2026-12-31T20:00:00.000Z",
    ],
    [
      "You're out of Vibe allowance. It resets on January 1, 2027.",
      "2027-01-01T00:00:00+00:00",
      "usage_limit",
      "2027-01-01T00:00:00.000Z",
    ],
    ["You're out of Vibe allowance.", undefined, "usage_limit", undefined],
    ["Your organization reached its spending limit.", undefined, "billing_error", undefined],
    ["Vibe Code needs a plan.", undefined, "subscription_error", undefined],
  ] as const)(
    "tells what ran out at Mistral and until when: %s",
    (sentence, resetAt, kind, until) => {
      const failure = acpRegistryPromptFailure(
        "mistral-vibe",
        new AcpErrors.AcpRequestError({
          code: -31001,
          errorMessage: sentence,
          data: { provider: "mistral", model: "devstral", reason: "usage_limit", resetAt },
        }),
        false,
        Date.parse("2026-12-24T20:30:00.000Z"),
      );
      expect(failure.class).toBe(kind);
      expect(failure.message).toBe(sentence);
      expect(failure.resetAt).toBe(until);
      // The chat shows the summary first, so Mistral's own sentence must not hide behind one.
      if (kind === "usage_limit") expect(failure.summary).toBeUndefined();
    },
  );

  it("marks an explicitly model-specific limit", () => {
    const failure = acpRegistryPromptFailure(
      "devin",
      new AcpErrors.AcpRequestError({
        code: -32010,
        errorMessage: "Rate limit exceeded for model claude-sonnet-4-6.",
      }),
    );
    expect(failure).toMatchObject({ class: "usage_limit", usageLimitScope: "model" });
  });

  it("keeps the plan reset time Qwen Code reports for account balancing", () => {
    const failure = acpRegistryPromptFailure(
      "qwen-code",
      new AcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal error",
        data: {
          details:
            "Quota exhausted: Your token-plan 1-month quota has been exhausted. The quota will reset at 2026-12-01T08:00:00+08:00.",
        },
      }),
    );
    expect(failure.class).toBe("usage_limit");
    expect(failure.resetAt).toBe("2026-12-01T00:00:00.000Z");
    expect(failure.retryable).toBe(false);
  });

  it("shows Qwen Code's API error instead of the bare Internal error", () => {
    const failure = acpRegistryPromptFailure(
      "qwen-code",
      new AcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal error",
        data: { details: "409 Token quota is exhausted" },
      }),
    );
    expect(failure.message).toBe("409 Token quota is exhausted");
    expect(failure.class).toBe("usage_limit");
  });
});

it("does not replace a specific Vibe 3051 refusal with image-count advice", () => {
  const failure = acpRegistryPromptFailure(
    "mistral-vibe",
    new AcpErrors.AcpRequestError({
      code: 3051,
      errorMessage: "Image input is not enabled for this model.",
    }),
  );
  expect(failure.message).toContain("Image input is not enabled");
  expect(failure.summary ?? "").not.toContain("image limit");
});

it("reports the current image cap after the fresh Vibe session hits it too", () => {
  const failure = acpRegistryPromptFailure(
    "mistral-vibe",
    new AcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Internal error",
      data: { details: "Total number of images exceeds the maximum allowed of 4." },
    }),
    true,
  );
  expect(failure.summary).toContain("4-image limit");
  expect(failure.retryable).toBe(false);
});

it("matches the Vibe image cap by its provider code alone", () => {
  const failure = acpRegistryPromptFailure(
    "mistral-vibe",
    new AcpErrors.AcpRequestError({ code: 3051, errorMessage: "Request rejected" }),
  );
  expect(failure).toMatchObject({
    code: "3051",
    message: "Request rejected",
    summary:
      "This chat exceeds Mistral’s 8-image limit, so remove images or start a new chat, then try again.",
    retryable: false,
  });
});
