import { assert, describe, expect, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2ProviderFailureClass,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  acpRequestErrorMessage,
  knownProviderFailureMessage,
  isModelGoneFailure,
  isProviderBusyMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
  MAX_PROVIDER_FAILURE_CODE_LENGTH,
  MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
  ContextHandoffBudgetError,
  providerFailureReport,
  providerFailureRootCause,
  SELECTION_CHANGED,
  UNREADABLE_OUTPUT,
} from "./failure.ts";
import { DISK_FULL_REASON } from "@t3tools/shared/diskFull";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

it.each([
  [
    "This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
    "provider.quota",
    "Other requests are using the available credits. Try again after they finish, or add credits.",
    "usage_limit",
    false,
  ],
  [
    "Unable to connect to API: SSL certificate hostname mismatch",
    "api_error",
    "The certificate does not match the provider’s hostname. Check the provider URL and network connection.",
    "transport_error",
    true,
  ],
  [
    'API error occurred: Status 429. Body: {"message":"Too many requests"}',
    null,
    "The provider’s rate limit was reached, so wait before you try again.",
    "usage_limit",
    false,
  ],
  [
    '{"error":{"code":"insufficient_quota","message":"Quota exhausted"}}',
    null,
    "The provider’s quota is exhausted, so wait for it to reset or choose another provider.",
    "usage_limit",
    false,
  ],
  [
    "Insufficient balance or no resource package. Please recharge.",
    "429",
    "The account is out of credit, so add credits or choose another provider.",
    "usage_limit",
    false,
  ],
  [
    "Your GLM Coding Plan package has expired and is temporarily unavailable.",
    "429",
    "The plan of this account has ended, so renew it or choose another provider.",
    "usage_limit",
    false,
  ],
  [
    "Your newly created team doesn't have any credits yet.",
    "403",
    "The provider’s spending limit or credit balance blocked this turn, so add credits or raise the limit before you try again.",
    "billing_error",
    false,
  ],
  [
    "API key not valid. Please pass a valid API key.",
    "400",
    "The provider refused the API key, so replace it and try again.",
    "authentication_error",
    false,
  ],
  [
    'API Error: 401 {"error":{"message":"OAuth token expired"}}',
    null,
    "The provider’s sign-in expired, so sign in again, then try again.",
    "authentication_error",
    false,
  ],
  [
    'API error: Status 400. Body: {"error":{"code":"context_length_exceeded"}}',
    null,
    "This conversation exceeds the model’s context limit, so shorten it or choose a model with a larger context window.",
    "provider_error",
    false,
  ],
  // MiniMax's words.
  [
    "400 context window exceeds limit (2013)",
    null,
    "This conversation exceeds the model’s context limit, so shorten it or choose a model with a larger context window.",
    "provider_error",
    false,
  ],
  ...[
    "Model declined the request (stop_reason: refusal; category: cyber): Flagged.",
    "400 input new_sensitive (1026)",
    '400: {"message":"Input data may contain inappropriate content.","code":"data_inspection_failed"}',
  ].map(
    (message) =>
      [
        message,
        null,
        "The provider flagged this request under its usage policy, so change it before you try again.",
        "provider_error",
        false,
      ] as const,
  ),
  [
    "failed to write the session: No space left on device (os error 28)",
    "other",
    DISK_FULL_REASON,
    "provider_error",
    null,
  ],
  [
    "Error: upstream failed\n    at request (client.js:18:5)",
    null,
    "The provider could not complete this turn, so try again or open the error details.",
    "provider_error",
    null,
  ],
  [
    "503",
    null,
    "The provider is temporarily unavailable, so try again in a moment.",
    "provider_error",
    true,
  ],
] as const)("summarizes native failure %s", (message, code, summary, kind, retryable) => {
  assert.deepEqual(makeProviderFailure({ message, code, class: "provider_error" }), {
    summary,
    message,
    code,
    class: kind,
    retryable,
  });
});

it.each([
  ["Pi RPC read failed: pi process exited with code 1.", "The agent’s program did not work"],
  ["Pi RPC prompt failed: timed out after 30000ms.", "The agent’s program did not work"],
  [
    "ACP transport operation call-rpc failed for method session/new.",
    "The agent’s program did not",
  ],
  ["Codex App Server transport operation 'read-input-stream' failed.", "The agent’s program did"],
  ["Failed to ensure codex provider thread for app thread t1.", "The agent’s program did not work"],
  ["The ACP output queue was closed before accepting a message", "The agent’s program did not"],
  ["Failed to handle an ACP permission request", "The agent’s program did not work"],
  ["SQL error in Runs.get: database is locked", "SSHCode could not read or save this chat."],
  // What the agent itself answered stays, without the name of the call.
  ["Pi RPC prompt failed: No model is loaded.", "No model is loaded."],
  ["Failed to open the file you named.", undefined],
  // An adapter's own words stay, without the driver's name. Ids and protocol steps go.
  [
    "claudeAgent provider protocol error: Unsupported Claude image attachment type 'image/tiff'.",
    "Unsupported Claude image attachment type 'image/tiff'.",
  ],
  [
    "acpRegistry provider protocol error: The selected Vibe route is unavailable..",
    "The selected Vibe route is unavailable.",
  ],
  [
    "pi provider protocol error: A Pi extension cancelled the session switch.",
    "A Pi extension cancelled the session switch.",
  ],
  [
    "cursor provider protocol error: Provider thread pt:1 is missing its Cursor agent id..",
    "The agent’s program did not work",
  ],
  [
    "opencode provider protocol error: OpenCode session ses_1 is not registered.",
    "The agent’s program did not work",
  ],
  [
    "Failed while streaming codex provider session ps:1 events.",
    "The agent’s program did not work",
  ],
  ["Failed to respond to codex runtime request r:1.", "The agent’s program did not work"],
  [
    "codex provider thread pt:1 does not support active-run steering.",
    "The agent’s program did not work",
  ],
  [
    "ENOENT: no such file or directory, open '/home/me/attachments/x.png'",
    "A file this turn needs could not be read or saved.",
  ],
])("folds SSHCode's own technical text away: %s", (message, start) => {
  const failure = makeProviderFailure({ message, class: "unknown", code: "StepError" });
  assert.equal(failure.message, message);
  if (start === undefined) assert.isUndefined(failure.summary);
  else assert.isTrue(failure.summary?.startsWith(start), failure.summary);
});

it.each([
  [
    "Internal error: Model stream ended without a finish reason.",
    undefined,
    "Model stream ended without a finish reason.",
  ],
  ["Internal error", { base_resp: { status_code: 1004, status_msg: "login fail" } }, "login fail"],
  ["Internal error", { detail: "The session is busy" }, "The session is busy"],
  ["Internal error", { reason: "queue_paused", retry: false }, "Internal error: queue_paused"],
  ["Internal error", {}, "Internal error"],
  ["Internal error", undefined, "Internal error"],
])("keeps the reason of an ACP error %s %j", (errorMessage, data, expected) => {
  assert.equal(acpRequestErrorMessage({ errorMessage, data }), expected);
});

