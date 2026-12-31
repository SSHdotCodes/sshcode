import type { SessionError } from "@opencode/schema/session-error";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

const ApiErrorDetail = Schema.Struct({
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  type: Schema.optional(Schema.String),
});
const decodeBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ...ApiErrorDetail.fields,
      error: Schema.optional(ApiErrorDetail),
    }),
  ),
);

const vertexCapacityMessage =
  /\bResource exhausted[.,] please try again later\. Please refer to https:\/\/cloud\.google\.com\/vertex-ai\/generative-ai\/docs\/error-code-429\b/iu;

// OpenCode 2 puts the Console budget in metadata, or in Google's ErrorInfo.
// Claude Code's quota body instead uses Unix seconds and a localized message.
const metadata = Schema.Struct({
  resetsAt: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/u),
  ),
});
const decodeBudget = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ metadata }),
      Schema.Struct({ error: Schema.Struct({ details: Schema.Array(Schema.Unknown) }) }),
    ]),
  ),
);
const isBudgetDetail = Schema.is(
  Schema.Struct({ reason: Schema.Literal("BudgetLimitError"), metadata }),
);
const decodeClaudeLimit = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("rejected"),
      // Only seconds. A millisecond value here would put the reset thousands of years away.
      resetsAt: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 9_999_999_999 })),
    }),
  ),
);

function limitReset(error: SessionError.Error) {
  const body = error.response?.body;
  if (!body || body.length > 64 * 1024) return null;
  if (error.type === "provider.quota") {
    const limit = Option.getOrUndefined(decodeClaudeLimit(body));
    return limit ? DateTime.formatIso(DateTime.makeUnsafe(limit.resetsAt * 1000)) : null;
  }
  const budget = Option.getOrUndefined(decodeBudget(body));
  if (!budget) return null;
  return "metadata" in budget
    ? budget.metadata.resetsAt
    : (budget.error.details.find(isBudgetDetail)?.metadata.resetsAt ?? null);
}

export function openCode2ProviderFailure(error: SessionError.Error) {
  const { type, status, message } = error;
  // An empty balance shares the quota tag. Keep its HTTP code so a later
  // account health check does not mistake it for a reset window.
  if (type === "provider.quota" && status === 402) {
    return openCodeProviderFailure({ message, code: "402" });
  }
  if (type === "provider.model-budget-limit" || type === "provider.budget-limit") {
    const failure = makeProviderFailure({
      class: "usage_limit",
      message,
      code: type,
      resetAt: limitReset(error),
    });
    return type === "provider.model-budget-limit"
      ? { ...failure, usageLimitScope: "model" as const }
      : failure;
  }
  return openCodeProviderFailure({
    message,
    code: type,
    resetAt: type === "provider.quota" ? limitReset(error) : null,
  });
}

/** OpenCode 1 wraps API failures in data; OpenCode 2 sends type/message directly. */
export function openCodeProviderFailure(input: {
  readonly message: string;
  readonly code?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly resetAt?: string | null;
  readonly responseBody?: string | undefined;
  readonly retryable?: boolean | undefined;
}) {
  const body = Option.getOrUndefined(decodeBody(input.responseBody));
  const detail = body?.error ?? body;
  const code = detail?.code ?? detail?.type ?? input.code;
  const message = detail?.message ?? input.message;
  if (vertexCapacityMessage.test(message)) {
    return makeProviderFailure({
      class: "provider_error",
      code: "vertex_capacity",
      message: "Vertex AI is temporarily out of capacity. Try again later.",
      summary: "Vertex AI is temporarily out of capacity, so try again in a moment.",
      // OpenCode has already attempted this request with its own retry policy.
      retryable: false,
    });
  }
  return makeProviderFailure({
    message,
    code: code === undefined ? null : String(code),
    statusCode: input.statusCode,
    // The gateway can put the zoned reset after a rounded wait ("resets in 2h 18m (...)").
    resetAt:
      input.resetAt ??
      /\bresets in (?:\d+[dhms] *){1,4}\((\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))\)/iu.exec(
        message,
      )?.[1] ??
      null,
    retryable: input.retryable ?? null,
    class: "provider_error",
  });
}