it("does not point to error details that hold no reason", () => {
  const failure = makeProviderFailure({
    message: "Internal error",
    code: "-32603",
    class: "provider_error",
  });
  assert.equal(
    failure.summary,
    "The agent’s program failed and gave no reason. Try again; if it fails the same way, use another model or provider.",
  );
});

it.each([
  [
    { message: "401 login fail: auth info not found (1004)" },
    "401 login fail: auth info not found (1004)\nSigned out. Sign in again. Until then this model fails here, follow-ups too: switch the subagent's model or use another provider.",
  ],
  [
    { message: "Invalid API key provided", code: "401" },
    "Invalid API key provided\nAPI key refused. Replace it. Until then this model fails here, follow-ups too: switch the subagent's model or use another provider.",
  ],
  [
    { message: "402 insufficient balance (1008)" },
    "402 insufficient balance (1008)\nBudget exhausted. Add credits or raise the spending limit. Until then this model fails here, follow-ups too: switch the subagent's model or use another provider.",
  ],
  [
    { message: "This model is not supported with your current subscription.", code: "403" },
    "This model is not supported with your current subscription.\nModel not in plan. Change model or subscription.",
  ],
  [
    { message: "429 usage limit reached, resets at 2026-12-27 15:00 UTC" },
    "429 usage limit reached, resets at 2026-12-27 15:00 UTC\nThe limit ends at 2026-12-27T15:00:00.000Z. Use another provider until then.",
  ],
  [
    { message: "429 Too many requests" },
    "429 Too many requests\nThe provider’s rate limit was reached, so wait before you try again.",
  ],
  [{ message: "The queue is paused." }, "The queue is paused."],
])("tells a lead what went wrong and what to do: %o", (input, expected) => {
  assert.equal(
    providerFailureReport(makeProviderFailure({ class: "provider_error", ...input })),
    expected,
  );
});

it("does not show a mistake in the code by its variables", () => {
  const failure = makeProviderFailure({
    message: "Cannot read properties of undefined (reading 'id')",
    class: "unknown",
    code: "TypeError",
  });
  assert.equal(failure.summary, "Something in SSHCode went wrong. Try again.");
});

it.each([{ code: "ENOSPC" }, { code: "ERR_SQLITE_ERROR", errcode: 13 }])(
  "names a full disk that an SDK in our own process ran into: %o",
  (fields) => {
    const thrown = Object.assign(new Error("could not write /private/path"), fields);
    const cause = { _tag: "CursorAgentSdkRunnerError", method: "run.wait", cause: thrown };
    assert.equal(makeProviderFailure({ cause }).message, DISK_FULL_REASON);
  },
);

it("keeps an unrecognized failure that reads as a sentence in the provider's words", () => {
  const message = "QA provider error (requested)";
  assert.deepEqual(makeProviderFailure({ message, code: null, class: "provider_error" }), {
    message,
    code: null,
    class: "provider_error",
    retryable: null,
  });
});

it.each([
  ["insufficient_quota", "Quota exhausted", "usage_limit"],
  ["InternalError", "Insufficient token quota", "usage_limit"],
  ["InternalError", "Your account has exhausted its monthly token quota", "usage_limit"],
  ["sessionBudgetExceeded", "Resource exhausted. Please try again later.", "usage_limit"],
  ["400", "Your credit balance is too low to access the Anthropic API.", "billing_error"],
  ["402", "Payment Required", "billing_error"],
  ["403", "This model is not supported with your current subscription.", "subscription_error"],
  ["401", "Unauthorized", "authentication_error"],
  ["invalid_api_key", "Invalid API key", "authentication_error"],
  ["auth_required", "Not authenticated. Please login.", "authentication_error"],
  // Tencent's and MiniMax's words for a key they do not know.
  ["provider", "auth info not found", "authentication_error"],
  ["provider", "login fail: Please carry the API secret key (1004)", "authentication_error"],
  ["-32603", "upstream error: 401 login refused", "authentication_error"],
  ["provider", "You are logged out", "authentication_error"],
  // Claude Code's text when its login is gone; its result carries no status code.
  [
    "api_error",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "authentication_error",
  ],
  ["api_error", "Claude could not authenticate. Run `claude auth login`.", "authentication_error"],
  ["provider", "The OAuth token has been revoked", "authentication_error"],
  ["provider", "The model list could not be refreshed", "provider_error"],
  ["403", "Permission denied", "permission_error"],
  ["429", "Too many requests", "usage_limit"],
  ["serverOverloaded", "Selected model is at capacity.", "provider_error"],
  ["provider", "This model is not available due to rate limit on your account", "usage_limit"],
  ["APIError", "Request failed with status code 401", "authentication_error"],
  ["insufficient_user_balance", "Balance unavailable", "billing_error"],
  ["credit_balance_too_low", "Request rejected", "billing_error"],
  ["provider", "You exceeded your current quota", "usage_limit"],
  // Kimi's, with the status of a refusal.
  [
    "403",
    "You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle.",
    "usage_limit",
  ],
  [
    "Arrearage",
    "Access denied, please make sure your account is in good standing.",
    "billing_error",
  ],
  [
    "403",
    "Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys",
    "billing_error",
  ],
  ["403", "Your subscription has expired.", "billing_error"],
  [
    "401",
    "You have insufficient permissions for this operation. Missing scopes: model.request.",
    "permission_error",
  ],
  // A numeric 429 takes precedence over capacity wording.
  [
    "provider.rate-limit",
    'Provider request failed with HTTP 429: [{ "error": { "code": 429, "message": "Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.", "status": "RESOURCE_EXHAUSTED" } }]',
    "usage_limit",
  ],
  ["429", "The model is overloaded. Please try again later.", "usage_limit"],
  // HTTP 429 always blocks automatic retry.
  ["api_error_429", "Authentication required", "usage_limit"],
  ["api_error_429", "Insufficient credits", "usage_limit"],
  ["429", "Rate limit reached for requests per minute. Please try again later.", "usage_limit"],
  ["429", "You've hit your usage limit. Try again later.", "usage_limit"],
  ["429", "Quota exceeded for quota metric 'Requests' per day. Try again later.", "usage_limit"],
] as const)("classifies API %s: %s", (code, message, expected) => {
  const failure = makeProviderFailure({ class: "provider_error", code, message, retryable: true });
  assert.equal(failure.class, expected);
  assert.equal(failure.retryable, expected === "provider_error");
});

it.each([
  ["reset at 2026-11-19 15:00 UTC", "2026-11-19T15:00:00.000Z"],
  ["resets at 2026-11-19 15:00:00 UTC", "2026-11-19T15:00:00.000Z"],
  ["resets at 2026-11-19T15:00:00.12345 UTC", "2026-11-19T15:00:00.123Z"],
  ["resets at 2026-11-19T15:00Z", "2026-11-19T15:00:00.000Z"],
  ["resets at 2026-11-19 15:00:30+0530", "2026-11-19T09:30:30.000Z"],
  ["resets at 2026-11-19T15:00:30.5-05:30", "2026-11-19T20:30:30.500Z"],
  ["resets at 2026-19-19T15:00Z", undefined],
  ["resets at 2026-11-19 15:00", undefined],
] as const)("settles a quota refusal that %s", (description, expected) => {
  const failure = makeProviderFailure({ class: "usage_limit", message: description });
  assert.equal(failure.resetAt, expected);
});

it("explains a managed Codex permission profile refusal without the rest of the RPC payload", () => {
  const cause = {
    _tag: "CodexAppServerRequestError",
    operation: "receive-response",
    code: -32600,
    message: "managed requirements do not allow `:danger-full-access` in /private/workspace",
  };
  const failure = makeProviderFailure({ cause: Cause.fail(cause), class: "provider_error" });
  assert.include(failure.message, ":danger-full-access");
  assert.include(failure.message, "access mode");
  assert.notInclude(failure.message, "/private/workspace");
  assert.equal(failure.class, "validation_error");
  assert.isFalse(failure.retryable);
  assert.equal(
    makeProviderFailure({ cause: { ...cause, message: "Another error" } }).message,
    "Another error",
  );
});

it("retains a Codex RPC 429 inside a turn-start error", () => {
  const cause = {
    _tag: "ProviderAdapterTurnStartError",
    cause: {
      _tag: "CodexAppServerRequestError",
      operation: "receive-response",
      code: 429,
      message: "Resource exhausted. Please try again later.",
    },
  };
  assert.equal(makeProviderFailure({ cause, class: "provider_error" }).class, "usage_limit");
});

it("keeps local failures out of account classification", () => {
  for (const message of [
    "Tool permission denied by user",
    "EACCES: permission denied, open /workspace/file",
    "Sandbox access denied",
    "Disk quota exceeded",
  ]) {
    assert.equal(makeProviderFailure({ class: "provider_error", message }).class, "provider_error");
  }
  for (const kind of ["validation_error", "transport_error"] as const) {
    assert.equal(makeProviderFailure({ class: kind, message: "Permission denied" }).class, kind);
  }
  assert.equal(
    makeProviderFailure({ class: "provider_error", message: "Context window exceeded" }).class,
    "provider_error",
  );
  assert.equal(
    makeProviderFailure({ class: "provider_error", message: "Invalid JSON at position 403" }).class,
    "provider_error",
  );
  assert.equal(
    makeProviderFailure({
      class: "provider_error",
      message: "Claude stopped: the turn's token budget was exhausted.",
    }).class,
    "provider_error",
  );
});

it("only exposes OpenCode's fixed goal length rejection for the goal command", () => {
  const message = "A goal objective is limited to 4000 characters (got 4001).";
  const cause = { _tag: "CommandExecutionError", command: "goal", message };
  assert.include(knownProviderFailureMessage(cause) ?? "", message);
  assert.isUndefined(knownProviderFailureMessage({ ...cause, command: "review" }));
  assert.isUndefined(knownProviderFailureMessage({ ...cause, message: "arbitrary output" }));
});

it("redacts credentials and URL secrets from provider failures", () => {
  const failure = makeProviderFailure({
    message:
      'request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret sk-abcdefghijklmnop',
    code: "provider_rejected",
    class: "provider_error",
  });

  assert.equal(failure.class, "provider_error");
  assert.equal(failure.code, "provider_rejected");
  assert.include(failure.message, "[REDACTED]");
  assert.include(failure.message, "https://example.test/path");
  assert.notInclude(failure.message, "bearer-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "url-secret");
  assert.notInclude(failure.message, "json-secret");
  assert.notInclude(failure.message, "key-secret");
  assert.notInclude(failure.message, "sk-abcdefghijklmnop");
});

it("replaces unsafe control characters without stripping whitespace", () => {
  const failure = makeProviderFailure({ message: "before\u0000\u0007\t\nafter\u007f" });

  assert.equal(failure.message, "before  \t\nafter");
});

it("bounds provider-controlled failure strings", () => {
  const failure = makeProviderFailure({
    message: "m".repeat(MAX_PROVIDER_FAILURE_MESSAGE_LENGTH + 500),
    code: "c".repeat(MAX_PROVIDER_FAILURE_CODE_LENGTH + 50),
  });

  assert.equal(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  assert.equal(failure.code?.length, MAX_PROVIDER_FAILURE_CODE_LENGTH);
  assert.match(failure.message, /…$/u);
  assert.match(failure.code ?? "", /…$/u);
});

it("redacts keys by their shape and passwords inside commands and addresses", () => {
  const secret = "madeUp0123456789abcdefABCDEF";
  for (const [message, expected] of [
    [`git: the server refused ghp_${secret}`, "git: the server refused [REDACTED]"],
    [
      `could not connect to postgres://me:${secret}@db/app`,
      "could not connect to postgres://me:[REDACTED]@db/app",
    ],
    [
      `Command failed: tool --password ${secret} run`,
      "Command failed: tool --password [REDACTED] run",
    ],
    [`Command failed: mongosh -p ${secret} db`, "Command failed: mongosh -p [REDACTED] db"],
    [
      `Incorrect API key provided: ${secret}. Check it.`,
      "Incorrect API key provided: [REDACTED]. Check it.",
    ],
  ] as const) {
    assert.equal(makeProviderFailure({ message }).message, expected);
  }
});

it("redacts credentials whose key names end in a credential word", () => {
  const failure = makeProviderFailure({
    code: '{"refresh_token":"code value"}',
    message:
      'oauth refresh failed: client_secret=client-value refresh_token=refresh-value {"client_secret":"json-value"} clientSecret: camel-value X-Auth-Token: header-value max_tokens=4096',
  });

  assert.equal(failure.code, '{"refresh_token":"[REDACTED]"}');
  assert.equal(
    failure.message,
    'oauth refresh failed: client_secret=[REDACTED] refresh_token=[REDACTED] {"client_secret":"[REDACTED]"} clientSecret: [REDACTED] X-Auth-Token: [REDACTED] max_tokens=4096',
  );
});

it("does not split a surrogate pair at the truncation boundary", () => {
  const failure = makeProviderFailure({
    message: `${"a".repeat(MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 2)}🚀tail`,
  });

  assert.equal(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 1);
  assert.equal(failure.message.at(-1), "…");
  assert.notMatch(failure.message.slice(0, -1), /[\uD800-\uDBFF]$/u);
});

it("does not expose arbitrary cause messages and preserves explicit messages", () => {
  const cause = new Error("Adapter failed", {
    cause: new Error("Session expired. Sign in again."),
  });
  for (const value of [
    cause,
    Cause.fail(cause),
    "Session expired. Sign in again.",
    { message: "Session expired. Sign in again." },
  ]) {
    assert.equal(
      makeProviderFailure({ cause: value }).message,
      "The agent could not finish this turn. Try again.",
    );
    assert.equal(
      makeProviderFailure({ cause: value, message: "Provider connection closed." }).message,
      "Provider connection closed.",
    );
  }
});

it("preserves actionable handoff errors wrapped by turn startup", () => {
  const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread:handoff-error"),
    providerThreadId: ProviderThreadId.make("provider-thread:handoff-error"),
    runId: RunId.make("run:handoff-error"),
    cause: new ContextHandoffBudgetError(),
  });
  assert.equal(
    makeProviderFailure({ cause: Cause.fail(cause) }).message,
    new ContextHandoffBudgetError().message,
  );
});

it("keeps a start failure's root kind and message, redacted and bounded", () => {
  const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread:root-cause"),
    providerThreadId: ProviderThreadId.make("provider-thread:root-cause"),
    runId: RunId.make("run:root-cause"),
    cause: {
      _tag: "SqliteReadError",
      message: `database is locked: Authorization: Bearer abc.def api_key=sk-live-123 https://user:pass@example.test/x?token=secret ${"x".repeat(5000)}`,
    },
  });
  const rootCause = providerFailureRootCause(Cause.fail(cause));
  assert.equal(rootCause.kind, "SqliteReadError");
  const failure = makeProviderFailure({
    cause,
    message: rootCause.message,
    code: rootCause.kind,
    class: "unknown",
  });
  assert.equal(failure.code, "SqliteReadError");
  assert.match(failure.message, /^database is locked: /u);
  assert.notInclude(failure.message, "abc.def");
  assert.notInclude(failure.message, "sk-live-123");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.equal(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
});

it("names a plain error by its wrapper's tag and reads string causes", () => {
  assert.deepEqual(
    providerFailureRootCause({ _tag: "StoreError", cause: new Error("disk full") }),
    { kind: "StoreError", message: "disk full" },
  );
  assert.deepEqual(providerFailureRootCause(new TypeError("x is undefined")), {
    kind: "TypeError",
    message: "x is undefined",
  });
  assert.deepEqual(
    providerFailureRootCause({ _tag: "RunMissing", cause: "Run r was not found." }),
    {
      kind: "RunMissing",
      message: "Run r was not found.",
    },
  );
});

it("says why an ACP agent refused to start instead of its bare title", () => {
  const error = {
    code: -32603,
    message: "Internal error",
    data: { details: "Cannot find package 'better-sqlite3'" },
  };
  assert.deepEqual(
    providerFailureRootCause({
      _tag: "ProviderAdapterEnsureThreadError",
      message: "Failed to ensure a thread",
      cause: { _tag: "AcpRequestError", ...error, errorMessage: error.message, cause: error },
    }),
    { kind: "AcpRequestError", message: "Cannot find package 'better-sqlite3'" },
  );
});

it.each([
  [{ diagnosis: "out_of_memory" }, "Codex stopped unexpectedly (out of memory)."],
  [{ diagnosis: "sign_in_expired" }, "Codex stopped unexpectedly (sign-in expired)."],
  [{ signal: 9 }, "Codex was killed by signal 9."],
  [
    { diagnosis: "/private/path", signal: "provider text", code: 101 },
    "Codex exited unexpectedly with code 101.",
  ],
  [{}, "Codex exited unexpectedly."],
] as const)("shows only classified Codex exit details for %o", (fields, expected) => {
  const cause = {
    _tag: "ProviderAdapterEventStreamError",
    cause: {
      _tag: "CodexAppServerProcessExitedError",
      ...fields,
      message: "provider text",
      cause: new Error("/private/path"),
    },
  };
  assert.equal(makeProviderFailure({ cause }).message, expected);
  assert.equal(knownProviderFailureMessage(cause), expected);
});

it.each([
  ["Codex exited unexpectedly with code 101.", "Try again to go on."],
  ["Claude was killed by signal SIGKILL.", "Try again to go on."],
  ["Step Code process exited unexpectedly.", "Try again to go on."],
  ["Muse stopped sending responses.", "Try again to go on."],
  ["Codex stopped unexpectedly (out of memory).", "Try again to go on."],
  ["Codex stopped unexpectedly (sign-in expired).", "Sign in again, then try again."],
  ["Claude gave up after repeated API errors.", "Try again to go on."],
  ["Claude stopped: the model returned an error.", "Try again to go on."],
])("says what to do after a program ended or gave up: %s", (message, step) => {
  const failure = makeProviderFailure({ class: "transport_error", message });
  assert.equal(failure.message, message);
  assert.equal(failure.summary, `${message} ${step}`);
  // A lead reads the same once, not the sentence twice.
  assert.equal(providerFailureReport(failure), `${message} ${step}`);
});

it.each(["AcpProtocolParseError", "CodexAppServerProtocolParseError"])(
  "says that the program sent something unreadable: %s",
  (_tag) => {
    const failed = (operation: string) =>
      makeProviderFailure({
        cause: {
          _tag: "ProviderAdapterEventStreamError",
          cause: { _tag, operation, cause: new Error("/private/path") },
        },
      }).message;
    assert.equal(failed("decode-wire-message"), UNREADABLE_OUTPUT);
    // A message we could not write ourselves is not the program's doing.
    assert.notEqual(failed("encode-message"), UNREADABLE_OUTPUT);
  },
);

it.each([
  ["Claude Code process terminated by signal SIGKILL", "Claude was killed by signal SIGKILL."],
  [
    "Claude Code process exited with code 1\nstderr: /private/path secret",
    "Claude exited unexpectedly with code 1.",
  ],
  ["Something else in /private/path", "The agent could not finish this turn. Try again."],
])("says how Claude's process ended, without its error output: %s", (message, expected) => {
  const cause = { _tag: "ClaudeAgentSdkQueryRunnerError", cause: new Error(message) };
  assert.equal(makeProviderFailure({ cause, class: "transport_error" }).message, expected);
});

it("says that Claude sent a message that was cut off", () => {
  const cause = {
    _tag: "ClaudeAgentSdkQueryRunnerError",
    cause: { _tag: "ClaudeCutMessageError" },
  };
  assert.equal(makeProviderFailure({ cause }).message, UNREADABLE_OUTPUT);
});

it.each([
  ["AuthenticationError", "unauthenticated", "Invalid API key", "authentication_error", false],
  ["RateLimitError", "PRO_USER_USAGE_LIMIT", "Upgrade to keep going.", "usage_limit", false],
  ["ConfigurationError", "BAD_MODEL_NAME", "Model not found: gpt-9", "provider_error", null],
  ["NetworkError", "unavailable", "Please try again.", "provider_error", true],
])("says why Cursor's SDK failed: %s", (name, code, message, expectedClass, retryable) => {
  const thrown = Object.assign(new Error(message), { name, code });
  expect(
    makeProviderFailure({
      cause: { _tag: "CursorAgentSdkRunnerError", method: "run.wait", cause: thrown },
      class: "provider_error",
    }),
  ).toMatchObject({ class: expectedClass, message, retryable });
});

it("keeps what else went wrong inside Cursor's SDK private", () => {
  const cause = { _tag: "CursorAgentSdkRunnerError", cause: new Error("ENOENT /private/path") };
  assert.equal(
    makeProviderFailure({ cause }).message,
    "The agent could not finish this turn. Try again.",
  );
});

it("knows a request that never got out as a lost connection", () => {
  expect(
    makeProviderFailure({
      message:
        "transport error: error sending request for url (http://127.0.0.1:1/v1/responses) (after 4 provider attempts)",
      class: "provider_error",
    }),
  ).toMatchObject({ class: "transport_error", retryable: true });
});

it("explains why SSHCode closed a session without quoting arbitrary release details", () => {
  const released = (cause: unknown) =>
    makeProviderFailure({
      cause: { _tag: "ProviderAdapterEventStreamError", raisedByT3: true, cause },
    }).message;
  // A chat that moves to another account closes its session for the same reason.
  assert.include(released(SELECTION_CHANGED), "agent, account or model changed");
  // The same reason is given when the account is removed.
  assert.include(released("Provider sign-in changed."), "signed out, changed or removed");
  assert.include(released("Tools changed."), "tools changed");
  assert.notInclude(released("other /private/path"), "/private/path");
  assert.notInclude(released("other /private/path"), "connection");
  assert.equal(released({ code: "SQLITE_FULL" }), DISK_FULL_REASON);
});

it("does not expose defect text nested inside a known error category", () => {
  const failure = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterEventStreamError",
      cause: new Error(
        `Session rejected: Bearer nested-secret https://user:pass@example.test/path?token=secret ${"x".repeat(5000)}`,
      ),
    },
  });
  assert.include(failure.message, "connection to the agent ended unexpectedly");
  assert.notInclude(failure.message, "Session rejected:");
  assert.notInclude(failure.message, "nested-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.isBelow(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
});

it("handles cyclic causes and throwing accessors", () => {
  const cyclic: { message: string; cause?: unknown } = {
    message: "Provider disconnected. Retry the turn.",
  };
  cyclic.cause = cyclic;
  assert.equal(
    makeProviderFailure({ cause: cyclic }).message,
    "The agent could not finish this turn. Try again.",
  );
  assert.equal(
    makeProviderFailure({
      cause: {
        get message() {
          throw new Error("unreadable");
        },
        get cause() {
          throw new Error("unreadable");
        },
      },
    }).message,
    "The agent could not finish this turn. Try again.",
  );
});

it("falls back when inspecting a provider cause throws", () => {
  const cause = new Proxy(
    {},
    {
      has() {
        throw new Error("unreadable provider cause");
      },
    },
  );
  assert.equal(
    makeProviderFailure({ cause }).message,
    "The agent could not finish this turn. Try again.",
  );
});

it("does not serialize arbitrary provider causes", () => {
  const failure = makeProviderFailure({
    cause: {
      payload: { authorization: "Bearer nested-secret" },
      stack: "private provider stack",
    },
    class: "transport_error",
  });

  assert.deepEqual(failure, {
    class: "transport_error",
    message: "The agent could not finish this turn. Try again.",
    code: null,
    retryable: null,
  });
});

it.effect("keys terminal failure items by provider turn across retries and fallback paths", () =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const driver = ProviderDriverKind.make("codex");
    const runId = RunId.make("run:provider-failure-id");
    const base = {
      idAllocator,
      driver,
      threadId: ThreadId.make("thread:provider-failure-id"),
      runId,
      nodeId: NodeId.make("node:provider-failure-id"),
      providerThreadId: ProviderThreadId.make("provider-thread:provider-failure-id"),
      itemOrdinal: 101,
      failure: makeProviderFailure({ message: "Provider failed" }),
      occurredAt: DateTime.makeUnsafe("2026-06-22T12:00:00.000Z"),
    } as const;
    const firstTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:first");
    const secondTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:second");

    const firstAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: firstTurnId,
    });
    const retriedAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: secondTurnId,
    });
    const ingestorFallback = makeProviderFailureTurnItem({
      ...base,
      runId: null,
      nodeId: null,
      providerTurnId: firstTurnId,
    });

    assert.notEqual(firstAttempt.id, retriedAttempt.id);
    assert.equal(firstAttempt.id, ingestorFallback.id);
    assert.equal(firstAttempt.ordinal, 101);
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it("titles a busy provider apart from a usage limit", () => {
  const item = (message: string, code: string) =>
    makeProviderFailureTurnItem({
      driver: ProviderDriverKind.make("opencode"),
      threadId: ThreadId.make("thread:provider-busy"),
      runId: RunId.make("run:provider-busy"),
      nodeId: NodeId.make("node:provider-busy"),
      providerThreadId: ProviderThreadId.make("provider-thread:provider-busy"),
      providerTurnId: ProviderTurnId.make(`provider-turn:provider-busy:${code}`),
      itemOrdinal: 1,
      failure: makeProviderFailure({ class: "provider_error", code, message }),
      occurredAt: DateTime.makeUnsafe("2026-11-11T02:31:24.000Z"),
    });
  assert.equal(
    item("The server is busy. Please try again later.", "serverOverloaded").title,
    "Provider busy. Try again in a moment.",
  );
  assert.equal(item("Too many requests", "429").title, "Usage limit reached");
  assert.isTrue(isProviderBusyMessage("status: RESOURCE_EXHAUSTED"));
  assert.isFalse(isProviderBusyMessage("Weekly limit reached, try again later"));
});

it("points to the folder when env cannot enter it to start the agent", () => {
  const opening = (stderr: string) =>
    makeProviderFailure({
      cause: {
        _tag: "ProviderAdapterOpenSessionError",
        cause: { _tag: "AcpProcessExitedError", code: 125, stderr },
      },
    });
  for (const reason of [
    "Permission denied",
    "Operation not permitted",
    "No such file or directory",
  ]) {
    const failure = opening(`env: cannot change directory to '~/Desktop/Café Desk': ${reason}\n`);
    assert.equal(
      failure.message,
      "The agent could not open the project folder. Check that it exists and SSHCode can access it, then try again.",
    );
  }
  assert.include(opening("another launch error").message, "code 125");
});

it("names the ACP process exit and failure stage without exposing its output", () => {
  for (const [exit, status] of [
    [{ signal: "SIGILL" }, " after signal SIGILL"],
    [{ code: 134 }, " with code 134"],
    [{}, ""],
    [{ signal: "SIGILL Bearer signal-secret" }, ""],
  ] as const) {
    const failure = {
      _tag: "ProviderSessionOpenError",
      cause: {
        _tag: "ProviderAdapterOpenSessionError",
        cause: {
          _tag: "AcpProcessExitedError",
          ...exit,
          pid: 4242,
          stderr: "*** SIGILL *** token=stderr-secret",
          cause: new Error("private-detail"),
        },
      },
    };
    assert.equal(
      makeProviderFailure({ cause: Cause.fail(failure) }).message,
      `The agent's program stopped while it was starting${status}. Check it in Settings › Providers, then try again.`,
    );
  }
  assert.equal(
    makeProviderFailure({ cause: { _tag: "AcpProcessExitedError", code: 1 } }).message,
    "The agent's program stopped unexpectedly with code 1. Try again to go on.",
  );
});

describe("a program too old for the way it is started", () => {
  const inOpening = (cause: object, driver = "acpRegistry") => ({
    _tag: "ProviderAdapterOpenSessionError",
    driver,
    cause,
  });
  const acp = (stderr: string, code = 2) => ({ _tag: "AcpProcessExitedError", code, stderr });

  // What the programs themselves print.
  it.each([
    ["claude, kimi", "error: unknown option '--acp'"],
    ["codex, grok, devin", "error: unexpected argument '--acp' found\n\nUsage: grok [OPTIONS]"],
    ["kimi", "unknown command 'acp'. See 'kimi --help'."],
    ["qwen", "Unknown arguments: nope-opt, nopeOpt\nUsage: qwen [options] [command]"],
    ["agy", 'Error: unexpected argument "acp".'],
    ["vibe", "usage: entrypoint.py [-h]\nentrypoint.py: error: unrecognized arguments: --acp"],
    ["hermes", "hermes: 'acp' is not a `hermes` command."],
    ["pi, step", "Error: Unknown option: --mode"],
    ["muse", "muse serve: unexpected argument '--contributor-mode' found"],
    ["opencode", "ERROR\n  Unrecognized flag: --nope in command opencode serve"],
  ])("recognizes %s", (_program, stderr) => {
    const message = makeProviderFailure({
      cause: inOpening(acp(`token=stderr-secret\n${stderr}`)),
    }).message;
    assert.equal(
      message,
      "This version of the provider’s program is too old, so update it in Settings › Providers.",
    );
  });

  it("names the extension that keeps Pi from starting", () => {
    assert.equal(
      knownProviderFailureMessage(
        inOpening(
          {
            _tag: "PiRpcError",
            brokenExtension:
              "its extension “mine” did not load: Cannot find module 'no-such-module'",
          },
          "pi",
        ),
      ),
      "Pi could not start: its extension “mine” did not load: Cannot find module 'no-such-module'. Fix or remove it, then try again.",
    );
  });

  it("names the program where its driver has just one", () => {
    const stderr = "error: unexpected argument 'agent' found";
    for (const [cause, name] of [
      [inOpening(acp(stderr), "grok"), "Grok"],
      [inOpening({ _tag: "PiRpcError", rejectedLaunch: true }, "pi"), "Pi"],
      [
        { _tag: "CodexAppServerProcessExitedError", diagnosis: "rejected_launch", code: 2 },
        "Codex",
      ],
      [
        {
          _tag: "OpenCodeRuntimeError",
          operation: "startOpenCodeServerProcess",
          cause: { exitCode: 1, stdout: "", stderr: "Unrecognized flag: --port" },
        },
        "OpenCode",
      ],
    ] as const)
      assert.equal(
        knownProviderFailureMessage(cause),
        `This version of ${name} is too old, so update it in Settings › Providers.`,
      );
  });

  it("does not blame the version for a crash, or for what a command said later", () => {
    for (const cause of [
      inOpening(acp("error: unknown option '--x'", 134)),
      inOpening(acp("Error: Cannot find module 'left-pad'", 1)),
      { _tag: "ProviderAdapterEventStreamError", cause: acp("git: unknown option --x", 1) },
      { _tag: "CodexAppServerProcessExitedError", diagnosis: "rejected_launch", code: 101 },
    ])
      assert.notInclude(makeProviderFailure({ cause }).message, "too old");
  });
});

it("says an ACP agent did not answer instead of naming the protocol call", () => {
  const timeout = {
    _tag: "AcpTransportError",
    operation: "call-rpc",
    method: "initialize",
    detail: "initialize timed out waiting for RPC response",
    message: "ACP transport operation call-rpc failed for method initialize.",
  };
  assert.equal(
    makeProviderFailure({ cause: { _tag: "ProviderAdapterOpenSessionError", cause: timeout } })
      .message,
    "The agent did not answer in time. Try again; if it happens again, check it in Settings › Providers.",
  );
  assert.isUndefined(
    knownProviderFailureMessage({ ...timeout, detail: "Failed to write an outgoing ACP message" }),
  );
});

it("preserves an unsupported compaction explanation through turn-start wrappers", () => {
  const cause = new ProviderAdapter.ProviderCompactionUnsupportedError({
    driver: ProviderDriverKind.make("acp-test"),
    providerThreadId: ProviderThreadId.make("compact-unsupported"),
  });
  assert.equal(
    makeProviderFailure({ cause: { _tag: "ProviderAdapterTurnStartError", cause } }).message,
    cause.message,
  );
});

it("reads a provider saying the model itself is gone, and nothing else, as a gone model", () => {
  const gone = (
    message: string,
    failureClass: OrchestrationV2ProviderFailureClass = "provider_error",
    code: string | null = null,
  ) => isModelGoneFailure({ class: failureClass, message, code });
  for (const message of [
    "Model gemini-3.1-pro has been deprecated.",
    "The model `gpt-5-codex` has been retired.",
    "model 'claude-3-opus' is no longer available",
    "The requested model kimi-k2 does not exist.",
    "Model not found: deepseek-v3.2",
    "Unknown model: glm-4.5",
    "This model has been decommissioned",
  ])
    assert.isTrue(gone(message), message);
  assert.isTrue(gone("Bad request", "validation_error", "model_not_found"));
  for (const message of [
    "Rate limit reached for model gemini-4-argon",
    "429 Too Many Requests",
    "The model is overloaded. Please try again later.",
    "Model gemini-4-argon is currently overloaded",
    "Insufficient credits to use model deepseek-v4.1-flash",
    "Invalid API key for model gpt-6.1-sol",
    "Model gpt-6.1-sol is not available on your plan",
    "The model gpt-4 does not exist or you do not have access to it.",
    "Model provider not found",
    "Model gemini-4-argon will be deprecated on 2027-01-01; it is temporarily unavailable",
  ])
    assert.isFalse(gone(message), message);
  assert.isFalse(gone("Model gemini-3.1-pro has been deprecated.", "usage_limit"));
  assert.isFalse(gone("Unknown model: glm-4.5", "authentication_error"));
});

it.each([
  ["The model `gpt-9` does not exist or you do not have access to it.", "model_not_found"],
  ['404: {"message":"The model `gpt-9` does not exist or you do not have access to it."}', null],
  [
    "There's an issue with the selected model (claude-x). It may not exist or you may not have access to it. Choose another model.",
    "api_error_404",
  ],
])("a model the account cannot use blames the model, not the account: %s", (message, code) => {
  const failure = makeProviderFailure({ class: "provider_error", message, code });
  assert.equal(failure.class, "provider_error");
  assert.equal(
    failure.summary,
    "This model does not exist or your account cannot use it, so choose another model and try again.",
  );
  assert.isFalse(failure.retryable);
  assert.isFalse(isModelGoneFailure(failure));
});

it("reads Gemini's answer for a retired model as a gone model", () => {
  const failure = makeProviderFailure({
    class: "provider_error",
    code: "NOT_FOUND",
    message: "models/gemini-3.8-flash is not found for API version v1beta.",
  });
  assert.isTrue(isModelGoneFailure(failure));
  assert.include(failure.summary ?? "", "choose another model");
});

it("says that a program could not be started when it is missing", () => {
  const check = "Check that it is installed and that its path in the provider settings is right.";
  assert.equal(
    providerFailureRootCause({
      _tag: "PlatformError",
      message: "NotFound: ChildProcess.spawn",
      cause: new Error("spawn /opt/codex ENOENT"),
    }).message,
    `Could not start /opt/codex. ${check}`,
  );
  assert.equal(
    makeProviderFailure({
      cause: {
        _tag: "ClaudeAgentSdkQueryRunnerError",
        cause: new Error("Claude Code process exited with code 127"),
      },
    }).message,
    `Could not start Claude. ${check}`,
  );
  assert.equal(
    makeProviderFailure({
      cause: {
        _tag: "AcpProcessExitedError",
        code: 125,
        stderr: "t3-acp: /opt/grok: not an executable file\n",
      },
    }).message,
    `Could not start the provider’s program. ${check}`,
  );
});

it("recognizes a rejected model ID inside an ACP error without retrying or blaming the account", () => {
  const message =
    'API error occurred: Status 400. Body: {"object":"error","message":"Invalid model: mistral-large-4-0-8","type":"invalid_model","param":null,"code":"1500","raw_status_code":400}';
  const failure = makeProviderFailure({ class: "provider_error", message, code: "-32603" });
  assert.isTrue(isModelGoneFailure(failure));
  assert.equal(failure.class, "provider_error");
  assert.equal(failure.message, message);
  assert.include(failure.summary ?? "", "choose another model");
  assert.isFalse(failure.retryable);
  assert.isTrue(isModelGoneFailure({ ...failure, code: "invalid_model", message: "Bad request" }));
  assert.isTrue(
    isModelGoneFailure({ ...failure, message: 'Status 400. Body: {"code":"invalid_model"}' }),
  );
  for (const other of [
    "Invalid model options: temperature",
    "Invalid model: maximum context length exceeded",
    'Status 400. Body: {"type":"invalid_model_parameter"}',
    'Status 400. Body: {"type":"invalid_model","message":"Vibe budget exhausted"}',
    'Status 403. Body: {"type":"invalid_model"}',
    'Status 429. Body: {"type":"invalid_model"}',
    'Status 503. Body: {"type":"invalid_model"}',
    'Status 400. Body: {"type":"invalid_model","message":"The model is overloaded"}',
  ])
    assert.isFalse(isModelGoneFailure({ ...failure, message: other }), other);
});

it("explains rejected ACP session tools without copying private diagnostics", () => {
  const refusal = (method: string, code: number, errorMessage: string, details?: string) =>
    knownProviderFailureMessage({
      _tag: "AcpRequestError",
      method,
      code,
      errorMessage,
      data: { details },
    });
  const expected = "This agent cannot open a session with the MCP servers SSHCode sends.";
  assert.equal(
    refusal("session/new", -32602, "mcpServers declarations are not supported"),
    expected,
  );
  const reason = "Bridge does not support per-session MCP servers. Private details.";
  assert.equal(refusal("session/load", -32603, "Internal error", reason), expected);
  assert.isUndefined(refusal("session/prompt", -32603, reason));
  assert.isUndefined(refusal("session/new", -32602, "cwd is not supported"));
});

it("tells the user to sign in only when an ACP agent answers auth_required", () => {
  const providerSessionId = ProviderSessionId.make("provider-session:private-id");
  const sessionOpenFailure = (code: number) => ({
    _tag: "ProviderSessionOpenError",
    cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: ProviderDriverKind.make("acpRegistry"),
      providerSessionId,
      cause: Cause.fail({ _tag: "AcpRequestError", code, errorMessage: "Private agent text" }),
    }),
  });

  assert.equal(
    makeProviderFailure({ cause: Cause.fail(sessionOpenFailure(-32000)) }).message,
    "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then try again.",
  );
  assert.isUndefined(knownProviderFailureMessage(sessionOpenFailure(-32603)));
});

it.each([
  "Unable to connect to API: SSL certificate hostname mismatch",
  "TLS certificate verification failed",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "Connection failed",
  "Connection error.",
  "All connection attempts failed",
  "Can't reach the API",
  "Unable to connect to API",
  "fetch failed",
  "Sign-in timed out",
  "Auth-refresh timeout",
  "Antigravity sent nothing for 15 minutes",
  // Without a network the name of the provider's server cannot be looked up. Each system and
  // runtime says so in its own words: macOS, Linux, Rust, Go, curl, Bun, Node.
  "[Errno 8] nodename nor servname provided, or not known",
  "Cannot connect to host api.moonshot.ai:443 ssl:default [Name or service not known]",
  "[Errno -3] Temporary failure in name resolution",
  "dns error: failed to lookup address information: Try again",
  'Post "https://api.x.ai/v1/chat": dial tcp: lookup api.x.ai: no such host',
  "Could not resolve host: api.openai.com",
  "tcp connect error: Network is unreachable (os error 101)",
  "[Errno 50] Network is down",
  "[Errno 113] No route to host",
  "connect EHOSTUNREACH 1.2.3.4:443",
  "net/http: TLS handshake timeout",
  "The Internet connection appears to be offline.",
  "Unable to connect. Is the computer able to access the url?",
  "Client network socket disconnected before secure TLS connection was established",
])("recognizes terminal network failure %s", (message) => {
  const failure = makeProviderFailure({ class: "provider_error", message });
  assert.equal(failure.class, "transport_error");
  assert.isTrue(failure.retryable);
});

it.each([
  { message: "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/", code: null },
  { message: "The request did not get through", code: "connection_reset" },
])("names the lost connection also behind a code such as $code ($message)", (failure) => {
  assert.equal(
    makeProviderFailure({ class: "provider_error", ...failure }).summary,
    "The connection to the provider was interrupted, so try again.",
  );
});

it.each([
  "The socket connection was closed unexpectedly. For more information, pass `verbose: true`",
  "Server disconnected without sending a response.",
  "peer closed connection without sending complete message body (incomplete chunked read)",
  "The network connection was lost.",
  "error decoding response body",
])("tries again a few times, not for hours, after an answer cut off as %s", (message) => {
  const failure = makeProviderFailure({ class: "provider_error", message });
  assert.equal(failure.class, "provider_error");
  assert.isTrue(failure.retryable);
  assert.equal(failure.summary, "The connection to the provider was interrupted, so try again.");
});

it.each([
  "signed out",
  "invalid API key",
  "usage limit reached",
  "policy block",
  "request refused",
  "invalid request",
])("keeps %s terminal even alongside a connection error", (reason) => {
  const failure = makeProviderFailure({
    class: "provider_error",
    message: reason + ": fetch failed",
  });
  assert.isFalse(failure.retryable);
});

it.each([
  // Codex 0.180 passes an API's error body on as the message.
  ['{"error":{"message":"Image too large.","type":"invalid_request_error"}}', "Image too large."],
  [
    '{\n  "type": "error",\n  "error": {\n    "message": "Image too large."\n  },\n  "status": 400\n}',
    "Image too large.",
  ],
  [
    'unexpected status 500 Internal Server Error: {"error":{"message":"The tool list is empty."}}, url: http://127.0.0.1/v1/responses',
    "The tool list is empty.",
  ],
  [
    '{"detail":"This feature needs a verified phone number."}',
    "This feature needs a verified phone number.",
  ],
  ['{"error":"Region not served yet."}', "Region not served yet."],
  // A gateway wrapping another provider's body.
  [
    '{"error":{"message":"{\\"error\\":{\\"message\\":\\"Audio is not supported here.\\"}}"}}',
    "Audio is not supported here.",
  ],
])("shows the provider's own sentence from a JSON error body", (message, summary) => {
  const failure = makeProviderFailure({ message, class: "provider_error" });
  assert.equal(failure.summary, summary);
  // The details keep the untouched text.
  assert.equal(failure.message, message);
});

it("does not show a gateway's web page as the reason", () => {
  for (const message of [
    "<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>",
    '<!DOCTYPE html><html lang="en"><head><title>Just a moment...</title></head></html>',
  ])
    assert.equal(
      makeProviderFailure({ message, class: "provider_error" }).summary,
      "The provider could not complete this turn, so try again or open the error details.",
    );
});

it("keeps the plain fallback when a JSON error body says nothing readable", () => {
  for (const message of ['{"error":{"code":17}}', '{"error":{"message":"HTTP 500"}}']) {
    assert.equal(
      makeProviderFailure({ message, class: "provider_error", code: "other" }).summary?.startsWith(
        "The provider ",
      ),
      true,
    );
  }
});

it("words a crash the same for the session and for its turn, so the chat shows it once", () => {
  const exited = { _tag: "AcpProcessExitedError", signal: "SIGKILL" };
  const turn = makeProviderFailure({ cause: exited });
  const session = makeProviderFailure({
    cause: { _tag: "ProviderAdapterEventStreamError", cause: exited },
  });
  assert.equal(session.message, turn.message);
  assert.include(turn.message, "SIGKILL");
});

it("says that OpenCode stopped while starting, without what it printed", () => {
  const failure = makeProviderFailure({
    cause: {
      _tag: "OpenCodeRuntimeError",
      operation: "startOpenCodeServerProcess",
      detail: "OpenCode server exited before startup completed (code: 132). stderr: secret",
      cause: { exitCode: 132, stdout: "", stderr: "secret" },
    },
  });
  assert.include(failure.message, "OpenCode stopped");
  assert.notInclude(failure.message, "secret");
});

it.each([
  ["httpConnectionFailed", "Reconnecting... waiting for network"],
  ["-32603", "Internal error: Connection error."],
  ["-32603", "Connection error (ConnectError)."],
  ["-32603", "APIConnectionError: Could not connect to the server."],
  ["-32603", "Network unreachable — waiting for connectivity"],
  ["other", "Post request failed: dial tcp: lookup provider.example: i/o timeout"],
  ["other", "Failed to connect to provider.example port 443"],
  ["NETWORK_ERROR", "Request failed"],
  ["APIError", "Connection lost"],
  [null, "temporary network failure"],
  ["ERR_INTERNET_DISCONNECTED", "Request failed"],
  ["UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error"],
  ["other", "TypeError: Failed to fetch"],
  ["other", "Unable to connect. Check your internet connection."],
  ["other", "Network request failed"],
  ["other", "WebSocket connection failed: DNS lookup failed"],
])("recognizes a provider that cannot reach the internet (%s, %s)", (code, message) => {
  const failure = makeProviderFailure({ class: "provider_error", code, message, retryable: false });
  assert.equal(failure.class, "transport_error");
  assert.isTrue(failure.retryable);
});

it.each(["ProviderAdapterEventStreamError", "ProviderAdapterTurnStartError"])(
  "keeps a system network error inside %s without exposing the cause",
  (_tag) => {
    const failure = makeProviderFailure({
      cause: {
        _tag,
        cause: new Error("private details", {
          cause: Object.assign(new Error("private endpoint"), { code: "EAI_AGAIN" }),
        }),
      },
    });
    assert.equal(failure.class, "transport_error");
    assert.isTrue(failure.retryable);
    assert.notInclude(failure.message, "private");
  },
);

it.each([
  "Unknown model",
  "Model not found",
  "content_filter",
  "request refused",
  "HTTP 401",
  "HTTP 429",
])("a rejection still wins over a reported disconnect (%s)", (reason) => {
  const failure = makeProviderFailure({
    class: "provider_error",
    message: reason + ": fetch failed",
    retryable: true,
  });
  assert.isFalse(failure.retryable);
});
